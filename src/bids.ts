import { enums } from 'google-ads-api';
import { AdsError, cleanCustomerId, isQuotaError, isRetryableError, type AdsPort, type Operation } from './ads.ts';
import { parseCsv } from './csv.ts';
import { AppDb } from './db.ts';
import { log } from './log.ts';
import { googleQuotaExhausted, QuotaReached } from './upload.ts';

// Bid changes, pausing and enabling by URL.
//
// A file of URLs comes from the revenue team. Google Ads does not hold a bid per URL: a URL is shown by an ad,
// and the bid sits on the ad's campaign (Maximize Clicks: the maximum CPC bid limit) or on its ad group
// (Manual CPC: the default bid). So every job goes through the same steps:
//   1. the worker reads the account once (which ad shows which URL, and where its bid lives) into url_map;
//   2. the file's URLs are matched against that map and turned into "targets" (a campaign's limit, an ad
//      group's bid, an ad's or a campaign's status), with everything that needs your decision flagged;
//   3. nothing is sent to Google Ads until you press Apply on the job's page;
//   4. the worker then makes the changes, at once or in steps, and logs each one.

export type JobKind = 'bids' | 'pause' | 'enable';
export type TargetKind = 'campaign_bid' | 'ad_group_bid' | 'ad_pause' | 'campaign_pause' | 'ad_enable' | 'campaign_enable';
export type Issue = 'shared' | 'conflict' | 'mismatch' | 'multi' | 'keyword_bids';
export type TargetState = 'preview' | 'waiting' | 'done' | 'stopped' | 'failed' | 'skipped' | 'replaced';

export interface BidSettings {
  increase: 'once' | 'steps'; // a bid going up: straight to the new bid, or in steps
  decrease: 'once' | 'steps'; // a bid going down
  stepPercent: number; // the most one step changes the bid, as a percentage of the bid at that moment
  gapDays: number; // days between two steps
}
export const DEFAULT_BID_SETTINGS: BidSettings = { increase: 'once', decrease: 'once', stepPercent: 20, gapDays: 2 };
export const MAX_STEP_PERCENT = 100;
export const MAX_GAP_DAYS = 30;

export interface JobRow {
  id: number;
  account: string;
  kind: JobKind;
  name: string;
  status: 'new' | 'review' | 'active' | 'done' | 'stopped' | 'error';
  settings: BidSettings;
  note: string;
  created_at: Date;
  previewed_at: Date | null;
  applied_at: Date | null;
}
export interface FileRow {
  rowNumber: number;
  url: string;
  key: string;
  current: number | null; // micros
  next: number | null; // micros
  problem: string; // why this row can't be used ('' when it can)
}
export interface TargetRow {
  id: number;
  job_id: number;
  kind: TargetKind;
  resource: string;
  campaign_id: string;
  campaign_name: string;
  ad_group_id: string | null;
  ad_group_name: string | null;
  ad_id: string | null;
  channel: string;
  urls: string[];
  other_urls: number;
  live_micros: number | null;
  file_current_micros: number | null;
  target_micros: number | null;
  choices: number[];
  issues: Issue[];
  decision: '' | 'apply' | 'skip';
  state: TargetState;
  reason: string;
  expected_micros: number | null;
  last_set_micros: number | null;
  pending_micros: number | null;
  in_flight: boolean;
  steps_done: number;
  next_at: Date | null;
}

// ---------- small helpers ----------
// How a URL is compared: the host without "www." and in lower case, plus the path without a trailing slash.
// "http" or "https", anything after "?" or "#", and a final "/" make no difference. The path's letter case does.
export function urlKey(url: string): string {
  const text = url.trim();
  if (!text) return '';
  if (!text.includes('://') && /^[a-z][a-z0-9+.-]*:[^/\d]/i.test(text)) return ''; // mailto:, tel:, javascript: and the like
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return '';
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

// "4", "4.5", "₹4.50", "INR 4.5", "1,200.50" -> micros, to 2 decimals. Not a positive amount: undefined.
export function parseBid(text: string): number | undefined {
  const cleaned = text.replace(/₹|inr|rs\.?/gi, '').replace(/[\s,]/g, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return undefined;
  const micros = Math.round(Number(cleaned) * 100) * 10_000;
  return micros > 0 ? micros : undefined;
}
export const money = (micros: number | null | undefined) => (micros === null || micros === undefined ? '' : (Number(micros) / 1_000_000).toFixed(2));

const enumName = (map: Record<string, unknown>, value: unknown): string => (typeof value === 'number' ? String(map[value] ?? value) : String(value ?? ''));
const micros = (value: unknown): number | null => {
  const n = Number(value);
  return value === null || value === undefined || !Number.isFinite(n) || n <= 0 ? null : n;
};
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const chunks = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

// The next bid on the way from `from` to `to`: at most `percent` of the bid away, never past the target,
// always at least 0.01 closer.
export function nextStep(from: number, to: number, percent: number): number {
  if (from === to) return to;
  const up = to > from;
  let next = Math.round((from * (1 + (up ? percent : -percent) / 100)) / 10_000) * 10_000;
  if (next === from) next = from + (up ? 10_000 : -10_000);
  return up ? Math.min(next, to) : Math.max(next, to);
}

// Every bid a target passes through, for the preview ("2.40 → 2.88 → …").
export function stepsFor(from: number, to: number, settings: BidSettings): number[] {
  const mode = to > from ? settings.increase : settings.decrease;
  if (mode === 'once' || from === to) return from === to ? [] : [to];
  const steps: number[] = [];
  for (let at = from; at !== to && steps.length < 500; ) steps.push((at = nextStep(at, to, settings.stepPercent)));
  return steps;
}

export function parseBidSettings(form: Record<string, string | undefined>): { settings: BidSettings; problems: string[] } {
  const problems: string[] = [];
  const mode = (value: string | undefined, what: string): 'once' | 'steps' => {
    if (value === 'once' || value === 'steps') return value;
    problems.push(`${what}: choose "at once" or "in steps".`);
    return 'once';
  };
  const increase = mode(form.increase, 'Bids going up');
  const decrease = mode(form.decrease, 'Bids going down');
  const percentText = (form.stepPercent ?? '').trim();
  const stepPercent = Number(percentText);
  if (!/^\d+(\.\d+)?$/.test(percentText) || stepPercent < 1 || stepPercent > MAX_STEP_PERCENT) problems.push(`Largest step: "${percentText}" is not a percentage from 1 to ${MAX_STEP_PERCENT}.`);
  const gapText = (form.gapDays ?? '').trim();
  const gapDays = Number(gapText);
  if (!/^\d+$/.test(gapText) || gapDays < 1 || gapDays > MAX_GAP_DAYS) problems.push(`Days between steps: "${gapText}" is not a whole number from 1 to ${MAX_GAP_DAYS}.`);
  return { settings: { increase, decrease, stepPercent, gapDays }, problems };
}

// ---------- the file ----------
// Bid file: columns "Final URL", "Current bid", "New bid". Pause and enable lists: column "Final URL".
// Other columns are ignored. No row is dropped silently: a row that can't be used keeps its reason.
export function readBidFile(text: string, kind: JobKind): { problems: string[]; rows: FileRow[] } {
  const table = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  const problems: string[] = [];
  if (table.length === 0) return { problems: ['the file is empty'], rows: [] };
  const header = table[0].map((h) => h.trim().toLowerCase().replace(/[_\s]+/g, ' '));
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const urlCol = col('final url', 'url');
  const currentCol = col('current bid', 'current');
  const newCol = col('new bid', 'new');
  if (urlCol < 0) problems.push('no "Final URL" column in the first row');
  if (kind === 'bids') {
    if (currentCol < 0) problems.push('no "Current bid" column in the first row');
    if (newCol < 0) problems.push('no "New bid" column in the first row');
  }
  if (problems.length > 0) return { problems, rows: [] };
  const rows: FileRow[] = [];
  const seen = new Map<string, number>();
  table.slice(1).forEach((cells, i) => {
    const rowNumber = i + 2; // as a spreadsheet shows it
    const url = (cells[urlCol] ?? '').trim();
    const key = urlKey(url);
    const row: FileRow = { rowNumber, url, key, current: null, next: null, problem: '' };
    rows.push(row);
    if (!url) return void (row.problem = 'missing URL');
    if (!key) return void (row.problem = 'the URL is not a web address');
    if (kind === 'bids') {
      const currentText = (cells[currentCol] ?? '').trim();
      const newText = (cells[newCol] ?? '').trim();
      if (currentText !== '') {
        const current = parseBid(currentText);
        if (current === undefined) return void (row.problem = `current bid "${currentText}" is not an amount`);
        row.current = current;
      }
      const next = parseBid(newText);
      if (next === undefined) return void (row.problem = newText === '' ? 'missing new bid' : `new bid "${newText}" is not an amount above 0`);
      row.next = next;
    }
    const first = seen.get(key);
    if (first !== undefined) return void (row.problem = `same URL as row ${first}`);
    seen.set(key, rowNumber);
  });
  if (rows.length === 0) problems.push('the file has no rows under its first line');
  else if (rows.every((r) => r.problem)) problems.push('no row of the file can be used');
  return { problems, rows };
}

// ---------- database ----------
const targetOf = (r: Record<string, any>): TargetRow => ({
  ...(r as TargetRow),
  live_micros: num(r.live_micros),
  file_current_micros: num(r.file_current_micros),
  target_micros: num(r.target_micros),
  expected_micros: num(r.expected_micros),
  last_set_micros: num(r.last_set_micros),
  pending_micros: num(r.pending_micros),
  choices: (r.choices as unknown[]).map(Number),
});

export class BidDb {
  readonly app: AppDb;
  constructor(app: AppDb) {
    this.app = app;
  }
  private get pool() {
    return this.app.pool;
  }

  async createJob(account: string, kind: JobKind, name: string, settings: BidSettings, rows: FileRow[]): Promise<number> {
    return this.app.tx(async (q) => {
      const key = AppDb.accountKey(account);
      const id = (await q.query('INSERT INTO bid_jobs (account, kind, name, settings) VALUES ($1, $2, $3, $4) RETURNING id', [key, kind, name, JSON.stringify(settings)])).rows[0].id as number;
      for (const part of chunks(rows, 2000)) {
        await q.query(
          `INSERT INTO bid_job_rows (job_id, row_number, url, url_key, current_micros, new_micros, problem)
           SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::text[])`,
          [id, part.map((r) => r.rowNumber), part.map((r) => r.url), part.map((r) => r.key), part.map((r) => r.current), part.map((r) => r.next), part.map((r) => r.problem)],
        );
      }
      await q.query('INSERT INTO account_sync (account) VALUES ($1) ON CONFLICT (account) DO NOTHING', [key]);
      return id;
    });
  }
  async job(id: number): Promise<JobRow | undefined> {
    return (await this.pool.query('SELECT * FROM bid_jobs WHERE id = $1', [id])).rows[0];
  }
  async jobs(): Promise<(JobRow & { targets: number; waiting: number; flagged: number })[]> {
    return (
      await this.pool.query(`
        SELECT j.*, (SELECT COUNT(*)::int FROM bid_targets t WHERE t.job_id = j.id) AS targets,
               (SELECT COUNT(*)::int FROM bid_targets t WHERE t.job_id = j.id AND t.state = 'waiting') AS waiting,
               (SELECT COUNT(*)::int FROM bid_targets t WHERE t.job_id = j.id AND t.state IN ('stopped', 'failed')) AS flagged
        FROM bid_jobs j ORDER BY j.id DESC`)
    ).rows;
  }
  async jobsWithStatus(status: JobRow['status']): Promise<JobRow[]> {
    return (await this.pool.query('SELECT * FROM bid_jobs WHERE status = $1 ORDER BY id', [status])).rows;
  }
  async setJob(id: number, status: JobRow['status'], note = ''): Promise<void> {
    await this.pool.query(
      "UPDATE bid_jobs SET status = $2, note = $3, previewed_at = CASE WHEN $2 = 'review' THEN now() ELSE previewed_at END, applied_at = CASE WHEN $2 = 'active' AND applied_at IS NULL THEN now() ELSE applied_at END WHERE id = $1",
      [id, status, note],
    );
  }
  async deleteJob(id: number): Promise<void> {
    await this.pool.query('DELETE FROM bid_jobs WHERE id = $1', [id]);
  }
  async rows(jobId: number): Promise<{ row_number: number; url: string; url_key: string; current_micros: number | null; new_micros: number | null; problem: string; outcome: string }[]> {
    const { rows } = await this.pool.query('SELECT * FROM bid_job_rows WHERE job_id = $1 ORDER BY row_number', [jobId]);
    return rows.map((r) => ({ ...r, current_micros: num(r.current_micros), new_micros: num(r.new_micros) }));
  }
  async targets(jobId: number): Promise<TargetRow[]> {
    return (await this.pool.query('SELECT * FROM bid_targets WHERE job_id = $1 ORDER BY id', [jobId])).rows.map(targetOf);
  }
  async logRows(jobId: number): Promise<Record<string, any>[]> {
    return (await this.pool.query('SELECT * FROM bid_log WHERE job_id = $1 ORDER BY id', [jobId])).rows;
  }
  async addLog(job: JobRow, target: TargetRow | undefined, action: string, result: string, oldMicros: number | null = null, newMicros: number | null = null): Promise<void> {
    const label = target ? [target.campaign_name, target.ad_group_name, target.ad_id ? `ad ${target.ad_id}` : ''].filter(Boolean).join(' › ') : '';
    await this.pool.query('INSERT INTO bid_log (job_id, target_id, account, action, resource, label, old_micros, new_micros, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      job.id, target?.id ?? null, job.account, action, target?.resource ?? '', label, oldMicros, newMicros, result.slice(0, 500),
    ]);
  }

  // ---------- accounts ----------
  async accounts(): Promise<{ account: string; requested: boolean; synced_at: Date | null; ads: number; note: string; error: string }[]> {
    return (await this.pool.query('SELECT * FROM account_sync ORDER BY account')).rows;
  }
  async requestSync(account: string): Promise<void> {
    await this.pool.query('INSERT INTO account_sync (account, requested) VALUES ($1, true) ON CONFLICT (account) DO UPDATE SET requested = true', [AppDb.accountKey(account)]);
  }
}

// ---------- 1. reading the account ----------
const MAP_QUERY = `SELECT ad_group_ad.ad.id, ad_group_ad.ad.final_urls, ad_group_ad.status, ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.bidding_strategy, campaign.target_spend.cpc_bid_ceiling_micros FROM ad_group_ad WHERE ad_group_ad.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED'`;
const KEYWORD_BIDS_QUERY = `SELECT ad_group.id FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED' AND campaign.bidding_strategy_type = 'MANUAL_CPC' AND ad_group_criterion.cpc_bid_micros > 0`;

// Reads every ad of the account with its URL, ad group and campaign: one query (one operation of Google's
// daily limit, however many ads come back), plus one more for keywords that carry a bid of their own.
// The stored map of the account is replaced whole.
export async function syncAccount(app: AppDb, ads: AdsPort, account: string): Promise<{ ads: number; note: string }> {
  const key = AppDb.accountKey(account);
  const rows = await ads.query(MAP_QUERY);
  let keywordGroups = new Set<string>();
  let note = '';
  try {
    keywordGroups = new Set((await ads.query(KEYWORD_BIDS_QUERY)).map((r) => String(r.ad_group?.id)));
    if (keywordGroups.size > 0) note = `${keywordGroups.size} Manual CPC ad group(s) have keywords with a bid of their own`;
  } catch (error) {
    if (error instanceof AdsError && isQuotaError(error)) throw error;
    note = `keyword bids could not be checked: ${(error as Error).message.slice(0, 200)}`;
  }
  const out = new Map<string, unknown[]>();
  for (const r of rows) {
    const adGroupId = String(r.ad_group?.id);
    for (const url of (r.ad_group_ad?.ad?.final_urls ?? []) as string[]) {
      const k = urlKey(url);
      if (!k) continue;
      out.set(`${adGroupId}|${r.ad_group_ad.ad.id}|${k}`, [
        String(r.ad_group_ad.ad.id), adGroupId, String(r.campaign.id), url, k, enumName(enums.AdGroupAdStatus, r.ad_group_ad.status),
        String(r.ad_group.name ?? ''), enumName(enums.AdGroupStatus, r.ad_group.status), micros(r.ad_group.cpc_bid_micros),
        String(r.campaign.name ?? ''), enumName(enums.CampaignStatus, r.campaign.status), enumName(enums.AdvertisingChannelType, r.campaign.advertising_channel_type),
        enumName(enums.BiddingStrategyType, r.campaign.bidding_strategy_type), !!r.campaign.bidding_strategy, micros(r.campaign.target_spend?.cpc_bid_ceiling_micros), keywordGroups.has(adGroupId),
      ]);
    }
  }
  const list = [...out.values()];
  await app.tx(async (q) => {
    await q.query('DELETE FROM url_map WHERE account = $1', [key]);
    for (const part of chunks(list, 2000)) {
      const column = (i: number) => part.map((r) => r[i]);
      await q.query(
        `INSERT INTO url_map (account, ad_id, ad_group_id, campaign_id, final_url, url_key, ad_status, ad_group_name, ad_group_status, ad_group_cpc_micros, campaign_name, campaign_status, channel, strategy, portfolio, ceiling_micros, keyword_bids)
         SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[], $11::text[], $12::text[], $13::text[], $14::text[], $15::boolean[], $16::bigint[], $17::boolean[])`,
        [key, ...Array.from({ length: 16 }, (_, i) => column(i))],
      );
    }
    await q.query(
      `INSERT INTO account_sync (account, requested, synced_at, ads, note, error) VALUES ($1, false, now(), $2, $3, '')
       ON CONFLICT (account) DO UPDATE SET requested = false, synced_at = now(), ads = EXCLUDED.ads, note = EXCLUDED.note, error = ''`,
      [key, list.length, note],
    );
  });
  log(`bids: account ${key}: ${list.length} ad URLs read${note ? ` (${note})` : ''}`);
  return { ads: list.length, note };
}

// ---------- 2. matching a file against the map ----------
interface MapRow {
  ad_id: string;
  ad_group_id: string;
  campaign_id: string;
  url_key: string;
  ad_status: string;
  ad_group_name: string;
  ad_group_status: string;
  ad_group_cpc_micros: number | null;
  campaign_name: string;
  campaign_status: string;
  channel: string;
  strategy: string;
  portfolio: boolean;
  ceiling_micros: number | null;
  keyword_bids: boolean;
}
type NewTarget = Partial<TargetRow> & { kind: TargetKind; resource: string; campaign_id: string; campaign_name: string; urlSet: Set<string>; bids: Set<number>; currents: Set<number> };

const STRATEGY_NAMES: Record<string, string> = { TARGET_SPEND: 'Maximize Clicks', MANUAL_CPC: 'Manual CPC', TARGET_CPA: 'Target CPA', TARGET_ROAS: 'Target ROAS', MAXIMIZE_CONVERSIONS: 'Maximize Conversions', MAXIMIZE_CONVERSION_VALUE: 'Maximize Conversion Value', TARGET_IMPRESSION_SHARE: 'Target Impression Share' };
export const strategyName = (strategy: string) => STRATEGY_NAMES[strategy] ?? strategy;

// Builds the job's targets from its file and the stored map. Changes nothing in Google Ads.
export async function buildPreview(app: AppDb, jobId: number): Promise<void> {
  const db = new BidDb(app);
  const job = (await db.job(jobId))!;
  const cid = cleanCustomerId(job.account);
  const fileRows = await db.rows(jobId);
  const usable = fileRows.filter((r) => !r.problem);
  const keys = usable.map((r) => r.url_key);
  const matches = (await app.pool.query('SELECT * FROM url_map WHERE account = $1 AND url_key = ANY($2::text[])', [job.account, keys])).rows.map(
    (r) => ({ ...r, ad_group_cpc_micros: num(r.ad_group_cpc_micros), ceiling_micros: num(r.ceiling_micros) }) as MapRow,
  );
  const byKey = new Map<string, MapRow[]>();
  for (const m of matches) byKey.set(m.url_key, [...(byKey.get(m.url_key) ?? []), m]);
  const campaignIds = [...new Set(matches.map((m) => m.campaign_id))];
  // Every ad of the campaigns involved: to count a campaign's ads and to see which other URLs share a bid.
  const siblings = (await app.pool.query('SELECT ad_id, ad_group_id, campaign_id, url_key, ad_status, ad_group_status FROM url_map WHERE account = $1 AND campaign_id = ANY($2::text[])', [job.account, campaignIds])).rows as MapRow[];
  const fileKeys = new Set(keys);

  const targets = new Map<string, NewTarget>();
  const outcomes = new Map<number, string[]>();
  const say = (rowNumber: number, text: string) => outcomes.set(rowNumber, [...(outcomes.get(rowNumber) ?? []), text]);
  const target = (kind: TargetKind, resource: string, m: MapRow, extra: Partial<TargetRow> = {}): NewTarget => {
    const id = `${kind}|${resource}`;
    if (!targets.has(id)) targets.set(id, { kind, resource, campaign_id: m.campaign_id, campaign_name: m.campaign_name, channel: m.channel, urlSet: new Set(), bids: new Set(), currents: new Set(), issues: [], ...extra });
    return targets.get(id)!;
  };
  const campaignResource = (id: string) => `customers/${cid}/campaigns/${id}`;
  const adResource = (m: MapRow) => `customers/${cid}/adGroupAds/${m.ad_group_id}~${m.ad_id}`;
  const rowTargets = new Map<number, Set<NewTarget>>();
  const link = (rowNumber: number, t: NewTarget) => rowTargets.set(rowNumber, (rowTargets.get(rowNumber) ?? new Set()).add(t));

  if (job.kind === 'bids') {
    for (const row of usable) {
      const found = byKey.get(row.url_key) ?? [];
      if (found.length === 0) {
        say(row.row_number, 'not found: no ad in the account shows this URL');
        continue;
      }
      for (const m of found) {
        let t: NewTarget | undefined;
        if (m.channel === 'DISPLAY') {
          say(row.row_number, `Display campaign "${m.campaign_name}": left alone (bid files change Search campaigns only)`);
          continue;
        }
        if (m.strategy === 'TARGET_SPEND') {
          if (m.portfolio) say(row.row_number, `campaign "${m.campaign_name}": not changed, its bid limit sits on a shared (portfolio) strategy`);
          else if (!m.ceiling_micros) say(row.row_number, `campaign "${m.campaign_name}": not changed, it has no maximum CPC bid limit set`);
          else t = target('campaign_bid', campaignResource(m.campaign_id), m, { live_micros: m.ceiling_micros });
        } else if (m.strategy === 'MANUAL_CPC') {
          if (!m.ad_group_cpc_micros) say(row.row_number, `ad group "${m.ad_group_name}" of "${m.campaign_name}": not changed, it has no default bid`);
          else {
            t = target('ad_group_bid', `customers/${cid}/adGroups/${m.ad_group_id}`, m, { ad_group_id: m.ad_group_id, ad_group_name: m.ad_group_name, live_micros: m.ad_group_cpc_micros });
            if (m.keyword_bids && !t.issues!.includes('keyword_bids')) t.issues!.push('keyword_bids');
          }
        } else say(row.row_number, `campaign "${m.campaign_name}": not changed, its bid strategy is ${strategyName(m.strategy)}`);
        if (!t) continue;
        t.urlSet.add(row.url);
        t.bids.add(row.new_micros!);
        if (row.current_micros !== null) t.currents.add(row.current_micros);
        link(row.row_number, t);
      }
    }
    for (const t of targets.values()) {
      // Other URLs whose enabled ads sit under the same bid.
      const sameBid = siblings.filter((s) => (t.kind === 'campaign_bid' ? s.campaign_id === t.campaign_id : s.ad_group_id === t.ad_group_id) && s.ad_status === 'ENABLED' && s.ad_group_status === 'ENABLED');
      t.other_urls = new Set(sameBid.map((s) => s.url_key).filter((k) => !fileKeys.has(k))).size;
      if (t.other_urls > 0) t.issues!.push('shared');
      t.choices = [...t.bids].sort((a, b) => a - b);
      if (t.choices.length > 1) t.issues!.push('conflict');
      else t.target_micros = t.choices[0];
      const wrong = [...t.currents].find((c) => c !== t.live_micros);
      if (wrong !== undefined) {
        t.issues!.push('mismatch');
        t.file_current_micros = wrong;
      } else if (t.currents.size > 0) t.file_current_micros = t.live_micros;
    }
  } else if (job.kind === 'pause') {
    const adsIn = (campaignId: string) => siblings.filter((s) => s.campaign_id === campaignId);
    const distinctAds = (rows: MapRow[]) => new Set(rows.map((s) => `${s.ad_group_id}~${s.ad_id}`));
    for (const row of usable) {
      const found = byKey.get(row.url_key) ?? [];
      if (found.length === 0) {
        say(row.row_number, 'not found: no ad in the account shows this URL');
        continue;
      }
      for (const m of found) {
        const all = adsIn(m.campaign_id);
        const total = distinctAds(all).size;
        const listed = distinctAds(all.filter((s) => fileKeys.has(s.url_key))).size;
        const whole = total === 1 || listed === total; // the campaign's only ad, or every ad of the campaign is on the list
        if (whole) {
          if (m.campaign_status === 'PAUSED') say(row.row_number, `campaign "${m.campaign_name}" is already paused`);
          else {
            const t = target('campaign_pause', campaignResource(m.campaign_id), m);
            t.urlSet.add(row.url);
            link(row.row_number, t);
          }
        }
        // The campaign's only ad: the campaign alone is paused. Otherwise the ad itself is.
        if (total > 1) {
          if (m.ad_status === 'PAUSED') say(row.row_number, `its ad in "${m.campaign_name}" is already paused`);
          else {
            const t = target('ad_pause', adResource(m), m, { ad_group_id: m.ad_group_id, ad_group_name: m.ad_group_name, ad_id: m.ad_id });
            t.urlSet.add(row.url);
            link(row.row_number, t);
          }
        }
      }
    }
  } else {
    // Turn on: the URL's ad when it is paused, and its campaign when that is paused, whoever paused them.
    // A paused ad group is not touched; the row says so.
    for (const row of usable) {
      const found = byKey.get(row.url_key) ?? [];
      if (found.length === 0) {
        say(row.row_number, 'not found: no ad in the account shows this URL');
        continue;
      }
      for (const m of found) {
        let any = false;
        if (m.ad_status === 'PAUSED') {
          const t = target('ad_enable', adResource(m), m, { ad_group_id: m.ad_group_id, ad_group_name: m.ad_group_name, ad_id: m.ad_id });
          t.urlSet.add(row.url);
          link(row.row_number, t);
          any = true;
        }
        if (m.campaign_status === 'PAUSED') {
          const t = target('campaign_enable', campaignResource(m.campaign_id), m);
          t.urlSet.add(row.url);
          link(row.row_number, t);
          any = true;
        }
        if (m.ad_group_status === 'PAUSED') say(row.row_number, `ad group "${m.ad_group_name}" of "${m.campaign_name}" is paused: this tool does not turn on ad groups, so the ad will not show until you do`);
        else if (!any) say(row.row_number, `already on in "${m.campaign_name}": nothing to do`);
      }
    }
    // Turning on a campaign also brings back every other URL in it whose ad is enabled: you decide.
    for (const t of targets.values()) {
      if (t.kind !== 'campaign_enable') continue;
      const others = siblings.filter((s) => s.campaign_id === t.campaign_id && s.ad_status === 'ENABLED' && s.ad_group_status === 'ENABLED' && !fileKeys.has(s.url_key));
      t.other_urls = new Set(others.map((s) => s.url_key)).size;
      if (t.other_urls > 0) t.issues!.push('shared');
    }
  }

  // A URL that is in more than one campaign (or, for bids, under more than one bid): you decide.
  for (const set of rowTargets.values()) {
    const places = new Set([...set].map((t) => (job.kind === 'bids' ? t.resource : t.campaign_id)));
    if (places.size > 1) for (const t of set) if (!t.issues!.includes('multi')) t.issues!.push('multi');
  }
  for (const [rowNumber, set] of rowTargets) {
    for (const t of set) say(rowNumber, `${TARGET_LABEL[t.kind]}: ${[t.campaign_name, t.ad_group_name].filter(Boolean).join(' › ')}`);
  }

  await app.tx(async (q) => {
    await q.query('DELETE FROM bid_targets WHERE job_id = $1', [jobId]);
    for (const t of targets.values()) {
      const nothing = job.kind === 'bids' && t.issues!.length === 0 && t.target_micros === t.live_micros;
      await q.query(
        `INSERT INTO bid_targets (job_id, kind, resource, campaign_id, campaign_name, ad_group_id, ad_group_name, ad_id, channel, urls, other_urls, live_micros, file_current_micros, target_micros, choices, issues, state, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          jobId, t.kind, t.resource, t.campaign_id, t.campaign_name, t.ad_group_id ?? null, t.ad_group_name ?? null, t.ad_id ?? null, t.channel ?? '', JSON.stringify([...t.urlSet]), t.other_urls ?? 0,
          t.live_micros ?? null, t.file_current_micros ?? null, t.target_micros ?? null, JSON.stringify(t.choices ?? []), JSON.stringify(t.issues ?? []), nothing ? 'skipped' : 'preview', nothing ? 'already at this bid' : '',
        ],
      );
    }
    await q.query("UPDATE bid_job_rows SET outcome = '' WHERE job_id = $1", [jobId]);
    for (const [rowNumber, texts] of outcomes) await q.query('UPDATE bid_job_rows SET outcome = $3 WHERE job_id = $1 AND row_number = $2', [jobId, rowNumber, [...new Set(texts)].join(' | ').slice(0, 2000)]);
  });
  await db.setJob(jobId, 'review');
  log(`bids: job ${jobId}: preview ready, ${targets.size} change(s) proposed for ${usable.length} usable row(s)`);
}

export const TARGET_LABEL: Record<TargetKind, string> = {
  campaign_bid: "campaign's maximum CPC bid limit",
  ad_group_bid: "ad group's default bid",
  ad_pause: 'pause the ad',
  campaign_pause: 'pause the campaign',
  ad_enable: 'enable the ad',
  campaign_enable: 'enable the campaign',
};
export const ISSUE_TEXT: Record<Issue, string> = {
  shared: 'Other URLs are affected too',
  conflict: 'The file gives different new bids for URLs under this one bid',
  mismatch: "The file's current bid is not the bid in Google Ads",
  multi: 'The URL is in more than one place',
  keyword_bids: 'Keywords in this ad group have a bid of their own, which this change does not touch',
};

// ---------- 3. your decisions and Apply ----------
// `decisions`: target id -> 'apply' | 'skip'; `choices`: target id -> the new bid (micros) picked for a conflict.
// Returns the problems that keep the job from being applied (then nothing is changed).
export async function applyJob(app: AppDb, jobId: number, decisions: Map<number, string>, picked: Map<number, number>): Promise<string[]> {
  const db = new BidDb(app);
  const job = await db.job(jobId);
  if (!job) return ['The job no longer exists.'];
  if (job.status !== 'review') return [`This job is not waiting for your approval (it is "${job.status}").`];
  const targets = (await db.targets(jobId)).filter((t) => t.state === 'preview');
  const problems: string[] = [];
  const plan: { t: TargetRow; decision: 'apply' | 'skip'; bid: number | null }[] = [];
  let undecided = 0;
  for (const t of targets) {
    if (t.issues.length === 0) {
      plan.push({ t, decision: 'apply', bid: t.target_micros });
      continue;
    }
    const decision = decisions.get(t.id);
    if (decision !== 'apply' && decision !== 'skip') {
      undecided++;
      continue;
    }
    let bid = t.target_micros;
    if (decision === 'apply' && t.issues.includes('conflict')) {
      const choice = picked.get(t.id);
      if (choice === undefined || !t.choices.includes(choice)) {
        problems.push(`"${t.campaign_name}": choose which new bid to use.`);
        continue;
      }
      bid = choice;
    }
    plan.push({ t, decision, bid });
  }
  if (undecided > 0) problems.unshift(`${undecided} flagged ${undecided === 1 ? 'change still needs' : 'changes still need'} your decision: choose Apply or Skip for each.`);
  if (problems.length > 0) return problems;
  await app.tx(async (q) => {
    for (const { t, decision, bid } of plan) {
      if (decision === 'skip') {
        await q.query("UPDATE bid_targets SET decision = 'skip', state = 'skipped', reason = 'you chose to skip it' WHERE id = $1", [t.id]);
        continue;
      }
      if (job.kind === 'bids' && bid === t.live_micros) {
        await q.query("UPDATE bid_targets SET decision = 'apply', target_micros = $2, state = 'skipped', reason = 'already at this bid' WHERE id = $1", [t.id, bid]);
        continue;
      }
      // A newer instruction replaces an older one that is still on its way; the bid the older one last set is
      // the bid this one expects to find.
      let expected = t.live_micros;
      if (job.kind === 'bids') {
        const older = await q.query(
          `UPDATE bid_targets o SET state = 'replaced', reason = $3, next_at = NULL FROM bid_jobs j
           WHERE j.id = o.job_id AND j.account = $1 AND o.resource = $2 AND o.kind = $4 AND o.state = 'waiting' AND o.job_id <> $5
           RETURNING o.last_set_micros, o.pending_micros`,
          [job.account, t.resource, `replaced by job ${jobId} "${job.name}"`, t.kind, jobId],
        );
        for (const o of older.rows) if (o.last_set_micros !== null) expected = Number(o.last_set_micros);
      }
      await q.query("UPDATE bid_targets SET decision = 'apply', target_micros = $2, expected_micros = $3, state = 'waiting', next_at = now(), reason = '' WHERE id = $1", [t.id, bid, expected]);
    }
    await q.query("UPDATE bid_jobs SET status = 'active', applied_at = now(), note = '' WHERE id = $1", [jobId]);
    // Older jobs whose last waiting change was just replaced are done.
    await q.query("UPDATE bid_jobs j SET status = 'done' WHERE j.status = 'active' AND j.id <> $1 AND NOT EXISTS (SELECT 1 FROM bid_targets t WHERE t.job_id = j.id AND t.state = 'waiting')", [jobId]);
  });
  log(`bids: job ${jobId}: applied by you (${plan.filter((p) => p.decision === 'apply').length} to change, ${plan.filter((p) => p.decision === 'skip').length} skipped)`);
  return [];
}

export async function stopJob(app: AppDb, jobId: number): Promise<number> {
  const db = new BidDb(app);
  const job = await db.job(jobId);
  const waiting = (await db.targets(jobId)).filter((t) => t.state === 'waiting');
  const stopped = await app.pool.query("UPDATE bid_targets SET state = 'stopped', reason = 'the job was stopped by you', next_at = NULL WHERE job_id = $1 AND state = 'waiting'", [jobId]);
  if (job) for (const t of waiting) await db.addLog(job, t, TARGET_LABEL[t.kind], 'stopped: the job was stopped by you');
  await app.pool.query("UPDATE bid_jobs SET status = 'stopped' WHERE id = $1 AND status IN ('new', 'review', 'active')", [jobId]);
  log(`bids: job ${jobId}: stopped by you (${stopped.rowCount} change(s) not finished)`);
  return stopped.rowCount ?? 0;
}

// ---------- 4. the worker ----------
export interface BidDeps {
  app: AppDb;
  adsFor(customerId: string): AdsPort;
}

let quotaSaid = '';

// One pass over everything bid-related. Never throws: an error is logged and tried again on the next pass.
export async function tickBids(deps: BidDeps): Promise<void> {
  const { app } = deps;
  const db = new BidDb(app);
  try {
    const quotaUntil = await app.getSetting('google_quota_until');
    if (quotaUntil && Date.parse(quotaUntil) > Date.now()) {
      // Said once per wait, and only when something is waiting.
      if (quotaSaid !== quotaUntil) {
        const waiting = (await app.pool.query("SELECT (SELECT COUNT(*) FROM account_sync WHERE requested) + (SELECT COUNT(*) FROM bid_jobs WHERE status = 'new') + (SELECT COUNT(*) FROM bid_targets WHERE state = 'waiting' AND next_at <= now()) AS n")).rows[0].n;
        if (Number(waiting) > 0) {
          quotaSaid = quotaUntil;
          log(`bids: waiting until ${quotaUntil}: Google's daily limit is used up (${waiting} thing(s) to do then)`);
        }
      }
      return;
    }

    // Read the accounts that were asked for, or that a new job waits for.
    const fresh = await db.jobsWithStatus('new');
    const wanted = new Set([...(await db.accounts()).filter((a) => a.requested).map((a) => a.account), ...fresh.map((j) => j.account)]);
    const failed = new Map<string, string>();
    for (const account of wanted) {
      try {
        await syncAccount(app, deps.adsFor(account), account);
      } catch (error) {
        if (error instanceof AdsError && isQuotaError(error)) throw await googleQuotaExhausted(app, error, 'bids');
        if (error instanceof AdsError && isRetryableError(error)) {
          log(`bids: account ${account}: temporary error, will try again: ${error.message.slice(0, 200)}`);
          failed.set(account, '');
          continue;
        }
        const message = (error as Error).message.slice(0, 400);
        failed.set(account, message);
        await app.pool.query('UPDATE account_sync SET requested = false, error = $2 WHERE account = $1', [account, message]);
        log(`bids: account ${account}: could not be read: ${message}`);
      }
    }
    for (const job of fresh) {
      const error = failed.get(job.account);
      if (error === '') continue; // temporary: next pass
      if (error !== undefined) await db.setJob(job.id, 'error', `The account could not be read: ${error}`);
      else await buildPreview(app, job.id);
    }

    for (const job of await db.jobsWithStatus('active')) await workJob(deps, db, job);
  } catch (error) {
    if (error instanceof QuotaReached) return;
    log(`bids: error: ${(error as Error).stack ?? error}`);
  }
}

interface Live {
  campaigns: Map<string, { status: string; strategy: string; portfolio: boolean; ceiling: number | null }>;
  adGroups: Map<string, { cpc: number | null; strategy: string }>;
  ads: Map<string, { status: string }>; // key: adGroupId~adId
}

// What the due targets' campaigns, ad groups and ads look like in Google Ads right now.
async function readLive(ads: AdsPort, due: TargetRow[]): Promise<Live> {
  const live: Live = { campaigns: new Map(), adGroups: new Map(), ads: new Map() };
  const campaignIds = [...new Set(due.map((t) => t.campaign_id))];
  for (const part of chunks(campaignIds, 1000)) {
    const rows = await ads.query(`SELECT campaign.id, campaign.status, campaign.bidding_strategy_type, campaign.bidding_strategy, campaign.target_spend.cpc_bid_ceiling_micros FROM campaign WHERE campaign.id IN (${part.join(', ')})`);
    for (const r of rows) {
      live.campaigns.set(String(r.campaign.id), { status: enumName(enums.CampaignStatus, r.campaign.status), strategy: enumName(enums.BiddingStrategyType, r.campaign.bidding_strategy_type), portfolio: !!r.campaign.bidding_strategy, ceiling: micros(r.campaign.target_spend?.cpc_bid_ceiling_micros) });
    }
  }
  const groupIds = [...new Set(due.filter((t) => t.kind === 'ad_group_bid').map((t) => t.ad_group_id!))];
  for (const part of chunks(groupIds, 1000)) {
    const rows = await ads.query(`SELECT ad_group.id, ad_group.status, ad_group.cpc_bid_micros, campaign.bidding_strategy_type FROM ad_group WHERE ad_group.id IN (${part.join(', ')})`);
    for (const r of rows) if (enumName(enums.AdGroupStatus, r.ad_group.status) !== 'REMOVED') live.adGroups.set(String(r.ad_group.id), { cpc: micros(r.ad_group.cpc_bid_micros), strategy: enumName(enums.BiddingStrategyType, r.campaign?.bidding_strategy_type) });
  }
  const adIds = [...new Set(due.filter((t) => t.kind === 'ad_pause' || t.kind === 'ad_enable').map((t) => t.ad_id!))];
  for (const part of chunks(adIds, 1000)) {
    const rows = await ads.query(`SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.status FROM ad_group_ad WHERE ad_group_ad.ad.id IN (${part.join(', ')})`);
    for (const r of rows) live.ads.set(`${r.ad_group.id}~${r.ad_group_ad.ad.id}`, { status: enumName(enums.AdGroupAdStatus, r.ad_group_ad.status) });
  }
  return live;
}

async function workJob(deps: BidDeps, db: BidDb, job: JobRow): Promise<void> {
  const { app } = deps;
  const all = await db.targets(job.id);
  const due = all.filter((t) => t.state === 'waiting' && t.next_at !== null && t.next_at.getTime() <= Date.now());
  if (due.length > 0) {
    const ads = deps.adsFor(job.account);
    try {
      const live = await readLive(ads, due);
      const settle = async (t: TargetRow, state: TargetState, reason: string) => {
        await app.pool.query('UPDATE bid_targets SET state = $2, reason = $3, next_at = NULL, in_flight = false, pending_micros = NULL WHERE id = $1', [t.id, state, reason]);
        await db.addLog(job, t, TARGET_LABEL[t.kind], `${state}: ${reason}`);
      };
      const sends: { t: TargetRow; op: Operation; from: number | null; to: number | null }[] = [];
      for (const t of due) {
        const campaign = live.campaigns.get(t.campaign_id);
        if (!campaign || campaign.status === 'REMOVED') {
          await settle(t, 'failed', 'the campaign is no longer in the account');
          continue;
        }
        if (t.kind === 'campaign_bid' || t.kind === 'ad_group_bid') {
          const group = t.kind === 'ad_group_bid' ? live.adGroups.get(t.ad_group_id!) : undefined;
          if (t.kind === 'ad_group_bid' && !group) {
            await settle(t, 'failed', 'the ad group is no longer in the account');
            continue;
          }
          const wanted = t.kind === 'campaign_bid' ? 'TARGET_SPEND' : 'MANUAL_CPC';
          if (campaign.strategy !== wanted || (t.kind === 'campaign_bid' && campaign.portfolio)) {
            await settle(t, 'stopped', `the campaign's bid strategy was changed in Google Ads (now ${campaign.portfolio ? 'a shared strategy' : strategyName(campaign.strategy)})`);
            continue;
          }
          const now = t.kind === 'campaign_bid' ? campaign.ceiling : group!.cpc;
          // A change this tool sent but could not record (the worker stopped in between) counts as made.
          if (t.pending_micros !== null && now === t.pending_micros) {
            await recordStep(app, db, job, t, t.expected_micros, now);
            continue;
          }
          if (now === null || now !== t.expected_micros) {
            await settle(t, 'stopped', `the bid was changed outside this tool: expected ${money(t.expected_micros)}, found ${now === null ? 'no bid' : money(now)}. Nothing was changed.`);
            continue;
          }
          if (now === t.target_micros) {
            await settle(t, 'done', 'already at this bid: nothing was changed');
            continue;
          }
          const mode = t.target_micros! > now ? job.settings.increase : job.settings.decrease;
          const to = mode === 'steps' ? nextStep(now, t.target_micros!, job.settings.stepPercent) : t.target_micros!;
          const resource = t.kind === 'campaign_bid' ? { resource_name: t.resource, target_spend: { cpc_bid_ceiling_micros: to } } : { resource_name: t.resource, cpc_bid_micros: to };
          sends.push({ t, op: { entity: t.kind === 'campaign_bid' ? 'campaign' : 'ad_group', operation: 'update', resource }, from: now, to });
          continue;
        }
        const pausing = t.kind === 'ad_pause' || t.kind === 'campaign_pause';
        const onAd = t.kind === 'ad_pause' || t.kind === 'ad_enable';
        const status = onAd ? live.ads.get(`${t.ad_group_id}~${t.ad_id}`)?.status : campaign.status;
        if (!status || status === 'REMOVED') {
          await settle(t, 'failed', `the ${onAd ? 'ad' : 'campaign'} is no longer in the account`);
          continue;
        }
        const want = pausing ? 'PAUSED' : 'ENABLED';
        if (status === want) {
          // Already so: this tool did it just before stopping (then it is recorded), or someone else did.
          if (t.in_flight) await recordStatus(app, db, job, t);
          else await settle(t, 'done', `already ${pausing ? 'paused' : 'enabled'} in Google Ads: nothing was changed`);
          continue;
        }
        const value = onAd ? (pausing ? enums.AdGroupAdStatus.PAUSED : enums.AdGroupAdStatus.ENABLED) : pausing ? enums.CampaignStatus.PAUSED : enums.CampaignStatus.ENABLED;
        sends.push({ t, op: { entity: onAd ? 'ad_group_ad' : 'campaign', operation: 'update', resource: { resource_name: t.resource, status: value } }, from: null, to: null });
      }

      // One request per 500 changes; a request is all or nothing, so a change Google rejects is taken out
      // with its reason and the rest is sent again.
      for (const firstPart of chunks(sends, 500)) {
        let part = firstPart;
        for (let round = 0; round < 20 && part.length > 0; round++) {
          await app.pool.query('UPDATE bid_targets SET in_flight = true, pending_micros = v.to_micros FROM unnest($1::int[], $2::bigint[]) AS v(id, to_micros) WHERE bid_targets.id = v.id', [part.map((s) => s.t.id), part.map((s) => s.to)]);
          try {
            await ads.mutate(part.map((s) => s.op));
            for (const s of part) {
              if (s.to !== null) await recordStep(app, db, job, s.t, s.from, s.to);
              else await recordStatus(app, db, job, s.t);
            }
            break;
          } catch (error) {
            // Not an answer from Google (the connection broke), or a temporary error: the request may or may
            // not have gone through. The marks stay, and the next pass reads what Google has before deciding.
            if (!(error instanceof AdsError)) throw error;
            if (isRetryableError(error) && !isQuotaError(error)) {
              log(`bids: job ${job.id}: temporary error, will try again: ${error.message.slice(0, 200)}`);
              break;
            }
            // Refused by Google: a request is all or nothing, so none of it was made.
            await app.pool.query('UPDATE bid_targets SET in_flight = false, pending_micros = NULL WHERE id = ANY($1::int[])', [part.map((s) => s.t.id)]);
            if (isQuotaError(error)) throw await googleQuotaExhausted(app, error, `bids job ${job.id}`);
            const bad = new Map<number, string>();
            for (const f of error.failures) if (f.index !== undefined && f.index < part.length) bad.set(f.index, `${f.code}: ${f.message}`);
            if (bad.size === 0) {
              for (const s of part) await settle(s.t, 'failed', `Google rejected the request: ${error.message.slice(0, 300)}`);
              break;
            }
            for (const [index, reason] of bad) await settle(part[index].t, 'failed', `Google rejected the change: ${reason.slice(0, 300)}`);
            part = part.filter((_, index) => !bad.has(index));
          }
        }
      }
    } catch (error) {
      if (error instanceof QuotaReached) throw error;
      if (error instanceof AdsError && isQuotaError(error)) throw await googleQuotaExhausted(app, error, `bids job ${job.id}`);
      log(`bids: job ${job.id}: error, will try again: ${(error as Error).message.slice(0, 300)}`);
      return;
    }
  }
  const left = (await app.pool.query("SELECT COUNT(*)::int AS n FROM bid_targets WHERE job_id = $1 AND state = 'waiting'", [job.id])).rows[0].n as number;
  if (left === 0) {
    await db.setJob(job.id, 'done');
    log(`bids: job ${job.id}: done`);
  }
}

// A bid step that went through: the bid now set, and either done (the target is reached) or the next step's time.
async function recordStep(app: AppDb, db: BidDb, job: JobRow, t: TargetRow, from: number | null, to: number): Promise<void> {
  const reached = to === t.target_micros;
  await app.pool.query(
    `UPDATE bid_targets SET last_set_micros = $2, expected_micros = $2, pending_micros = NULL, in_flight = false, steps_done = steps_done + 1,
       state = $3, next_at = CASE WHEN $3 = 'done' THEN NULL ELSE now() + make_interval(days => $4) END WHERE id = $1`,
    [t.id, to, reached ? 'done' : 'waiting', job.settings.gapDays],
  );
  await db.addLog(job, t, TARGET_LABEL[t.kind], reached ? 'set: the new bid is reached' : `set: step ${t.steps_done + 1} towards ${money(t.target_micros)}`, from, to);
}

// A pause or enable that went through. A pause is remembered, so that an enable job can undo exactly it.
async function recordStatus(app: AppDb, db: BidDb, job: JobRow, t: TargetRow): Promise<void> {
  const pausing = t.kind === 'ad_pause' || t.kind === 'campaign_pause';
  await app.tx(async (q) => {
    await q.query("UPDATE bid_targets SET state = 'done', in_flight = false, next_at = NULL, steps_done = 1 WHERE id = $1", [t.id]);
    if (pausing) {
      await q.query('INSERT INTO tool_paused (account, level, resource, campaign_id, ad_id, job_id) VALUES ($1, $2, $3, $4, $5, $6)', [job.account, t.kind === 'ad_pause' ? 'ad' : 'campaign', t.resource, t.campaign_id, t.ad_id, job.id]);
    } else await q.query('UPDATE tool_paused SET enabled_at = now() WHERE account = $1 AND resource = $2 AND enabled_at IS NULL', [job.account, t.resource]);
  });
  await db.addLog(job, t, TARGET_LABEL[t.kind], pausing ? 'paused' : 'enabled');
}
