import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { FakeAds, FakeBatches, freshDb } from './fakes.ts';
import { createWeb, runIsWorking } from '../src/web.ts';
import { tickAll, type Deps } from '../src/engine.ts';
import { parseCsv, readInput, toCsv } from '../src/csv.ts';
import { parseSettings, settingsToForm, DEFAULT_SETTINGS } from '../src/settings.ts';
import type { AppDb } from '../src/db.ts';

const PASSWORD = 'correct horse battery';
const servers: Server[] = [];
const dbs: AppDb[] = [];
after(async () => {
  for (const s of servers) s.close();
  for (const d of dbs) await d.close();
});

async function start() {
  const app = await freshDb();
  dbs.push(app);
  const server = createWeb(app, { password: PASSWORD });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = '';
  const get = (path: string) => fetch(base + path, { headers: { cookie }, redirect: 'manual' });
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form), redirect: 'manual' });
  const login = async () => {
    const r = await post('/login', { password: PASSWORD });
    assert.equal(r.status, 303);
    cookie = r.headers.get('set-cookie')!.split(';')[0];
  };
  const batches = new FakeBatches();
  const ads = new FakeAds();
  const deps: Deps = { app, batches, adsFor: () => ads };
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await tickAll(deps);
  };
  return { app, base, get, post, login, batches, ads, ticks };
}

const RUN_FORM = { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['Ponly Test'], pilot: 1 }), name: 'First run' };
const CSV = ['URL,Title,Keyword', 'https://example.com/chicken-1/,Chicken one,"chicken soup, best chicken soup"', 'https://example.com/chicken-2/,Chicken two,chicken roast', 'https://example.com/cake-1/,Cake one,cake lemon', 'https://example.com/cake-1/,Cake again,cake again', 'https://example.com/x/,,no title'].join('\n');

test('every page needs the password; a wrong password does not sign in', async () => {
  const { get, post, base } = await start();
  for (const path of ['/', '/domains', '/runs/new', '/runs/1', '/runs/1/report.csv']) {
    const r = await get(path);
    assert.equal(r.status, 303, path);
    assert.equal(r.headers.get('location'), '/login');
  }
  const wrong = await post('/login', { password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('set-cookie'), null);
  const forged = await fetch(base + '/', { headers: { cookie: 'cb=99999999999999.deadbeef' }, redirect: 'manual' });
  assert.equal(forged.status, 303);
  assert.equal((await post('/runs/1/action', { action: 'approve' })).status, 303);
});

test('a form posted from another site is refused', async () => {
  const { post, login } = await start();
  await login();
  const r = await post('/speed/account', { account: '197-000-0000', limit: '5' }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('full flow through the dashboard: domain, run with review and pilot, confirm themes, approve, enable, report', async () => {
  const { app, get, post, login, ads, ticks } = await start();
  await login();

  // Domain with defaults.
  const bad = await post('/domains/new', { ...settingsToForm(DEFAULT_SETTINGS), name: '', countries: 'USA' });
  assert.equal(bad.status, 400);
  const badText = await bad.text();
  assert.match(badText, /Domain name: required/);
  assert.match(badText, /Country &quot;USA&quot; is not a 2-letter code/);
  assert.equal((await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['Ponly Test'] }), name: 'example.com' })).status, 303);
  const [domain] = await app.domains();
  assert.equal(domain.defaults.account, '197-000-0000');

  // New run: the form is pre-filled from the domain, but "review" must be answered.
  const form = await (await get(`/runs/new?domain=${domain.id}`)).text();
  assert.match(form, /value="197-000-0000"/);
  assert.doesNotMatch(form, /name="review" value="(yes|no)" checked/);
  const noReview = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, review: '', domain_id: String(domain.id), csv: CSV, step: 'start' });
  assert.equal(noReview.status, 400);
  assert.match(await noReview.text(), /Review before publishing: choose yes or no/);
  assert.equal((await app.runs()).length, 0);

  // Check the file: summary with the rows that can't become an ad; nothing is created yet.
  const check = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, review: 'yes', domain_id: String(domain.id), csv: CSV, step: 'check' });
  const checkText = await check.text();
  assert.equal(check.status, 200);
  assert.match(checkText, /<b>3<\/b> articles will become ads/);
  assert.match(checkText, /2 rows can't become an ad/);
  assert.match(checkText, /same URL as row 4/);
  assert.match(checkText, /missing title/);
  assert.equal((await app.runs()).length, 0);

  const started = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, review: 'yes', domain_id: String(domain.id), csv: CSV, step: 'start' });
  assert.equal(started.status, 303);
  const runPath = started.headers.get('location')!;
  const [run] = await app.runs();
  assert.equal(run.settings.pilot, 1);
  assert.equal(run.settings.review, true);

  // Waits for the themes.
  await ticks(3);
  const waitingPage = await (await get(runPath)).text();
  assert.match(waitingPage, /Confirm the themes/);
  // The run page updates by itself; the review page (which has a text box to edit) does not.
  assert.match(waitingPage, /updates by itself every 30 seconds while work is in progress, at most 30 times \(15 minutes\)\. After that you have to reload the page yourself\./);
  assert.equal(waitingPage.split("document.addEventListener('visibilitychange'").length - 1, 1);
  assert.match(waitingPage, /early = \[5, 10\]/, 'the first checks come after 5 and 15 seconds');
  // Waiting for the user is not "work in progress": the page says so, and the script stops after its grace time.
  assert.match(waitingPage, /id="auto-update" data-working="0"/);
  // The note about the worker follows the worker's mode (a worker started on a schedule is off between starts).
  assert.match(waitingPage, /The worker acts about once a minute\.<\/p>/);
  await app.setSetting('worker_mode', 'scheduled');
  assert.match(await (await get(runPath)).text(), /When there is none it is switched off, and it starts again within about 5 minutes/);
  await app.setSetting('worker_mode', 'always');
  assert.doesNotMatch(await (await get(`${runPath}/review`)).text(), /visibilitychange/);
  const themesPage = await (await get(`${runPath}/review`)).text();
  assert.match(themesPage, /Chicken\nCakes<\/textarea>/);
  // A button that doesn't belong to the current state changes nothing.
  assert.match(decodeURIComponent((await post(`${runPath}/action`, { action: 'approve' })).headers.get('location')!), /Nothing changed/);
  assert.match(decodeURIComponent((await post(`${runPath}/action`, { action: 'enable_pilot' })).headers.get('location')!), /Nothing changed/);
  // Only the one-time fetch of Google's country and language lists (2 read-only queries); nothing about the run.
  assert.equal(ads.calls.length, 0);
  assert.ok(ads.queries.length === 2 && ads.queries.every((q) => /FROM (geo_target_constant|language_constant)/.test(q)));
  const tooLong = await post(`${runPath}/action`, { action: 'confirm_themes', themes: 'Chicken\nA theme name that is far too long to be used' });
  assert.match(decodeURIComponent(tooLong.headers.get('location')!), /longer than 30 characters/);
  await post(`${runPath}/action`, { action: 'confirm_themes', themes: 'Chicken\r\nCakes\r\n' });

  // Waits for Approve; the review page shows structure and copy.
  await ticks(3);
  assert.equal((await app.run(run.id))!.waiting, 'approve');
  // The page lists every campaign and shows one of them in full; the first is open, another opens by its link.
  const firstOpen = await (await get(`${runPath}/review`)).text();
  assert.match(firstOpen, /Chicken \| 0002/);
  assert.equal(firstOpen.split('class="adgroup"').length - 1 > 0, true);
  const chicken = (await app.forRun(run.id).campaigns()).find((c) => c.name.startsWith('Chicken'))!;
  assert.match(firstOpen, new RegExp(`page=1&c=${chicken.position}#c${chicken.position}">Open</a>|id="c${chicken.position}"`));
  const review = await (await get(`${runPath}/review?c=${chicken.position}`)).text();
  assert.match(review, /Chicken \| 0002/);
  assert.match(review, /Headline Number 1 \| Headline Number 2/);
  assert.match(review, /Ad group: [^<]*<\/b> <span class="muted">· \d+ keywords<\/span><div class="kws">[\s\S]*?best chicken soup/);
  assert.match(review, /Approve and start the upload/);
  // Only the one-time fetch of Google's country and language lists (2 read-only queries); nothing about the run.
  assert.equal(ads.calls.length, 0);
  assert.ok(ads.queries.length === 2 && ads.queries.every((q) => /FROM (geo_target_constant|language_constant)/.test(q)));
  await post(`${runPath}/action`, { action: 'approve' });

  // Pilot (1 campaign) uploaded paused; rest waits.
  await ticks(2);
  assert.equal(ads.live().length, 1);
  let text = await (await get(runPath)).text();
  assert.match(text, /Pilot uploaded \(paused\)/);
  assert.match(text, /Enable pilot/);
  assert.match(text, /Upload rest/);
  await post(`${runPath}/action`, { action: 'enable_pilot' });
  await post(`${runPath}/action`, { action: 'upload_rest' });
  await ticks(2);
  assert.equal(ads.live().length, 2);
  assert.equal(ads.live().filter((c) => c.fields.status === 3).length, 1, 'the rest stays paused');
  await post(`${runPath}/action`, { action: 'enable_rest' });
  await ticks(1);
  text = await (await get(runPath)).text();
  assert.match(text, /Uploaded and enabled: 2 campaigns/);

  // Refresh now asks for a new sync.
  const before = (await app.forRun(run.id).get('last_sync'))!;
  await new Promise((r) => setTimeout(r, 5));
  await post(`${runPath}/action`, { action: 'refresh' });
  await ticks(1);
  assert.notEqual(await app.forRun(run.id).get('last_sync'), before);

  // Report: one line per row of the file.
  const report = await get(`${runPath}/report.csv`);
  assert.match(report.headers.get('content-disposition')!, /attachment/);
  const rows = parseCsv(await report.text());
  assert.deepEqual(rows.slice(1).map((r) => [r[0], r[4], r[5]]), [
    ['2', 'Created', ''],
    ['3', 'Created', ''],
    ['4', 'Created', ''],
    ['5', 'Not created', 'same URL as row 4 (one ad per URL)'],
    ['6', 'Not created', 'missing title'],
  ]);
  assert.equal(rows[1][3], 'chicken soup, best chicken soup');
  assert.equal(rows[1][10], 'APPROVED (REVIEWED)');

  // A second run with a URL of the first: allowed, with a warning.
  const again = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, name: 'Second', review: 'no', domain_id: String(domain.id), csv: 'URL,Title,Keyword\nhttps://example.com/cake-1/,Cake,cake', step: 'check' });
  assert.match(await again.text(), /Warning: 1 URLs are already in an earlier run/);

  // The overview lists the run. Operations are not counted any more and there is no cap to set.
  const overview = await (await get('/')).text();
  assert.match(overview, /First run/);
  assert.match(overview, /Google's daily limit<\/div><div class="title2"[^>]*>Not reached<\/div><div class="muted small"[^>]*>Google has not refused a request for it so far\./);
  assert.doesNotMatch(overview, /operations in the last 24 hours|Daily cap/i);
  assert.equal((await post('/settings/cap', { cap: '9000' })).status, 404);
  assert.equal(await app.getSetting('daily_cap'), undefined);
  for (const path of ['/', '/speed', runPath, `${runPath}?tab=settings`, '/runs/new']) {
    const text = await (await get(path)).text();
    assert.doesNotMatch(text, /daily cap|of 14,000|Save cap|operations, last 24 hours/i, path);
  }
});

test('text from the file is shown as text, never as HTML', async () => {
  const { app, get, post, login, ticks } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm(DEFAULT_SETTINGS), name: '<b>x</b>.com' });
  const [domain] = await app.domains();
  const csv = 'URL,Title,Keyword\nhttps://example.com/a/,"<script>alert(1)</script>","chicken <img src=x>"';
  const started = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, name: '<i>run</i>', review: 'no', domain_id: String(domain.id), csv, step: 'start' });
  const runPath = started.headers.get('location')!;
  await ticks(4);
  // Without review the run never waits, so the review address leads to the run's "Ad copy" tab.
  assert.equal((await get(`${runPath}/review`)).headers.get('location'), `${runPath}?tab=copy`);
  for (const path of ['/', '/domains', runPath, `${runPath}?tab=campaigns`, `${runPath}?tab=copy`, `${runPath}?tab=settings`, `${runPath}/delete`]) {
    const text = await (await get(path)).text();
    assert.doesNotMatch(text, /<script>alert|<img src=x>|<i>run<\/i>|<b>x<\/b>/, path);
  }
  assert.match(await (await get(`${runPath}?tab=copy`)).text(), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('CSV reading and writing', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","he said ""hi"""\n"two\nlines",z'), [['a', 'b'], ['x, y', 'he said "hi"'], ['two\nlines', 'z']]);
  assert.deepEqual(parseCsv(toCsv([['a,b', 'c"d', 'e\nf', 5, null]])), [['a,b', 'c"d', 'e\nf', '5', '']]);
  assert.deepEqual(readInput('Title,Keyword\nx,y').problems, ['no "URL" column in the first row']);
  assert.deepEqual(readInput('').problems, ['the file is empty']);
  const input = readInput('﻿Keywords, Title ,URL\n"a,  b , a",T,https://x.com/1\n');
  assert.deepEqual(input.articles, [{ rowNumber: 2, url: 'https://x.com/1', title: 'T', keywords: ['a', 'b'] }]);
});

test('settings form: every wrong value is reported, nothing is corrected silently', () => {
  const good = parseSettings({ ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-844-9758', labels: ['A', 'B'] }), review: 'no', speedChoice: 'steady' }, true);
  assert.deepEqual(good.problems, []);
  // Steady is about 2,000 ads a day: with the default 3 x 4 = 12 ads per campaign that is 6.94 campaigns an hour.
  assert.equal(good.settings.speed, 6.94);
  // A run has no default speed: leaving it out is a problem, and so is a custom speed that is not a number.
  const noSpeed = parseSettings({ ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-844-9758', labels: ['A'] }), review: 'no' }, true);
  assert.deepEqual(noSpeed.problems, ['Upload speed: choose Gentle, Steady, Full or Custom']);
  const speeds = (choice: string, custom = '', extra: Record<string, string> = {}) => parseSettings({ ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-844-9758', labels: ['A'] }), review: 'no', speedChoice: choice, speedCustom: custom, ...extra }, true);
  assert.equal(speeds('gentle', '', { adsPerAdGroup: '3', adGroupsPerCampaign: '15' }).settings.speed, 0.93);
  assert.equal(speeds('steady', '', { adsPerAdGroup: '3', adGroupsPerCampaign: '15' }).settings.speed, 1.85);
  assert.equal(speeds('full').settings.speed, 0);
  assert.equal(speeds('custom', '2.5').settings.speed, 2.5);
  for (const wrong of ['', 'fast', '0', '-1', '1001', '1.234']) assert.match(speeds('custom', wrong).problems.join(), /Upload speed: .* is not a number of campaigns per hour/, wrong);
  // A domain's defaults carry no speed.
  assert.equal(parseSettings({ ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-844-9758', labels: ['A'] }), review: 'no', speedChoice: 'steady' }, false).settings.speed, 0);
  assert.deepEqual(good.settings.labels, ['A', 'B']);
  assert.equal(good.settings.review, false);
  const bad = parseSettings({ account: '12', labels: '', namePattern: 'x', numbering: '', maxCpc: 'abc', budget: '0', countries: 'usa', languages: 'english', matchType: 'x', adsPerAdGroup: '4', adGroupsPerCampaign: '0', pilot: '-1', model: 'gpt', review: '' }, true);
  assert.equal(bad.problems.length, 15, bad.problems.join('\n'));
  // No country is allowed: it means worldwide.
  const worldwide = parseSettings({ ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-844-9758', labels: ['A'], countries: [] }), review: 'no', speedChoice: 'full' }, true);
  assert.deepEqual(worldwide.problems, []);
  assert.deepEqual(worldwide.settings.countries, []);
});

test('countries and languages: Google\'s lists are loaded once and offered by name; before that the forms take codes', async () => {
  const { app, get, post, login, ads, ticks, batches } = await start();
  await login();
  // Not loaded yet: plain code fields.
  let form = await (await get('/domains/new')).text();
  assert.match(form, /name="countries" value="US"/);
  assert.match(form, /Google&#39;s list of names is not loaded yet|Google's list of names is not loaded yet/);
  assert.doesNotMatch(form, /data-picker/);

  // The first account asked can't answer; the next one can. The failure is shown until then.
  const asked: string[] = [];
  const deps: Deps = { app, batches, listsAccount: '111-111-1111', adsFor: (id) => (asked.push(id), ads) };
  ads.failLists = true;
  await tickAll(deps);
  assert.match(await (await get('/')).text(), /could not be loaded yet[\s\S]*Not allowed for this customer/);
  await tickAll(deps);
  assert.equal(asked.length, 1, 'not tried again within 30 minutes');
  ads.failLists = false;
  await app.setSetting('google_lists_tried', new Date(Date.now() - 31 * 60 * 1000).toISOString());
  await tickAll(deps);
  const queriesAfterLoad = ads.queries.length;
  await tickAll(deps);
  assert.equal(ads.queries.length, queriesAfterLoad, 'loaded once, never fetched again');
  assert.doesNotMatch(await (await get('/')).text(), /could not be loaded yet/);

  // Loaded: pick by full name; the form still posts codes.
  form = await (await get('/domains/new')).text();
  assert.match(form, /data-picker/);
  assert.match(form, /<option value="United Kingdom" data-code="GB">/);
  assert.match(form, /<option value="Chinese \(simplified\)" data-code="zh_CN">/);
  assert.match(form, /<input type="hidden" name="countries" value="US">/);
  const unknown = await post('/domains/new', { ...settingsToForm(DEFAULT_SETTINGS), name: 'a.com', countries: 'US, XX', languages: 'en, xx' });
  assert.equal(unknown.status, 400);
  const unknownText = await unknown.text();
  assert.match(unknownText, /Country &quot;XX&quot; is not in Google&#39;s list of countries/);
  assert.match(unknownText, /Language &quot;xx&quot; is not in Google&#39;s list of languages/);
  assert.equal((await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'a.com', countries: 'US, GB', languages: 'en, zh_CN' })).status, 303);
  const domain = (await app.domains()).find((d) => d.name === 'a.com')!;
  assert.deepEqual(domain.defaults.languages, ['en', 'zh_CN']);

  // No country picked: the form says worldwide, and the run page too.
  const empty = await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'world.com', countries: '' });
  assert.equal(empty.status, 303);
  const world = (await app.domains()).find((d) => d.name === 'world.com')!;
  assert.deepEqual(world.defaults.countries, []);
  assert.match(await (await get(`/runs/new?domain=${world.id}`)).text(), /data-empty="Worldwide \(no country selected\)"[\s\S]*name="countries" value=""/);
  const worldRun = await post('/runs/new', { speedChoice: 'full', ...settingsToForm(world.defaults), name: 'World', review: 'yes', domain_id: String(world.id), csv: 'URL,Title,Keyword\nhttps://world.com/1/,Chicken,chicken', step: 'start' });
  assert.match(await (await get(`${worldRun.headers.get('location')!}?tab=settings`)).text(), /Worldwide \(no location targeting\)/);

  // A run with those settings: names on the run page, and Google gets both countries and both languages.
  const started = await post('/runs/new', { speedChoice: 'full', ...settingsToForm(domain.defaults), name: 'Names', review: 'no', domain_id: String(domain.id), csv: 'URL,Title,Keyword\nhttps://a.com/1/,Chicken,chicken', step: 'start' });
  const runPath = started.headers.get('location')!;
  await ticks(4);
  const text = await (await get(runPath)).text();
  assert.match(text, /United Kingdom, United States|United States, United Kingdom/);
  assert.match(text, /English, Chinese \(simplified\)/);
  const [campaign] = ads.live();
  assert.deepEqual(campaign.locations.sort(), ['geoTargetConstants/2826', 'geoTargetConstants/2840']);
  assert.deepEqual(campaign.languages.sort(), ['languageConstants/1000', 'languageConstants/1017']);
});

test('daily sync can be turned off per run; "Refresh now" still works', async () => {
  const { app, get, post, login, ticks } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'a.com' });
  const [domain] = await app.domains();
  const started = await post('/runs/new', { speedChoice: 'full', ...settingsToForm(domain.defaults), name: 'Sync', review: 'no', domain_id: String(domain.id), csv: 'URL,Title,Keyword\nhttps://a.com/1/,Chicken,chicken', step: 'start' });
  const runPath = started.headers.get('location')!;
  const db = app.forRun(1);
  await ticks(4);
  const first = (await db.get('last_sync'))!;
  assert.ok(first);
  assert.match(await (await get(`${runPath}?tab=settings`)).text(), /Daily sync of Google's review results: <b>on<\/b>/);
  // A day later the daily sync is due.
  const dayAgo = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  await db.set('last_sync', dayAgo);
  await post(`${runPath}/action`, { action: 'toggle_daily_sync' });
  assert.match(await (await get(`${runPath}?tab=settings`)).text(), /Daily sync of Google's review results: <b>off<\/b>/);
  await ticks(2);
  assert.equal(await db.get('last_sync'), dayAgo, 'no daily sync while it is off');
  await post(`${runPath}/action`, { action: 'refresh' });
  await ticks(1);
  assert.notEqual(await db.get('last_sync'), dayAgo, 'Refresh now works with daily sync off');
  await db.set('last_sync', dayAgo);
  await post(`${runPath}/action`, { action: 'toggle_daily_sync' });
  await ticks(1);
  assert.notEqual(await db.get('last_sync'), dayAgo, 'daily sync runs again once it is on');
});

test('the run page updates by itself only while the worker has something in progress', () => {
  for (const status of ['Imported', 'Grouping: asking for the theme list', 'Grouping: tagging 10 articles', 'Writing ad copy: 4 articles to go', 'Uploading pilot: 3 campaigns to go', 'Uploading: 200 campaigns to go (waiting for ad copy)', 'Adding late ads to 2 campaigns', 'Error (will retry next minute): boom']) {
    assert.equal(runIsWorking(status, null), true, status);
  }
  for (const status of ['Stopped: preflight failed: x', 'Uploaded (paused): 1 campaigns. 1 not enabled yet', 'Uploaded and enabled: 1 campaigns', 'Pilot uploaded (paused): 5 campaigns. Next: Enable pilot, Upload rest', 'Nothing was uploaded', "Waiting: Google's daily API limit is used up. Resuming at 2026-12-01"]) {
    assert.equal(runIsWorking(status, null), false, status);
  }
  assert.equal(runIsWorking('Waiting for you: confirm the 2 themes', 'themes'), false);
  assert.equal(runIsWorking('Waiting for you: review and approve', 'approve'), false);
});

// A run with 12 articles in 2 themes, no review, uploaded and enabled.
async function uploadedRun() {
  const ctx = await start();
  await ctx.login();
  await ctx.post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'example.com' });
  const [domain] = await ctx.app.domains();
  const lines = ['URL,Title,Keyword'];
  for (let i = 0; i < 12; i++) lines.push(`https://example.com/${i % 2 ? 'cake' : 'chicken'}-${i}/,${i % 2 ? 'Cake' : 'Chicken'} dish ${i},"${i % 2 ? 'cake' : 'chicken'} recipe ${i}"`);
  const started = await ctx.post('/runs/new', { speedChoice: 'full', ...settingsToForm({ ...domain.defaults, adsPerAdGroup: 3, adGroupsPerCampaign: 1 }), name: 'Buttons', review: 'no', domain_id: String(domain.id), csv: lines.join('\n'), step: 'start' });
  const runPath = started.headers.get('location')!;
  const db = ctx.app.forRun(Number(runPath.split('/').pop()));
  await ctx.ticks(5);
  const message = async (form: Record<string, string>) => new URL((await ctx.post(`${runPath}/action`, form)).headers.get('location')!, ctx.base).searchParams.get('msg') ?? '';
  return { ...ctx, runPath, db, domain, message };
}

test('pause and enable buttons: the whole run from the More menu, one campaign from its row; the button goes back to where it was pressed', async () => {
  const { get, post, ticks, ads, runPath, db, message } = await uploadedRun();
  const campaigns = await db.campaigns();
  assert.equal(campaigns.length, 4);
  // Nothing is enabled yet: no "Pause campaigns" in the menu, and the row buttons say Enable.
  let page = await (await get(`${runPath}?tab=campaigns`)).text();
  assert.doesNotMatch(page, /value="pause_all"/);
  assert.equal(page.split('value="enable_campaign"').length - 1, 4);
  assert.match(await message({ action: 'pause_all' }), /Nothing changed: no campaign of this run is enabled/);

  // Enable one campaign from its row; the redirect keeps the tab, the filter and the page.
  const one = await post(`${runPath}/action`, { action: 'enable_campaign', name: campaigns[1].name, back: '?tab=campaigns&state=paused&page=1' });
  const location = new URL(one.headers.get('location')!, 'http://x');
  assert.equal(location.pathname, runPath);
  assert.equal(location.searchParams.get('tab'), 'campaigns');
  assert.equal(location.searchParams.get('state'), 'paused');
  assert.match(location.searchParams.get('msg')!, /will be enabled in Google Ads within a minute/);
  assert.match(await (await get(`${runPath}?tab=campaigns`)).text(), /Enabling…/);
  await ticks(1);
  const enabled = () => ads.live().filter((c) => c.fields.status === 2).map((c) => c.fields.name);
  assert.deepEqual(enabled(), [campaigns[1].name]);
  // A "back" that is not a query string of this page is ignored.
  const evil = await post(`${runPath}/action`, { action: 'enable_campaign', name: campaigns[0].name, back: 'https://evil.example/' });
  assert.ok(evil.headers.get('location')!.startsWith(`${runPath}?msg=`));
  // A campaign that is not in the run, or a request that does not fit, changes nothing.
  assert.match(await message({ action: 'pause_campaign', name: 'No such campaign' }), /Nothing changed: that campaign is not in this run/);
  assert.match(await message({ action: 'pause_campaign', name: campaigns[3].name }), /Nothing changed: .* is not enabled/);
  await ticks(1);
  assert.equal(enabled().length, 2);

  // Pause the whole run.
  page = await (await get(runPath)).text();
  assert.match(page, /Pauses the 2 enabled campaigns in Google Ads/);
  assert.match(await message({ action: 'pause_all' }), /2 enabled campaigns will be paused in Google Ads within a minute/);
  await ticks(1);
  assert.equal(enabled().length, 0);
  page = await (await get(`${runPath}?tab=campaigns&state=enabled`)).text();
  assert.match(page, /No campaign matches/);
  // Filter and search on the Campaigns tab.
  page = await (await get(`${runPath}?tab=campaigns&q=${encodeURIComponent(campaigns[2].name)}`)).text();
  assert.match(page, /Showing 1 of 1 \(of 4 in the run\)/);
});

test('stop, resume, retry and duplicate buttons', async () => {
  const { get, ticks, ads, runPath, db, message, app, post, domain } = await uploadedRun();
  // Stop: the menu then offers Resume, and "Upload rest"-type work is refused.
  assert.match(await message({ action: 'stop' }), /^Stopped\./);
  assert.match(await message({ action: 'stop' }), /Nothing changed: the run is already stopped/);
  let page = await (await get(runPath)).text();
  assert.match(page, /Stopped by you/);
  assert.match(page, /value="resume"/);
  assert.doesNotMatch(page, /value="stop"/);
  assert.match(await message({ action: 'retry_failed' }), /Nothing changed: the run is stopped/);
  await ticks(2);
  assert.match((await db.run()).status, /^Stopped by you/);
  assert.match(await message({ action: 'resume' }), /^Resumed\./);
  await ticks(1);
  assert.match((await db.run()).status, /^Uploaded \(paused\)/);
  assert.match(await message({ action: 'resume' }), /Nothing changed: the run is not stopped/);

  // Retry: nothing has failed, so nothing changes and no button is offered.
  assert.match(await message({ action: 'retry_failed' }), /Nothing changed: nothing has failed/);
  assert.doesNotMatch(await (await get(`${runPath}?tab=campaigns`)).text(), /value="retry_failed"/);
  // With a refused ad the button appears, with the count, and the retry puts the ad into its campaign.
  const url = (await db.allArticles())[0].url;
  await app.pool.query("UPDATE articles SET ad_status = 'error', ad_id = NULL, error = 'policy' WHERE run_id = $1 AND url = $2", [db.runId, url]);
  ads.ads = ads.ads.filter((a) => a.url !== url);
  assert.match(await (await get(`${runPath}?tab=campaigns`)).text(), /Retry failed \(1\)/);
  assert.match(await message({ action: 'retry_failed' }), /Trying again: 1 ad\./);
  await ticks(2);
  assert.equal((await db.article(url))!.ad_status, 'uploaded');
  assert.equal(ads.ads.filter((a) => a.url === url).length, 1);

  // Duplicate: New run opens with this run's settings (not the domain's), and asks for review again.
  const form = await (await get(`/runs/new?from=${db.runId}`)).text();
  assert.match(form, /Settings copied from &quot;Buttons&quot;/);
  assert.match(form, /name="adGroupsPerCampaign" value="1"/);
  assert.notEqual(domain.defaults.adGroupsPerCampaign, 1);
  assert.doesNotMatch(form, /name="review" value="(yes|no)" checked/);
  assert.equal((await get('/runs/new?from=999')).status, 404);
  assert.equal((await post(`${runPath}/action`, { action: 'no_such_action' })).status, 400);
});

test('delete button: only when the run is not working, only with the typed name, and with a choice for the campaigns', async () => {
  const { get, post, ticks, ads, runPath, db, app, message } = await uploadedRun();
  const id = db.runId;
  // The delete page explains both choices, with the real numbers.
  let page = await (await get(`${runPath}/delete`)).text();
  assert.match(page, /This run has 4 campaigns and 12 ads in Google Ads account 197-000-0000/);
  assert.match(page, /value="record"/);
  assert.match(page, /value="remove"/);
  // No choice, or the wrong name: nothing is deleted and the page says why.
  let refused = await post(`${runPath}/action`, { action: 'delete', confirm: 'Buttons' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Choose what happens to the campaigns in Google Ads/);
  refused = await post(`${runPath}/action`, { action: 'delete', scope: 'remove', confirm: 'buttons' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /The name you typed is not the name of this run\. Nothing was deleted\./);
  await ticks(1);
  assert.ok(await app.run(id));
  assert.equal(ads.live().length, 4);

  // Accepted: the run says it is being deleted, its buttons stop working, and the worker removes it.
  const accepted = await post(`${runPath}/action`, { action: 'delete', scope: 'remove', confirm: 'Buttons' });
  assert.equal(accepted.status, 303);
  assert.match(decodeURIComponent(accepted.headers.get('location')!), /^\/\?msg="Buttons" will be deleted within a minute\./);
  page = await (await get(runPath)).text();
  assert.match(page, /This run is being deleted, and its campaigns are being removed from Google Ads/);
  assert.doesNotMatch(page, /aria-label="More actions"/);
  assert.match(await message({ action: 'pause_all' }), /Nothing changed: this run is being deleted/);
  await ticks(1);
  assert.equal(await app.run(id), undefined);
  assert.equal(ads.live().length, 0);
  assert.equal((await get(runPath)).status, 404);
  assert.match(await (await get('/?msg=x')).text(), /No runs yet/);
});

test('a run that is still working cannot be deleted until it is stopped', async () => {
  const { app, get, post, login, ticks } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm(DEFAULT_SETTINGS), name: 'example.com' });
  const [domain] = await app.domains();
  const started = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, review: 'yes', domain_id: String(domain.id), csv: CSV, step: 'start' });
  const runPath = started.headers.get('location')!;
  await ticks(3);
  assert.equal((await app.run(1))!.waiting, 'themes');
  assert.match(await (await get(runPath)).text(), /Delete run: available once the run is stopped/);
  assert.match(await (await get(`${runPath}/delete`)).text(), /This run cannot be deleted yet/);
  const refused = await post(`${runPath}/action`, { action: 'delete', scope: 'record', confirm: 'First run' });
  assert.equal(refused.status, 400);
  await post(`${runPath}/action`, { action: 'stop' });
  // Nothing is in Google Ads, so there is only one choice.
  const page = await (await get(`${runPath}/delete`)).text();
  assert.match(page, /This run has nothing in Google Ads/);
  assert.doesNotMatch(page, /value="remove"/);
  assert.equal((await post(`${runPath}/action`, { action: 'delete', scope: 'record', confirm: 'First run' })).status, 303);
  await ticks(1);
  assert.equal(await app.run(1), undefined);
});

test('runs list: filters, search and the three tiles', async () => {
  const { get, runPath } = await uploadedRun();
  let page = await (await get('/')).text();
  assert.match(page, /No run is working right now/);
  assert.match(page, /All 1<\/a>/);
  assert.match(page, /Done or stopped 1<\/a>/);
  assert.match(page, /4 of 4 campaigns/);
  assert.match(page, new RegExp(`href="${runPath}">Buttons</a>`));
  assert.match(page, /href="\/runs\/new\?from=1">Duplicate<\/a>/);
  page = await (await get('/?filter=waiting')).text();
  assert.match(page, /No run matches/);
  page = await (await get('/?q=nothing-like-this')).text();
  assert.match(page, /No run matches/);
  page = await (await get('/?q=butt')).text();
  assert.match(page, /Buttons<\/a>/);
});

test('every page carries the new name and the theme switch; the old name is gone', async () => {
  const { get, runPath } = await uploadedRun();
  for (const path of ['/', '/domains', '/domains/new', '/runs/new', '/runs/new?domain=1', runPath, `${runPath}?tab=campaigns`, `${runPath}?tab=copy`, `${runPath}?tab=settings`, `${runPath}/delete`]) {
    const text = await (await get(path)).text();
    assert.match(text, /· Ads Buddy AI<\/title>/, path);
    assert.match(text, /data-set-theme="dark"/, path);
    assert.doesNotMatch(text, /Campaign Builder/, path);
  }
});

test('new run: the file can be checked before a speed is chosen, the check shows what each speed means, and Start needs a choice', async () => {
  const { app, post, login } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'example.com' });
  const [domain] = await app.domains();
  const lines = ['URL,Title,Keyword'];
  for (let i = 0; i < 90; i++) lines.push(`https://example.com/a-${i}/,Dish ${i},"keyword ${i}, other keyword ${i}"`);
  const form = { ...settingsToForm({ ...domain.defaults, adsPerAdGroup: 3, adGroupsPerCampaign: 15 }), name: 'Speedy', review: 'no', domain_id: String(domain.id), csv: lines.join('\n') };
  const checked = await post('/runs/new', { ...form, step: 'check' });
  assert.equal(checked.status, 200);
  const text = await checked.text();
  assert.match(text, /What each upload speed means for this file/);
  // 90 articles, 30 ad groups, 2 campaigns; Gentle is 0.93 and Steady 1.85 campaigns an hour at 45 ads. No operations estimate.
  assert.match(text, /Estimate: at least 2 campaigns of up to 45 ads\.<\/p>/);
  assert.doesNotMatch(text, /Google Ads operations \(|daily cap/i);
  assert.match(text, /<b>Full<\/b><\/td><td class="num">no limit<\/td><td class="num">as many as Google allows<\/td><td>Uploads without pause until Google refuses for its daily limit, then waits and carries on/);
  assert.match(text, /This app does not count operations\./);
  assert.match(text, /<b>Gentle<\/b><\/td><td class="num">0\.93<\/td>/);
  assert.match(text, /<b>Steady<\/b><\/td><td class="num">1\.85<\/td>/);
  assert.match(text, /<b>Full<\/b><\/td><td class="num">no limit<\/td>/);
  assert.doesNotMatch(text, /name="speedChoice" value="\w+" checked/, 'no speed is chosen for you');
  // Start without a choice: refused, nothing created.
  const refused = await post('/runs/new', { ...form, step: 'start' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Upload speed: choose Gentle, Steady, Full or Custom/);
  assert.equal((await app.runs()).length, 0);
  const started = await post('/runs/new', { ...form, step: 'start', speedChoice: 'steady' });
  assert.equal(started.status, 303);
  assert.equal((await app.runs())[0].settings.speed, 1.85);
  const custom = await post('/runs/new', { ...form, name: 'Custom', step: 'start', speedChoice: 'custom', speedCustom: '0.5' });
  assert.equal(custom.status, 303);
  assert.equal((await app.runs())[0].settings.speed, 0.5);
});

test('Speed page: shows every uploading run and account, sets a run\'s speed and an account\'s limit, and shows Google\'s daily limit', async () => {
  const { app, get, post, login, ticks, ads } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['L'] }), name: 'https://example.com/' });
  const [domain] = await app.domains();
  const lines = ['URL,Title,Keyword'];
  for (let i = 0; i < 24; i++) lines.push(`https://example.com/${i % 2 ? 'cake' : 'chicken'}-${i}/,${i % 2 ? 'Cake' : 'Chicken'} dish ${i},"${i % 2 ? 'cake' : 'chicken'} recipe ${i}"`);
  const started = await post('/runs/new', { ...settingsToForm({ ...domain.defaults, adsPerAdGroup: 3, adGroupsPerCampaign: 1 }), name: 'Paced', review: 'no', speedChoice: 'custom', speedCustom: '2', domain_id: String(domain.id), csv: lines.join('\n'), step: 'start' });
  const runPath = started.headers.get('location')!;
  await ticks(5);
  assert.equal(ads.live().length, 1);
  let page = await (await get('/speed')).text();
  assert.match(page, /Paced<\/a>/);
  assert.match(page, /example\.com · <span class="num">197-000-0000<\/span>/, 'the domain is shown without https:// and the account with hyphens');
  assert.match(page, /<td class="num">7 of 8<\/td><td class="num">1<\/td><td class="num">1<\/td>/);
  assert.match(page, /name="speed" value="2"/);
  assert.match(page, /About 144 ads a day\./);
  assert.match(page, /about 4 hours <span class="muted">\(the run's speed\)<\/span>/);
  assert.match(page, /name="limit" value="" placeholder="not set"/);
  // The run page says it too.
  assert.match(await (await get(`${runPath}?tab=settings`)).text(), /Upload speed<\/span><span>2 campaigns an hour/);

  // A wrong value changes nothing and says why.
  const wrong = await post('/speed/run', { run_id: '1', speed: 'fast' });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /Speed of &quot;Paced&quot;: &quot;fast&quot; is not a number of campaigns per hour/);
  assert.equal((await app.run(1))!.settings.speed, 2);
  // An account limit slower than the run: it now decides.
  const limited = await post('/speed/account', { account: '197-000-0000', limit: '0.5' });
  assert.match(decodeURIComponent(limited.headers.get('location')!), /Account 197-000-0000: at most 0\.5 campaigns an hour/);
  page = await (await get('/speed')).text();
  assert.match(page, /name="limit" value="0\.5"/);
  assert.match(page, /about 14 hours <span class="muted">\(the account's limit\)<\/span>/);
  assert.equal((await post('/speed/account', { account: '12', limit: '1' })).status, 400);
  assert.equal((await post('/speed/account', { account: '197-000-0000', limit: 'x' })).status, 400);
  // Empty takes the limit away; empty speed means no limit, and the run then finishes.
  await post('/speed/account', { account: '197-000-0000', limit: '' });
  assert.equal(await app.accountLimit('197-000-0000'), undefined);
  const freed = await post('/speed/run', { run_id: '1', speed: '' });
  assert.match(decodeURIComponent(freed.headers.get('location')!), /"Paced": no speed limit/);
  await ticks(2);
  assert.equal(ads.live().length, 8);
  assert.match(await (await get('/speed')).text(), /No run has campaigns waiting to be uploaded/);
  // Google's daily limit: not reached; then Google refuses a request and every page says so, with the time uploads resume.
  let speed = await (await get('/speed')).text();
  assert.match(speed, /Google's daily limit<\/h2><span class="pill ok">Not reached<\/span>/);
  assert.match(speed, /Uploads are not held back by it now\./);
  assert.doesNotMatch(speed, /Save cap|Daily cap|operations, last 24 hours/);
  const { googleQuotaExhausted } = await import('../src/upload.ts');
  const { AdsError } = await import('../src/ads.ts');
  await googleQuotaExhausted(app, new AdsError([{ index: undefined, message: 'Too many requests. Retry in 7200 seconds.', code: 'quota_error.2' }], 'quota'), 1);
  speed = await (await get('/speed')).text();
  assert.match(speed, /Google's daily limit<\/h2><span class="pill warn">Reached<\/span>/);
  assert.match(speed, /Uploads resume at <b>20\d\d-\d\d-\d\d \d\d:\d\d UTC<\/b>\./);
  assert.match(speed, /Last reached 20\d\d-\d\d-\d\d \d\d:\d\d UTC \(once in the last 7 days\)\./);
  assert.match(await (await get('/')).text(), /Google's daily limit<\/div><div class="title2"[^>]*>Reached<\/div><div class="muted small"[^>]*>Uploads resume at 20/);
  assert.match(await (await get('/runs/1')).text(), /Google's daily limit<\/h2><span class="pill warn">Reached<\/span>/);
  assert.equal((await post('/speed/run', { run_id: '99', speed: '1' })).status, 404);
});

test('cancel enabling: a waiting Enable click can be taken back; the button returns and nothing is enabled', async () => {
  const { app, get, post, login, ads, ticks } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['Ponly Test'] }), name: 'example.com' });
  const [domain] = await app.domains();
  const started = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, pilot: '0', name: 'Cancel me', review: 'no', domain_id: String(domain.id), csv: CSV, step: 'start' });
  const runPath = started.headers.get('location')!;
  await ticks(5);
  assert.ok(ads.live().length > 0);
  let page = await (await get(runPath)).text();
  assert.match(page, /value="enable_rest"/);
  assert.doesNotMatch(page, /value="cancel_enable"/);
  // Nothing waiting: the cancel changes nothing.
  assert.match(decodeURIComponent((await post(`${runPath}/action`, { action: 'cancel_enable' })).headers.get('location')!), /Nothing changed: no enabling is waiting/);
  await post(`${runPath}/action`, { action: 'enable_rest' });
  page = await (await get(runPath)).text();
  assert.match(page, /Enabling asked for: done within about a minute/);
  assert.match(page, /value="cancel_enable"/);
  assert.doesNotMatch(page, /value="enable_rest"/);
  const cancelled = await post(`${runPath}/action`, { action: 'cancel_enable' });
  assert.match(decodeURIComponent(cancelled.headers.get('location')!), /Cancelled: nothing will be enabled until you press Enable again/);
  await ticks(2);
  assert.ok(ads.live().every((c) => c.fields.status === 3), 'still paused');
  page = await (await get(runPath)).text();
  assert.match(page, /value="enable_rest"/);
  // Pressed again and not cancelled: enabled on the next pass.
  await post(`${runPath}/action`, { action: 'enable_rest' });
  await ticks(1);
  assert.ok(ads.live().every((c) => c.fields.status === 2));
});

test('main keyword first: the choice on the New run form, the reserve tile, "Add reserve keywords now" and "Back to automatic"', async () => {
  const { app, get, post, login, ads, ticks } = await start();
  await login();
  await post('/domains/new', { ...settingsToForm({ ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['Ponly Test'] }), name: 'example.com' });
  const [domain] = await app.domains();
  // The form offers the choice; "all with the campaign" is what it shows unless chosen otherwise.
  const form = await (await get(`/runs/new?domain=${domain.id}`)).text();
  assert.match(form, /<option value="all" selected>All keywords with the campaign<\/option><option value="main_first">Main keyword first, the rest in reserve<\/option>/);
  // A value that is neither is refused, not corrected.
  const bad = await (await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, pilot: '0', name: 'Bad', review: 'no', keywordOrder: 'some', domain_id: String(domain.id), csv: CSV, step: 'start' })).text();
  assert.match(bad, /Keywords: choose/);
  assert.equal((await app.runs()).length, 0);

  const started = await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, pilot: '0', name: 'Main first', review: 'no', keywordOrder: 'main_first', domain_id: String(domain.id), csv: CSV, step: 'start' });
  const runPath = started.headers.get('location')!;
  const [run] = await app.runs();
  assert.equal(run.settings.keywordOrder, 'main_first');
  // A second run that waits for "Upload rest" holds the reserve back.
  await post('/runs/new', { speedChoice: 'full', ...RUN_FORM, pilot: '1', name: 'Other list', namePattern: 'B {theme} | {number}', review: 'no', domain_id: String(domain.id), csv: CSV, step: 'start' });
  await ticks(8);
  const mine = new Set((await app.forRun(run.id).allArticles()).map((x) => x.ad_group_id));
  const second = () => ads.keywords.filter((k) => mine.has(k.adGroupId) && k.text === 'best chicken soup').length;
  assert.equal(ads.keywords.filter((k) => mine.has(k.adGroupId)).length, 3, 'one keyword per article is in Google Ads');
  assert.equal(second(), 0);
  let page = await (await get(runPath)).text();
  assert.match(page, /Reserve keywords<\/h2>/);
  assert.match(page, /<b>0<\/b> of 1 added/);
  assert.match(page, /Waiting until every run&#39;s campaigns are uploaded. Still to upload: &quot;Other list&quot; \(\d+ campaigns?\)/);
  assert.match(page, /value="reserve_now"/);
  assert.doesNotMatch(page, /value="reserve_auto"/);
  assert.match(await (await get(`${runPath}?tab=settings`)).text(), /main keyword first, the rest in reserve/);
  // Back to automatic when it is already automatic: nothing changes.
  assert.match(decodeURIComponent((await post(`${runPath}/action`, { action: 'reserve_auto' })).headers.get('location')!), /Nothing changed/);
  const now = await post(`${runPath}/action`, { action: 'reserve_now' });
  assert.match(decodeURIComponent(now.headers.get('location')!), /will be added now, without waiting for the other runs/);
  page = await (await get(runPath)).text();
  assert.match(page, /value="reserve_auto"/);
  await ticks(2);
  assert.equal(second(), 1);
  page = await (await get(runPath)).text();
  assert.match(page, /<b>1<\/b> of 1 added/);
  assert.match(page, /Every reserve keyword has been sent to Google Ads/);
  assert.match(decodeURIComponent((await post(`${runPath}/action`, { action: 'reserve_retry' })).headers.get('location')!), /Nothing changed: no reserve keywords have failed/);
  // A run with all keywords at once shows no reserve tile.
  const other = (await app.runs()).find((r) => r.name === 'Other list')!;
  assert.doesNotMatch(await (await get(`/runs/${other.id}`)).text(), /Reserve keywords<\/h2>/);
});

// ---------- Bids pages ----------
const BID_FORM = { account: '197-000-0000', name: 'Revenue list', kind: 'bids', increase: 'steps', decrease: 'once', stepPercent: '20', gapDays: '2' };
const B = (slug: string) => `https://ponly.com/kitchen/${slug}/`;

test('Bids pages need the password; the top bar links to Bids', async () => {
  const { get, post, login } = await start();
  for (const path of ['/bids', '/bids/new', '/bids/1', '/bids/1/report.csv', '/bids/1/log.csv']) {
    const r = await get(path);
    assert.equal(r.status, 303, path);
    assert.equal(r.headers.get('location'), '/login');
  }
  assert.equal((await post('/bids/new', BID_FORM)).headers.get('location'), '/login');
  assert.equal((await post('/bids/1/action', { action: 'apply' })).headers.get('location'), '/login');
  await login();
  const home = await (await get('/')).text();
  assert.match(home, /<a href="\/bids" class="">Bids<\/a>/);
  const list = await (await get('/bids')).text();
  assert.match(list, /No job yet/);
  assert.match(list, /<a href="\/bids" class="on">Bids<\/a>/);
  assert.equal((await get('/bids/99')).status, 404);
  assert.equal((await get('/bids/nope')).status, 404);
});

test('New job: every wrong field is named and nothing is created; a good file creates the job and changes nothing', async () => {
  const { app, ads, get, post, login } = await start();
  await login();
  const form = await (await get('/bids/new')).text();
  assert.match(form, /name="increase" value="once" checked/);
  assert.match(form, /name="stepPercent" value="20"/);
  assert.match(form, /name="gapDays" value="2"/);
  const bad = await post('/bids/new', { account: '123', name: ' ', kind: 'bids', increase: 'x', decrease: 'once', stepPercent: '0', gapDays: '2.5', csv: 'URL,New bid\nx,1' });
  assert.equal(bad.status, 400);
  const text = await bad.text();
  for (const expected of ['Ad account: a Google Ads account ID has 10 digits.', 'Job name: give the job a name.', 'Bids going up: choose', 'Largest step: &quot;0&quot; is not a percentage', 'Days between steps: &quot;2.5&quot; is not a whole number', 'File: no &quot;Current bid&quot; column in the first row.']) assert.ok(text.includes(expected), expected);
  assert.match(text, /name="account" value="123"/, 'what was typed is kept');
  assert.equal((await post('/bids/new', { ...BID_FORM, csv: '' })).status, 400);
  assert.equal((await post('/bids/new', { ...BID_FORM, kind: 'other', csv: 'Final URL\nx' })).status, 400);
  assert.equal((await app.pool.query('SELECT COUNT(*)::int AS n FROM bid_jobs')).rows[0].n, 0);
  // A pause list does not need the bid options.
  const pause = await post('/bids/new', { account: '197-000-0000', name: 'Pause list', kind: 'pause', csv: `Final URL\n${B('a')}` });
  assert.equal(pause.status, 303);
  const created = await post('/bids/new', { ...BID_FORM, csv: `Final URL,Current bid,New bid\n${B('a')},3,4` });
  assert.equal(created.status, 303);
  const path = created.headers.get('location')!;
  assert.match(path, /^\/bids\/\d+$/);
  const waiting = await (await get(path)).text();
  assert.match(waiting, /Reading the account/);
  assert.match(waiting, /id="auto-update" data-working="1"/);
  assert.equal(ads.calls.length + ads.queries.length, 0, 'the dashboard itself never talks to Google Ads');
});

test('a bid job from start to end: preview, a refused Apply, decisions, steps, the report and the log', async () => {
  const { app, ads, get, post, login, ticks } = await start();
  await login();
  const single = ads.addAccountCampaign({ name: 'Single', limit: 2, groups: [{ name: 'g', ads: [B('single')] }] });
  const shared = ads.addAccountCampaign({ name: 'Shared & Co', limit: 3, groups: [{ name: 'g', ads: [B('a'), B('b')] }] });
  const both = ads.addAccountCampaign({ name: 'Both', limit: 3, groups: [{ name: 'g', ads: [B('x'), B('y')] }] });
  ads.addAccountCampaign({ name: 'tCPA', strategy: 'target_cpa', groups: [{ name: 'g', ads: [B('t')] }] });
  const csv = ['Final URL,Current bid,New bid', `${B('single')},2,5`, `${B('a')},3.5,2`, `${B('x')},3,4`, `${B('y')},3,2.5`, `${B('t')},3,4`, `${B('nowhere')},3,4`, 'not a url,3,4'].join('\n');
  const path = (await post('/bids/new', { ...BID_FORM, csv })).headers.get('location')!;
  await ticks(1);
  let page = await (await get(path)).text();
  assert.match(page, /Preview: nothing has been changed/);
  assert.match(page, /3 changes proposed for 7 rows of the file; 2 need your decision/);
  assert.match(page, /Needs your decision <span[^>]*>\(2\)/);
  assert.match(page, /Ready <span[^>]*>\(1\)/);
  assert.match(page, /6 steps over 10 days: 2\.40 → 2\.88 → 3\.46 → 4\.15 → 4\.98 → 5\.00/);
  assert.match(page, /1 other URL with an enabled ad shares this campaign&#39;s limit: the change moves it too\./);
  assert.match(page, /The file says the current bid is 3\.50; in Google Ads it is 3\.00\./);
  assert.match(page, /The file gives different new bids \(2\.50, 4\.00\) for URLs under this one bid\./);
  assert.match(page, /Shared &amp; Co/, 'names are escaped');
  assert.match(page, /Rows nothing is done for <span[^>]*>\(3\)/);
  assert.match(page, /&quot;tCPA&quot;: not changed, its bid strategy is Target CPA/);
  assert.match(page, /not found: no ad in the account shows this URL/);
  assert.match(page, /the URL is not a web address/);
  const ids = [...page.matchAll(/name="d_(\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  const conflictId = page.match(/name="c_(\d+)"/)![1];
  const sharedId = ids.find((id) => id !== conflictId)!;

  // Apply without decisions: refused, the reasons shown, nothing changed.
  const refused = await post(`${path}/action`, { action: 'apply' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Not applied\.[\s\S]*2 flagged changes still need your decision/);
  const noBid = await post(`${path}/action`, { action: 'apply', [`d_${sharedId}`]: 'skip', [`d_${conflictId}`]: 'apply' });
  assert.match(await noBid.text(), /&quot;Both&quot;: choose which new bid to use\./);
  await ticks(2);
  assert.equal(ads.calls.length, 0);

  const applied = await post(`${path}/action`, { action: 'apply', [`d_${sharedId}`]: 'skip', [`d_${conflictId}`]: 'apply', [`c_${conflictId}`]: '4000000' });
  assert.equal(applied.status, 303);
  assert.match(decodeURIComponent(applied.headers.get('location')!), /Applied\. The worker makes the changes within about a minute/);
  assert.equal(ads.calls.length, 0, 'Apply on the dashboard sends nothing itself');
  await ticks(1);
  assert.deepEqual([ads.limitOf(single.id), ads.limitOf(shared.id), ads.limitOf(both.id)], [2.4, 3, 3.6], 'up in steps: one step each; the skipped one untouched');
  page = await (await get(path)).text();
  assert.match(page, /In progress/);
  assert.match(page, /0 done · 2 on their way · 1 not changed/);
  assert.match(page, /you chose to skip it/);
  assert.match(page, /Stop this job/);
  assert.doesNotMatch(page, /Delete this job/, 'a job in progress cannot be deleted');
  assert.match(decodeURIComponent((await post(`${path}/action`, { action: 'delete' })).headers.get('location')!), /Nothing changed: stop the job first/);
  // Applying twice is refused.
  assert.match(await (await post(`${path}/action`, { action: 'apply' })).text(), /This job is not waiting for your approval/);

  const report = parseCsv(await (await get(`${path}/report.csv`)).text());
  assert.deepEqual(report[0], ['Row', 'Final URL', 'Current bid (file)', 'New bid (file)', 'Where', 'What', 'Bid before', 'Bid set', 'Target bid', 'Steps made', 'State', 'Note']);
  assert.deepEqual(report[1], ['2', B('single'), '2.00', '5.00', 'Single', "campaign's maximum CPC bid limit", '2.00', '2.40', '5.00', '1', 'On its way', '']);
  assert.deepEqual(report[2].slice(10), ['Not changed', 'you chose to skip it']);
  assert.deepEqual(report.at(-1)!.slice(10), ['Nothing done', 'the URL is not a web address']);
  assert.equal(report.length, 8, 'every row of the file is in the report');
  const logCsv = parseCsv(await (await get(`${path}/log.csv`)).text());
  assert.deepEqual(logCsv.slice(1).map((l) => l.slice(1)), [['Single', "campaign's maximum CPC bid limit", '2.00', '2.40', 'set: step 1 towards 5.00'], ['Both', "campaign's maximum CPC bid limit", '3.00', '3.60', 'set: step 1 towards 4.00']]);

  // Stop: no further step.
  const stopped = await post(`${path}/action`, { action: 'stop' });
  assert.match(decodeURIComponent(stopped.headers.get('location')!), /Stopped\. 2 changes will not be finished/);
  await app.pool.query("UPDATE bid_targets SET next_at = now() - interval '1 minute' WHERE next_at IS NOT NULL");
  await ticks(2);
  assert.deepEqual([ads.limitOf(single.id), ads.limitOf(both.id)], [2.4, 3.6]);
  page = await (await get(path)).text();
  assert.match(page, /the job was stopped by you/);
  assert.match(page, /2 need a look/);
  const list = await (await get('/bids')).text();
  assert.match(list, /Revenue list/);
  assert.match(list, /Stopped/);
  assert.match(list, /1970000000|197-000-0000/);
  const deleted = await post(`${path}/action`, { action: 'delete' });
  assert.match(decodeURIComponent(deleted.headers.get('location')!), /Job "Revenue list" deleted from the list/);
  assert.equal((await get(path)).status, 404);
  assert.equal((await app.pool.query('SELECT COUNT(*)::int AS n FROM bid_log')).rows[0].n, 4, 'the change log outlives the job');
});

test('pause and turn on through the dashboard; "Read again" for an account; a job whose account cannot be read says so', async () => {
  const { ads, get, post, login, ticks } = await start();
  await login();
  const c = ads.addAccountCampaign({ name: 'Only', limit: 2, groups: [{ name: 'g', ads: [B('only')] }] });
  const pausePath = (await post('/bids/new', { account: '197-000-0000', name: 'Pause list', kind: 'pause', csv: `Final URL\n${B('only')}\n${B('nowhere')}` })).headers.get('location')!;
  await ticks(1);
  let page = await (await get(pausePath)).text();
  assert.match(page, /1 change proposed for 2 rows of the file\./);
  assert.match(page, /pause the campaign/);
  assert.doesNotMatch(page, /Bid now/);
  assert.equal((await post(`${pausePath}/action`, { action: 'apply' })).status, 303);
  await ticks(1);
  assert.equal(ads.campaignOf(c.id).fields.status, 3);
  page = await (await get(pausePath)).text();
  assert.match(page, /1 done · 0 on their way/);
  assert.match(page, /Delete this job/);
  const onPath = (await post('/bids/new', { account: '197-000-0000', name: 'On list', kind: 'enable', csv: `Final URL\n${B('only')}` })).headers.get('location')!;
  await ticks(1);
  assert.match(await (await get(onPath)).text(), /enable the campaign/);
  await post(`${onPath}/action`, { action: 'apply' });
  await ticks(1);
  assert.equal(ads.campaignOf(c.id).fields.status, 2);

  let list = await (await get('/bids')).text();
  assert.match(list, /197-000-0000/);
  assert.match(list, /Read again/);
  assert.match(list, /Read this account/, 'any account can be read, also one no job has used');
  // A preview can be redone after the account got new ads.
  ads.addAccountCampaign({ name: 'Brand new', limit: 2, groups: [{ name: 'g', ads: [B('brand-new')] }] });
  const againPath = (await post('/bids/new', { account: '197-000-0000', name: 'Second pause', kind: 'pause', csv: `Final URL\n${B('only')}\n${B('later')}` })).headers.get('location')!;
  await ticks(1);
  assert.match(await (await get(againPath)).text(), /Read the account again and redo this preview/);
  ads.addAccountCampaign({ name: 'Later', limit: 2, groups: [{ name: 'g', ads: [B('later')] }] });
  const reread = await post(`${againPath}/action`, { action: 'reread' });
  assert.match(decodeURIComponent(reread.headers.get('location')!), /The account will be read again within about a minute, and this preview redone/);
  assert.match(await (await get(againPath)).text(), /Reading the account/);
  await ticks(1);
  assert.match(await (await get(againPath)).text(), /2 changes proposed for 2 rows of the file/);
  assert.match(decodeURIComponent((await post(`${pausePath}/action`, { action: 'reread' })).headers.get('location')!), /Nothing changed: only a job that waits for you/);
  assert.equal((await post('/bids/sync', { account: 'abc' })).status, 400);
  const asked = await post('/bids/sync', { account: '197-000-0000' });
  assert.match(decodeURIComponent(asked.headers.get('location')!), /Account 197-000-0000 will be read within about a minute/);
  list = await (await get('/bids')).text();
  assert.match(list, /reading within a minute/);
  const queries = ads.queries.length;
  await ticks(1);
  assert.equal(ads.queries.length - queries, 2);

  const { AdsError } = await import('../src/ads.ts');
  ads.query = async () => {
    throw new AdsError([{ index: undefined, message: 'The customer is not enabled.', code: 'authorization_error.24' }], 'x');
  };
  const badPath = (await post('/bids/new', { account: '938-000-0000', name: 'Wrong account', kind: 'pause', csv: `Final URL\n${B('only')}` })).headers.get('location')!;
  await ticks(1);
  page = await (await get(badPath)).text();
  assert.match(page, /The job could not be prepared/);
  assert.match(page, /The account could not be read: authorization_error\.24: The customer is not enabled\./);
});

test('Bids pages say when they wait for Google\'s daily limit, and only when something is waiting', async () => {
  const { app, ads, get, post, login, ticks } = await start();
  await login();
  ads.addAccountCampaign({ name: 'Only', limit: 2, groups: [{ name: 'g', ads: [B('only')] }] });
  const until = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  await app.setSetting('google_quota_until', until);
  assert.doesNotMatch(await (await get('/bids')).text(), /Google(?:'|&#39;)s daily API limit is used up/, 'nothing is waiting: no note');
  await post('/bids/sync', { account: '212-958-1495' });
  await ticks(2);
  let list = await (await get('/bids')).text();
  assert.match(list, /Waiting: Google(?:'|&#39;)s daily API limit is used up\.<\/b> What is waiting \(reading the account\) carries on at /);
  assert.match(list, /waiting for Google(?:'|&#39;)s limit/);
  assert.doesNotMatch(list, /reading within a minute/);
  assert.equal(ads.queries.length, 0, 'nothing is asked of Google while its limit is reached');
  const path = (await post('/bids/new', { ...BID_FORM, increase: 'once', csv: `Final URL,Current bid,New bid\n${B('only')},2,3` })).headers.get('location')!;
  await ticks(1);
  let page = await (await get(path)).text();
  assert.match(page, /Waiting to read the account/);
  assert.match(page, /The account is read at /);
  assert.doesNotMatch(page, /id="auto-update"/, 'no auto-update while waiting for hours');
  // The limit is back: everything carries on by itself.
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await ticks(1);
  list = await (await get('/bids')).text();
  assert.doesNotMatch(list, /Google(?:'|&#39;)s daily API limit is used up/);
  page = await (await get(path)).text();
  assert.match(page, /Preview: nothing has been changed/);
  await post(`${path}/action`, { action: 'apply' });
  await app.setSetting('google_quota_until', until);
  await ticks(1);
  page = await (await get(path)).text();
  assert.match(page, /The changes that are due are made at /);
  assert.match(page, /next: when Google(?:'|&#39;)s limit allows/);
  assert.equal(ads.calls.length, 0);
  assert.match(await (await get('/bids')).text(), /What is waiting \(the changes of 1 job\) carries on at /);
});
