// The dashboard: plain server-rendered pages over node:http. One password, one signed session cookie.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { AppDb, type CampaignRow, type RunDb, type RunRow } from './db.ts';
import { readInput, toCsv } from './csv.ts';
import { reportRows } from './report.ts';
import { cleanThemes, OTHER_THEME } from './grouping.ts';
import { DAILY_SYNC_DAYS, STOPPED_STATUS } from './engine.ts';
import { DEFAULT_SETTINGS, MAX_SPEED, SPEED_CHOICES, mainFirst, parseSettings, parseSpeed, settingsToForm, speedFor, speedOf, type RunSettings, type SpeedChoice } from './settings.ts';
import { listProblems, loadLists, namesOf, type Lists } from './lists.ts';
import { big, brand, dot, esc, fmtDate, fmtDay, head, icon, kv, metaLine, page, pill, plural, problemsBox, ring, searchBox, settingsFields, showAccount, showDomain, statusChip, statusTone, tile } from './views.ts';
import { log } from './log.ts';

import { bidsPages } from './bidsweb.ts';

export interface WebOptions {
  password: string;
  secret?: string;
}

const SESSION_DAYS = 30;
const MAX_BODY = 40 * 1024 * 1024;
const REVIEW_PAGE_SIZE = 20; // campaigns per page of the structure; one of them is open at a time
const CAMPAIGNS_PAGE_SIZE = 50;
const RUNS_PAGE_SIZE = 50;

type Form = Record<string, string>;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// The run page fetches itself and swaps in the new content, so progress shows without a reload.
// It does this only while the worker has something in progress, and at most RUN_PAGE_REFRESH_MAX_REQUESTS
// times per page load (15 minutes with the tab in view); after that the user reloads the page. A page that shows nothing in progress keeps
// checking for RUN_PAGE_REFRESH_GRACE_MINUTES (a button was perhaps just clicked and the worker picks it
// up within a minute), then stops. Hidden tabs are skipped; it also stops when the session has ended.
export const RUN_PAGE_REFRESH_SECONDS = 30;
export const RUN_PAGE_REFRESH_MAX_REQUESTS = 30;
export const RUN_PAGE_REFRESH_MAX_MINUTES = (RUN_PAGE_REFRESH_SECONDS * RUN_PAGE_REFRESH_MAX_REQUESTS) / 60;
export const RUN_PAGE_REFRESH_GRACE_MINUTES = 2;

// Is the worker doing something by itself that is worth watching? Not while the run waits for the user,
// has stopped, is uploaded, or waits for Google's daily limit (hours). Anything else counts as working,
// including "Error (will retry next minute)"; the request limit ends that.
export function runIsWorking(status: string, waiting: string | null): boolean {
  if (waiting) return false;
  return !/^(Stopped|Uploaded|Pilot uploaded|Nothing was uploaded|Waiting: )/.test(status);
}

// The first two checks come sooner (a button was probably just clicked): after 5 and 15 seconds.
export const RUN_PAGE_REFRESH_EARLY_SECONDS = [5, 10];

export const RUN_PAGE_REFRESH_SCRIPT = `<script>
(function () {
  var requests = 0, lastWorking = Date.now(), lastCheck = 0, stopped = false, timer = null, early = [${RUN_PAGE_REFRESH_EARLY_SECONDS.join(', ')}];
  function marker() { return document.getElementById('auto-update'); }
  function stop(text) { stopped = true; clearTimeout(timer); var m = marker(); if (m && text) m.textContent = text; }
  function plan() { if (stopped) return; clearTimeout(timer); timer = setTimeout(check, (early.length ? early.shift() : ${RUN_PAGE_REFRESH_SECONDS}) * 1000); }
  function check() {
    if (stopped) return;
    if (document.hidden) return plan();
    var m = marker();
    if (m && m.dataset.working === '1') lastWorking = Date.now();
    if (requests >= ${RUN_PAGE_REFRESH_MAX_REQUESTS}) return stop('Auto-update stopped after ${RUN_PAGE_REFRESH_MAX_REQUESTS} updates (${RUN_PAGE_REFRESH_MAX_MINUTES} minutes). Reload the page yourself to see progress.');
    if (Date.now() - lastWorking > ${RUN_PAGE_REFRESH_GRACE_MINUTES} * 60000) return stop('Auto-update is off: nothing is in progress. Reload the page to check again.');
    requests++; lastCheck = Date.now();
    fetch(location.href, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.redirected) { stop(''); return null; }
      return r.ok ? r.text() : null;
    }).then(function (html) {
      if (!html) return;
      var next = new DOMParser().parseFromString(html, 'text/html').querySelector('main');
      var now = document.querySelector('main');
      var active = document.activeElement;
      var busy = (active && now && now.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) || (now && now.querySelector('details.menu[open]'));
      if (next && now && !busy && next.innerHTML !== now.innerHTML) now.innerHTML = next.innerHTML;
    }).catch(function () {}).then(plan);
  }
  // Back on this tab after being away: look at once instead of waiting for the next turn. Time spent away
  // does not count as "nothing in progress".
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || stopped) return;
    lastWorking = Date.now();
    if (Date.now() - lastCheck > 3000) check();
  });
  plan();
})();
</script>`;

export function createWeb(app: AppDb, options: WebOptions): Server {
  const secret = options.secret || createHash('sha256').update(`campaign-builder:${options.password}`).digest('hex');
  const sign = (value: string) => createHmac('sha256', secret).update(value).digest('hex');
  const sessionCookie = () => {
    const expires = String(Date.now() + SESSION_DAYS * 24 * 3600 * 1000);
    return `${expires}.${sign(expires)}`;
  };
  const signedIn = (req: IncomingMessage): boolean => {
    const raw = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith('cb='))?.slice(3) ?? '';
    const [expires, mac] = raw.split('.');
    if (!expires || !mac || Number(expires) < Date.now()) return false;
    return safeEqual(mac, sign(expires));
  };
  const failures: number[] = []; // times of failed sign-ins (all visitors together)
  const bids = bidsPages(app);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const secure = req.headers['x-forwarded-proto'] === 'https';
    const send = (status: number, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...headers });
      res.end(body);
    };
    const redirect = (to: string, headers: Record<string, string> = {}) => send(303, '', { location: to, ...headers });
    const q = (name: string) => url.searchParams.get(name) ?? '';

    if (path === '/health') return send(200, 'ok', { 'content-type': 'text/plain' });

    // A form may only be posted from the dashboard itself.
    if (method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !sameHost(origin, req.headers.host)) throw new HttpError(403, 'This form was not sent from the dashboard.');
    } else if (method !== 'GET') throw new HttpError(405, 'Method not allowed');

    if (path === '/login') {
      if (method === 'GET') return send(200, loginPage(''));
      const form = await readForm(req);
      const recent = failures.filter((t) => t > Date.now() - 15 * 60 * 1000);
      if (recent.length >= 10) return send(429, loginPage('Too many wrong passwords. Try again in 15 minutes.'));
      if (!safeEqual(sign(form.password ?? ''), sign(options.password))) {
        failures.push(Date.now());
        await new Promise((r) => setTimeout(r, 500));
        return send(401, loginPage('Wrong password.'));
      }
      return redirect('/', { 'set-cookie': `cb=${sessionCookie()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 24 * 3600}${secure ? '; Secure' : ''}` });
    }
    if (!signedIn(req)) return redirect('/login');
    if (path === '/logout' && method === 'POST') return redirect('/login', { 'set-cookie': 'cb=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });

    // ---------- runs list ----------
    const listView = { filter: q('filter'), search: q('q').trim(), pageNumber: Math.max(1, Number(q('page')) || 1), message: q('msg') };
    if (path === '/' && method === 'GET') return send(200, await overviewPage(listView));

    // ---------- bids ----------
    if (path === '/bids' || path.startsWith('/bids/')) {
      return bids({ path, method, q, send, redirect, form: () => readForm(req), refreshScript: RUN_PAGE_REFRESH_SCRIPT, fail: (status, message) => { throw new HttpError(status, message); } });
    }

    // ---------- speed ----------
    if (path === '/speed' && method === 'GET') return send(200, await speedPage(q('msg')));
    if (path === '/speed/run' && method === 'POST') {
      const form = await readForm(req);
      const run = await app.run(Number(form.run_id));
      if (!run) throw new HttpError(404, 'Run not found');
      const typed = (form.speed ?? '').trim();
      const speed = typed === '' || typed === '0' ? 0 : parseSpeed(typed);
      if (speed === undefined) return send(400, await speedPage('', `Speed of "${run.name}": "${typed}" is not a number of campaigns per hour from 0.01 to ${MAX_SPEED} (at most 2 decimals). Leave it empty for no speed limit.`));
      await app.setRunSpeed(run.id, speed);
      log(`run ${run.id}: speed set to ${speed || 'no limit'}`);
      return redirect(`/speed?msg=${encodeURIComponent(`"${run.name}": ${speed > 0 ? `${speed} campaigns an hour` : 'no speed limit'}. It applies within a minute.`)}`);
    }
    if (path === '/speed/account' && method === 'POST') {
      const form = await readForm(req);
      const account = AppDb.accountKey(form.account ?? '');
      if (account.length !== 10) throw new HttpError(400, 'Not a Google Ads account ID');
      const typed = (form.limit ?? '').trim();
      const limit = typed === '' || typed === '0' ? undefined : parseSpeed(typed);
      if (typed !== '' && typed !== '0' && limit === undefined) return send(400, await speedPage('', `Limit of account ${showAccount(account)}: "${typed}" is not a number of campaigns per hour from 0.01 to ${MAX_SPEED} (at most 2 decimals). Leave it empty for no limit.`));
      await app.setAccountLimit(account, limit);
      log(`account ${account}: speed limit set to ${limit ?? 'none'}`);
      return redirect(`/speed?msg=${encodeURIComponent(`Account ${showAccount(account)}: ${limit ? `at most ${limit} campaigns an hour` : 'no limit'}. It applies within a minute.`)}`);
    }

    // ---------- domains ----------
    if (path === '/domains' && method === 'GET') return send(200, await domainsPage());
    if (path === '/domains/new') {
      if (method === 'GET') return send(200, domainForm('New domain', '/domains/new', '', settingsToForm(DEFAULT_SETTINGS), [], await loadLists(app)));
      const form = await readForm(req);
      const { name, settings, problems } = await readDomainForm(form, undefined);
      if (problems.length > 0) return send(400, domainForm('New domain', '/domains/new', form.name ?? '', form, problems, await loadLists(app)));
      await app.createDomain(name, settings);
      return redirect('/domains');
    }
    const domainMatch = path.match(/^\/domains\/(\d+)$/);
    if (domainMatch) {
      const domain = await app.domain(Number(domainMatch[1]));
      if (!domain) throw new HttpError(404, 'Domain not found');
      const action = `/domains/${domain.id}`;
      if (method === 'GET') return send(200, domainForm(`Domain: ${domain.name}`, action, domain.name, settingsToForm({ ...DEFAULT_SETTINGS, ...domain.defaults }), [], await loadLists(app)));
      const form = await readForm(req);
      const { name, settings, problems } = await readDomainForm(form, domain.id);
      if (problems.length > 0) return send(400, domainForm(`Domain: ${domain.name}`, action, form.name ?? '', form, problems, await loadLists(app)));
      await app.updateDomain(domain.id, name, settings);
      return redirect('/domains');
    }

    // ---------- new run ----------
    if (path === '/runs/new') {
      if (method === 'GET') {
        const domains = await app.domains();
        // "Duplicate run": the form opens with another run's settings.
        const source = q('from') ? await app.run(Number(q('from'))) : undefined;
        if (q('from') && !source) throw new HttpError(404, 'Run not found');
        const domain = domains.find((d) => (source ? d.id === source.domain_id : String(d.id) === q('domain')));
        if (!domain) return send(200, pickDomainPage(domains));
        const values = settingsToForm(source ? { ...DEFAULT_SETTINGS, ...source.settings } : { ...DEFAULT_SETTINGS, ...domain.defaults });
        delete values.review; // asked on every run, never pre-filled (the upload speed has no field in a domain's defaults either)
        const note = source ? `Settings copied from "${source.name}". Choose the new file and check the campaign name pattern: Google does not allow two campaigns with the same name in one account.` : '';
        return send(200, runForm(domain.id, domain.name, { ...values, name: '' }, '', [], false, await loadLists(app), note));
      }
      const form = await readForm(req);
      const domain = await app.domain(Number(form.domain_id));
      if (!domain) throw new HttpError(400, 'Domain not found');
      const parsed = parseSettings(form, true);
      const settings = parsed.settings;
      // "Check the file" works before a speed is chosen (its result shows what each speed means); "Start run" needs one.
      const problems = form.step === 'start' ? parsed.problems : parsed.problems.filter((p) => p !== 'Upload speed: choose Gentle, Steady, Full or Custom');
      const lists = await loadLists(app);
      problems.push(...listProblems(lists, settings.countries, settings.languages));
      const name = (form.name ?? '').trim();
      if (!name) problems.push('Run name: required');
      const csv = form.csv ?? '';
      const input = csv.trim() ? readInput(csv) : { problems: ['Articles: choose a CSV file or paste the rows'], articles: [], skipped: [] };
      for (const p of input.problems) problems.push(`Articles: ${p}`);
      const earlier = problems.length === 0 ? await app.urlsInEarlierRuns(input.articles.map((a) => a.url)) : [];
      const summary = input.problems.length === 0 ? importSummary(input.articles.length, input.skipped, earlier) + speedSummary(input.articles, settings) : '';
      if (problems.length > 0 || form.step !== 'start') return send(problems.length > 0 ? 400 : 200, runForm(domain.id, domain.name, form, summary, problems, problems.length === 0, lists, ''));
      const runId = await app.createRun(domain.id, name, settings, input.articles, input.skipped);
      log(`run ${runId} created: "${name}" for ${domain.name}, ${input.articles.length} articles, ${input.skipped.length} rows not created`);
      return redirect(`/runs/${runId}`);
    }

    // ---------- one run ----------
    const runMatch = path.match(/^\/runs\/(\d+)(\/review|\/report\.csv|\/action|\/delete)?$/);
    if (runMatch) {
      const run = await app.run(Number(runMatch[1]));
      if (!run) throw new HttpError(404, 'Run not found');
      const sub = runMatch[2] ?? '';
      const view: RunView = { tab: q('tab'), state: q('state'), search: q('q').trim(), pageNumber: Math.max(1, Number(q('page')) || 1), open: q('c'), message: q('msg') };
      if (sub === '' && method === 'GET') return send(200, await runPage(run, view));
      if (sub === '/review' && method === 'GET') {
        // The review pages exist while the run waits for the user; otherwise the same content is the "Ad copy" tab.
        if (!run.waiting) return redirect(`/runs/${run.id}?tab=copy`);
        return send(200, await reviewPage(run, view));
      }
      if (sub === '/delete' && method === 'GET') return send(200, await deletePage(run, ''));
      if (sub === '/report.csv' && method === 'GET') {
        const csv = toCsv(await reportRows(app.forRun(run.id)));
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="run-${run.id}-report.csv"`, 'cache-control': 'no-store' });
        res.end(`﻿${csv}`);
        return;
      }
      if (sub === '/action' && method === 'POST') {
        const form = await readForm(req);
        if (form.action === 'delete') {
          const problem = await requestDelete(run, form);
          if (problem) return send(400, await deletePage(run, problem));
          return redirect(`/?msg=${encodeURIComponent(`"${run.name}" will be deleted within a minute.`)}`);
        }
        const message = await runAction(run, form);
        // Back to where the button was (tab, filter, page). Only a query string of this page is accepted.
        const back = /^\?[A-Za-z0-9_=&%.+~-]*$/.test(form.back ?? '') ? new URLSearchParams(form.back!.slice(1)) : new URLSearchParams();
        back.delete('msg');
        const kept = [...back].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}&`).join('');
        return redirect(`/runs/${run.id}?${kept}msg=${encodeURIComponent(message)}`);
      }
    }
    throw new HttpError(404, 'Page not found');
  }

  // ---------- actions (the dashboard's buttons) ----------
  // May the run be deleted now? Only when the worker has nothing in progress for it: stopped by the user,
  // or with every upload over. A run that is still working, or waiting for the user, has to be stopped first.
  function deletable(run: RunRow, state: Record<string, string>): boolean {
    return state.stopped === '1' || /^(Stopped|Uploaded|Nothing was uploaded)/.test(run.status);
  }

  // Returns a problem to show on the delete page, or '' when the delete was accepted.
  async function requestDelete(run: RunRow, form: Form): Promise<string> {
    const db = app.forRun(run.id);
    const state = await db.state();
    if (state.delete_requested === 'record' || state.delete_requested === 'remove') return '';
    if (!deletable(run, state)) return 'This run is still working. Stop it first, then delete it.';
    if (form.scope !== 'record' && form.scope !== 'remove') return 'Choose what happens to the campaigns in Google Ads.';
    if ((form.confirm ?? '').trim() !== run.name.trim()) return 'The name you typed is not the name of this run. Nothing was deleted.';
    await db.set('delete_requested', form.scope);
    await db.setFinished(false);
    await db.setStatus(form.scope === 'remove' ? 'Deleting: removing the campaigns from Google Ads' : 'Deleting');
    log(`run ${run.id}: delete requested (${form.scope})`);
    return '';
  }

  // Each button only works in the state it belongs to; otherwise it changes nothing and says why.
  async function runAction(run: RunRow, form: Form): Promise<string> {
    const db = app.forRun(run.id);
    const state = await db.state();
    if (state.delete_requested === 'record' || state.delete_requested === 'remove') return 'Nothing changed: this run is being deleted.';
    const campaigns = await db.campaigns();
    const cleared = !run.settings.review || state.approved === '1';
    const stopped = state.stopped === '1';
    const waveReady = (wave: 'pilot' | 'rest') => campaigns.some((c) => c.wave === wave && c.status === 'uploaded' && !c.enabled_at);
    const go = async (key: string, value: string, status: string | undefined, message: string) => {
      await db.set(key, value);
      await db.setFinished(false);
      if (status) await db.setStatus(status);
      log(`run ${run.id}: ${form.action}`);
      return message;
    };
    const asked = async (count: number, message: string) => {
      await db.setFinished(false);
      log(`run ${run.id}: ${form.action} (${count} campaigns)`);
      return message;
    };
    switch (form.action) {
      case 'confirm_themes': {
        if (run.waiting !== 'themes') return 'Nothing changed: the run is not waiting for theme confirmation.';
        const themes = cleanThemes((form.themes ?? '').split('\n'));
        const typed = (form.themes ?? '').split('\n').map((t) => t.trim()).filter(Boolean);
        const dropped = typed.filter((t) => t.toLowerCase() !== OTHER_THEME.toLowerCase() && !themes.some((x) => x.toLowerCase() === t.replace(/[|{}]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()));
        if (dropped.length > 0) return `Nothing changed: these themes are longer than 30 characters: ${dropped.join(', ')}`;
        return go('themes', JSON.stringify(themes), 'Grouping: themes confirmed', `Themes confirmed: ${themes.length} (including "${OTHER_THEME}").`);
      }
      case 'approve':
        if (run.waiting !== 'approve') return 'Nothing changed: the run is not waiting for approval.';
        return go('approved', '1', 'Approved: starting the upload', 'Approved. Campaigns will be created paused.');
      case 'upload_rest':
        if (stopped) return 'Nothing changed: the run is stopped. Resume it first.';
        if (run.settings.pilot === 0 || !cleared || state.grouped !== '1') return 'Nothing changed: "Upload rest" is not available for this run now.';
        if (state.upload_rest === '1') return 'Nothing changed: "Upload rest" was already asked.';
        return go('upload_rest', '1', undefined, 'The rest will be uploaded (paused) once every pilot campaign is done.');
      case 'enable_pilot':
      case 'enable_rest': {
        const wave = form.action === 'enable_pilot' ? 'pilot' : 'rest';
        if (!waveReady(wave)) return 'Nothing changed: there are no uploaded campaigns waiting to be enabled.';
        return go(`enable_${wave}`, 'requested', undefined, 'The campaigns will be enabled within a minute.');
      }
      case 'cancel_enable': {
        // An "Enable pilot" or "Enable rest" click the worker has not carried out yet is taken back.
        const waiting = (['pilot', 'rest'] as const).filter((w) => state[`enable_${w}`] === 'requested');
        if (waiting.length === 0) return 'Nothing changed: no enabling is waiting. If campaigns were already enabled, use Pause campaigns.';
        for (const w of waiting) await db.set(`enable_${w}`, '');
        log(`run ${run.id}: ${form.action}`);
        return 'Cancelled: nothing will be enabled until you press Enable again. Campaigns that are already enabled stay enabled.';
      }
      case 'pause_all': {
        const count = await db.requestCampaigns('pause');
        if (count === 0) return 'Nothing changed: no campaign of this run is enabled.';
        return asked(count, `${plural(count, 'enabled campaign')} will be paused in Google Ads within a minute.`);
      }
      case 'pause_campaign':
      case 'enable_campaign': {
        const request = form.action === 'pause_campaign' ? 'pause' : 'enable';
        const campaign = campaigns.find((c) => c.name === form.name);
        if (!campaign) return 'Nothing changed: that campaign is not in this run.';
        const count = await db.requestCampaigns(request, [campaign.name]);
        if (count === 0) return `Nothing changed: "${campaign.name}" ${request === 'pause' ? 'is not enabled' : 'is not an uploaded, paused campaign'}.`;
        return asked(1, `"${campaign.name}" will be ${request === 'pause' ? 'paused' : 'enabled'} in Google Ads within a minute.`);
      }
      case 'stop':
        if (stopped) return 'Nothing changed: the run is already stopped.';
        return go('stopped', '1', STOPPED_STATUS, 'Stopped. Nothing more is written or uploaded. What is in Google Ads stays as it is.');
      case 'resume':
        if (!stopped) return 'Nothing changed: the run is not stopped.';
        return go('stopped', '0', 'Resuming', 'Resumed. The run carries on within a minute.');
      case 'retry_failed': {
        if (stopped) return 'Nothing changed: the run is stopped. Resume it first.';
        const retried = await db.retryFailed();
        if (retried.campaigns + retried.ads + retried.copy === 0) return 'Nothing changed: nothing has failed.';
        await db.setFinished(false);
        log(`run ${run.id}: retry_failed (${retried.campaigns} campaigns, ${retried.ads} ads, ${retried.copy} articles without copy)`);
        const parts = [retried.campaigns ? plural(retried.campaigns, 'campaign') : '', retried.ads ? plural(retried.ads, 'ad') : '', retried.copy ? `ad copy for ${plural(retried.copy, 'article')}` : ''].filter(Boolean);
        return `Trying again: ${parts.join(', ')}.`;
      }
      case 'refresh':
        if (!campaigns.some((c) => c.status === 'uploaded')) return 'Nothing changed: nothing is uploaded yet.';
        return go('sync_requested', '1', undefined, "Google's review results will be fetched within a minute.");
      case 'toggle_daily_sync': {
        const turnOff = state.daily_sync !== 'off';
        await db.set('daily_sync', turnOff ? 'off' : 'on');
        if (!turnOff) await db.setFinished(false);
        log(`run ${run.id}: daily sync ${turnOff ? 'off' : 'on'}`);
        return turnOff ? 'Daily sync is off for this run. "Refresh now" still works.' : 'Daily sync is on for this run.';
      }
      case 'reserve_now': {
        if (stopped) return 'Nothing changed: the run is stopped. Resume it first.';
        if (state.reserve_now === '1') return 'Nothing changed: this run\'s reserve keywords are already set to be added now.';
        if ((await db.campaignsWithReserve()).length === 0) return 'Nothing changed: no uploaded campaign of this run has reserve keywords to add.';
        return go('reserve_now', '1', undefined, 'This run\'s reserve keywords will be added now, without waiting for the other runs\' campaigns. Its own campaigns still go first.');
      }
      case 'reserve_auto':
        if (state.reserve_now !== '1') return 'Nothing changed: this run\'s reserve keywords are already on automatic.';
        return go('reserve_now', '', undefined, 'Back to automatic: the reserve keywords still to add wait until every run\'s campaigns are uploaded.');
      case 'reserve_retry': {
        const count = await db.retryReserve();
        if (count === 0) return 'Nothing changed: no reserve keywords have failed.';
        await db.setFinished(false);
        log(`run ${run.id}: reserve_retry (${count} articles)`);
        return `Trying again: the reserve keywords of ${plural(count, 'article')}.`;
      }
      case 'retry_preflight':
        if (state.preflight !== 'failed') return 'Nothing changed: the preflight has not failed.';
        return go('preflight', '', 'Trying the preflight again', 'The preflight will run again within a minute.');
      default:
        throw new HttpError(400, 'Unknown action');
    }
  }

  // ---------- pages ----------
  function loginPage(error: string): string {
    return page(
      'Sign in',
      '',
      `<div class="login"><div class="bento">
${tile(`<div class="stack" style="min-height:260px"><div>${brand()}</div><div style="font-size:26px;font-weight:700;letter-spacing:-.02em">From a file of articles to performing Google Ads campaigns.</div></div>`, 's6 accent')}
${tile(
  `<div class="stack"><h1 style="font-size:22px">Sign in</h1>${error ? `<div class="note bad">${esc(error)}</div>` : ''}
<form method="post" action="/login"><label for="password">Password</label><input type="password" id="password" name="password" autofocus required>
<p style="margin:14px 0 0"><button style="width:100%">${icon('lock')}Sign in</button></p></form>
<p class="hint">10 wrong passwords lock sign-in for 15 minutes.</p></div>`,
  's6',
)}</div></div>`,
      false,
    );
  }

  // How far a run is, for the runs list and the ring on the run page.
  function progressOf(stats: { articles: number; copy_done: number; campaigns: number; uploaded: number }): { percent: number; text: string } {
    if (stats.campaigns > 0) return { percent: (100 * stats.uploaded) / stats.campaigns, text: `${stats.uploaded.toLocaleString('en-US')} of ${stats.campaigns.toLocaleString('en-US')} campaigns` };
    if (stats.articles > 0) return { percent: (100 * stats.copy_done) / stats.articles, text: `ad copy for ${stats.copy_done.toLocaleString('en-US')} of ${stats.articles.toLocaleString('en-US')} articles` };
    return { percent: 0, text: '' };
  }

  const avatarTone = (tone: string) => (tone === 'acc' ? '' : tone);

  async function overviewPage(view: { filter: string; search: string; pageNumber: number; message: string }, error = ''): Promise<string> {
    const runs = await app.runs();
    const stats = await app.runStats();
    const quota = await googleLimit();
    const quotaUntil = quota.until;
    const waitingQuota = quota.waiting;
    const listsError = (await loadLists(app)) ? '' : await app.getSetting('google_lists_error');
    const none = { articles: 0, copy_done: 0, campaigns: 0, uploaded: 0, enabled: 0 };
    const kindOf = (r: RunRow) => (r.waiting ? 'waiting' : runIsWorking(r.status, r.waiting) ? 'working' : 'done');
    const countOf = (kind: string) => runs.filter((r) => kindOf(r) === kind).length;
    const working = runs.find((r) => kindOf(r) === 'working');
    const waiting = runs.filter((r) => kindOf(r) === 'waiting');
    const filter = ['working', 'waiting', 'done'].includes(view.filter) ? view.filter : '';
    const needle = view.search.toLowerCase();
    const matching = runs.filter((r) => (!filter || kindOf(r) === filter) && (!needle || r.name.toLowerCase().includes(needle) || r.domain_name.toLowerCase().includes(needle) || r.settings.account.includes(needle)));
    const pages = Math.max(1, Math.ceil(matching.length / RUNS_PAGE_SIZE));
    const current = Math.min(view.pageNumber, pages);
    const shown = matching.slice((current - 1) * RUNS_PAGE_SIZE, current * RUNS_PAGE_SIZE);
    const link = (params: Record<string, string>) => {
      const p = new URLSearchParams({ ...(filter ? { filter } : {}), ...(view.search ? { q: view.search } : {}), ...params });
      for (const [k, v] of [...p]) if (!v) p.delete(k);
      const text = p.toString();
      return text ? `/?${text}` : '/';
    };
    const tab = (key: string, label: string, n: number) => `<a href="${link({ filter: key, page: '' })}" class="${filter === key ? 'on' : ''}">${label} ${n}</a>`;
    const rows = shown
      .map((r) => {
        const tone = statusTone(r.status, r.waiting);
        const progress = progressOf(stats.get(r.id) ?? none);
        return `<tr><td><div class="runcell"><span class="avatar ${avatarTone(tone)}" aria-hidden="true">${esc((showDomain(r.domain_name)[0] ?? '?').toUpperCase())}</span><div style="min-width:0"><a class="name" href="/runs/${r.id}">${esc(r.name)}</a>
<div class="meta"><span>${icon('globe', 13)}${esc(showDomain(r.domain_name))}</span><span>${icon('id', 13)}<span class="num">${esc(showAccount(r.settings.account))}</span></span><span>${icon('cal', 13)}${fmtDay(r.created_at)}</span></div></div></div></td>
<td>${dot(r.status.length > 60 ? `${r.status.slice(0, 60)}…` : r.status, tone)}</td><td class="muted">${esc(progress.text)}</td><td class="num">${(stats.get(r.id) ?? none).articles.toLocaleString('en-US')}</td>
<td><div class="row end nowrap"><a class="btn mini" href="/runs/${r.id}">Open</a><a class="btn mini" href="/runs/new?from=${r.id}">Duplicate</a></div></td></tr>`;
      })
      .join('');
    const workingProgress = working ? progressOf(stats.get(working.id) ?? none) : undefined;
    return page(
      'Runs',
      'runs',
      `${head('Runs', 'Each run turns one file of articles into paused Google Ads campaigns.', `<a class="btn" href="/runs/new">${icon('plus')}New run</a>`, { icon: 'runs', eyebrow: `${plural(runs.length, 'run')} · ${countOf('working')} in progress · ${countOf('waiting')} waiting for you` })}
${view.message ? `<div class="note ok">${esc(view.message)}</div>` : ''}
${error ? `<div class="note bad">${esc(error)}</div>` : ''}
${listsError ? `<div class="note warn">Google's lists of countries and languages could not be loaded yet, so the forms take codes (US, en) for now. It is tried again every 30 minutes. Reason: ${esc(listsError)}</div>` : ''}
${waitingQuota ? `<div class="note warn">Google's daily API limit for the developer token is used up. Uploads resume at ${esc(fmtDate(quotaUntil))}.</div>` : ''}
<div class="bento">
${tile(
  working && workingProgress
    ? `<div class="row" style="gap:24px">${ring(workingProgress.percent, 116)}<div style="min-width:0;flex:1"><div class="lbl">In progress</div><a class="title2" style="display:block;color:var(--text)" href="/runs/${working.id}">${esc(working.name)}</a><div class="muted" style="margin-top:6px">${esc(working.status.length > 80 ? `${working.status.slice(0, 80)}…` : working.status)}</div></div></div>`
    : `<div class="stack"><div><div class="lbl">In progress</div><div class="title2">No run is working right now</div></div><div class="muted">A run shows here while it writes ad copy or uploads.</div></div>`,
  's6',
)}
${
  waiting.length > 0
    ? tile(`<div class="stack"><div><div class="lbl">Waiting for you</div><div class="title2" style="font-size:20px;margin-top:4px">${waiting.length === 1 ? '1 run needs you' : `${waiting.length} runs need you`}</div></div><div><a class="btn white" href="/runs/${waiting[0].id}/review">${icon('arrow', 14)}Review</a></div></div>`, 's3 accent')
    : tile(`<div class="stack"><div><div class="lbl">Waiting for you</div><div class="title2" style="font-size:20px;margin-top:4px">Nothing</div></div><div class="muted small">Runs that need a confirmation or an approval show here.</div></div>`, 's3')
}
${tile(
  `<div class="lbl">Google's daily limit</div><div class="title2" style="font-size:20px;margin-top:4px">${quota.waiting ? 'Reached' : 'Not reached'}</div><div class="muted small" style="margin-top:4px">${quota.waiting ? `Uploads resume at ${esc(fmtDate(quota.until))}.` : esc(quota.lastText)}</div>
<p style="margin:10px 0 0"><a href="/speed" class="small" style="font-weight:600">Speed and limits ${icon('arrow', 13)}</a></p>`,
  's3',
)}
${tile(
  runs.length === 0
    ? `<p class="muted" style="margin:0">No runs yet. <a href="/runs/new">Start one</a>.</p>`
    : `<div class="row between" style="margin-bottom:8px"><div class="tabs"><a href="${link({ filter: '', page: '' })}" class="${filter === '' ? 'on' : ''}">All ${runs.length}</a>${tab('working', 'In progress', countOf('working'))}${tab('waiting', 'Waiting for you', countOf('waiting'))}${tab('done', 'Done or stopped', countOf('done'))}</div>
<form method="get" action="/" class="row">${filter ? `<input type="hidden" name="filter" value="${filter}">` : ''}${searchBox('q', view.search, 'Search runs')}</form></div>
${shown.length === 0 ? '<p class="muted" style="margin:12px 14px">No run matches.</p>' : `<div class="scroll"><table><thead><tr><th>Run</th><th>Status</th><th>Progress</th><th class="num">Articles</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`}
${pages > 1 ? `<div class="pager"><span>Page ${current} of ${pages}</span><span>${current > 1 ? `<a href="${link({ page: String(current - 1) })}">Previous</a>` : ''}${current > 1 && current < pages ? ' · ' : ''}${current < pages ? `<a href="${link({ page: String(current + 1) })}">Next</a>` : ''}</span></div>` : ''}`,
  'tight',
)}</div>`,
    );
  }

  async function domainsPage(): Promise<string> {
    const domains = await app.domains();
    const tiles = domains
      .map((d) =>
        tile(
          `<div class="stack"><div><a class="title2" style="font-size:20px;color:var(--text)" href="/domains/${d.id}">${esc(d.name)}</a><div class="muted" style="margin-top:4px">${d.defaults.account ? `Account ${esc(d.defaults.account)}` : 'No account set'}</div>
<div class="row" style="gap:6px;margin-top:12px">${(d.defaults.labels ?? []).map((l) => pill(l, 'n')).join('')}</div></div>
<div class="row between"><span class="muted small">Last campaign number <span class="num">${d.last_number}</span></span><div class="row"><a class="btn mini" href="/domains/${d.id}">Edit defaults</a><a class="btn mini" href="/runs/new?domain=${d.id}">New run</a></div></div></div>`,
          's4',
        ),
      )
      .join('');
    return page(
      'Domains',
      'domains',
      `${head('Domains', 'Each domain keeps the default settings its runs start from.', `<a class="btn" href="/domains/new">${icon('plus')}Add a domain</a>`, { icon: 'globe', eyebrow: plural(domains.length, 'domain') })}
<div class="bento">${tiles}${tile(domains.length === 0 ? `<div style="text-align:center"><p class="muted">No domains yet.</p><a href="/domains/new" style="font-weight:600">${icon('plus')} Add a domain</a></div>` : `<a href="/domains/new" class="row" style="font-weight:600">${icon('plus')}Add a domain</a>`, 's4 dashed')}</div>`,
    );
  }

  async function readDomainForm(form: Form, id: number | undefined): Promise<{ name: string; settings: RunSettings; problems: string[] }> {
    const { settings, problems } = parseSettings(form, false);
    problems.push(...listProblems(await loadLists(app), settings.countries, settings.languages));
    const name = (form.name ?? '').trim();
    if (!name) problems.push('Domain name: required');
    else if ((await app.domains()).some((d) => d.name.toLowerCase() === name.toLowerCase() && d.id !== id)) problems.push(`Domain name: "${name}" already exists`);
    return { name, settings, problems };
  }

  function domainForm(title: string, action: string, name: string, values: Form, problems: string[], lists: Lists | undefined): string {
    return page(
      title,
      'domains',
      `<form method="post" action="${action}" style="display:contents">${head(title, "Defaults for this domain's runs. Every run can change them for itself.", `<a class="btn quiet" href="/domains">Cancel</a><button>${icon('check')}Save</button>`, { icon: 'globe', eyebrow: '<a href="/domains">Domains</a> / Defaults' })}${problemsBox(problems)}
<div class="bento">${tile(`<label for="name">Domain name</label><input type="text" id="name" name="name" value="${esc(name)}" required><p class="hint">e.g. ponly.com</p>`)}
${settingsFields(values, false, lists)}</div></form>`,
    );
  }

  function pickDomainPage(domains: { id: number; name: string; defaults: RunSettings }[]): string {
    return page(
      'New run',
      'new',
      `${head('New run', 'Pick the domain this list of articles belongs to.', '', { icon: 'plus', eyebrow: 'Step 1 of 2' })}
<div class="bento">${
        domains.length === 0
          ? tile('<p class="muted">Add a domain first.</p><a class="btn" href="/domains/new">Add a domain</a>', 's6')
          : domains.map((d) => tile(`<div class="stack"><div><div class="title2" style="font-size:20px">${esc(d.name)}</div><div class="muted" style="margin-top:4px">${d.defaults.account ? `Account ${esc(d.defaults.account)}` : 'No account set'}</div></div><div><a class="btn" href="/runs/new?domain=${d.id}">${icon('arrow', 14)}Use this domain</a></div></div>`, 's4')).join('')
      }</div>`,
    );
  }

  function importSummary(count: number, skipped: { row_number: number; url: string; reason: string }[], earlier: { url: string; run_id: number; run_name: string }[]): string {
    const skippedRows = skipped.slice(0, 50).map((s) => `<tr><td class="num">${s.row_number}</td><td>${esc(s.url)}</td><td>${esc(s.reason)}</td></tr>`).join('');
    const earlierRows = earlier.slice(0, 50).map((e) => `<tr><td>${esc(e.url)}</td><td><a href="/runs/${e.run_id}">${esc(e.run_name)}</a></td></tr>`).join('');
    return tile(`<h2>What the file holds</h2><p style="margin:0 0 12px"><b>${count.toLocaleString('en-US')}</b> articles will become ads.</p>
${
  skipped.length > 0
    ? `<div class="note warn"><b>${skipped.length} rows can't become an ad.</b> They are listed in the run's final report.${skipped.length > 50 ? ' The first 50:' : ''}</div><div class="scroll"><table><tr><th class="num">Row</th><th>URL</th><th>Reason</th></tr>${skippedRows}</table></div>`
    : '<p class="muted" style="margin:0">Every row has a URL, a title and a keyword, and no URL is repeated.</p>'
}
${
  earlier.length > 0
    ? `<div class="note warn" style="margin-top:14px"><b>Warning: ${earlier.length} URLs are already in an earlier run.</b> They are allowed and will get a new ad in this run.${earlier.length > 50 ? ' The first 50:' : ''}</div><div class="scroll"><table><tr><th>URL</th><th>Earlier run</th></tr>${earlierRows}</table></div>`
    : ''
}`);
  }

  // The app does not count operations. Google's own daily limit is the only one: what is known about it is
  // when Google last refused a request for it, and until when uploads wait.
  async function googleLimit(): Promise<{ waiting: boolean; until: string; hits: string[]; lastText: string }> {
    const until = (await app.getSetting('google_quota_until')) ?? '';
    let hits: string[] = [];
    try {
      const saved = JSON.parse((await app.getSetting('google_quota_hits')) ?? '[]');
      if (Array.isArray(saved)) hits = saved.filter((h) => typeof h === 'string');
    } catch {
      hits = [];
    }
    const week = hits.filter((h) => Date.now() - Date.parse(h) < 7 * 24 * 3600 * 1000).length;
    const last = hits[hits.length - 1];
    const lastText = last ? `Last reached ${fmtDate(last)} (${week === 1 ? 'once' : `${week} times`} in the last 7 days).` : 'Google has not refused a request for it so far.';
    return { waiting: Boolean(until) && Date.parse(until) > Date.now(), until, hits, lastText };
  }
  const GOOGLE_LIMIT_HINT = "This app does not count operations. It uploads until Google refuses a request because the developer token's daily limit is used up (15,000 operations a day on Basic access, shared with every other tool on the token), then waits until the time Google gives and carries on by itself. A refused request creates nothing and is sent again later.";
  function googleLimitTile(quota: Awaited<ReturnType<typeof googleLimit>>, span: string): string {
    return tile(
      `<div class="row between"><h2 style="margin:0">Google's daily limit</h2>${pill(quota.waiting ? 'Reached' : 'Not reached', quota.waiting ? 'warn' : 'ok')}</div>
<p style="margin:12px 0 0">${quota.waiting ? `Google refused a request because the limit is used up. Uploads resume at <b>${esc(fmtDate(quota.until))}</b>.` : 'Uploads are not held back by it now.'} <span class="muted">${esc(quota.lastText)}</span></p>
<p class="hint">${GOOGLE_LIMIT_HINT}</p>`,
      span,
    );
  }

  const days = (n: number) => (n < 1 ? `${Math.max(1, Math.round(n * 24))} hours` : `${n < 10 ? n.toFixed(1) : Math.round(n)} days`);

  // After "Check the file": what each speed choice means for this file. All of it is an estimate.
  function speedSummary(articles: { keywords: string[] }[], settings: RunSettings): string {
    const adsPerCampaign = settings.adsPerAdGroup * settings.adGroupsPerCampaign;
    const adGroups = Math.ceil(articles.length / settings.adsPerAdGroup);
    const campaigns = Math.max(1, Math.ceil(adGroups / settings.adGroupsPerCampaign));
    const row = (label: string, rate: number) => {
      const perDay = Math.min(articles.length, Math.round(rate * 24 * (articles.length / campaigns)));
      return `<tr><td><b>${label}</b></td><td class="num">${rate}</td><td class="num">${perDay.toLocaleString('en-US')}</td><td>${days(campaigns / (rate * 24))}, if Google's daily limit is not reached</td></tr>`;
    };
    return tile(`<h2>What each upload speed means for this file</h2>
<p class="muted small" style="margin:0 0 10px">Estimate: at least ${campaigns.toLocaleString('en-US')} campaigns of up to ${adsPerCampaign} ads.</p>
<div class="scroll"><table><thead><tr><th>Choice</th><th class="num">Campaigns an hour</th><th class="num">Ads a day</th><th>Time to upload everything</th></tr></thead><tbody>
${row('Gentle', speedFor(SPEED_CHOICES.gentle.adsPerDay, adsPerCampaign))}${row('Steady', speedFor(SPEED_CHOICES.steady.adsPerDay, adsPerCampaign))}<tr><td><b>Full</b></td><td class="num">no limit</td><td class="num">as many as Google allows</td><td>Uploads without pause until Google refuses for its daily limit, then waits and carries on</td></tr></tbody></table></div>
<p class="hint">${GOOGLE_LIMIT_HINT}</p>`);
  }

  async function speedPage(message: string, error = ''): Promise<string> {
    const rows = await app.speedRows();
    const quota = await googleLimit();
    // Uploading now: the worker is creating this run's campaigns (not stopped, not waiting for a confirmation or an approval).
    const uploading = (r: (typeof rows)[number]) => r.pending > 0 && !r.stopped && /^Uploading/.test(r.status);
    // Accounts, by their 10 digits.
    const accounts = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = AppDb.accountKey(r.settings.account);
      if (key.length === 10) accounts.set(key, [...(accounts.get(key) ?? []), r]);
    }
    const limits = new Map<string, number | undefined>();
    for (const key of accounts.keys()) limits.set(key, await app.accountLimit(key));
    const adsPerCampaign = (r: (typeof rows)[number]) => (r.campaigns > 0 ? r.articles / r.campaigns : r.settings.adsPerAdGroup * r.settings.adGroupsPerCampaign);

    const accountRows = [...accounts.entries()]
      .map(([key, runs]) => {
        const limit = limits.get(key);
        const active = runs.filter(uploading);
        const sample = active[0] ?? runs[0];
        const size = adsPerCampaign(sample);
        const steady = speedFor(SPEED_CHOICES.steady.adsPerDay, size);
        return `<tr><td><span class="num" style="font-weight:600">${esc(showAccount(key))}</span><div class="muted small">${plural(runs.length, 'run')}${active.length > 0 ? ` · uploading now: ${active.map((r) => esc(r.name)).join(', ')}` : ''}</div></td>
<td class="num">${runs.reduce((n, r) => n + r.last_hour, 0)}</td><td class="num">${runs.reduce((n, r) => n + r.last_day, 0)}</td>
<td><form class="row nowrap" method="post" action="/speed/account"><input type="hidden" name="account" value="${key}"><input type="text" name="limit" value="${limit ?? ''}" placeholder="not set" aria-label="Limit for account ${esc(showAccount(key))}, campaigns per hour" style="width:110px"><button class="mini">Save</button></form>
<div class="muted small" style="margin-top:4px">${limit ? `About ${Math.round(limit * 24 * size).toLocaleString('en-US')} ads a day at ${Math.round(size)} ads per campaign.` : 'Not set: only the runs&#39; own speeds apply.'} Steady would be ${steady}.</div></td></tr>`;
      })
      .join('');

    const runRows = rows
      .filter((r) => r.pending > 0)
      .map((r) => {
        const speed = speedOf(r.settings);
        const key = AppDb.accountKey(r.settings.account);
        const limit = limits.get(key);
        const sharing = Math.max(1, (accounts.get(key) ?? []).filter((x) => uploading(x) || x.id === r.id).length);
        const rates: [number, string][] = [[speed > 0 ? speed : Infinity, "the run's speed"], [limit ? limit / sharing : Infinity, sharing > 1 ? `the account's limit, shared by ${sharing} runs` : "the account's limit"]];
        const [rate, by] = rates.sort((x, y) => x[0] - y[0])[0];
        const left = Number.isFinite(rate) && rate > 0 ? `about ${days(r.pending / (rate * 24))} <span class="muted">(${by})</span>` : `no speed limit: as fast as Google's daily limit allows`;
        const finish = r.stopped ? 'stopped' : !uploading(r) ? `not uploading yet; then ${left}` : left;
        return `<tr><td><a href="/runs/${r.id}" style="font-weight:600;color:var(--text)">${esc(r.name)}</a><div class="muted small">${esc(showDomain(r.domain_name))} · <span class="num">${esc(showAccount(r.settings.account))}</span> · ${esc(r.status.length > 70 ? `${r.status.slice(0, 70)}…` : r.status)}</div></td>
<td class="num">${r.pending.toLocaleString('en-US')} of ${r.campaigns.toLocaleString('en-US')}</td><td class="num">${r.last_hour}</td><td class="num">${r.last_day}</td>
<td><form class="row nowrap" method="post" action="/speed/run"><input type="hidden" name="run_id" value="${r.id}"><input type="text" name="speed" value="${speed > 0 ? speed : ''}" placeholder="no limit" aria-label="Speed of ${esc(r.name)}, campaigns per hour" style="width:110px"><button class="mini">Save</button></form>
<div class="muted small" style="margin-top:4px">${speed > 0 ? `About ${Math.round(speed * 24 * adsPerCampaign(r)).toLocaleString('en-US')} ads a day.` : 'No speed limit.'} Gentle ${speedFor(SPEED_CHOICES.gentle.adsPerDay, adsPerCampaign(r))}, Steady ${speedFor(SPEED_CHOICES.steady.adsPerDay, adsPerCampaign(r))}.</div></td>
<td>${finish}</td></tr>`;
      })
      .join('');
    const lastHour = rows.reduce((n, r) => n + r.last_hour, 0);
    const lastDay = rows.reduce((n, r) => n + r.last_day, 0);
    return page(
      'Speed',
      'speed',
      `${head('Speed', 'How fast campaigns are created in Google Ads: per run and per account.', '', { icon: 'gauge', eyebrow: `${plural(rows.filter(uploading).length, 'run')} uploading` })}
${message ? `<div class="note ok">${esc(message)}</div>` : ''}${error ? `<div class="note bad">${esc(error)}</div>` : ''}
<div class="bento">
${tile(big(lastHour, 'Campaigns created in the last hour, all runs'), 's3')}${tile(big(lastDay, 'Campaigns created in the last 24 hours'), 's3')}
${googleLimitTile(quota, 's6')}
${tile(
  `<h2>Runs with campaigns still to upload</h2>${runRows ? `<div class="scroll"><table><thead><tr><th>Run</th><th class="num">Campaigns to go</th><th class="num">Last hour</th><th class="num">Last 24 h</th><th>Speed (campaigns an hour)</th><th>Time left (estimate)</th></tr></thead><tbody>${runRows}</tbody></table></div>` : '<p class="muted" style="margin:0">No run has campaigns waiting to be uploaded.</p>'}
<p class="hint">A run never goes faster than its own speed. Campaigns are spaced evenly: 2 an hour is one about every 30 minutes. A change applies within a minute, also while the run uploads. Empty means no speed limit.</p>`,
  'tight',
)}
${tile(
  `<h2>Accounts</h2>${accountRows ? `<div class="scroll"><table><thead><tr><th>Account</th><th class="num">Last hour</th><th class="num">Last 24 h</th><th>Limit (campaigns an hour, all runs together)</th></tr></thead><tbody>${accountRows}</tbody></table></div>` : '<p class="muted" style="margin:0">No account has a run yet.</p>'}
<p class="hint">An account's limit is shared by every run on that account; when several upload at once they take turns. It covers creating campaigns only: pause, enable, refresh and delete are not slowed. Counts start with campaigns created after speed control was added.</p>`,
  'tight',
)}</div>`,
    );
  }

  function runForm(domainId: number, domainName: string, values: Form, summary: string, problems: string[], checked: boolean, lists: Lists | undefined, note: string): string {
    return page(
      'New run',
      'new',
      `${head(`New run for ${showDomain(domainName)}`, "Upload the articles, set this run's options, check the file, then start.", '', { icon: 'plus', eyebrow: '<a href="/runs/new">New run</a> / Step 2 of 2' })}${note ? `<div class="note">${esc(note)}</div>` : ''}${problemsBox(problems)}
<form method="post" action="/runs/new" id="run" style="display:contents"><input type="hidden" name="domain_id" value="${domainId}">
<div class="bento">${summary}
${tile(
  `<h2>Articles file</h2><div class="row" style="gap:14px;align-items:flex-start"><span class="iconbox soft">${icon('up', 20)}</span><div style="flex:1;min-width:200px"><label for="file">CSV file</label><input type="file" id="file" accept=".csv,text/csv"><p class="hint">Columns: URL, Title, Keyword. Several keywords for one URL: in the Keyword cell, separated by commas.</p></div></div>
<div style="margin-top:14px"><label for="csv">Rows</label><textarea id="csv" name="csv" placeholder="Choose a file above, or paste the CSV here (first line: URL,Title,Keyword)">${esc(values.csv ?? '')}</textarea></div>`,
  's8',
)}
${tile(`<h2>Run</h2><div class="kv" style="border-top:0;padding-top:0"><span>Domain</span><span>${esc(domainName)}</span></div><div style="margin-top:12px"><label for="name">Run name</label><input type="text" id="name" name="name" value="${esc(values.name ?? '')}" required><p class="hint">For your own reference, e.g. "Kitchen batch 2".</p></div>`, 's4')}
${settingsFields(values, true, lists)}
${tile(
  `<h2>Upload speed</h2><div class="radio">${(Object.keys(SPEED_CHOICES) as SpeedChoice[])
    .map((key) => `<label><input type="radio" name="speedChoice" value="${key}"${values.speedChoice === key ? ' checked' : ''} required> <span><b>${SPEED_CHOICES[key].label}</b>: ${SPEED_CHOICES[key].hint}</span></label>`)
    .join('')}</div>
<div style="margin-top:12px;max-width:320px"><label for="speedCustom">Custom speed (campaigns per hour)</label><input type="text" id="speedCustom" name="speedCustom" value="${esc(values.speedCustom ?? '')}" placeholder="e.g. 2 or 0.5"><p class="hint">Only read when Custom is chosen.</p></div>
<p class="hint">How fast this run's campaigns are created in Google Ads, spaced evenly. Asked on every run; there is no default. You can change it later on the Speed page, also while the run uploads. "Check the file" shows what each choice means for this file.</p>`,
)}
${tile(
  `<div class="row between"><div style="min-width:0;flex:1"><div class="lbl">${checked ? 'Ready to start' : 'Before you start'}</div><div class="title2" style="font-size:18px">${checked ? 'Checked. Starting creates the run; nothing reaches Google Ads until the upload step.' : 'Check the file first; then "Start run" becomes available.'}</div></div>
<div class="row"><button name="step" value="check" class="white">${icon('check')}Check the file</button><button name="step" value="start" class="white"${checked ? '' : ' disabled title="Check the file first"'}>${icon('play', 14)}Start run</button></div></div>`,
  'accent',
)}</div></form>
<script>
document.getElementById('file').addEventListener('change', function () {
  var f = this.files[0]; if (!f) return;
  var r = new FileReader(); r.onload = function () { document.getElementById('csv').value = r.result; }; r.readAsText(f);
});
document.getElementById('run').addEventListener('input', function () {
  var b = document.querySelector('button[value=start]'); b.disabled = true; b.title = 'Check the file first';
});
</script>`,
    );
  }

  // ---------- one run ----------
  interface RunView {
    tab: string;
    state: string;
    search: string;
    pageNumber: number;
    open: string;
    message: string;
  }

  const STEPS = ['Import', 'Themes', 'Grouping', 'Ad copy', 'Approve', 'Preflight', 'Upload', 'Enable'];

  // Which step the run is on (index into STEPS; STEPS.length when everything is done), from what is recorded.
  function stepOf(run: RunRow, state: Record<string, string>, counts: Record<string, number>, campaigns: CampaignRow[]): number {
    const uploaded = campaigns.filter((c) => c.status === 'uploaded');
    const done = [
      true,
      Boolean(state.themes),
      state.grouped === '1',
      counts.articles > 0 && counts.copy_done + counts.copy_failed >= counts.articles,
      !run.settings.review || state.approved === '1',
      state.preflight === 'passed',
      campaigns.length > 0 && !campaigns.some((c) => c.status === 'pending'),
      uploaded.length > 0 && uploaded.every((c) => c.enabled_at),
    ];
    const first = done.indexOf(false);
    return first === -1 ? STEPS.length : first;
  }

  const stateOf = (c: CampaignRow): { key: string; label: string; tone: '' | 'ok' | 'warn' | 'bad' } =>
    c.status === 'uploaded' ? (c.enabled_at ? { key: 'enabled', label: 'Enabled', tone: 'ok' } : { key: 'paused', label: 'Paused', tone: '' }) : c.status === 'failed' ? { key: 'failed', label: 'Not created', tone: 'bad' } : { key: 'waiting', label: 'Waiting', tone: 'warn' };

  function campaignTable(run: RunRow, rows: CampaignRow[], adsOf: Map<string, number>, back: string, locked: boolean): string {
    const act = (action: string, name: string, label: string) =>
      `<form class="inline" method="post" action="/runs/${run.id}/action"><input type="hidden" name="action" value="${action}"><input type="hidden" name="name" value="${esc(name)}"><input type="hidden" name="back" value="${esc(back)}"><button class="mini">${label}</button></form>`;
    const body = rows
      .map((c) => {
        const state = stateOf(c);
        const pending = c.requested ? `<span class="muted small">${c.requested === 'pause' ? 'Pausing…' : 'Enabling…'}</span>` : '';
        const button = locked || c.status !== 'uploaded' ? '' : c.requested ? pending : c.enabled_at ? act('pause_campaign', c.name, 'Pause') : act('enable_campaign', c.name, 'Enable');
        return `<tr><td><span style="font-weight:500">${esc(c.name)}</span> ${c.wave === 'pilot' ? pill('pilot') : ''}${c.error ? `<div class="small" style="color:var(--bad);margin-top:2px">${esc(c.error)}</div>` : ''}</td>
<td>${dot(state.label, state.tone)}</td><td class="num">${adsOf.get(c.name) ?? 0}</td><td class="muted small">${esc(c.serving_status ?? '')}${c.campaign_id ? `<div>ID <span class="num">${esc(c.campaign_id)}</span></div>` : ''}</td><td><div class="row end">${button}</div></td></tr>`;
      })
      .join('');
    return `<div class="scroll"><table><thead><tr><th>Campaign</th><th>State</th><th class="num">Ads</th><th>Google</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
  }

  // One campaign with its ad groups, keywords and ads.
  async function campaignStructure(db: RunDb, c: CampaignRow): Promise<string> {
    const articles = await db.articlesOf(c.name);
    const groups = [...new Set(articles.map((a) => a.ad_group))];
    return groups
      .map((g) => {
        const inGroup = articles.filter((a) => a.ad_group === g);
        const keywords = [...new Set(inGroup.flatMap((a) => a.keywords.map((k) => k.toLowerCase())))];
        return `<div class="adgroup"><b>Ad group: ${esc(g)}</b> <span class="muted">· ${keywords.length} keywords</span><div class="kws">${keywords.map((k) => pill(k, 'n')).join('')}</div>
<div class="adgrid">${inGroup
          .map((a) => {
            const heads = a.headlines ?? [];
            const descs = a.descriptions ?? [];
            const copy =
              a.copy_status === 'done'
                ? `<div class="heads">${heads.slice(0, 4).map((h) => `<span>${esc(h)}</span>`).join('')}</div><div class="muted small" style="margin-top:10px">${esc(descs[0] ?? '')}</div>
<details><summary>All ${heads.length} headlines and ${descs.length} descriptions</summary><div class="small" style="margin-top:8px"><b>Headlines:</b> ${esc(heads.join(' | '))}</div><div class="small" style="margin-top:6px"><b>Descriptions:</b> ${esc(descs.join(' | '))}</div></details>`
                : a.copy_status === 'failed'
                  ? `<div style="margin-top:10px"><span class="pill bad wrap">${esc(`no ad copy: ${a.copy_error ?? 'failed'}`.slice(0, 160))}</span></div>`
                  : `<div style="margin-top:10px">${pill('ad copy not written yet', 'n')}</div>`;
            // The address the ad shows: the page's domain plus the display path parts.
            let shown = '';
            try {
              const host = new URL(a.url).hostname.replace(/^www\./, '');
              shown = (a.paths ?? []).length > 0 ? `<div class="small muted" style="margin-top:4px">Shown as <b style="color:var(--text)">${esc([host, ...(a.paths ?? [])].join('/'))}</b></div>` : a.copy_status === 'done' ? `<div class="small muted" style="margin-top:4px">Shown as ${esc(host)} (no display path)</div>` : '';
            } catch {
              shown = '';
            }
            return `<div class="adcard"><div style="font-weight:600">${esc(a.title)}</div><a class="small" href="${esc(a.url)}" rel="noreferrer noopener" target="_blank">${esc(a.url)}</a>${shown}${copy}</div>`;
          })
          .join('')}</div></div>`;
      })
      .join('');
  }

  // The list of campaigns (a page of them), one open with its full structure. `base` is the URL without `c` and `page`.
  async function structureList(db: RunDb, campaigns: CampaignRow[], view: RunView, base: string): Promise<string> {
    if (campaigns.length === 0) return tile(`<p class="muted" style="margin:0">${view.search ? 'No campaign matches.' : 'Not grouped yet. The structure appears here once grouping is done.'}</p>`);
    const pages = Math.max(1, Math.ceil(campaigns.length / REVIEW_PAGE_SIZE));
    const current = Math.min(view.pageNumber, pages);
    const shown = campaigns.slice((current - 1) * REVIEW_PAGE_SIZE, current * REVIEW_PAGE_SIZE);
    const open = shown.find((c) => String(c.position) === view.open) ?? shown[0];
    const adsOf = new Map((await db.allCampaignSizes()).map((r) => [r.campaign, r]));
    const sep = base.includes('?') ? '&' : '?';
    const tiles: string[] = [];
    for (const c of shown) {
      const size = adsOf.get(c.name) ?? { ad_groups: 0, ads: 0 };
      const header = `<div class="row between"><h2 style="margin:0">${esc(c.name)} ${c.wave === 'pilot' ? pill('pilot') : ''}</h2><span class="muted">${size.ad_groups} ad groups · ${size.ads} ads${c === open ? '' : ` · <a href="${base}${sep}page=${current}&c=${c.position}#c${c.position}">Open</a>`}</span></div>`;
      tiles.push(`<section class="tile${c === open ? '' : ' tight'}" id="c${c.position}">${header}${c === open ? await campaignStructure(db, c) : ''}</section>`);
    }
    const pager = pages > 1 ? `<div class="row between muted"><span>Page ${current} of ${pages} · ${campaigns.length.toLocaleString('en-US')} campaigns</span><span>${current > 1 ? `<a href="${base}${sep}page=${current - 1}">Previous</a>` : ''}${current > 1 && current < pages ? ' · ' : ''}${current < pages ? `<a href="${base}${sep}page=${current + 1}">Next</a>` : ''}</span></div>` : '';
    return `${tiles.join('')}${pager}`;
  }

  async function runPage(run: RunRow, view: RunView): Promise<string> {
    const db = app.forRun(run.id);
    const [state, counts, campaigns, domain] = [await db.state(), await db.counts(), await db.campaigns(), await app.domain(run.domain_id)];
    const s = run.settings;
    const lists = await loadLists(app);
    // A worker started on a schedule (EXIT_WHEN_IDLE) is not running between its starts.
    const workerNote = (await app.getSetting('worker_mode')) === 'scheduled'
      ? 'The worker acts about once a minute while there is work. When there is none it is switched off, and it starts again within about 5 minutes, so the first step after a pause can take that long.'
      : 'The worker acts about once a minute.';
    const dailyOn = state.daily_sync !== 'off';
    const deleting = state.delete_requested === 'record' || state.delete_requested === 'remove';
    const stopped = state.stopped === '1';
    const tab = ['campaigns', 'copy', 'settings'].includes(view.tab) ? view.tab : 'overview';
    const here = (params: Record<string, string>) => {
      const p = new URLSearchParams({ ...(tab !== 'overview' ? { tab } : {}), ...params });
      for (const [k, v] of [...p]) if (!v) p.delete(k);
      const text = p.toString();
      return text ? `?${text}` : '';
    };
    const back = here({ state: view.state, q: view.search, page: view.pageNumber > 1 ? String(view.pageNumber) : '' }) || '?';
    const button = (action: string, label: string, cls = '') =>
      `<form class="inline" method="post" action="/runs/${run.id}/action"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${esc(back)}"><button class="${cls}">${label}</button></form>`;
    const cleared = !s.review || state.approved === '1';
    const waveReady = (wave: string) => campaigns.some((c) => c.wave === wave && c.status === 'uploaded' && !c.enabled_at);
    const uploadedAny = campaigns.some((c) => c.status === 'uploaded');
    const enabledCount = campaigns.filter((c) => c.status === 'uploaded' && c.enabled_at && !c.requested).length;
    const retry = await db.retryable();
    const retryCount = retry.campaigns + retry.ads + retry.copy;

    // The main button(s): what the run needs from the user now.
    const next: string[] = [];
    let nextTitle = '';
    if (deleting) nextTitle = 'This run is being deleted';
    else if (stopped) {
      nextTitle = 'The run is stopped';
      next.push(button('resume', `${icon('play', 14)}Resume`, 'white'));
    } else if (run.waiting === 'themes') {
      nextTitle = 'Confirm the themes';
      next.push(`<a class="btn white" href="/runs/${run.id}/review">${icon('arrow', 14)}Confirm the themes</a>`);
    } else if (run.waiting === 'approve') {
      nextTitle = 'Review the campaigns and approve';
      next.push(`<a class="btn white" href="/runs/${run.id}/review">${icon('arrow', 14)}Review and approve</a>`);
    } else if (state.preflight === 'failed') {
      nextTitle = 'The preflight failed';
      next.push(button('retry_preflight', `${icon('retry')}Try the preflight again`, 'white'));
    } else {
      if (waveReady('pilot') && state.enable_pilot !== 'requested') next.push(button('enable_pilot', `${icon('play', 14)}Enable pilot`, 'white'));
      if (s.pilot > 0 && cleared && state.grouped === '1' && state.upload_rest !== '1' && campaigns.some((c) => c.wave === 'rest' && c.status === 'pending')) next.push(button('upload_rest', `${icon('up')}Upload rest`, 'white'));
      if (waveReady('rest') && state.enable_rest !== 'requested') next.push(button('enable_rest', `${icon('play', 14)}${s.pilot > 0 ? 'Enable rest' : 'Enable campaigns'}`, 'white'));
      const enabling = state.enable_pilot === 'requested' || state.enable_rest === 'requested';
      if (enabling) next.push(button('cancel_enable', 'Cancel enabling', 'white'));
      nextTitle = enabling && next.length === 1 ? 'Enabling asked for: done within about a minute' : next.length > 0 ? 'Ready for you' : runIsWorking(run.status, run.waiting) ? 'Nothing needed from you right now' : 'Nothing more to do';
    }

    // The "More" menu.
    const item = (action: string, iconName: Parameters<typeof icon>[0], label: string, hint: string, red = false) =>
      `<form method="post" action="/runs/${run.id}/action"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${esc(back)}"><button${red ? ' class="red"' : ''}>${icon(iconName, 18)}<span><b>${label}</b><small>${hint}</small></span></button></form>`;
    const linkItem = (href: string, iconName: Parameters<typeof icon>[0], label: string, hint: string, red = false) => `<a class="item${red ? ' red' : ''}" href="${href}">${icon(iconName, 18)}<span><b>${label}</b><small>${hint}</small></span></a>`;
    const canDelete = deletable(run, state);
    const menu = deleting
      ? ''
      : `<details class="menu"><summary class="btn quiet" aria-label="More actions">More ${icon('more')}</summary><div class="pop">
${enabledCount > 0 ? item('pause_all', 'pause', 'Pause campaigns', `Pauses the ${plural(enabledCount, 'enabled campaign')} in Google Ads`) : ''}
${retryCount > 0 && !stopped ? item('retry_failed', 'retry', 'Retry failed', [retry.campaigns ? `${plural(retry.campaigns, 'campaign')} not created` : '', retry.ads ? `${plural(retry.ads, 'ad')} refused` : '', retry.copy ? `${plural(retry.copy, 'article')} with no ad copy` : ''].filter(Boolean).join(', ')) : ''}
${uploadedAny ? item('refresh', 'refresh', 'Refresh from Google', "Fetch Google's review results now") : ''}
${linkItem(`/runs/${run.id}/report.csv`, 'down', 'Download report', 'CSV with every article and ad')}
<hr>${linkItem(`/runs/new?from=${run.id}`, 'copy', 'Duplicate run', 'New run with the same settings')}<hr>
${stopped ? item('resume', 'play', 'Resume run', 'Carry on where it stopped') : item('stop', 'stop', 'Stop run', 'No more ad copy or uploads; what exists stays', true)}
${canDelete ? linkItem(`/runs/${run.id}/delete`, 'trash', 'Delete run', 'Choose what happens to its campaigns', true) : '<div class="off">Delete run: available once the run is stopped or its uploads are over.</div>'}
</div></details>`;

    const tabs = `<div class="tabs"><a href="/runs/${run.id}" class="${tab === 'overview' ? 'on' : ''}">Overview</a><a href="/runs/${run.id}?tab=campaigns" class="${tab === 'campaigns' ? 'on' : ''}">Campaigns ${campaigns.length}</a><a href="/runs/${run.id}?tab=copy" class="${tab === 'copy' ? 'on' : ''}">Ad copy</a><a href="/runs/${run.id}?tab=settings" class="${tab === 'settings' ? 'on' : ''}">Settings</a></div>`;
    const adsOf = await db.adsPerCampaign();
    let content = '';

    if (tab === 'overview') {
      const step = stepOf(run, state, counts, campaigns);
      const progress = progressOf({ articles: counts.articles, copy_done: counts.copy_done, campaigns: counts.campaigns, uploaded: counts.campaigns_uploaded });
      const quota = await googleLimit();
      const steps = STEPS.map((label, i) => `<span class="${i < step ? 'done' : i === step ? 'now' : ''}"><b>${i < step ? icon('check', 11) : i + 1}</b>${label}</span>`).join('');
      const numbers = uploadedAny
        ? `${tile(big(counts.ads_uploaded, 'Ads created'), 's3')}${tile(big(counts.ads_rejected + counts.ads_no_copy, 'Ads not created', counts.ads_rejected + counts.ads_no_copy > 0 ? 'bad' : ''), 's3')}${tile(big(counts.approved, 'Ads approved', counts.approved > 0 ? 'ok' : ''), 's3')}${tile(big(counts.disapproved, 'Ads disapproved', counts.disapproved > 0 ? 'warn' : ''), 's3')}`
        : `${tile(big(counts.articles, 'Articles'), 's3')}${tile(big(counts.copy_done, 'With ad copy'), 's3')}${tile(big(counts.campaigns, 'Campaigns planned'), 's3')}${tile(big(counts.skipped, "Rows that can't become an ad", counts.skipped > 0 ? 'warn' : ''), 's3')}`;
      const all = [
        ['Articles', counts.articles],
        ["Rows that can't become an ad", counts.skipped],
        ['With ad copy', counts.copy_done],
        ['Campaigns planned', counts.campaigns],
        ['Campaigns created', counts.campaigns_uploaded],
        ['Campaigns enabled', counts.campaigns_enabled],
        ['Ads created', counts.ads_uploaded],
        ['Ads not created', counts.ads_rejected + counts.ads_no_copy],
        ['Ads approved', counts.approved],
        ['Ads disapproved', counts.disapproved],
      ] as [string, number][];
      // Reserve keywords ("main keyword first" runs only).
      let reserveTile = '';
      if (mainFirst(s)) {
        const r = await db.reserveCounts();
        const ready = (await db.campaignsWithReserve()).length;
        const others = (await app.runsWithCampaignsLeft());
        const total = r.keywordsHeld + r.keywordsAdded;
        let line: string;
        if (total === 0) line = 'No article of this run has more than one keyword, so there is nothing in reserve.';
        else if (r.held === 0 && r.failed === 0) line = 'Every reserve keyword has been sent to Google Ads.';
        else if (stopped) line = 'The run is stopped: nothing is added until you resume.';
        else if (state.reserve_now === '1') line = ready > 0 ? `Being added now, for ${plural(ready, 'uploaded campaign')}, without waiting for other runs. This run's own campaigns still go first.` : 'Set to "add now": they are added as soon as their campaigns are uploaded.';
        else if (others.length > 0) line = `Waiting until every run's campaigns are uploaded. Still to upload: ${others.slice(0, 3).map((o) => `"${o.name}" (${o.left === null ? 'not laid out yet' : plural(o.left, 'campaign')})`).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}.`;
        else if (ready > 0) line = `Every run's campaigns are uploaded. Being added, oldest run first: ${plural(ready, 'campaign')} of this run to go.`;
        else line = 'Their ads are not in Google Ads, so they cannot be added (see the report).';
        const buttons = deleting || total === 0 ? '' : `${state.reserve_now === '1' ? button('reserve_auto', 'Back to automatic', 'quiet') : ready > 0 && others.length > 0 ? button('reserve_now', 'Add reserve keywords now', 'quiet') : ''}${r.failed > 0 ? button('reserve_retry', 'Retry failed', 'quiet') : ''}`;
        reserveTile = tile(
          `<div class="row between"><div style="min-width:0;flex:1"><h2 style="margin:0">Reserve keywords</h2><p style="margin:6px 0 0"><b>${r.keywordsAdded.toLocaleString('en-US')}</b> of ${total.toLocaleString('en-US')} added${r.failed > 0 ? `, <b style="color:var(--bad)">${plural(r.failed, 'article')} failed</b>` : ''}</p><p class="muted small" style="margin:4px 0 0">${esc(line)}</p></div><div class="row">${buttons}</div></div>`,
          '',
        );
      }
      content = `<div class="bento">
${tile(
  `<div class="row" style="gap:24px">${ring(progress.percent)}<div style="min-width:0;flex:1"><div class="lbl">${step >= STEPS.length ? 'All steps done' : `Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`}</div><div style="margin-top:6px">${statusChip(run.status, run.waiting)}</div>${run.status.length > 90 ? `<p class="small muted" style="margin:8px 0 0">${esc(run.status)}</p>` : ''}<div class="muted" style="margin-top:8px">${esc(progress.text)}</div></div></div>
<div class="steps" style="margin-top:18px">${steps}</div>`,
  's7',
)}
${tile(`<div class="stack"><div><div class="lbl">Next step</div><div class="title2">${esc(nextTitle)}</div></div><div class="row">${next.join('')}</div></div>`, next.length > 0 || stopped ? 's5 accent' : 's5')}
${numbers}
${tile(`<details><summary style="cursor:pointer;color:var(--accent);font-weight:600">Show all numbers</summary><div style="margin-top:8px">${all.map(([label, n]) => kv(label, n.toLocaleString('en-US'))).join('')}</div></details>`, 'tight')}
${reserveTile}
${googleLimitTile(quota, state.preflight_notes ? 's7' : '')}
${state.preflight_notes ? tile(`<h2 style="margin-bottom:8px">Preflight ${esc(state.preflight ?? '')}</h2><p class="muted small" style="margin:0">${esc(state.preflight_notes)}</p>`, 's5') : ''}
${tile(
  campaigns.length === 0
    ? '<h2>Campaigns</h2><p class="muted" style="margin:0">Not grouped yet.</p>'
    : `<div class="row between" style="margin-bottom:6px"><h2 style="margin:0">Campaigns</h2><a href="/runs/${run.id}?tab=campaigns" class="row" style="font-weight:600;gap:6px">All ${campaigns.length} ${icon('arrow', 14)}</a></div>${campaignTable(run, campaigns.slice(0, 5), adsOf, back, deleting)}`,
  'tight',
)}</div>`;
    } else if (tab === 'campaigns') {
      const count = (key: string) => campaigns.filter((c) => stateOf(c).key === key).length;
      const filter = ['enabled', 'paused', 'failed', 'waiting'].includes(view.state) ? view.state : '';
      const needle = view.search.toLowerCase();
      const matching = campaigns.filter((c) => (!filter || stateOf(c).key === filter) && (!needle || c.name.toLowerCase().includes(needle) || (c.campaign_id ?? '').includes(needle)));
      const pages = Math.max(1, Math.ceil(matching.length / CAMPAIGNS_PAGE_SIZE));
      const current = Math.min(view.pageNumber, pages);
      const shown = matching.slice((current - 1) * CAMPAIGNS_PAGE_SIZE, current * CAMPAIGNS_PAGE_SIZE);
      const chipLink = (key: string, label: string) => `<a href="/runs/${run.id}${here({ state: key, q: view.search })}" class="${filter === key ? 'on' : ''}">${label}</a>`;
      content = `<div class="bento">
${tile(big(count('enabled'), 'Enabled', count('enabled') > 0 ? 'ok' : ''), 's3')}${tile(big(count('paused'), 'Paused'), 's3')}${tile(big(count('failed'), 'Not created', count('failed') > 0 ? 'bad' : ''), 's3')}${tile(big(count('waiting'), 'Waiting to upload'), 's3')}
${tile(
  campaigns.length === 0
    ? '<p class="muted" style="margin:0">Not grouped yet.</p>'
    : `<div class="row between" style="margin-bottom:8px"><div class="tabs">${chipLink('', 'All')}${chipLink('enabled', 'Enabled')}${chipLink('paused', 'Paused')}${chipLink('failed', 'Not created')}${chipLink('waiting', 'Waiting')}</div>
<div class="row"><form method="get" action="/runs/${run.id}" class="row"><input type="hidden" name="tab" value="campaigns">${filter ? `<input type="hidden" name="state" value="${filter}">` : ''}${searchBox('q', view.search, 'Search campaigns')}</form>
${enabledCount > 0 && !deleting ? button('pause_all', `${icon('pause', 14)}Pause all enabled`, 'mini') : ''}${retryCount > 0 && !stopped && !deleting ? button('retry_failed', `${icon('retry', 14)}Retry failed (${retryCount})`, 'mini') : ''}</div></div>
${shown.length === 0 ? '<p class="muted" style="margin:12px 14px">No campaign matches.</p>' : campaignTable(run, shown, adsOf, back, deleting)}
<div class="pager"><span>Showing ${shown.length} of ${matching.length.toLocaleString('en-US')}${matching.length !== campaigns.length ? ` (of ${campaigns.length.toLocaleString('en-US')} in the run)` : ''}</span><span>${current > 1 ? `<a href="/runs/${run.id}${here({ state: filter, q: view.search, page: String(current - 1) })}">Previous</a>` : ''}${current > 1 && current < pages ? ' · ' : ''}${current < pages ? `<a href="/runs/${run.id}${here({ state: filter, q: view.search, page: String(current + 1) })}">Next</a>` : ''}</span></div>`,
  'tight',
)}</div>`;
    } else if (tab === 'copy') {
      const list = state.grouped === '1' ? (view.search ? await db.campaignsMatching(view.search) : campaigns) : [];
      content = `<div class="row between"><form method="get" action="/runs/${run.id}" class="row"><input type="hidden" name="tab" value="copy">${searchBox('q', view.search, 'Search campaigns, titles, keywords', true)}</form><span class="muted">Read-only</span></div>
<div class="bento">${await structureList(db, list, view, `/runs/${run.id}${here({ q: view.search })}`)}</div>`;
    } else {
      const group = (title: string, rows: [string, string][], span: string) => tile(`<h2 style="margin-bottom:6px">${title}</h2>${rows.map(([k, v]) => kv(k, v)).join('')}`, span);
      content = `<div class="bento">
${group('Account and naming', [['Ad account', s.account], ['Labels', s.labels.join(', ')], ['Campaign name pattern', s.namePattern], ['Numbering', s.numbering]], 's6')}
${group('Bidding and budget', [['Bidding', `Maximize Clicks, max CPC ₹${s.maxCpc}`], ['Daily budget per campaign', `₹${s.budget}`]], 's6')}
${group('Targeting', [['Countries (presence)', namesOf(lists?.countries, s.countries, 'Worldwide (no location targeting)')], ['Languages', namesOf(lists?.languages, s.languages)], ['Match type', s.matchType], ['Keywords', mainFirst(s) ? 'main keyword first, the rest in reserve' : 'all with the campaign']], 's4')}
${group('Structure', [['Ads per ad group', String(s.adsPerAdGroup)], ['Ad groups per campaign', String(s.adGroupsPerCampaign)], ['Pilot', s.pilot > 0 ? `${s.pilot} campaigns` : 'none'], ['Upload speed', speedOf(s) > 0 ? `${speedOf(s)} campaigns an hour` : "no speed limit (Google's daily limit only)"]], 's4')}
${group('Copy and review', [['Model', s.model], ['Copy instructions', s.copyRules || 'default rules'], ['Review before publishing', s.review ? 'yes' : 'no']], 's4')}
${tile(
  `<div class="row between"><div style="min-width:0;flex:1"><h2 style="margin:0">Daily sync</h2><p class="muted small" style="margin:4px 0 0">Daily sync of Google's review results: <b>${dailyOn ? 'on' : 'off'}</b>${dailyOn ? ` (once a day, for ${DAILY_SYNC_DAYS} days after the last upload)` : ''}. "Refresh now" works either way.${state.last_sync ? ` Last fetched ${fmtDate(state.last_sync)}.` : ''}</p></div>
<div class="row">${uploadedAny && !deleting ? button('refresh', `${icon('refresh')}Refresh now`, 'quiet') : ''}${deleting ? '' : button('toggle_daily_sync', dailyOn ? 'Turn daily sync off' : 'Turn daily sync on', 'quiet')}</div></div>`,
  's8',
)}
${tile(`<h2 style="margin:0">Use these settings again</h2><p class="muted small" style="margin:4px 0 12px">Opens New run with everything above filled in.</p><a class="btn quiet" href="/runs/new?from=${run.id}">${icon('copy')}Duplicate run</a>`, 's4')}
${tile('<p class="muted small" style="margin:0">Settings are fixed once a run starts, except the upload speed, which you change on the <a href="/speed">Speed page</a>. To change the others, duplicate the run.</p>', 'tight')}</div>`;
    }

    return page(
      run.name,
      'runs',
      `${head(run.name, metaLine([['globe', esc(showDomain(domain?.name ?? ''))], ['id', `account <span class="num">${esc(showAccount(s.account))}</span>`], ['cal', `created ${fmtDate(run.created_at)}`]]), menu, { letter: (showDomain(domain?.name ?? '?')[0] ?? '?').toUpperCase(), tone: avatarTone(statusTone(run.status, run.waiting)), eyebrow: `<a href="/">Runs</a> / Run ${run.id}` })}
${view.message ? `<div class="note ok">${esc(view.message)}</div>` : ''}
${deleting ? `<div class="note warn">This run is being deleted${state.delete_requested === 'remove' ? ', and its campaigns are being removed from Google Ads' : ''}. It disappears from the list within a minute.</div>` : ''}
${tabs}
${content}
<p class="hint" id="auto-update" data-working="${runIsWorking(run.status, run.waiting) ? '1' : '0'}">This page updates by itself every ${RUN_PAGE_REFRESH_SECONDS} seconds while work is in progress, at most ${RUN_PAGE_REFRESH_MAX_REQUESTS} times (${RUN_PAGE_REFRESH_MAX_MINUTES} minutes). After that you have to reload the page yourself. ${workerNote}</p>
${RUN_PAGE_REFRESH_SCRIPT}`,
    );
  }

  async function deletePage(run: RunRow, problem: string): Promise<string> {
    const db = app.forRun(run.id);
    const state = await db.state();
    const campaigns = (await db.campaigns()).filter((c) => c.campaign_id);
    const ads = (await db.counts()).ads_uploaded;
    const back = `<a class="btn quiet" href="/runs/${run.id}">Cancel</a>`;
    if (!deletable(run, state)) {
      return page('Delete run', 'runs', tile(`<div class="row" style="gap:12px"><span class="iconbox">${icon('trash', 18)}</span><h1 style="font-size:19px">This run cannot be deleted yet</h1></div><p class="muted" style="margin:0">"${esc(run.name)}" is still working. Stop it first (More, then Stop run), then delete it.</p><div class="row end">${back}</div>`, 'dialog'));
    }
    const inAds = campaigns.length > 0;
    return page(
      'Delete run',
      'runs',
      `<form method="post" action="/runs/${run.id}/action" style="display:contents"><input type="hidden" name="action" value="delete">
${tile(
  `<div class="row" style="gap:12px"><span class="iconbox">${icon('trash', 18)}</span><h1 style="font-size:19px">Delete "${esc(run.name)}"?</h1></div>
${problem ? `<div class="note bad">${esc(problem)}</div>` : ''}
<p class="muted" style="margin:0">${inAds ? `This run has ${plural(campaigns.length, 'campaign')} and ${plural(ads, 'ad')} in Google Ads account ${esc(run.settings.account)}. Choose what happens to them.` : 'This run has nothing in Google Ads. Deleting it removes it from the dashboard.'}</p>
<label class="choice"><input type="radio" name="scope" value="record" ${inAds ? '' : 'checked '}required style="margin-top:3px"><span><b>Delete the run only</b><small>${inAds ? 'The campaigns stay in Google Ads exactly as they are (enabled ones keep running). The dashboard forgets this run.' : 'The dashboard forgets this run.'}</small></span></label>
${inAds ? `<label class="choice"><input type="radio" name="scope" value="remove" required style="margin-top:3px"><span><b>Delete the run and remove its campaigns from Google Ads</b><small>${plural(campaigns.length, 'campaign')} and ${campaigns.length === 1 ? 'its budget' : 'their budgets'} are removed from the account. Removed campaigns cannot be restored.</small></span></label>` : ''}
<div><label for="confirm">Type the run name to confirm</label><input type="text" id="confirm" name="confirm" placeholder="${esc(run.name)}" autocomplete="off" required></div>
<div class="row end">${back}<button class="danger">${icon('trash')}Delete run</button></div>`,
  'dialog',
)}</form>`,
    );
  }

  async function reviewPage(run: RunRow, view: RunView): Promise<string> {
    const db = app.forRun(run.id);
    const state = await db.state();
    const crumb = `<a href="/">Runs</a> / <a href="/runs/${run.id}">${esc(run.name)}</a>`;
    if (run.waiting === 'themes') {
      const proposed: string[] = JSON.parse(state.themes_proposed ?? '[]').filter((t: string) => t !== OTHER_THEME);
      const count = (await db.counts()).articles;
      return page(
        'Confirm themes',
        'runs',
        `${head('Confirm the themes', `${count.toLocaleString('en-US')} articles. Nothing has been sent to Google Ads yet.`, `<a class="btn quiet" href="/runs/${run.id}">Back to the run</a>`, { icon: 'check', eyebrow: crumb })}
<form method="post" action="/runs/${run.id}/action" style="display:contents"><input type="hidden" name="action" value="confirm_themes">
<div class="bento">
${tile(
  `<div class="row between" style="margin-bottom:14px"><h2 style="margin:0">Themes proposed by the model <span class="muted" style="font-weight:500" id="theme-count">${proposed.length}</span></h2><button type="button" class="mini" id="theme-add" hidden>${icon('plus', 14)}Add a theme</button></div>
<div class="themegrid" id="theme-boxes" hidden></div>
<div id="theme-plain"><label for="themes">Themes, one per line</label><textarea id="themes" name="themes" style="min-height:${Math.min(600, 40 + proposed.length * 21)}px">${esc(proposed.join('\n'))}</textarea></div>
<p class="hint">Proposed by the model. Edit, add or remove them. At most 30 characters each. "${OTHER_THEME}" is always added for articles that fit no theme.</p>`,
  's8',
)}
<div class="col s4" style="grid-column-end:span 4">
${tile(`<div class="lbl">Waiting for you</div><div class="title2" style="font-size:20px;margin:4px 0 14px">Each theme becomes one or more campaigns</div><button class="white">${icon('check')}Confirm themes and continue</button>`, 'accent')}
${tile('<p class="muted small" style="margin:0">A campaign never mixes themes. Nothing has been sent to Google Ads yet.</p>')}
</div></div></form>
<script>
(function () {
  var area = document.getElementById('themes'), boxes = document.getElementById('theme-boxes'), add = document.getElementById('theme-add'), count = document.getElementById('theme-count');
  function sync() {
    var values = Array.prototype.map.call(boxes.querySelectorAll('input'), function (i) { return i.value.trim(); }).filter(Boolean);
    area.value = values.join('\\n'); count.textContent = values.length;
  }
  function box(value) {
    var wrap = document.createElement('div'); wrap.className = 'themebox';
    var input = document.createElement('input'); input.type = 'text'; input.value = value; input.maxLength = 60; input.setAttribute('aria-label', 'Theme');
    var remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', 'Remove this theme');
    remove.addEventListener('click', function () { wrap.remove(); sync(); });
    input.addEventListener('input', sync);
    wrap.appendChild(input); wrap.appendChild(remove); boxes.appendChild(wrap);
    return input;
  }
  area.value.split('\\n').map(function (t) { return t.trim(); }).filter(Boolean).forEach(box);
  add.addEventListener('click', function () { box('').focus(); });
  document.getElementById('theme-plain').hidden = true; boxes.hidden = false; add.hidden = false;
  sync();
})();
</script>`,
      );
    }
    const campaigns = state.grouped === '1' ? (view.search ? await db.campaignsMatching(view.search) : await db.campaigns()) : [];
    const counts = await db.counts();
    const sizes = await db.allCampaignSizes();
    const adGroups = sizes.reduce((n, r) => n + r.ad_groups, 0);
    const base = `/runs/${run.id}/review${view.search ? `?q=${encodeURIComponent(view.search)}` : ''}`;
    return page(
      'Review',
      'runs',
      `${head('Review and approve', `${counts.campaigns.toLocaleString('en-US')} campaigns · ${counts.articles.toLocaleString('en-US')} ads · read-only`, `<a class="btn quiet" href="/runs/${run.id}">Back to the run</a>`, { icon: 'check', eyebrow: crumb })}
<div class="bento">
${tile(big(counts.campaigns, 'Campaigns'), 's2')}${tile(big(adGroups, 'Ad groups'), 's2')}${tile(big(counts.copy_done, 'Ads'), 's2')}${tile(big(counts.copy_failed, 'Articles with no ad copy', counts.copy_failed > 0 ? 'bad' : ''), 's2')}
${tile(
  `<div class="stack"><div><div class="lbl">Waiting for you</div><div class="title2" style="font-size:18px">Approving starts the upload. Campaigns are created <b>paused</b>${run.settings.pilot > 0 ? `; the pilot (${plural(counts.pilot_campaigns, 'campaign')}) goes first` : ''}.</div>
${counts.copy_failed > 0 ? `<p class="small" style="margin:8px 0 0">${counts.copy_failed} articles have no ad copy after 3 tries. They will not get an ad and will be listed in the report.</p>` : ''}</div>
<form method="post" action="/runs/${run.id}/action"><input type="hidden" name="action" value="approve"><button class="white">${icon('check')}Approve and start the upload</button></form></div>`,
  's4 accent',
)}
<div class="row between" style="grid-column:span 12"><form method="get" action="/runs/${run.id}/review" class="row">${searchBox('q', view.search, 'Search campaigns, titles, keywords', true)}</form><span class="muted">Structure and ad copy</span></div>
${await structureList(db, campaigns, view, base)}</div>`,
    );
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log(`web error: ${(error as Error).stack ?? error}`);
      if (res.headersSent) return res.end();
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Error', '', `<div class="login">${tile(`<div>${brand()}</div><h1 style="font-size:22px">${status === 500 ? 'Something went wrong' : esc((error as Error).message)}</h1><p class="muted" style="margin:0">${status === 500 ? 'The error is in the service logs.' : ''}</p><div><a class="btn quiet" href="/">Back to the runs</a></div>`, 'dialog')}</div>`, false));
    });
  });
}

function sameHost(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readForm(req: IncomingMessage): Promise<Form> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'The file is too large (limit 40 MB).');
    chunks.push(chunk as Buffer);
  }
  const form: Form = {};
  for (const [key, value] of new URLSearchParams(Buffer.concat(chunks).toString('utf8'))) form[key] = value;
  return form;
}
