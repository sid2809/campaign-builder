import { AppDb } from './db.ts';
import { toCsv } from './csv.ts';
import { log } from './log.ts';
import {
  applyJob, BidDb, DEFAULT_BID_SETTINGS, ISSUE_TEXT, MAX_GAP_DAYS, MAX_STEP_PERCENT, money, parseBidSettings, readBidFile, stepsFor, stopJob, strategyName, TARGET_LABEL,
  type BidSettings, type Issue, type JobKind, type JobRow, type TargetRow,
} from './bids.ts';
import { esc, fmtDate, head, icon, page, pill, plural, problemsBox, showAccount, tile } from './views.ts';

// The Bids pages: change bids, pause or turn on ads by URL, from a file.

export interface BidsRequest {
  path: string;
  method: string;
  q(name: string): string;
  form(): Promise<Record<string, string | undefined>>;
  send(status: number, body: string, headers?: Record<string, string>): void;
  redirect(to: string): void;
  fail(status: number, message: string): never;
  refreshScript: string; // the run page's auto-update script (same limits)
}

const KIND_LABEL: Record<JobKind, string> = { bids: 'Bid changes', pause: 'Pause', enable: 'Turn on' };
const KIND_HINT: Record<JobKind, string> = {
  bids: 'File columns: <b>Final URL, Current bid, New bid</b>. Other columns are ignored.',
  pause: 'File column: <b>Final URL</b>.',
  enable: 'File column: <b>Final URL</b>. Turns on the URL&#39;s ad if it is paused, and its campaign if that is paused.',
};
const STATUS_TEXT: Record<JobRow['status'], [string, '' | 'n' | 'ok' | 'warn' | 'bad']> = {
  new: ['Reading the account', 'n'],
  review: ['Waiting for you', 'warn'],
  active: ['In progress', ''],
  done: ['Done', 'ok'],
  stopped: ['Stopped', 'n'],
  error: ['Error', 'bad'],
};
const STATE_TEXT: Record<TargetRow['state'], [string, '' | 'n' | 'ok' | 'warn' | 'bad']> = {
  preview: ['Proposed', 'n'],
  waiting: ['On its way', ''],
  done: ['Done', 'ok'],
  stopped: ['Stopped: needs a look', 'bad'],
  failed: ['Failed', 'bad'],
  skipped: ['Not changed', 'n'],
  replaced: ['Replaced', 'n'],
};
const place = (t: TargetRow) => `<b>${esc(t.campaign_name)}</b>${t.ad_group_name ? ` › ${esc(t.ad_group_name)}` : ''}${t.ad_id ? ` <span class="muted">› ad ${esc(t.ad_id)}</span>` : ''}${t.channel && t.channel !== 'SEARCH' ? ` ${pill(t.channel.toLowerCase(), 'n')}` : ''}`;
const urlList = (urls: string[]) => `${urls.slice(0, 3).map((u) => `<div class="small" style="word-break:break-all">${esc(u)}</div>`).join('')}${urls.length > 3 ? `<div class="muted small">and ${urls.length - 3} more</div>` : ''}`;
const isBid = (t: TargetRow) => t.kind === 'campaign_bid' || t.kind === 'ad_group_bid';

function stepsText(t: TargetRow, settings: BidSettings, to: number | null): string {
  if (!isBid(t) || t.live_micros === null || to === null) return '';
  const steps = stepsFor(t.live_micros, to, settings);
  if (steps.length <= 1) return 'at once';
  const shown = steps.length > 7 ? [...steps.slice(0, 3).map(money), '…', ...steps.slice(-2).map(money)] : steps.map(money);
  return `${plural(steps.length, 'step')} over ${plural((steps.length - 1) * settings.gapDays, 'day')}: ${shown.join(' → ')}`;
}

function issueText(t: TargetRow, issue: Issue): string {
  if (issue === 'shared' && t.kind === 'campaign_enable') return `Turning on this campaign also brings back ${plural(t.other_urls, 'other URL')} in it whose ${t.other_urls === 1 ? 'ad is' : 'ads are'} enabled and not on your list.`;
  if (issue === 'shared') return `${plural(t.other_urls, 'other URL')} with an enabled ad ${t.other_urls === 1 ? 'shares' : 'share'} this ${t.kind === 'campaign_bid' ? "campaign's limit" : "ad group's bid"}: the change moves ${t.other_urls === 1 ? 'it' : 'them'} too.`;
  if (issue === 'mismatch') return `The file says the current bid is ${money(t.file_current_micros)}; in Google Ads it is ${money(t.live_micros)}.`;
  if (issue === 'conflict') return `The file gives different new bids (${t.choices.map(money).join(', ')}) for URLs under this one bid.`;
  if (issue === 'multi') return isBid(t) ? 'A URL of this row is under more than one bid in the account; each place is listed here.' : 'A URL of this row is in more than one campaign; each place is listed here.';
  return `${ISSUE_TEXT[issue]}.`;
}

export function bidsPages(app: AppDb) {
  const db = new BidDb(app);

  // While Google's daily limit is used up the worker reads no account and makes no change. `pending` says
  // what is waiting, so the note only shows when something is.
  async function limitNote(pending: string): Promise<string> {
    const until = await app.getSetting('google_quota_until');
    if (!pending || !until || !(Date.parse(until) > Date.now())) return '';
    return `<div class="note warn"><b>Waiting: Google's daily API limit is used up.</b> ${esc(pending)} at ${fmtDate(until)}, when Google allows requests again. Nothing is lost, and you do not need to do anything.</div>`;
  }

  async function knownAccounts(): Promise<string[]> {
    const fromRuns = (await app.pool.query("SELECT DISTINCT settings->>'account' AS account FROM runs")).rows.map((r) => String(r.account ?? ''));
    const fromDomains = (await app.domains()).map((d) => d.defaults.account ?? '');
    return [...new Set([...(await db.accounts()).map((a) => a.account), ...fromRuns, ...fromDomains].map((a) => AppDb.accountKey(a)).filter((a) => a.length === 10))].sort();
  }

  async function listPage(message: string): Promise<string> {
    const jobs = await db.jobs();
    const accounts = await db.accounts();
    const reading = accounts.filter((a) => a.requested).length + jobs.filter((j) => j.status === 'new').length;
    const changing = jobs.filter((j) => j.status === 'active' && j.waiting > 0).length;
    const waitingFor = [reading > 0 ? 'reading the account' : '', changing > 0 ? `the changes of ${plural(changing, 'job')}` : ''].filter(Boolean).join(' and ');
    const limit = await limitNote(waitingFor ? `What is waiting (${waitingFor}) carries on` : '');
    const jobRows = jobs
      .map((j) => {
        const [text, tone] = STATUS_TEXT[j.status];
        const flag = j.flagged > 0 ? ` ${pill(`${j.flagged} need a look`, 'bad')}` : '';
        return `<tr><td><a href="/bids/${j.id}" style="font-weight:600;color:var(--text)">${esc(j.name)}</a><div class="muted small">${KIND_LABEL[j.kind]} · <span class="num">${esc(showAccount(j.account))}</span> · ${fmtDate(j.created_at)}</div></td>
<td>${pill(text, tone)}${flag}</td><td class="num">${j.targets}</td><td class="num">${j.waiting}</td><td><a class="btn mini" href="/bids/${j.id}">Open</a></td></tr>`;
      })
      .join('');
    const accountRows = accounts
      .map(
        (a) => `<tr><td class="num" style="font-weight:600">${esc(showAccount(a.account))}</td><td class="num">${a.ads.toLocaleString('en-US')}</td>
<td>${a.synced_at ? fmtDate(a.synced_at) : '<span class="muted">not read yet</span>'}${a.requested ? ` ${pill(limit ? "waiting for Google's limit" : 'reading within a minute', limit ? 'warn' : 'n')}` : ''}${a.error ? `<div class="small" style="color:var(--bad)">Could not be read: ${esc(a.error)}</div>` : ''}${a.note ? `<div class="muted small">${esc(a.note)}</div>` : ''}</td>
<td><form class="inline" method="post" action="/bids/sync"><input type="hidden" name="account" value="${esc(a.account)}"><button class="mini"${a.requested ? ' disabled' : ''}>Read again</button></form></td></tr>`,
      )
      .join('');
    return page(
      'Bids',
      'bids',
      `${head('Bids', 'Change bids, pause ads or turn them back on by URL, from a file. Nothing reaches Google Ads before you press Apply on a job.', `<a class="btn" href="/bids/new">${icon('plus')}New job</a>`, { icon: 'sliders' })}
${message ? `<div class="note ok">${esc(message)}</div>` : ''}${limit}
<div class="bento">
${tile(`<h2>Jobs</h2>${jobs.length === 0 ? '<p class="muted">No job yet. A job is one file for one account.</p>' : `<div class="scroll"><table><thead><tr><th>Job</th><th>Status</th><th class="num">Changes</th><th class="num">Still to do</th><th></th></tr></thead><tbody>${jobRows}</tbody></table></div>`}`)}
${tile(
  `<h2>Accounts</h2><p class="muted small" style="margin-top:0">For each account the tool stores which ad shows which URL and where that ad's bid lives. Reading an account takes 2 of Google's daily operations, however many ads it has. A new job reads its account by itself; read it again whenever the account has new ads.</p>
<form class="row" method="post" action="/bids/sync" style="margin-bottom:12px"><input type="text" name="account" placeholder="Account ID, e.g. 197-844-9758" aria-label="Account ID to read" style="max-width:280px" required><button class="mini">Read this account</button></form>
${accounts.length === 0 ? '<p class="muted">No account read yet.</p>' : `<div class="scroll"><table><thead><tr><th>Account</th><th class="num">Ad URLs stored</th><th>Last read</th><th></th></tr></thead><tbody>${accountRows}</tbody></table></div>`}`,
)}
${tile(
  `<h2>How a URL is matched and what is changed</h2>
<ul class="small" style="margin:0;padding-left:18px;line-height:1.7">
<li>A URL is compared with the final URL of the account's ads, ignoring http/https, "www.", a final "/" and anything after "?". Letter case in the path matters.</li>
<li>A bid file changes Search campaigns only; Display campaigns are left alone. <b>Maximize Clicks</b> campaign: the campaign's maximum CPC bid limit is changed. <b>Manual CPC</b>: the ad group's default bid. Other strategies, a shared (portfolio) strategy and a campaign without a limit are left alone and listed.</li>
<li>You are asked before anything is changed when other URLs share the bid, when the file's current bid is not the bid in Google Ads, when a URL is in more than one place, or when the file gives different bids for one bid.</li>
<li><b>In steps</b>: each step changes the bid by at most the percentage you set, with the days you set between steps. If the bid is changed by hand in Google Ads meanwhile, that change stops and is flagged.</li>
<li><b>Pause</b>: the ad of the URL is paused. If it is the campaign's only ad, the campaign is paused instead; if every ad of a campaign is on the list, the ads and the campaign are paused. <b>Turn on</b>: the URL&#39;s ad is enabled if it is paused, and its campaign if that is paused, whoever paused them. You are asked first when turning on a campaign would bring back other URLs.</li>
</ul>`,
)}</div>`,
    );
  }

  async function newPage(values: Record<string, string | undefined>, problems: string[]): Promise<string> {
    const accounts = await knownAccounts();
    const v: Record<string, string | undefined> = { kind: 'bids', increase: DEFAULT_BID_SETTINGS.increase, decrease: DEFAULT_BID_SETTINGS.decrease, stepPercent: String(DEFAULT_BID_SETTINGS.stepPercent), gapDays: String(DEFAULT_BID_SETTINGS.gapDays), ...values };
    const radio = (name: string, value: string, label: string) => `<label><input type="radio" name="${name}" value="${value}"${v[name] === value ? ' checked' : ''} required> <span>${label}</span></label>`;
    return page(
      'New job',
      'bids',
      `${head('New job', 'One file for one account. The account is read first; then you see what would change and decide.', '', { icon: 'plus', eyebrow: '<a href="/bids">Bids</a> / New job' })}${problemsBox(problems)}
<form method="post" action="/bids/new" style="display:contents"><div class="bento">
${tile(
  `<h2>Job</h2><div class="fields">
<div><label for="account">Ad account</label><input type="text" id="account" name="account" value="${esc(v.account ?? '')}" list="accounts" placeholder="e.g. 197-844-9758" required><datalist id="accounts">${accounts.map((a) => `<option value="${esc(showAccount(a))}">`).join('')}</datalist><p class="hint">The Google Ads account ID under the MCC.</p></div>
<div><label for="name">Job name</label><input type="text" id="name" name="name" value="${esc(v.name ?? '')}" required><p class="hint">For your own reference, e.g. "Revenue list 5 Dec".</p></div>
<div class="wide"><label>What the file is</label><div class="radio">${(Object.keys(KIND_LABEL) as JobKind[]).map((k) => radio('kind', k, `<b>${KIND_LABEL[k]}</b>`)).join('')}</div>
<p class="hint">${(Object.keys(KIND_LABEL) as JobKind[]).map((k) => `${KIND_LABEL[k]}: ${KIND_HINT[k]}`).join('<br>')}</p></div></div>`,
)}
${tile(
  `<h2>File</h2><div class="row" style="gap:14px;align-items:flex-start"><span class="iconbox soft">${icon('up', 20)}</span><div style="flex:1;min-width:200px"><label for="file">CSV file</label><input type="file" id="file" accept=".csv,text/csv"><p class="hint">Bids as plain numbers in the account's currency (4 or 4.50).</p></div></div>
<div style="margin-top:14px"><label for="csv">Rows</label><textarea id="csv" name="csv" placeholder="Choose a file above, or paste the CSV here (first line: Final URL,Current bid,New bid)">${esc(v.csv ?? '')}</textarea></div>`,
)}
${tile(
  `<h2>How bids are changed</h2><p class="muted small" style="margin-top:0">Only used for a bid file.</p><div class="fields">
<div><label>Bids going up</label><div class="radio">${radio('increase', 'once', 'At once')}${radio('increase', 'steps', 'In steps')}</div></div>
<div><label>Bids going down</label><div class="radio">${radio('decrease', 'once', 'At once')}${radio('decrease', 'steps', 'In steps')}</div></div>
<div><label for="stepPercent">Largest step (%)</label><input type="text" id="stepPercent" name="stepPercent" value="${esc(v.stepPercent)}"><p class="hint">Of the bid at that moment. 1 to ${MAX_STEP_PERCENT}. At 20%, a bid of 2 goes to 5 as 2.40, 2.88, 3.46, 4.15, 4.98, 5.00.</p></div>
<div><label for="gapDays">Days between steps</label><input type="text" id="gapDays" name="gapDays" value="${esc(v.gapDays)}"><p class="hint">1 to ${MAX_GAP_DAYS}. The first step is made as soon as you press Apply.</p></div></div>`,
)}
${tile(
  `<div class="row between"><div style="min-width:0;flex:1"><div class="lbl">Next</div><div class="title2" style="font-size:18px">Creating the job changes nothing in Google Ads. You get a preview and decide there.</div></div><div class="row"><button class="white">${icon('check')}Create job and preview</button></div></div>`,
  'accent',
)}</div></form>
<script>
document.getElementById('file').addEventListener('change', function () {
  var f = this.files[0]; if (!f) return;
  var r = new FileReader(); r.onload = function () { document.getElementById('csv').value = r.result; }; r.readAsText(f);
});
</script>`,
    );
  }

  async function jobPage(job: JobRow, message: string, problems: string[], refreshScript: string): Promise<string> {
    const targets = await db.targets(job.id);
    const rows = await db.rows(job.id);
    const [statusText, statusTone] = STATUS_TEXT[job.status];
    const s = job.settings;
    const linked = new Set(targets.flatMap((t) => t.urls));
    const leftOut = rows.filter((r) => r.problem || !linked.has(r.url));
    const leftOutTable =
      leftOut.length === 0
        ? ''
        : tile(
            `<h2>Rows nothing is done for <span class="muted" style="font-weight:400">(${leftOut.length})</span></h2><div class="scroll" style="max-height:340px;overflow-y:auto"><table><thead><tr><th class="num">Row</th><th>URL</th><th>Why</th></tr></thead><tbody>${leftOut
              .slice(0, 500)
              .map((r) => `<tr><td class="num">${r.row_number}</td><td class="small" style="word-break:break-all">${esc(r.url)}</td><td class="small">${esc(r.problem || r.outcome || 'no change proposed')}</td></tr>`)
              .join('')}</tbody></table></div>${leftOut.length > 500 ? '<p class="muted small">The first 500. The report has every row.</p>' : ''}`,
          );
    const settingsLine =
      job.kind === 'bids'
        ? `Bids going up: <b>${s.increase === 'steps' ? `in steps of at most ${s.stepPercent}%, ${plural(s.gapDays, 'day')} apart` : 'at once'}</b>. Bids going down: <b>${s.decrease === 'steps' ? `in steps of at most ${s.stepPercent}%, ${plural(s.gapDays, 'day')} apart` : 'at once'}</b>.`
        : '';
    const downloads = `<a class="btn quiet" href="/bids/${job.id}/report.csv">${icon('down')}Report (CSV)</a>${job.applied_at ? `<a class="btn quiet" href="/bids/${job.id}/log.csv">${icon('down')}Change log (CSV)</a>` : ''}`;
    const action = (name: string, label: string, cls = '') => `<form class="inline" method="post" action="/bids/${job.id}/action"><input type="hidden" name="action" value="${name}"><button class="${cls}">${label}</button></form>`;
    const top = `${head(job.name, `${KIND_LABEL[job.kind]} · account <span class="num">${esc(showAccount(job.account))}</span> · created ${fmtDate(job.created_at)}`, `${pill(statusText, statusTone)}`, { icon: 'sliders', eyebrow: '<a href="/bids">Bids</a> / Job ' + job.id })}
${message ? `<div class="note ok">${esc(message)}</div>` : ''}${problems.length > 0 ? `<div class="note bad"><b>Not applied.</b><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}`;

    if (job.status === 'new') {
      const limit = await limitNote('The account is read');
      if (limit) {
        return page(job.name, 'bids', `${top}${limit}<div class="bento">${tile(`<h2>Waiting to read the account</h2><p>Account <span class="num">${esc(showAccount(job.account))}</span> is read as soon as Google allows requests again; then the ${plural(rows.length, 'row')} of the file are matched and the preview appears here.</p><div class="row">${action('delete', 'Delete this job', 'quiet')}</div>`)}</div>`);
      }
      return page(
        job.name,
        'bids',
        `${top}<div class="bento">${tile(`<h2>Reading the account</h2><p>The worker reads account <span class="num">${esc(showAccount(job.account))}</span> within about a minute (2 of Google's daily operations), then matches the ${plural(rows.length, 'row')} of the file. If Google's daily limit is used up, this waits for it.</p><p class="muted small" id="auto-update" data-working="1">This page updates by itself.</p><div class="row">${action('delete', 'Delete this job', 'quiet')}</div>`)}</div>${refreshScript}`,
      );
    }
    if (job.status === 'error') {
      return page(job.name, 'bids', `${top}<div class="bento">${tile(`<h2>The job could not be prepared</h2><p>${esc(job.note)}</p><p class="muted small">Nothing was changed in Google Ads. Check the account ID, then create the job again.</p><div class="row">${action('delete', 'Delete this job', 'quiet')}</div>`)}</div>`);
    }

    if (job.status === 'review') {
      const proposed = targets.filter((t) => t.state === 'preview');
      const flagged = proposed.filter((t) => t.issues.length > 0);
      const ready = proposed.filter((t) => t.issues.length === 0);
      const untouched = targets.filter((t) => t.state !== 'preview');
      const whatCell = (t: TargetRow) => (isBid(t) ? `${TARGET_LABEL[t.kind]}<div class="muted small">${strategyName(t.kind === 'campaign_bid' ? 'TARGET_SPEND' : 'MANUAL_CPC')}</div>` : TARGET_LABEL[t.kind]);
      const bidCells = (t: TargetRow) => (job.kind === 'bids' ? `<td class="num">${money(t.live_micros)}</td><td class="num">${t.target_micros === null ? '<span class="muted">you choose</span>' : `<b>${money(t.target_micros)}</b>`}<div class="muted small">${esc(stepsText(t, s, t.target_micros))}</div></td>` : '');
      const bidHead = job.kind === 'bids' ? '<th class="num">Bid now</th><th class="num">New bid</th>' : '';
      const flaggedRows = flagged
        .map((t) => {
          const choice = t.issues.includes('conflict') ? `<select name="c_${t.id}" aria-label="New bid for ${esc(t.campaign_name)}" style="margin-top:6px;min-width:130px"><option value="">— which bid —</option>${t.choices.map((c) => `<option value="${c}">${money(c)}</option>`).join('')}</select>` : '';
          return `<tr><td>${place(t)}<div style="margin-top:4px">${urlList(t.urls)}</div></td><td>${whatCell(t)}</td>${bidCells(t)}
<td class="small">${t.issues.map((i) => `<div>${esc(issueText(t, i))}</div>`).join('')}</td>
<td><select name="d_${t.id}" class="decision" aria-label="Decision for ${esc(t.campaign_name)}" style="min-width:130px"><option value="">— choose —</option><option value="apply">Apply</option><option value="skip">Skip</option></select>${choice}</td></tr>`;
        })
        .join('');
      const readyRows = ready.map((t) => `<tr><td>${place(t)}<div style="margin-top:4px">${urlList(t.urls)}</div></td><td>${whatCell(t)}</td>${bidCells(t)}</tr>`).join('');
      const untouchedRows = untouched.map((t) => `<tr><td>${place(t)}</td><td>${whatCell(t)}</td><td class="small">${esc(t.reason)}</td></tr>`).join('');
      const operations = proposed.length;
      return page(
        job.name,
        'bids',
        `${top}<form method="post" action="/bids/${job.id}/action" style="display:contents"><input type="hidden" name="action" value="apply"><div class="bento">
${tile(
  `<div class="row between"><div style="min-width:0;flex:1"><div class="lbl">Preview: nothing has been changed</div><div class="title2" style="font-size:18px">${plural(proposed.length, 'change')} proposed for ${plural(rows.length, 'row')} of the file${flagged.length > 0 ? `; ${flagged.length} need your decision` : ''}.</div>
<div class="small" style="margin-top:6px;opacity:.9">${settingsLine} ${job.kind === 'bids' && (s.increase === 'steps' || s.decrease === 'steps') ? `Each step is one operation per change; the first is made right after Apply.` : `About ${plural(operations, 'operation')} of Google's daily limit, plus 1 to 3 to read the live values first.`} Account read ${fmtDate(job.previewed_at)}.</div></div>
<div class="row"><button class="white"${proposed.length === 0 ? ' disabled title="Nothing to apply"' : ''}>${icon('check')}Apply</button></div></div>`,
  'accent',
)}
${
  flagged.length > 0
    ? tile(
        `<div class="row between"><h2 style="margin:0">Needs your decision <span class="muted" style="font-weight:400">(${flagged.length})</span></h2><div class="row"><button type="button" class="mini" data-all="apply">Set all to Apply</button><button type="button" class="mini" data-all="skip">Set all to Skip</button></div></div>
<div class="scroll" style="margin-top:10px"><table><thead><tr><th>Where</th><th>What</th>${bidHead}<th>Why you are asked</th><th>Your decision</th></tr></thead><tbody>${flaggedRows}</tbody></table></div>`,
      )
    : ''
}
${ready.length > 0 ? tile(`<h2>Ready <span class="muted" style="font-weight:400">(${ready.length})</span></h2><div class="scroll" style="max-height:520px;overflow-y:auto"><table><thead><tr><th>Where</th><th>What</th>${bidHead}</tr></thead><tbody>${readyRows}</tbody></table></div>`) : ''}
${untouched.length > 0 ? tile(`<h2>Left as it is <span class="muted" style="font-weight:400">(${untouched.length})</span></h2><div class="scroll"><table><thead><tr><th>Where</th><th>What</th><th>Why</th></tr></thead><tbody>${untouchedRows}</tbody></table></div>`) : ''}
${leftOutTable}
</div></form>
<div class="row" style="margin-top:14px">${action('reread', 'Read the account again and redo this preview', 'quiet')}${downloads}${action('delete', 'Delete this job', 'quiet')}</div>
<script>
document.querySelectorAll('[data-all]').forEach(function (b) {
  b.addEventListener('click', function () { document.querySelectorAll('select.decision').forEach(function (s) { s.value = b.getAttribute('data-all'); }); });
});
</script>`,
      );
    }

    // Applied: progress.
    const counts = (state: TargetRow['state']) => targets.filter((t) => t.state === state).length;
    const attention = targets.filter((t) => t.state === 'stopped' || t.state === 'failed');
    const nextDue = targets.filter((t) => t.state === 'waiting' && t.next_at).map((t) => t.next_at!.getTime()).sort((a, b) => a - b)[0];
    const dueNow = job.status === 'active' && nextDue !== undefined && nextDue <= Date.now() + 60_000;
    const limit = await limitNote(dueNow ? 'The changes that are due are made' : '');
    const working = dueNow && !limit;
    const progressRows = [...attention, ...targets.filter((t) => t.state === 'waiting'), ...targets.filter((t) => !['stopped', 'failed', 'waiting'].includes(t.state))]
      .map((t) => {
        const [text, tone] = STATE_TEXT[t.state];
        const bid = job.kind === 'bids' ? `<td class="num">${money(t.live_micros)}</td><td class="num">${money(t.last_set_micros ?? (t.state === 'done' ? t.target_micros : t.live_micros))}</td><td class="num"><b>${money(t.target_micros)}</b></td><td class="num">${t.steps_done}</td>` : '';
        const next = t.state === 'waiting' && t.next_at ? (t.next_at.getTime() <= Date.now() ? (limit ? "when Google's limit allows" : 'within a minute') : fmtDate(t.next_at)) : '';
        return `<tr><td>${place(t)}<div style="margin-top:4px">${urlList(t.urls)}</div></td><td>${TARGET_LABEL[t.kind]}</td>${bid}<td>${pill(text, tone)}${next ? `<div class="muted small">next: ${next}</div>` : ''}${t.reason ? `<div class="${t.state === 'stopped' || t.state === 'failed' ? 'small" style="color:var(--bad)' : 'muted small'}">${esc(t.reason)}</div>` : ''}</td></tr>`;
      })
      .join('');

    return page(
      job.name,
      'bids',
      `${top}${limit}<div class="bento">
${tile(
  `<div class="row between"><div style="min-width:0;flex:1"><h2 style="margin:0">${job.status === 'active' ? 'In progress' : statusText}</h2>
<p style="margin:6px 0 0">${counts('done')} done · ${counts('waiting')} on their way · ${counts('skipped')} not changed${counts('replaced') > 0 ? ` · ${counts('replaced')} replaced by a newer job` : ''}${attention.length > 0 ? ` · <b style="color:var(--bad)">${attention.length} need a look</b>` : ''}</p>
<p class="muted small" style="margin:4px 0 0">${settingsLine}${job.status === 'active' && nextDue !== undefined ? ` Next step: ${nextDue <= Date.now() ? (limit ? "when Google's limit allows" : 'within a minute') : fmtDate(new Date(nextDue))}.` : ''} Applied ${fmtDate(job.applied_at)}.</p>
<p class="muted small" id="auto-update" data-working="${working ? '1' : '0'}" style="margin:4px 0 0">${working ? 'This page updates by itself while a change is due.' : ''}</p></div>
<div class="row">${job.status === 'active' ? action('stop', 'Stop this job', 'quiet') : ''}</div></div>`,
)}
${tile(`<h2>Changes</h2><div class="scroll" style="max-height:640px;overflow-y:auto"><table><thead><tr><th>Where</th><th>What</th>${job.kind === 'bids' ? '<th class="num">Bid before</th><th class="num">Bid set</th><th class="num">New bid</th><th class="num">Steps</th>' : ''}<th>State</th></tr></thead><tbody>${progressRows}</tbody></table></div>`)}
${leftOutTable}</div>
<div class="row" style="margin-top:14px">${downloads}${job.status !== 'active' ? action('delete', 'Delete this job', 'quiet') : ''}</div>${working ? refreshScript : ''}`,
    );
  }

  async function reportCsv(job: JobRow): Promise<string> {
    const targets = await db.targets(job.id);
    const rows = await db.rows(job.id);
    const out: (string | number | null)[][] = [['Row', 'Final URL', 'Current bid (file)', 'New bid (file)', 'Where', 'What', 'Bid before', 'Bid set', 'Target bid', 'Steps made', 'State', 'Note']];
    for (const r of rows) {
      const mine = targets.filter((t) => t.urls.includes(r.url));
      if (r.problem || mine.length === 0) {
        out.push([r.row_number, r.url, money(r.current_micros), money(r.new_micros), '', '', '', '', '', '', 'Nothing done', r.problem || r.outcome]);
        continue;
      }
      for (const t of mine) {
        out.push([
          r.row_number, r.url, money(r.current_micros), money(r.new_micros), [t.campaign_name, t.ad_group_name, t.ad_id ? `ad ${t.ad_id}` : ''].filter(Boolean).join(' › '), TARGET_LABEL[t.kind],
          money(t.live_micros), money(t.last_set_micros), money(t.target_micros), t.steps_done, STATE_TEXT[t.state][0], [t.reason, ...(t.state === 'preview' ? t.issues.map((i) => ISSUE_TEXT[i]) : [])].filter(Boolean).join(' | '),
        ]);
      }
    }
    return toCsv(out);
  }

  return async function handle(req: BidsRequest): Promise<void> {
    const { path, method } = req;
    if (path === '/bids' && method === 'GET') return req.send(200, await listPage(req.q('msg')));
    if (path === '/bids/sync' && method === 'POST') {
      const account = AppDb.accountKey((await req.form()).account ?? '');
      if (account.length !== 10) req.fail(400, 'Not a Google Ads account ID');
      await db.requestSync(account);
      log(`bids: account ${account}: read again asked for`);
      return req.redirect(`/bids?msg=${encodeURIComponent(`Account ${showAccount(account)} will be read within about a minute.`)}`);
    }
    if (path === '/bids/new') {
      if (method === 'GET') return req.send(200, await newPage({}, []));
      const form = await req.form();
      const problems: string[] = [];
      const account = AppDb.accountKey(form.account ?? '');
      if (account.length !== 10) problems.push('Ad account: a Google Ads account ID has 10 digits.');
      const name = (form.name ?? '').trim();
      if (!name) problems.push('Job name: give the job a name.');
      const kind = form.kind as JobKind;
      if (!['bids', 'pause', 'enable'].includes(kind)) problems.push('What the file is: choose Bid changes, Pause or Turn on.');
      const parsed = parseBidSettings(form);
      if (kind === 'bids') problems.push(...parsed.problems);
      const csv = form.csv ?? '';
      const file = csv.trim() && ['bids', 'pause', 'enable'].includes(kind) ? readBidFile(csv, kind) : { problems: csv.trim() ? [] : ['File: choose a CSV file or paste the rows.'], rows: [] };
      problems.push(...file.problems.map((p) => `File: ${p}.`));
      if (problems.length > 0) return req.send(400, await newPage(form, problems));
      const id = await db.createJob(account, kind, name.slice(0, 120), kind === 'bids' ? parsed.settings : DEFAULT_BID_SETTINGS, file.rows);
      log(`bids: job ${id} "${name}" created (${kind}, account ${account}, ${file.rows.length} rows)`);
      return req.redirect(`/bids/${id}`);
    }
    const match = path.match(/^\/bids\/(\d+)(\/action|\/report\.csv|\/log\.csv)?$/);
    if (!match) req.fail(404, 'Not found');
    const job = await db.job(Number(match![1]));
    if (!job) req.fail(404, 'Job not found');
    const sub = match![2] ?? '';
    const csvHeaders = (file: string) => ({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${file}"` });
    if (sub === '' && method === 'GET') return req.send(200, await jobPage(job!, req.q('msg'), [], req.refreshScript));
    if (sub === '/report.csv' && method === 'GET') return req.send(200, await reportCsv(job!), csvHeaders(`bids-job-${job!.id}-report.csv`));
    if (sub === '/log.csv' && method === 'GET') {
      const rows = await db.logRows(job!.id);
      return req.send(200, toCsv([['When (UTC)', 'Where', 'What', 'Bid before', 'Bid after', 'Result'], ...rows.map((l) => [new Date(l.at).toISOString().replace('T', ' ').slice(0, 19), l.label, l.action, money(l.old_micros), money(l.new_micros), l.result])]), csvHeaders(`bids-job-${job!.id}-log.csv`));
    }
    if (sub === '/action' && method === 'POST') {
      const form = await req.form();
      const to = (message: string) => req.redirect(`/bids/${job!.id}?msg=${encodeURIComponent(message)}`);
      if (form.action === 'apply') {
        const decisions = new Map<number, string>();
        const picked = new Map<number, number>();
        for (const [key, value] of Object.entries(form)) {
          if (key.startsWith('d_') && value) decisions.set(Number(key.slice(2)), value);
          if (key.startsWith('c_') && value) picked.set(Number(key.slice(2)), Number(value));
        }
        const problems = await applyJob(app, job!.id, decisions, picked);
        if (problems.length > 0) return req.send(400, await jobPage((await db.job(job!.id))!, '', problems, req.refreshScript));
        return to('Applied. The worker makes the changes within about a minute; this page shows each one.');
      }
      if (form.action === 'reread') {
        if (job!.status !== 'review') return to('Nothing changed: only a job that waits for you can be previewed again.');
        await db.setJob(job!.id, 'new');
        log(`bids: job ${job!.id}: account to be read again, preview to be redone`);
        return to('The account will be read again within about a minute, and this preview redone. Your decisions on this page are not kept.');
      }
      if (form.action === 'stop') {
        if (job!.status !== 'active') return to('Nothing changed: this job is not in progress.');
        const left = await stopJob(app, job!.id);
        return to(`Stopped. ${plural(left, 'change')} will not be finished; what was already changed stays.`);
      }
      if (form.action === 'delete') {
        if (job!.status === 'active') return to('Nothing changed: stop the job first.');
        await db.deleteJob(job!.id);
        log(`bids: job ${job!.id}: deleted by you`);
        return req.redirect(`/bids?msg=${encodeURIComponent(`Job "${job!.name}" deleted from the list. Nothing was changed in Google Ads by deleting it.`)}`);
      }
      req.fail(400, 'Unknown action');
    }
    req.fail(405, 'Method not allowed');
  };
}
