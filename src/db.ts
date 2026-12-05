import pg from 'pg';
import { isComplete, isUsable, type AdCopy } from './adcopy.ts';
import { COPY_MAX_ATTEMPTS, MIN_DESCRIPTIONS_REQUIRED, MIN_HEADLINES_REQUIRED, type Wave } from './config.ts';
import type { RunSettings } from './settings.ts';

// State lives in Postgres, so a restart never re-creates anything.
//
// Article copy_status: pending -> (in a batch) -> done | failed
// Article ad_status:   pending -> uploaded | error (rejected by Google) | skipped (no ad copy)
// Campaign status:     pending -> uploaded | failed

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS domains (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  defaults JSONB NOT NULL,
  last_number INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS runs (
  id SERIAL PRIMARY KEY,
  domain_id INTEGER NOT NULL REFERENCES domains(id),
  name TEXT NOT NULL,
  settings JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'Imported',
  waiting TEXT,
  finished BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS run_state (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);
CREATE TABLE IF NOT EXISTS articles (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  row_index INTEGER NOT NULL,
  row_number INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  keywords JSONB NOT NULL,
  theme TEXT,
  topic TEXT,
  tag_attempts INTEGER NOT NULL DEFAULT 0,
  tag_batch TEXT,
  campaign TEXT NOT NULL DEFAULT '',
  ad_group TEXT NOT NULL DEFAULT '',
  wave TEXT NOT NULL DEFAULT 'rest',
  copy_status TEXT NOT NULL DEFAULT 'pending',
  copy_attempts INTEGER NOT NULL DEFAULT 0,
  batch_id TEXT,
  headlines JSONB,
  descriptions JSONB,
  copy_error TEXT,
  ad_status TEXT NOT NULL DEFAULT 'pending',
  ad_id TEXT,
  ad_group_id TEXT,
  approval TEXT,
  policy_topics TEXT,
  error TEXT,
  PRIMARY KEY (run_id, url),
  UNIQUE (run_id, row_index)
);
CREATE TABLE IF NOT EXISTS skipped_rows (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  row_number INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  keywords TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  wave TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  campaign_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  enabled_at TIMESTAMPTZ,
  serving_status TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  request_count INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- No longer used (the app stopped counting operations); kept so older databases need no change.
CREATE TABLE IF NOT EXISTS ops (
  ts BIGINT NOT NULL,
  count INTEGER NOT NULL,
  kind TEXT NOT NULL,
  run_id INTEGER
);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS requested TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS paths JSONB;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS uploaded_at TIMESTAMPTZ;
-- Reserve keywords (runs with "main keyword first"): 'held' until the article's other keywords are added, then
-- 'added'; 'failed' with the reason when Google refused the request for another cause. NULL: nothing in reserve.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS reserve_status TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS reserve_error TEXT;
-- ---------- bid changes, pausing and enabling by URL ----------
-- Which ad shows which URL, and where that ad's bid lives, per account. Rewritten whole at every refresh.
CREATE TABLE IF NOT EXISTS url_map (
  account TEXT NOT NULL,
  ad_id TEXT NOT NULL,
  ad_group_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  final_url TEXT NOT NULL,
  url_key TEXT NOT NULL,
  ad_status TEXT NOT NULL,
  ad_group_name TEXT NOT NULL,
  ad_group_status TEXT NOT NULL,
  ad_group_cpc_micros BIGINT,
  campaign_name TEXT NOT NULL,
  campaign_status TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT '',
  strategy TEXT NOT NULL,
  portfolio BOOLEAN NOT NULL DEFAULT false,
  ceiling_micros BIGINT,
  keyword_bids BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (account, ad_group_id, ad_id, url_key)
);
CREATE INDEX IF NOT EXISTS url_map_key ON url_map (account, url_key);
CREATE INDEX IF NOT EXISTS url_map_campaign ON url_map (account, campaign_id);
CREATE TABLE IF NOT EXISTS account_sync (
  account TEXT PRIMARY KEY,
  requested BOOLEAN NOT NULL DEFAULT false,
  synced_at TIMESTAMPTZ,
  ads INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT ''
);
-- A job: one uploaded file for one account. kind: bids | pause | enable.
-- status: new (waiting for the worker to read the account) -> review (waiting for you) -> active -> done | stopped; or error.
CREATE TABLE IF NOT EXISTS bid_jobs (
  id SERIAL PRIMARY KEY,
  account TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  settings JSONB NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  previewed_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS bid_job_rows (
  job_id INTEGER NOT NULL REFERENCES bid_jobs(id) ON DELETE CASCADE,
  row_number INTEGER NOT NULL,
  url TEXT NOT NULL,
  url_key TEXT NOT NULL,
  current_micros BIGINT,
  new_micros BIGINT,
  problem TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (job_id, row_number)
);
-- One thing a job changes: a campaign's bid limit, an ad group's bid, or the status of an ad or a campaign.
-- state: preview -> waiting (approved, the worker acts when next_at is due) -> done | stopped | failed | skipped | replaced.
CREATE TABLE IF NOT EXISTS bid_targets (
  id SERIAL PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES bid_jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  resource TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  campaign_name TEXT NOT NULL,
  ad_group_id TEXT,
  ad_group_name TEXT,
  ad_id TEXT,
  channel TEXT NOT NULL DEFAULT '',
  urls JSONB NOT NULL DEFAULT '[]',
  other_urls INTEGER NOT NULL DEFAULT 0,
  live_micros BIGINT,
  file_current_micros BIGINT,
  target_micros BIGINT,
  choices JSONB NOT NULL DEFAULT '[]',
  issues JSONB NOT NULL DEFAULT '[]',
  decision TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'preview',
  reason TEXT NOT NULL DEFAULT '',
  expected_micros BIGINT,
  last_set_micros BIGINT,
  pending_micros BIGINT,
  in_flight BOOLEAN NOT NULL DEFAULT false,
  steps_done INTEGER NOT NULL DEFAULT 0,
  next_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS bid_targets_job ON bid_targets (job_id);
CREATE INDEX IF NOT EXISTS bid_targets_due ON bid_targets (state, next_at);
-- Every change the tool made (or tried), kept even when its job is deleted.
CREATE TABLE IF NOT EXISTS bid_log (
  id SERIAL PRIMARY KEY,
  job_id INTEGER NOT NULL,
  target_id INTEGER,
  account TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  action TEXT NOT NULL,
  resource TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  old_micros BIGINT,
  new_micros BIGINT,
  result TEXT NOT NULL
);
-- What a pause job paused, so that an enable job turns back on exactly that and nothing else.
CREATE TABLE IF NOT EXISTS tool_paused (
  id SERIAL PRIMARY KEY,
  account TEXT NOT NULL,
  level TEXT NOT NULL,
  resource TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  ad_id TEXT,
  job_id INTEGER NOT NULL,
  paused_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enabled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tool_paused_open ON tool_paused (account, resource) WHERE enabled_at IS NULL;
CREATE INDEX IF NOT EXISTS ops_ts ON ops (ts);
CREATE INDEX IF NOT EXISTS articles_campaign ON articles (run_id, campaign);
`;

export interface ArticleRow {
  run_id: number;
  row_index: number;
  row_number: number; // the row in the uploaded file (2 = first row under the header)
  url: string;
  title: string;
  keywords: string[];
  theme: string | null;
  topic: string | null;
  tag_attempts: number;
  tag_batch: string | null;
  campaign: string;
  ad_group: string;
  wave: Wave;
  copy_status: 'pending' | 'done' | 'failed';
  copy_attempts: number;
  batch_id: string | null;
  headlines: string[] | null;
  descriptions: string[] | null;
  paths: string[] | null; // display path parts written with the copy (0 to 2); null for ads from before paths existed
  copy_error: string | null;
  ad_status: 'pending' | 'uploaded' | 'error' | 'skipped';
  ad_id: string | null;
  ad_group_id: string | null;
  approval: string | null;
  policy_topics: string | null;
  error: string | null;
  reserve_status: 'held' | 'added' | 'failed' | null; // the article's keywords beyond its main one
  reserve_error: string | null;
}

export interface CampaignRow {
  run_id: number;
  name: string;
  position: number;
  wave: Wave;
  status: 'pending' | 'uploaded' | 'failed';
  campaign_id: string | null;
  attempts: number;
  error: string | null;
  enabled_at: Date | null;
  serving_status: string | null;
  uploaded_at: Date | null; // when the campaign was created in Google Ads (null for campaigns from before speed control)
  requested: 'pause' | 'enable' | null; // asked for by a dashboard button; the worker carries it out
}

export interface DomainRow {
  id: number;
  name: string;
  defaults: RunSettings;
  last_number: number;
}

export interface RunRow {
  id: number;
  domain_id: number;
  name: string;
  settings: RunSettings;
  status: string;
  waiting: string | null; // null | 'themes' | 'approve'
  finished: boolean;
  created_at: Date;
}

export interface SkippedRow {
  row_number: number;
  url: string;
  title: string;
  keywords: string;
  reason: string;
}

export type BatchKind = 'copy' | 'tag' | 'themes';

type Queryable = { query: (text: string, values?: unknown[]) => Promise<pg.QueryResult<any>> };

export class AppDb {
  readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
  }

  // The dashboard and the worker both run this at start; the lock makes them take turns.
  async migrate(): Promise<void> {
    await this.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock(4207181)');
      await q.query(SCHEMA);
      // Once: an "Enable pilot" or "Enable rest" click that was still waiting when clicks began to be carried
      // out before uploads is dropped, so nothing is enabled without a fresh click. The button shows again.
      const asked = await q.query("SELECT 1 FROM app_settings WHERE key = 'queued_enables_dropped'");
      if (asked.rowCount === 0) {
        const dropped = await q.query("UPDATE run_state SET value = '' WHERE key IN ('enable_pilot', 'enable_rest') AND value = 'requested'");
        await q.query("INSERT INTO app_settings (key, value) VALUES ('queued_enables_dropped', $1)", [String(dropped.rowCount ?? 0)]);
      }
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // ---------- app settings ----------
  async getSetting(key: string): Promise<string | undefined> {
    const r = await this.pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return r.rows[0]?.value;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }

  // ---------- domains ----------
  async domains(): Promise<DomainRow[]> {
    return (await this.pool.query('SELECT * FROM domains ORDER BY name')).rows;
  }

  async domain(id: number): Promise<DomainRow | undefined> {
    return (await this.pool.query('SELECT * FROM domains WHERE id = $1', [id])).rows[0];
  }

  async createDomain(name: string, defaults: RunSettings): Promise<number> {
    const r = await this.pool.query('INSERT INTO domains (name, defaults) VALUES ($1, $2) RETURNING id', [name, JSON.stringify(defaults)]);
    return r.rows[0].id;
  }

  async updateDomain(id: number, name: string, defaults: RunSettings): Promise<void> {
    await this.pool.query('UPDATE domains SET name = $2, defaults = $3 WHERE id = $1', [id, name, JSON.stringify(defaults)]);
  }

  // ---------- runs ----------
  async runs(): Promise<(RunRow & { domain_name: string })[]> {
    return (await this.pool.query('SELECT r.*, d.name AS domain_name FROM runs r JOIN domains d ON d.id = r.domain_id ORDER BY r.id DESC')).rows;
  }

  // A short code for everything the worker's passes can change or act on (run state, batches, articles,
  // campaigns), so two readings can be compared: equal readings mean a pass changed nothing and nobody
  // asked for anything in between. Left out on purpose: the status text, the operation count and the
  // 'held' time, which are rewritten on every pass while a run only waits.
  async workFingerprint(): Promise<string> {
    const { rows } = await this.pool.query(`
      SELECT md5(concat_ws('|',
        (SELECT coalesce(string_agg(id || ':' || finished || ':' || coalesce(waiting, ''), ',' ORDER BY id), '') FROM runs),
        (SELECT coalesce(md5(string_agg(run_id || ':' || key || '=' || value, ',' ORDER BY run_id, key)), '') FROM run_state WHERE key <> 'held'),
        (SELECT coalesce(string_agg(x, ',' ORDER BY x), '') FROM (
          SELECT concat_ws(':', run_id, copy_status, ad_status, count(*), sum(copy_attempts), sum(tag_attempts), count(theme), count(topic), count(batch_id), count(tag_batch), count(approval), count(NULLIF(campaign, '')), count(*) FILTER (WHERE reserve_status = 'held'), count(*) FILTER (WHERE reserve_status = 'added'), count(*) FILTER (WHERE reserve_status = 'failed')) AS x
          FROM articles GROUP BY run_id, copy_status, ad_status) a),
        (SELECT coalesce(md5(string_agg(concat_ws(':', run_id, name, wave, status, attempts, coalesce(requested, ''), coalesce(campaign_id, ''), coalesce(enabled_at::text, '')), ',' ORDER BY run_id, name)), '') FROM campaigns),
        (SELECT coalesce(string_agg(id || ':' || status, ',' ORDER BY id), '') FROM batches),
        (SELECT coalesce(string_agg(key || '=' || value, ',' ORDER BY key), '') FROM app_settings WHERE key IN ('google_quota_until', 'google_lists_error')),
        (SELECT coalesce(string_agg(id || ':' || status, ',' ORDER BY id), '') FROM bid_jobs),
        (SELECT coalesce(string_agg(x, ',' ORDER BY x), '') FROM (SELECT concat_ws(':', job_id, state, count(*), sum(steps_done), count(*) FILTER (WHERE in_flight), count(pending_micros)) AS x FROM bid_targets GROUP BY job_id, state) t),
        (SELECT coalesce(string_agg(account || ':' || requested || ':' || coalesce(synced_at::text, ''), ',' ORDER BY account), '') FROM account_sync)
      )) AS code`);
    return rows[0].code;
  }

  // Model batches that have been sent and not collected yet.
  async openBatches(): Promise<number> {
    return (await this.pool.query("SELECT COUNT(*)::int AS n FROM batches WHERE status = 'open'")).rows[0].n;
  }

  // The 'held' times of runs the speed limit is holding back (when their next campaign is due).
  async heldUntil(): Promise<number[]> {
    const { rows } = await this.pool.query("SELECT s.value FROM run_state s JOIN runs r ON r.id = s.run_id WHERE s.key = 'held' AND s.value <> '' AND NOT r.finished");
    const times: number[] = [];
    for (const row of rows) {
      try {
        const until = Date.parse(JSON.parse(row.value).until);
        if (Number.isFinite(until)) times.push(until);
      } catch {
        // not a held time
      }
    }
    return times;
  }

  // Runs that still have campaigns to create in Google Ads, with how many: a campaign that is pending (whatever
  // it waits for: its turn, your approval, "Upload rest", a stopped run), or a run whose campaigns are not laid
  // out yet. Reserve keywords wait for this list to be empty. Failed campaigns do not count: they need your
  // "Retry failed". A run being deleted does not count either.
  async runsWithCampaignsLeft(): Promise<{ id: number; name: string; left: number | null }[]> {
    const { rows } = await this.pool.query(`
      SELECT r.id, r.name,
        CASE WHEN EXISTS (SELECT 1 FROM run_state s WHERE s.run_id = r.id AND s.key = 'grouped' AND s.value = '1')
             THEN (SELECT COUNT(*)::int FROM campaigns c WHERE c.run_id = r.id AND c.status = 'pending') END AS "left"
      FROM runs r
      WHERE NOT EXISTS (SELECT 1 FROM run_state d WHERE d.run_id = r.id AND d.key = 'delete_requested' AND d.value IN ('record', 'remove'))
        AND (EXISTS (SELECT 1 FROM campaigns c WHERE c.run_id = r.id AND c.status = 'pending')
          OR (NOT r.finished AND NOT EXISTS (SELECT 1 FROM run_state s WHERE s.run_id = r.id AND s.key = 'grouped' AND s.value = '1')))
      ORDER BY r.id`);
    return rows;
  }

  // Whose turn it is to have reserve keywords added automatically: the oldest run that has some to add and is
  // not stopped, set to "add now" or being deleted. Undefined when no run has any.
  async reserveTurn(): Promise<number | undefined> {
    const { rows } = await this.pool.query(`
      SELECT MIN(c.run_id)::int AS id FROM campaigns c
      WHERE c.status = 'uploaded' AND c.campaign_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM articles a WHERE a.run_id = c.run_id AND a.campaign = c.name AND a.reserve_status = 'held' AND a.ad_status = 'uploaded' AND a.ad_group_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM run_state s WHERE s.run_id = c.run_id AND ((s.key = 'stopped' AND s.value = '1') OR (s.key = 'reserve_now' AND s.value = '1') OR (s.key = 'delete_requested' AND s.value IN ('record', 'remove'))))`);
    return rows[0]?.id ?? undefined;
  }

  async activeRuns(): Promise<RunRow[]> {
    return (await this.pool.query('SELECT * FROM runs WHERE NOT finished ORDER BY id')).rows;
  }

  async run(id: number): Promise<RunRow | undefined> {
    return (await this.pool.query('SELECT * FROM runs WHERE id = $1', [id])).rows[0];
  }

  // Numbers for the runs list: one line per run.
  async runStats(): Promise<Map<number, { articles: number; copy_done: number; campaigns: number; uploaded: number; enabled: number }>> {
    const stats = new Map<number, { articles: number; copy_done: number; campaigns: number; uploaded: number; enabled: number }>();
    const a = await this.pool.query("SELECT run_id, COUNT(*)::int AS articles, COUNT(*) FILTER (WHERE copy_status = 'done')::int AS copy_done FROM articles GROUP BY run_id");
    for (const r of a.rows) stats.set(r.run_id, { articles: r.articles, copy_done: r.copy_done, campaigns: 0, uploaded: 0, enabled: 0 });
    const c = await this.pool.query("SELECT run_id, COUNT(*)::int AS campaigns, COUNT(*) FILTER (WHERE status = 'uploaded')::int AS uploaded, COUNT(*) FILTER (WHERE enabled_at IS NOT NULL)::int AS enabled FROM campaigns GROUP BY run_id");
    for (const r of c.rows) stats.set(r.run_id, { ...(stats.get(r.run_id) ?? { articles: 0, copy_done: 0 }), campaigns: r.campaigns, uploaded: r.uploaded, enabled: r.enabled });
    return stats;
  }

  // URLs of this list that are already in an earlier run (for the warning; they are still imported).
  async urlsInEarlierRuns(urls: string[]): Promise<{ url: string; run_id: number; run_name: string }[]> {
    if (urls.length === 0) return [];
    const r = await this.pool.query(
      'SELECT DISTINCT ON (a.url) a.url, a.run_id, r.name AS run_name FROM articles a JOIN runs r ON r.id = a.run_id WHERE a.url = ANY($1) ORDER BY a.url, a.run_id',
      [urls],
    );
    return r.rows;
  }

  // Creates a run with its articles and the rows that can't become an ad, in one transaction.
  async createRun(
    domainId: number,
    name: string,
    settings: RunSettings,
    articles: { rowNumber: number; url: string; title: string; keywords: string[] }[],
    skipped: SkippedRow[],
  ): Promise<number> {
    return this.tx(async (q) => {
      const runId: number = (await q.query('INSERT INTO runs (domain_id, name, settings) VALUES ($1, $2, $3) RETURNING id', [domainId, name, JSON.stringify(settings)])).rows[0].id;
      for (let i = 0; i < articles.length; i += 500) {
        const chunk = articles.slice(i, i + 500);
        await q.query(
          `INSERT INTO articles (run_id, row_index, row_number, url, title, keywords)
           SELECT $1, x.row_index, x.row_number, x.url, x.title, x.keywords::jsonb
           FROM unnest($2::int[], $3::int[], $4::text[], $5::text[], $6::text[]) AS x(row_index, row_number, url, title, keywords)`,
          [runId, chunk.map((_, n) => i + n), chunk.map((a) => a.rowNumber), chunk.map((a) => a.url), chunk.map((a) => a.title), chunk.map((a) => JSON.stringify(a.keywords))],
        );
      }
      // "Main keyword first": an article with more than one keyword has the others in reserve.
      if (settings.keywordOrder === 'main_first') await q.query("UPDATE articles SET reserve_status = 'held' WHERE run_id = $1 AND jsonb_array_length(keywords) > 1", [runId]);
      for (const s of skipped) {
        await q.query('INSERT INTO skipped_rows (run_id, row_number, url, title, keywords, reason) VALUES ($1, $2, $3, $4, $5, $6)', [runId, s.row_number, s.url, s.title, s.keywords, s.reason]);
      }
      return runId;
    });
  }

  // ---------- upload speed ----------
  // An account is known by its 10 digits, however it was typed (197-844-9758 or 1978449758).
  static accountKey(account: string): string {
    return account.replace(/\D/g, '');
  }

  async setRunSpeed(id: number, speed: number): Promise<void> {
    await this.pool.query("UPDATE runs SET settings = jsonb_set(settings, '{speed}', to_jsonb($2::numeric)) WHERE id = $1", [id, speed]);
  }

  // The account's limit in campaigns per hour; undefined = not set.
  async accountLimit(account: string): Promise<number | undefined> {
    const n = Number(await this.getSetting(`account_limit:${AppDb.accountKey(account)}`));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  async setAccountLimit(account: string, limit: number | undefined): Promise<void> {
    const key = `account_limit:${AppDb.accountKey(account)}`;
    if (limit === undefined) await this.pool.query('DELETE FROM app_settings WHERE key = $1', [key]);
    else await this.setSetting(key, String(limit));
  }

  // Campaigns created on an account by every run: seconds since the last one (undefined if none), and how many in the last minute.
  async accountPace(account: string): Promise<{ sinceLast: number | undefined; lastMinute: number }> {
    const r = await this.pool.query(
      `SELECT EXTRACT(EPOCH FROM (now() - MAX(c.uploaded_at)))::float AS since, COUNT(*) FILTER (WHERE c.uploaded_at > now() - interval '60 seconds')::int AS last_minute
       FROM campaigns c JOIN runs r ON r.id = c.run_id WHERE c.uploaded_at IS NOT NULL AND regexp_replace(r.settings->>'account', '\\D', '', 'g') = $1`,
      [AppDb.accountKey(account)],
    );
    return { sinceLast: r.rows[0].since ?? undefined, lastMinute: r.rows[0].last_minute };
  }

  // For the Speed page: every run with its numbers, and what was created lately.
  async speedRows(): Promise<{ id: number; name: string; settings: RunSettings; status: string; waiting: string | null; domain_name: string; articles: number; keywords: number; ad_groups: number; campaigns: number; pending: number; last_hour: number; last_day: number; stopped: boolean }[]> {
    const r = await this.pool.query(
      `SELECT r.id, r.name, r.settings, r.status, r.waiting, d.name AS domain_name,
              COALESCE(a.articles, 0)::int AS articles, COALESCE(a.keywords, 0)::int AS keywords, COALESCE(a.ad_groups, 0)::int AS ad_groups,
              COALESCE(c.campaigns, 0)::int AS campaigns, COALESCE(c.pending, 0)::int AS pending, COALESCE(c.last_hour, 0)::int AS last_hour, COALESCE(c.last_day, 0)::int AS last_day,
              EXISTS (SELECT 1 FROM run_state s WHERE s.run_id = r.id AND s.key = 'stopped' AND s.value = '1') AS stopped
       FROM runs r JOIN domains d ON d.id = r.domain_id
       LEFT JOIN (SELECT run_id, COUNT(*) AS articles, SUM(jsonb_array_length(keywords)) AS keywords, COUNT(DISTINCT (campaign, ad_group)) FILTER (WHERE campaign <> '') AS ad_groups FROM articles GROUP BY run_id) a ON a.run_id = r.id
       LEFT JOIN (SELECT run_id, COUNT(*) AS campaigns, COUNT(*) FILTER (WHERE status = 'pending') AS pending,
                         COUNT(*) FILTER (WHERE uploaded_at > now() - interval '1 hour') AS last_hour, COUNT(*) FILTER (WHERE uploaded_at > now() - interval '24 hours') AS last_day
                  FROM campaigns GROUP BY run_id) c ON c.run_id = r.id
       ORDER BY r.id DESC`,
    );
    return r.rows;
  }

  // Removes a run and everything recorded for it. Nothing in Google Ads is touched here.
  async deleteRun(id: number): Promise<void> {
    await this.tx(async (q) => {
      for (const table of ['articles', 'skipped_rows', 'campaigns', 'batches', 'run_state']) await q.query(`DELETE FROM ${table} WHERE run_id = $1`, [id]);
      await q.query('DELETE FROM runs WHERE id = $1', [id]);
    });
  }

  // ---------- API quota (shared by every run) ----------

  forRun(runId: number): RunDb {
    return new RunDb(this, runId);
  }
}

// Everything the engine reads and writes for one run.
export class RunDb {
  readonly app: AppDb;
  readonly runId: number;
  private readonly pool: pg.Pool;

  constructor(app: AppDb, runId: number) {
    this.app = app;
    this.runId = runId;
    this.pool = app.pool;
  }

  private async rows<T = any>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.pool.query(text, [this.runId, ...values])).rows;
  }

  private async changed(text: string, values: unknown[] = []): Promise<number> {
    return (await this.pool.query(text, [this.runId, ...values])).rowCount ?? 0;
  }

  // ---------- run ----------
  async run(): Promise<RunRow> {
    const run = await this.app.run(this.runId);
    if (!run) throw new Error(`run ${this.runId} not found`);
    return run;
  }

  async setStatus(status: string, waiting: string | null = null): Promise<void> {
    await this.pool.query('UPDATE runs SET status = $2, waiting = $3 WHERE id = $1', [this.runId, status, waiting]);
  }

  async setFinished(finished: boolean): Promise<void> {
    await this.pool.query('UPDATE runs SET finished = $2 WHERE id = $1', [this.runId, finished]);
  }

  // ---------- key/value ----------
  async get(key: string): Promise<string | undefined> {
    return (await this.rows<{ value: string }>('SELECT value FROM run_state WHERE run_id = $1 AND key = $2', [key]))[0]?.value;
  }

  async set(key: string, value: string): Promise<void> {
    await this.pool.query('INSERT INTO run_state (run_id, key, value) VALUES ($1, $2, $3) ON CONFLICT (run_id, key) DO UPDATE SET value = EXCLUDED.value', [this.runId, key, value]);
  }

  async state(): Promise<Record<string, string>> {
    const rows = await this.rows<{ key: string; value: string }>('SELECT key, value FROM run_state WHERE run_id = $1');
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  // ---------- articles ----------
  async allArticles(): Promise<ArticleRow[]> {
    return this.rows('SELECT * FROM articles WHERE run_id = $1 ORDER BY row_index');
  }

  async article(url: string): Promise<ArticleRow | undefined> {
    return (await this.rows('SELECT * FROM articles WHERE run_id = $1 AND url = $2', [url]))[0];
  }

  async articleByIndex(index: number): Promise<ArticleRow | undefined> {
    return (await this.rows('SELECT * FROM articles WHERE run_id = $1 AND row_index = $2', [index]))[0];
  }

  async articlesOf(campaign: string): Promise<ArticleRow[]> {
    return this.rows('SELECT * FROM articles WHERE run_id = $1 AND campaign = $2 ORDER BY row_index', [campaign]);
  }

  async skippedRows(): Promise<SkippedRow[]> {
    return this.rows('SELECT row_number, url, title, keywords, reason FROM skipped_rows WHERE run_id = $1 ORDER BY row_number');
  }

  // ---------- batches ----------
  async openBatches(kind: BatchKind): Promise<string[]> {
    return (await this.rows<{ id: string }>("SELECT id FROM batches WHERE run_id = $1 AND status = 'open' AND kind = $2 ORDER BY created_at, id", [kind])).map((r) => r.id);
  }

  async addBatch(id: string, kind: BatchKind, requestCount: number): Promise<void> {
    await this.pool.query('INSERT INTO batches (id, run_id, kind, request_count) VALUES ($1, $2, $3, $4)', [id, this.runId, kind, requestCount]);
  }

  async closeBatchRecord(id: string): Promise<void> {
    await this.pool.query("UPDATE batches SET status = 'closed' WHERE id = $1 AND run_id = $2", [id, this.runId]);
  }

  // ---------- ad copy ----------
  async articlesNeedingCopy(maxAttempts: number): Promise<ArticleRow[]> {
    return this.rows("SELECT * FROM articles WHERE run_id = $1 AND copy_status = 'pending' AND batch_id IS NULL AND copy_attempts < $2 ORDER BY row_index", [maxAttempts]);
  }

  // The batch is saved together with its articles, so a restart polls it instead of sending a new one.
  async addCopyBatch(id: string, urls: string[]): Promise<void> {
    await this.app.tx(async (q) => {
      await q.query("INSERT INTO batches (id, run_id, kind, request_count) VALUES ($1, $2, 'copy', $3)", [id, this.runId, urls.length]);
      await q.query('UPDATE articles SET batch_id = $2 WHERE run_id = $1 AND url = ANY($3)', [this.runId, id, urls]);
    });
  }

  async closeCopyBatch(id: string): Promise<void> {
    await this.closeBatchRecord(id);
    // Anything in the batch without a result goes back in the queue (counts as an attempt).
    await this.changed(
      `UPDATE articles SET batch_id = NULL, copy_attempts = copy_attempts + 1, copy_error = COALESCE(copy_error, 'no result in batch')
       WHERE run_id = $1 AND batch_id = $2 AND copy_status = 'pending'`,
      [id],
    );
    // An article left pending with no tries left: usable copy from an earlier try is kept, otherwise it has failed.
    await this.changed(
      `UPDATE articles SET copy_status = CASE WHEN headlines IS NOT NULL AND jsonb_array_length(headlines) >= $3 AND jsonb_array_length(COALESCE(descriptions, '[]'::jsonb)) >= $4
                                           THEN 'done' ELSE 'failed' END
       WHERE run_id = $1 AND copy_status = 'pending' AND batch_id IS NULL AND copy_attempts >= $2`,
      [COPY_MAX_ATTEMPTS, MIN_HEADLINES_REQUIRED, MIN_DESCRIPTIONS_REQUIRED],
    );
  }

  // Records one Claude answer. Keeps the best copy seen so far.
  // Done when the copy is complete (15 + 4), or after the last attempt if the best copy is still usable (3 + 2).
  async recordCopy(url: string, copy: AdCopy | undefined, error: string | null, maxAttempts: number): Promise<void> {
    const row = await this.article(url);
    if (!row || row.copy_status !== 'pending') return;
    const attempts = row.copy_attempts + 1;
    const previous: AdCopy | undefined = row.headlines ? { headlines: row.headlines, descriptions: row.descriptions ?? [], paths: row.paths ?? [] } : undefined;
    const size = (c: AdCopy) => c.headlines.length + c.descriptions.length;
    const best = copy && (!previous || size(copy) > size(previous)) ? copy : previous;
    let status: ArticleRow['copy_status'] = 'pending';
    if (best && isComplete(best)) status = 'done';
    else if (attempts >= maxAttempts) status = best && isUsable(best) ? 'done' : 'failed';
    // The path parts of the best copy; if that answer had none, the ones from the other answer.
    const paths = best?.paths?.length ? best.paths : (copy?.paths?.length ? copy.paths : previous?.paths) ?? [];
    await this.changed('UPDATE articles SET copy_attempts = $3, batch_id = NULL, copy_status = $4, headlines = $5, descriptions = $6, copy_error = $7, paths = $8 WHERE run_id = $1 AND url = $2', [
      url,
      attempts,
      status,
      best ? JSON.stringify(best.headlines) : null,
      best ? JSON.stringify(best.descriptions) : null,
      status === 'done' ? null : error,
      best ? JSON.stringify(paths) : null,
    ]);
  }

  async copyPending(): Promise<number> {
    return (await this.rows<{ n: number }>("SELECT COUNT(*)::int AS n FROM articles WHERE run_id = $1 AND copy_status = 'pending'"))[0].n;
  }

  // ---------- grouping ----------
  async articlesNeedingTag(maxAttempts: number): Promise<ArticleRow[]> {
    return this.rows('SELECT * FROM articles WHERE run_id = $1 AND theme IS NULL AND tag_batch IS NULL AND tag_attempts < $2 ORDER BY row_index', [maxAttempts]);
  }

  // The tag batch is saved together with its articles (the rsa bug of 15 Nov 2026 was a batch sent but not recorded).
  async addTagBatch(id: string, urls: string[]): Promise<void> {
    await this.app.tx(async (q) => {
      await q.query("INSERT INTO batches (id, run_id, kind, request_count) VALUES ($1, $2, 'tag', $3)", [id, this.runId, urls.length]);
      await q.query('UPDATE articles SET tag_batch = $2 WHERE run_id = $1 AND url = ANY($3)', [this.runId, id, urls]);
    });
  }

  async recordTag(url: string, theme: string | null, topic: string | null): Promise<void> {
    if (theme) await this.changed('UPDATE articles SET theme = $3, topic = $4, tag_batch = NULL WHERE run_id = $1 AND url = $2', [url, theme, topic]);
    else await this.changed('UPDATE articles SET tag_attempts = tag_attempts + 1, tag_batch = NULL WHERE run_id = $1 AND url = $2', [url]);
  }

  // Articles still in a closed tag batch without a result go back in the queue.
  async releaseTagBatch(id: string): Promise<void> {
    await this.changed('UPDATE articles SET tag_batch = NULL, tag_attempts = tag_attempts + 1 WHERE run_id = $1 AND tag_batch = $2 AND theme IS NULL', [id]);
  }

  // Articles Haiku couldn't tag after every try go to the last theme ("Other"), grouped by their first keyword.
  async tagLeftovers(theme: string): Promise<number> {
    return this.changed("UPDATE articles SET theme = $2, topic = lower(keywords->>0) WHERE run_id = $1 AND theme IS NULL", [theme]);
  }

  async saveGrouping(assignments: { url: string; campaign: string; adGroup: string; wave: Wave }[], campaigns: { name: string; wave: Wave }[]): Promise<void> {
    await this.app.tx(async (q) => {
      for (let i = 0; i < assignments.length; i += 500) {
        const chunk = assignments.slice(i, i + 500);
        await q.query(
          `UPDATE articles a SET campaign = x.campaign, ad_group = x.ad_group, wave = x.wave
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS x(url, campaign, ad_group, wave)
           WHERE a.run_id = $1 AND a.url = x.url`,
          [this.runId, chunk.map((a) => a.url), chunk.map((a) => a.campaign), chunk.map((a) => a.adGroup), chunk.map((a) => a.wave)],
        );
      }
      await q.query(
        `INSERT INTO campaigns (run_id, name, position, wave)
         SELECT $1, x.name, x.position, x.wave FROM unnest($2::text[], $3::int[], $4::text[]) AS x(name, position, wave)`,
        [this.runId, campaigns.map((c) => c.name), campaigns.map((_, i) => i), campaigns.map((c) => c.wave)],
      );
    });
  }

  // "Continue" numbering: reserves `count` numbers after the domain's last one. Returns the first number.
  async reserveNumbers(count: number): Promise<number> {
    const r = await this.pool.query('UPDATE domains d SET last_number = d.last_number + $2 FROM runs r WHERE r.id = $1 AND d.id = r.domain_id RETURNING d.last_number', [this.runId, count]);
    return r.rows[0].last_number - count + 1;
  }

  // ---------- campaigns ----------
  async campaigns(wave?: Wave): Promise<CampaignRow[]> {
    if (wave) return this.rows('SELECT * FROM campaigns WHERE run_id = $1 AND wave = $2 ORDER BY position', [wave]);
    return this.rows('SELECT * FROM campaigns WHERE run_id = $1 ORDER BY position');
  }

  async campaign(name: string): Promise<CampaignRow | undefined> {
    return (await this.rows('SELECT * FROM campaigns WHERE run_id = $1 AND name = $2', [name]))[0];
  }

  // Campaigns ready to be created: still pending, tries left, and every article has its copy answer.
  async campaignsToUpload(wave: Wave, maxAttempts: number): Promise<CampaignRow[]> {
    return this.rows(
      `SELECT c.* FROM campaigns c WHERE c.run_id = $1 AND c.wave = $2 AND c.status = 'pending' AND c.attempts < $3
       AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.run_id = c.run_id AND a.campaign = c.name AND a.copy_status = 'pending')
       ORDER BY c.position`,
      [wave, maxAttempts],
    );
  }

  // Uploaded campaigns that have articles with copy now but no ad yet (their copy came after the upload).
  async campaignsToTopUp(wave: Wave): Promise<CampaignRow[]> {
    return this.rows(
      `SELECT c.* FROM campaigns c WHERE c.run_id = $1 AND c.wave = $2 AND c.status = 'uploaded' AND c.campaign_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM articles a WHERE a.run_id = c.run_id AND a.campaign = c.name AND a.ad_status = 'skipped' AND a.copy_status = 'done')
       ORDER BY c.position`,
      [wave],
    );
  }

  // ---------- reserve keywords ----------
  // Uploaded campaigns that still have articles whose reserve keywords are to be added (their ads are in Google Ads).
  async campaignsWithReserve(): Promise<CampaignRow[]> {
    return this.rows(
      `SELECT c.* FROM campaigns c WHERE c.run_id = $1 AND c.status = 'uploaded' AND c.campaign_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM articles a WHERE a.run_id = c.run_id AND a.campaign = c.name AND a.reserve_status = 'held' AND a.ad_status = 'uploaded' AND a.ad_group_id IS NOT NULL)
       ORDER BY c.position`,
    );
  }

  // Articles and keywords in reserve, by state. A keyword count is every keyword of the article but its main one.
  async reserveCounts(): Promise<{ held: number; added: number; failed: number; keywordsHeld: number; keywordsAdded: number; waitingForAd: number }> {
    const row = (
      await this.rows<Record<string, number>>(
        `SELECT COUNT(*) FILTER (WHERE reserve_status = 'held')::int AS held,
                COUNT(*) FILTER (WHERE reserve_status = 'added')::int AS added,
                COUNT(*) FILTER (WHERE reserve_status = 'failed')::int AS failed,
                COALESCE(SUM(jsonb_array_length(keywords) - 1) FILTER (WHERE reserve_status IN ('held', 'failed')), 0)::int AS "keywordsHeld",
                COALESCE(SUM(jsonb_array_length(keywords) - 1) FILTER (WHERE reserve_status = 'added'), 0)::int AS "keywordsAdded",
                COUNT(*) FILTER (WHERE reserve_status = 'held' AND ad_status <> 'uploaded')::int AS "waitingForAd"
         FROM articles WHERE run_id = $1`,
      )
    )[0];
    return { held: row.held, added: row.added, failed: row.failed, keywordsHeld: row.keywordsHeld, keywordsAdded: row.keywordsAdded, waitingForAd: row.waitingForAd };
  }

  async markReserve(urls: string[], status: 'added' | 'failed', error: string | null = null): Promise<void> {
    if (urls.length === 0) return;
    await this.app.pool.query('UPDATE articles SET reserve_status = $3, reserve_error = $4 WHERE run_id = $1 AND url = ANY($2::text[])', [this.runId, urls, status, error]);
  }

  // "Add reserve keywords now" also gives failed ones another try.
  async retryReserve(): Promise<number> {
    return (await this.app.pool.query("UPDATE articles SET reserve_status = 'held', reserve_error = NULL WHERE run_id = $1 AND reserve_status = 'failed'", [this.runId])).rowCount ?? 0;
  }

  // `note` on an uploaded ad records what Google left out of it (rejected keywords); it goes in the report.
  async markCampaignUploaded(
    name: string,
    campaignId: string,
    ads: { url: string; adGroupId: string; adId: string; note?: string | null }[],
    leftOut: { url: string; status: 'error' | 'skipped'; error: string }[],
  ): Promise<void> {
    await this.app.tx(async (q) => {
      await q.query("UPDATE campaigns SET status = 'uploaded', campaign_id = $3, error = NULL, uploaded_at = COALESCE(uploaded_at, now()) WHERE run_id = $1 AND name = $2", [this.runId, name, campaignId]);
      for (const ad of ads) {
        await q.query("UPDATE articles SET ad_status = 'uploaded', ad_group_id = $3, ad_id = $4, error = $5 WHERE run_id = $1 AND url = $2", [this.runId, ad.url, ad.adGroupId, ad.adId, ad.note ?? null]);
      }
      for (const item of leftOut) await q.query('UPDATE articles SET ad_status = $3, error = $4 WHERE run_id = $1 AND url = $2', [this.runId, item.url, item.status, item.error]);
    });
  }

  // Nothing of the campaign could be sent (no ad copy, or everything rejected): it is not created, and each article is reported.
  async markCampaignUploadedNothing(name: string, leftOut: { url: string; status: 'error' | 'skipped'; error: string }[]): Promise<void> {
    await this.app.tx(async (q) => {
      await q.query("UPDATE campaigns SET status = 'failed', error = 'no article could be uploaded' WHERE run_id = $1 AND name = $2", [this.runId, name]);
      for (const item of leftOut) await q.query('UPDATE articles SET ad_status = $3, error = $4 WHERE run_id = $1 AND url = $2', [this.runId, item.url, item.status, item.error]);
    });
  }

  async markAdsAdded(ads: { url: string; adGroupId: string; adId: string }[], leftOut: { url: string; error: string }[]): Promise<void> {
    await this.app.tx(async (q) => {
      for (const ad of ads) await q.query("UPDATE articles SET ad_status = 'uploaded', ad_group_id = $3, ad_id = $4, error = NULL WHERE run_id = $1 AND url = $2", [this.runId, ad.url, ad.adGroupId, ad.adId]);
      for (const item of leftOut) await q.query("UPDATE articles SET ad_status = 'error', error = $3 WHERE run_id = $1 AND url = $2", [this.runId, item.url, item.error]);
    });
  }

  // A failed campaign's articles are reported with the campaign's error.
  async markCampaignAttemptFailed(name: string, error: string, maxAttempts: number): Promise<void> {
    const row = await this.campaign(name);
    if (!row) return;
    const attempts = row.attempts + 1;
    const failed = attempts >= maxAttempts;
    await this.changed('UPDATE campaigns SET attempts = $3, error = $4, status = $5 WHERE run_id = $1 AND name = $2', [name, attempts, error, failed ? 'failed' : 'pending']);
    if (failed) await this.changed("UPDATE articles SET ad_status = 'error', error = COALESCE(error, $3) WHERE run_id = $1 AND campaign = $2 AND ad_status = 'pending'", [name, `campaign not created: ${error}`]);
  }

  // Records an error on a campaign without using one of its tries (temporary errors).
  async noteCampaignError(name: string, error: string): Promise<void> {
    await this.changed('UPDATE campaigns SET error = $3 WHERE run_id = $1 AND name = $2', [name, error]);
  }

  async markEnabled(name: string): Promise<void> {
    await this.changed('UPDATE campaigns SET enabled_at = now(), requested = NULL WHERE run_id = $1 AND name = $2', [name]);
  }

  async markPaused(name: string): Promise<void> {
    await this.changed('UPDATE campaigns SET enabled_at = NULL, requested = NULL WHERE run_id = $1 AND name = $2', [name]);
  }

  // Campaigns this run created: seconds since the last one (undefined if none), and how many in the last minute.
  async pace(): Promise<{ sinceLast: number | undefined; lastMinute: number }> {
    const [row] = await this.rows<{ since: number | null; last_minute: number }>(
      "SELECT EXTRACT(EPOCH FROM (now() - MAX(uploaded_at)))::float AS since, COUNT(*) FILTER (WHERE uploaded_at > now() - interval '60 seconds')::int AS last_minute FROM campaigns WHERE run_id = $1 AND uploaded_at IS NOT NULL",
    );
    return { sinceLast: row.since ?? undefined, lastMinute: row.last_minute };
  }

  // ---------- pause / enable asked for by the dashboard ----------
  // Pause is for enabled campaigns, enable for uploaded ones that are paused. `names` undefined = every campaign
  // of the run that the request fits. Returns how many campaigns were marked.
  async requestCampaigns(request: 'pause' | 'enable', names?: string[]): Promise<number> {
    const fits = request === 'pause' ? 'enabled_at IS NOT NULL' : 'enabled_at IS NULL';
    if (names) return this.changed(`UPDATE campaigns SET requested = $2 WHERE run_id = $1 AND status = 'uploaded' AND campaign_id IS NOT NULL AND ${fits} AND name = ANY($3)`, [request, names]);
    return this.changed(`UPDATE campaigns SET requested = $2 WHERE run_id = $1 AND status = 'uploaded' AND campaign_id IS NOT NULL AND ${fits}`, [request]);
  }

  async campaignsRequested(): Promise<CampaignRow[]> {
    return this.rows("SELECT * FROM campaigns WHERE run_id = $1 AND requested IS NOT NULL AND status = 'uploaded' AND campaign_id IS NOT NULL ORDER BY position");
  }

  // The request could not be carried out: it is dropped and the reason is shown on the campaign.
  async failCampaignRequest(name: string, error: string): Promise<void> {
    await this.changed('UPDATE campaigns SET requested = NULL, error = $3 WHERE run_id = $1 AND name = $2', [name, error]);
  }

  // ---------- retry ----------
  // What "Retry failed" would try again.
  async retryable(): Promise<{ campaigns: number; ads: number; copy: number }> {
    const [c] = await this.rows<{ n: number }>("SELECT COUNT(*)::int AS n FROM campaigns WHERE run_id = $1 AND status = 'failed'");
    const [a] = await this.rows<{ ads: number; copy: number }>(
      `SELECT COUNT(*) FILTER (WHERE a.copy_status = 'done' AND a.ad_status = 'error' AND c.status = 'uploaded')::int AS ads,
              COUNT(*) FILTER (WHERE a.copy_status = 'failed')::int AS copy
       FROM articles a LEFT JOIN campaigns c ON c.run_id = a.run_id AND c.name = a.campaign WHERE a.run_id = $1`,
    );
    return { campaigns: c.n, ads: a.ads, copy: a.copy };
  }

  // Gives everything that failed a fresh set of tries:
  // - campaigns that were not created are queued again, with their articles;
  // - articles with no ad copy get the copy written again;
  // - ads Google refused in a campaign that exists are sent again into that campaign (the top-up path).
  async retryFailed(): Promise<{ campaigns: number; ads: number; copy: number }> {
    return this.app.tx(async (q) => {
      const count = async (text: string) => (await q.query(text, [this.runId])).rowCount ?? 0;
      const copy = await count("UPDATE articles SET copy_status = 'pending', copy_attempts = 0, batch_id = NULL, copy_error = NULL WHERE run_id = $1 AND copy_status = 'failed'");
      await count(
        `UPDATE articles a SET ad_status = 'pending', error = NULL FROM campaigns c
         WHERE a.run_id = $1 AND c.run_id = a.run_id AND c.name = a.campaign AND c.status = 'failed' AND a.ad_status IN ('error', 'skipped')`,
      );
      const campaigns = await count("UPDATE campaigns SET status = 'pending', attempts = 0, error = NULL WHERE run_id = $1 AND status = 'failed'");
      const ads = await count(
        `UPDATE articles a SET ad_status = 'skipped', error = NULL FROM campaigns c
         WHERE a.run_id = $1 AND c.run_id = a.run_id AND c.name = a.campaign AND c.status = 'uploaded' AND a.ad_status = 'error' AND a.copy_status = 'done'`,
      );
      return { campaigns, ads, copy };
    });
  }

  async setCampaignServing(campaignId: string, status: string): Promise<void> {
    await this.changed('UPDATE campaigns SET serving_status = $3 WHERE run_id = $1 AND campaign_id = $2', [campaignId, status]);
  }

  async setAdApproval(adId: string, approval: string, topics: string): Promise<void> {
    await this.changed('UPDATE articles SET approval = $3, policy_topics = $4 WHERE run_id = $1 AND ad_id = $2', [adId, approval, topics]);
  }

  // Campaigns whose name, or one of whose articles (title, URL or keyword), contains the text.
  async campaignsMatching(text: string): Promise<CampaignRow[]> {
    const like = `%${text.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    return this.rows(
      `SELECT c.* FROM campaigns c WHERE c.run_id = $1 AND (c.name ILIKE $2 OR EXISTS (
         SELECT 1 FROM articles a WHERE a.run_id = c.run_id AND a.campaign = c.name AND (a.title ILIKE $2 OR a.url ILIKE $2 OR a.keywords::text ILIKE $2)))
       ORDER BY c.position`,
      [like],
    );
  }

  // Ad groups and articles per campaign, for the structure pages.
  async allCampaignSizes(): Promise<{ campaign: string; ad_groups: number; ads: number }[]> {
    return this.rows("SELECT campaign, COUNT(DISTINCT ad_group)::int AS ad_groups, COUNT(*)::int AS ads FROM articles WHERE run_id = $1 AND campaign <> '' GROUP BY campaign");
  }

  // ---------- counts for the dashboard ----------
  async adsPerCampaign(): Promise<Map<string, number>> {
    const rows = await this.rows<{ campaign: string; n: number }>("SELECT campaign, COUNT(*)::int AS n FROM articles WHERE run_id = $1 AND ad_status = 'uploaded' GROUP BY campaign");
    return new Map(rows.map((r) => [r.campaign, r.n]));
  }

  async counts(): Promise<Record<string, number>> {
    const [a] = await this.rows<Record<string, number>>(
      `SELECT COUNT(*)::int AS articles,
              COUNT(*) FILTER (WHERE theme IS NOT NULL)::int AS tagged,
              COUNT(*) FILTER (WHERE copy_status = 'done')::int AS copy_done,
              COUNT(*) FILTER (WHERE copy_status = 'failed')::int AS copy_failed,
              COUNT(*) FILTER (WHERE ad_status = 'uploaded')::int AS ads_uploaded,
              COUNT(*) FILTER (WHERE ad_status = 'error')::int AS ads_rejected,
              COUNT(*) FILTER (WHERE ad_status = 'skipped')::int AS ads_no_copy,
              COUNT(*) FILTER (WHERE approval LIKE 'APPROVED%')::int AS approved,
              COUNT(*) FILTER (WHERE approval LIKE 'DISAPPROVED%')::int AS disapproved
       FROM articles WHERE run_id = $1`,
    );
    const [c] = await this.rows<Record<string, number>>(
      `SELECT COUNT(*)::int AS campaigns,
              COUNT(*) FILTER (WHERE status = 'uploaded')::int AS campaigns_uploaded,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS campaigns_failed,
              COUNT(*) FILTER (WHERE enabled_at IS NOT NULL)::int AS campaigns_enabled,
              COUNT(*) FILTER (WHERE wave = 'pilot')::int AS pilot_campaigns
       FROM campaigns WHERE run_id = $1`,
    );
    const [s] = await this.rows<Record<string, number>>('SELECT COUNT(*)::int AS skipped FROM skipped_rows WHERE run_id = $1');
    return { ...a, ...c, ...s };
  }
}
