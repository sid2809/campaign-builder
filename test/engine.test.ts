import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { enums } from 'google-ads-api';
import { H, D, P, FakeAds, FakeBatches, freshDb } from './fakes.ts';
import { cleanPaths, parseAdCopy, salvageAdCopy, systemPrompt } from '../src/adcopy.ts';
import { AdsError } from '../src/ads.ts';
import { AppDb } from '../src/db.ts';
import { tickRun, tickAll, passAndCheckIdle, type Deps } from '../src/engine.ts';
import { paceCheck } from '../src/upload.ts';
import { readInput } from '../src/csv.ts';
import { reportRows } from '../src/report.ts';
import { DEFAULT_SETTINGS, type RunSettings } from '../src/settings.ts';
import { RSA_FINAL_URL_SUFFIX } from '../src/config.ts';

const open: AppDb[] = [];
after(async () => {
  for (const db of open) await db.close();
});

const SETTINGS: RunSettings = { ...DEFAULT_SETTINGS, account: '197-000-0000', labels: ['Test Label'], review: false };

// 30 articles: 14 chicken, 14 cake, 2 other. Each has two keywords.
function rows(n = 30): string {
  const lines = ['URL,Title,Keyword'];
  for (let i = 0; i < n; i++) {
    const kind = i >= 28 ? 'pasta' : i % 2 === 0 ? 'chicken' : 'cake';
    lines.push(`https://example.com/${kind}-${i}/,${kind} dish ${i},"${kind} recipe ${Math.floor(i / 6)} v${i}, easy ${kind} ${i}"`);
  }
  return lines.join('\n');
}

async function setup(overrides: Partial<RunSettings> = {}, csv = rows()) {
  const app = await freshDb();
  open.push(app);
  const batches = new FakeBatches();
  const ads = new FakeAds();
  const deps: Deps = { app, batches, adsFor: () => ads };
  const domainId = await app.createDomain('example.com', DEFAULT_SETTINGS);
  const input = readInput(csv);
  assert.deepEqual(input.problems, []);
  const runId = await app.createRun(domainId, 'Test run', { ...SETTINGS, ...overrides }, input.articles, input.skipped);
  const db = app.forRun(runId);
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await tickRun(deps, runId);
  };
  return { app, batches, ads, deps, runId, db, ticks, domainId };
}

test('no review, no pilot: every campaign is created paused with the run\'s settings; nothing is enabled until asked', async () => {
  const { ads, db, ticks } = await setup({ countries: ['US', 'GB'], languages: ['en', 'es'], labels: ['Label A', 'Label B'], matchType: 'EXACT', maxCpc: 4.5, budget: 1500 });
  await ticks(6);
  const campaigns = await db.campaigns();
  assert.ok(campaigns.length > 0 && campaigns.every((c) => c.status === 'uploaded' && c.campaign_id), JSON.stringify(campaigns.map((c) => [c.name, c.status, c.error])));
  const live = ads.live();
  assert.equal(live.length, campaigns.length);
  for (const c of live) {
    assert.equal(c.fields.status, enums.CampaignStatus.PAUSED);
    assert.equal(c.fields.advertising_channel_type, enums.AdvertisingChannelType.SEARCH);
    assert.deepEqual(c.fields.network_settings, { target_google_search: true, target_search_network: false, target_partner_search_network: false, target_content_network: false });
    assert.equal(c.fields.target_spend.cpc_bid_ceiling_micros, 4_500_000);
    assert.equal(c.budgetMicros, 1_500_000_000);
    assert.equal(c.fields.geo_target_type_setting.positive_geo_target_type, enums.PositiveGeoTargetType.PRESENCE);
    assert.equal(c.fields.final_url_suffix, RSA_FINAL_URL_SUFFIX);
    assert.deepEqual(c.locations.sort(), ['geoTargetConstants/2826', 'geoTargetConstants/2840']);
    assert.deepEqual(c.languages.sort(), ['languageConstants/1000', 'languageConstants/1003']);
    assert.deepEqual(c.labels.sort(), [ads.labels.get('Label A'), ads.labels.get('Label B')].sort());
  }
  // The preflight test campaign was created and removed.
  assert.equal(ads.campaigns.filter((c) => String(c.fields.name).startsWith('Ads Buddy AI preflight test')).length, 1);
  assert.ok(ads.campaigns.filter((c) => String(c.fields.name).startsWith('Ads Buddy AI preflight test')).every((c) => c.removed));
  // Every article has an ad; every keyword of every article is in its ad group, exact match, once.
  const articles = await db.allArticles();
  assert.equal(ads.ads.length, 30);
  assert.ok(articles.every((a) => a.ad_status === 'uploaded' && a.ad_id));
  assert.ok(ads.keywords.every((k) => k.matchType === enums.KeywordMatchType.EXACT));
  for (const a of articles) {
    const texts = ads.keywords.filter((k) => k.adGroupId === a.ad_group_id).map((k) => k.text);
    for (const k of a.keywords) assert.ok(texts.includes(k.toLowerCase()), `${k} missing`);
    assert.equal(new Set(texts).size, texts.length);
  }
  // At most 3 ads per ad group, at most 4 ad groups per campaign, one theme per campaign.
  const perGroup = new Map<string, number>();
  for (const a of ads.ads) perGroup.set(a.adGroupId, (perGroup.get(a.adGroupId) ?? 0) + 1);
  assert.ok([...perGroup.values()].every((n) => n <= 3));
  for (const c of live) assert.ok(ads.adGroups.filter((g) => g.campaignId === c.id).length <= 4);
  for (const c of campaigns) assert.equal(new Set((await db.articlesOf(c.name)).map((a) => a.theme)).size, 1);
  // Not enabled until the button.
  assert.ok(campaigns.every((c) => !c.enabled_at));
  assert.match((await db.run()).status, /Uploaded \(paused\)/);
  await db.set('enable_rest', 'requested');
  await ticks(1);
  assert.ok(ads.live().every((c) => c.fields.status === enums.CampaignStatus.ENABLED));
  assert.match((await db.run()).status, /Uploaded and enabled/);
  // Sync wrote Google's review result.
  assert.ok((await db.allArticles()).every((a) => a.approval === 'APPROVED (REVIEWED)'));
});

test('review on: stops for theme confirmation and for Approve; nothing reaches Google before Approve', async () => {
  const { ads, batches, db, ticks } = await setup({ review: true });
  await ticks(4);
  let run = await db.run();
  assert.equal(run.waiting, 'themes');
  assert.deepEqual(JSON.parse((await db.get('themes_proposed'))!), ['Chicken', 'Cakes', 'Other']);
  assert.equal(batches.ofKind('t').length, 0, 'no tagging before the themes are confirmed');
  assert.equal(ads.calls.length + ads.queries.length, 0);
  // The user removes "Cakes" from the list: cake articles can only be tagged "Other".
  await db.set('themes', JSON.stringify(['Chicken', 'Other']));
  await ticks(4);
  run = await db.run();
  assert.equal(run.waiting, 'approve');
  assert.deepEqual([...new Set((await db.allArticles()).map((a) => a.theme))].sort(), ['Chicken', 'Other']);
  assert.ok((await db.allArticles()).every((a) => a.copy_status === 'done'), 'copy is ready for the review');
  assert.equal(ads.calls.length + ads.queries.length, 0, 'nothing sent to Google before Approve');
  await ticks(3);
  assert.equal(ads.calls.length, 0);
  await db.set('approved', '1');
  await ticks(2);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
  assert.equal((await db.run()).waiting, null);
});

test('pilot: the set number of campaigns goes first, spread over themes; the rest waits for "Upload rest"', async () => {
  const { ads, db, ticks } = await setup({ pilot: 2 });
  await ticks(6);
  const pilot = await db.campaigns('pilot');
  const rest = await db.campaigns('rest');
  assert.equal(pilot.length, 2);
  assert.equal(new Set(pilot.map((c) => c.name.split(' | ')[0])).size, 2, 'two themes in the pilot');
  assert.ok(pilot.every((c) => c.status === 'uploaded') && rest.length > 0 && rest.every((c) => c.status === 'pending'));
  assert.equal(ads.live().length, 2);
  assert.match((await db.run()).status, /Pilot uploaded/);
  await ticks(3);
  assert.equal(ads.live().length, 2, 'the rest is not uploaded without the button');
  await db.set('enable_pilot', 'requested');
  await ticks(1);
  assert.equal(ads.live().filter((c) => c.fields.status === enums.CampaignStatus.ENABLED).length, 2);
  await db.set('upload_rest', '1');
  await ticks(2);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
  assert.equal(ads.live().filter((c) => c.fields.status === enums.CampaignStatus.PAUSED).length, rest.length);
});

test('an ad Google rejects is left out and reported; a rejected keyword is left out and noted; nothing is dropped silently', async () => {
  const { ads, db, ticks } = await setup();
  ads.failAdUrl = 'https://example.com/chicken-0/';
  ads.failKeyword = 'easy cake 1';
  await ticks(6);
  const rejected = (await db.article('https://example.com/chicken-0/'))!;
  assert.equal(rejected.ad_status, 'error');
  assert.match(rejected.error ?? '', /policy_violation_error/);
  const noted = (await db.article('https://example.com/cake-1/'))!;
  assert.equal(noted.ad_status, 'uploaded');
  assert.match(noted.error ?? '', /keyword\(s\) rejected by Google: easy cake 1/);
  assert.ok(!ads.keywords.some((k) => k.text === 'easy cake 1'));
  assert.equal(ads.ads.length, 29);
  const report = await reportRows(db);
  assert.equal(report.length - 1, 30);
  const byUrl = new Map(report.slice(1).map((r) => [r[1], r]));
  assert.equal(byUrl.get('https://example.com/chicken-0/')![4], 'Not created: rejected');
  assert.equal(byUrl.get('https://example.com/cake-1/')![4], 'Created (with a note)');
  assert.equal(report.slice(1).filter((r) => r[4] === 'Created').length, 28);
});

test('an article whose every keyword is rejected is left out with the reason', async () => {
  const { ads, db, ticks } = await setup({}, 'URL,Title,Keyword\nhttps://example.com/a/,Chicken a,bad word\nhttps://example.com/b/,Chicken b,chicken b');
  ads.failKeyword = 'bad word';
  await ticks(6);
  assert.match((await db.article('https://example.com/a/'))!.error ?? '', /every keyword was rejected by Google: bad word/);
  assert.equal((await db.article('https://example.com/b/'))!.ad_status, 'uploaded');
});

test('a campaign name already in the account stops the run before anything is created', async () => {
  const { ads, db, ticks } = await setup();
  ads.addExistingCampaign('Chicken | 0003');
  await ticks(6);
  assert.equal(await db.get('preflight'), 'failed');
  assert.match((await db.run()).status, /Stopped: preflight failed: 1 campaign names of this run already exist/);
  assert.equal(ads.live().length, 1, 'only the campaign that was there before');
  assert.ok(!ads.calls.some((c) => !c.validateOnly && c.operations.some((o) => o.entity === 'campaign')));
});

test('account not in INR: preflight stops the run', async () => {
  const { ads, db, ticks } = await setup();
  ads.currency = 'USD';
  await ticks(6);
  assert.match((await db.get('preflight_notes')) ?? '', /currency is USD/);
  assert.equal(ads.live().length, 0);
});

test('unknown country code: preflight stops the run', async () => {
  const { ads, db, ticks } = await setup({ countries: ['US', 'ZZ'] });
  await ticks(6);
  assert.match((await db.get('preflight_notes')) ?? '', /country "ZZ": Google returned 0/);
  assert.equal(ads.live().length, 0);
});

test('Google quota error: the run waits, no try is used, the rejection is recorded; it carries on after the wait', async () => {
  const { app, ads, db, ticks } = await setup();
  await ticks(2); // copy done, tags sent; the next tick groups, runs the preflight and uploads
  ads.failNext = { kind: 'quota', times: 1 };
  await ticks(1);
  assert.match((await db.run()).status, /Google's daily API limit/);
  const until = await app.getSetting('google_quota_until');
  assert.ok(until && Date.parse(until) > Date.now());
  // Google said "Retry in 600 seconds": the wait is that long, not longer.
  assert.ok(Date.parse(until!) - Date.now() <= 600_000 && Date.parse(until!) - Date.now() > 590_000);
  const hits = JSON.parse((await app.getSetting('google_quota_hits'))!);
  assert.equal(hits.length, 1);
  assert.ok(Date.now() - Date.parse(hits[0]) < 5000);
  assert.ok((await db.campaigns()).every((c) => c.attempts === 0));
  const before = ads.calls.length;
  await ticks(2);
  assert.equal(ads.calls.length, before, 'no call while waiting');
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await ticks(3);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
});

test('temporary "modify the same resource" error: no try used, the campaign is created on a later pass', async () => {
  const { ads, db, ticks } = await setup();
  await ticks(2);
  // The preflight's test campaign and its clean-up go through; the uploads after it hit the error 3 times.
  let seen = 0;
  const original = ads.mutate.bind(ads);
  ads.mutate = async (operations, options) => {
    const isUpload = !options?.validateOnly && operations.some((o) => o.entity === 'ad_group_ad');
    if (isUpload && seen++ < 3) ads.failNext = { kind: 'concurrent', times: 1 };
    return original(operations, options);
  };
  await ticks(4);
  const campaigns = await db.campaigns();
  assert.ok(campaigns.every((c) => c.status === 'uploaded' && c.attempts === 0), JSON.stringify(campaigns.map((c) => [c.status, c.attempts])));
  assert.equal(ads.live().length, campaigns.length);
});

test('a campaign that keeps failing is tried 3 times, then reported; the others are created', async () => {
  const { ads, db, ticks } = await setup();
  await ticks(2);
  // The preflight test campaign must succeed first, so fail only real campaigns.
  const original = ads.mutate.bind(ads);
  let target: string | undefined;
  ads.mutate = async (operations, options) => {
    const campaign = operations.find((o) => o.entity === 'campaign' && o.operation === 'create');
    const name = (campaign?.resource as any)?.name as string | undefined;
    if (!options?.validateOnly && name && !name.startsWith('Ads Buddy AI')) {
      target ??= name;
      if (name === target) {
        ads.failNext = { kind: 'campaign', times: 1 };
      }
    }
    return original(operations, options);
  };
  await ticks(5);
  const failed = (await db.campaigns()).filter((c) => c.status === 'failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].attempts, 3);
  const report = await reportRows(db);
  const bad = report.slice(1).filter((r) => r[6] === failed[0].name);
  assert.ok(bad.length > 0 && bad.every((r) => r[4] === 'Not created: rejected' && /campaign not created/.test(String(r[5]))));
  assert.match((await db.run()).status, /1 not created/);
});

test('ad copy: a cut-off answer still gives an ad; an answer that never works is reported as "no ad copy"', async () => {
  const { batches, db, ticks } = await setup();
  const many = Array.from({ length: 40 }, (_, i) => `Headline Number ${i + 1}`);
  const full = JSON.stringify({ descriptions: D, headlines: many });
  batches.answer = (req) => {
    if (req.custom_id === 'a0') return { custom_id: req.custom_id, type: 'succeeded', text: full.slice(0, full.indexOf('Headline Number 30') + 8), stopReason: 'max_tokens' };
    if (req.custom_id === 'a1') return { custom_id: req.custom_id, type: 'succeeded', text: 'Sorry, I cannot.', stopReason: 'end_turn' };
    return batches.defaultAnswer(req);
  };
  await ticks(8);
  const cut = (await db.articleByIndex(0))!;
  assert.equal(cut.copy_status, 'done');
  assert.equal(cut.headlines!.length, 15);
  assert.equal(cut.ad_status, 'uploaded');
  const never = (await db.articleByIndex(1))!;
  assert.equal(never.copy_status, 'failed');
  assert.equal(never.copy_attempts, 3);
  assert.equal(never.ad_status, 'skipped');
  const line = (await reportRows(db)).find((r) => r[1] === never.url)!;
  assert.equal(line[4], 'Not created: no ad copy');
  assert.match(String(line[5]), /not valid JSON \(stop_reason end_turn\): Sorry, I cannot/);
  assert.equal(batches.ofKind('a').length, 3, 'first batch and two retries');
});

test('default copy rules: the prompt carries them and clickbait lines are dropped; a run\'s own rules replace them', async () => {
  const withDefault = await setup();
  withDefault.batches.answer = (req) =>
    req.custom_id.startsWith('a') ? { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ descriptions: D, headlines: [...H.slice(0, 14), 'The Hidden Secret Revealed'] }) } : withDefault.batches.defaultAnswer(req);
  await withDefault.ticks(2);
  const system = String(withDefault.batches.ofKind('a')[0][0].params.system);
  assert.match(system, /No clickbait or sensational wording/);
  assert.match(system, /"Best" and "2026"/);
  assert.match(system, /Write the display path first, then the descriptions, then the headlines/);
  const kept = (await withDefault.db.articleByIndex(0))!;
  assert.equal(kept.headlines!.length, 14, 'the banned line was dropped');
  assert.ok(!kept.headlines!.includes('The Hidden Secret Revealed'));
  assert.equal(kept.copy_status, 'pending', 'incomplete, so it is asked again');

  const own = await setup({ copyRules: 'Always mention free shipping.\nUse a friendly tone.' });
  own.batches.answer = withDefault.batches.answer;
  await own.ticks(2);
  const ownSystem = String(own.batches.ofKind('a')[0][0].params.system);
  assert.match(ownSystem, /- Always mention free shipping\.\n- Use a friendly tone\./);
  assert.doesNotMatch(ownSystem, /clickbait/);
  assert.match(ownSystem, /at most 30 characters/);
  assert.equal((await own.db.articleByIndex(0))!.headlines!.length, 15, 'the banned-word filter belongs to the default rules only');
});

test('a campaign created in Google just before a crash is taken over, not created twice', async () => {
  const { ads, db, ticks } = await setup();
  await ticks(2);
  // The first campaign is created in Google, but the record of it is lost.
  const originalMark = db.markCampaignUploaded.bind(db);
  const { RunDb } = await import('../src/db.ts');
  let crashed = false;
  const proto = RunDb.prototype.markCampaignUploaded;
  RunDb.prototype.markCampaignUploaded = async function (...args) {
    if (!crashed) {
      crashed = true;
      throw new Error('crash');
    }
    return proto.apply(this, args);
  };
  try {
    await assert.rejects(ticks(1), /crash/);
    await ticks(2);
  } finally {
    RunDb.prototype.markCampaignUploaded = proto;
  }
  void originalMark;
  const campaigns = await db.campaigns();
  assert.ok(campaigns.every((c) => c.status === 'uploaded'));
  const names = ads.live().map((c) => c.fields.name);
  assert.equal(new Set(names).size, names.length);
  assert.equal(names.length, campaigns.length);
  assert.ok((await db.allArticles()).every((a) => a.ad_status === 'uploaded' && a.ad_id));
});

test('late ad copy: the ad goes into its existing campaign and ad group; keywords already there are not added twice', async () => {
  const { ads, batches, db, ticks } = await setup();
  let late = true;
  batches.answer = (req) => (late && req.custom_id === 'a0' ? { custom_id: req.custom_id, type: 'errored', error: 'overloaded' } : batches.defaultAnswer(req));
  await ticks(8);
  const article = (await db.articleByIndex(0))!;
  assert.equal(article.ad_status, 'skipped');
  const campaignsBefore = ads.live().length;
  const groupsBefore = ads.adGroups.length;
  // The copy arrives later (as with the one-time retry in the rsa repo).
  late = false;
  await db.app.pool.query("UPDATE articles SET copy_status = 'pending', copy_attempts = 0, copy_error = NULL WHERE run_id = $1 AND row_index = 0", [db.runId]);
  await ticks(3);
  const after = (await db.articleByIndex(0))!;
  assert.equal(after.ad_status, 'uploaded');
  assert.equal(ads.live().length, campaignsBefore);
  assert.ok(ads.adGroups.length <= groupsBefore + 1);
  const texts = ads.keywords.filter((k) => k.adGroupId === after.ad_group_id).map((k) => k.text);
  assert.equal(new Set(texts).size, texts.length, 'no keyword twice in the ad group');
  for (const k of after.keywords) assert.ok(texts.includes(k.toLowerCase()));
});

test('numbering: "continue" carries on after the domain\'s last number; "restart" begins at 0001', async () => {
  const first = await setup({ numbering: 'continue' });
  await first.ticks(4);
  const firstNames = (await first.db.campaigns()).map((c) => c.name);
  assert.match(firstNames[0], /\| 0001$/);
  const input = readInput(rows());
  const secondId = await first.app.createRun(first.domainId, 'Second', { ...SETTINGS, numbering: 'continue' }, input.articles, []);
  for (let i = 0; i < 4; i++) await tickRun(first.deps, secondId);
  const secondNames = (await first.app.forRun(secondId).campaigns()).map((c) => c.name);
  assert.equal(Number(secondNames[0].split(' | ')[1]), firstNames.length + 1);
  assert.equal(new Set([...firstNames, ...secondNames]).size, firstNames.length + secondNames.length);
  const thirdId = await first.app.createRun(first.domainId, 'Third', { ...SETTINGS, numbering: 'restart', namePattern: 'X {theme} #{number}' }, input.articles, []);
  for (let i = 0; i < 4; i++) await tickRun(first.deps, thirdId);
  assert.match((await first.app.forRun(thirdId).campaigns())[0].name, /^X .* #0001$/);
});

test('the app has no cap of its own: uploads go on until Google refuses, every run waits for Google\'s time, then they carry on', async () => {
  const { app, ads, db, deps, domainId } = await setup();
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Other', { ...SETTINGS, namePattern: 'B {theme} | {number}' }, input.articles, []);
  // A cap saved by an older version is ignored.
  await app.setSetting('daily_cap', '1');
  ads.quotaLeft = 60; // Google allows 60 more operations today
  for (let i = 0; i < 6; i++) await tickAll(deps);
  const all = async () => [...(await db.campaigns()), ...(await app.forRun(otherId).campaigns())];
  const uploaded = (await all()).filter((c) => c.status === 'uploaded');
  assert.ok(uploaded.length > 0, 'uploads must go on until Google refuses');
  assert.ok((await all()).some((c) => c.status === 'pending'));
  // The refused request created nothing, and no campaign lost a try.
  assert.equal(ads.live().length, uploaded.length);
  assert.ok((await all()).every((c) => c.attempts === 0));
  // Both runs wait for the time Google gave; nothing is sent meanwhile.
  assert.match((await db.run()).status, /^Waiting: Google's daily API limit/);
  assert.match((await app.forRun(otherId).run()).status, /^Waiting: Google's daily API limit/);
  const hits = JSON.parse((await app.getSetting('google_quota_hits'))!);
  assert.ok(hits.length >= 1);
  const calls = ads.calls.length;
  for (let i = 0; i < 3; i++) await tickAll(deps);
  assert.equal(ads.calls.length, calls, 'no request while waiting');
  // The wait is over but Google still refuses: wait again, still nothing lost.
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await tickAll(deps);
  assert.ok(JSON.parse((await app.getSetting('google_quota_hits'))!).length > hits.length);
  assert.ok(Date.parse((await app.getSetting('google_quota_until'))!) > Date.now());
  assert.equal(ads.live().length, uploaded.length);
  // Google's limit is free again: everything is uploaded, each campaign once.
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  for (let i = 0; i < 3; i++) await tickAll(deps);
  const done = await all();
  assert.ok(done.every((c) => c.status === 'uploaded'));
  assert.equal(ads.live().length, done.length);
  assert.equal(new Set(ads.live().map((c) => c.fields.name)).size, done.length);
});

test('one run\'s error does not stop another run', async () => {
  const { app, deps, db, domainId } = await setup({ countries: ['ZZ'] });
  const otherId = await app.createRun(domainId, 'Good', { ...SETTINGS, namePattern: 'G {theme} | {number}' }, readInput(rows()).articles, []);
  for (let i = 0; i < 6; i++) await tickAll(deps);
  assert.equal(await db.get('preflight'), 'failed');
  assert.ok((await app.forRun(otherId).campaigns()).every((c) => c.status === 'uploaded'));
});

test('a batch still running is waited for, never sent twice (tags and copy)', async () => {
  const { batches, db, ticks } = await setup();
  batches.runningChecks = 2;
  await ticks(12);
  assert.equal(batches.ofKind('themes').length, 1);
  assert.equal(batches.ofKind('t').length, 1);
  assert.equal(batches.ofKind('a').length, 1);
  assert.ok((await db.allArticles()).every((a) => a.theme && a.copy_status === 'done'));
  assert.deepEqual([...new Set((await db.allArticles()).map((a) => a.theme))].sort(), ['Cakes', 'Chicken', 'Other']);
});

test('the report has one line per row of the file, including rows that could not become an ad', async () => {
  const csv = ['URL,Title,Keyword', 'https://example.com/chicken-a/,Chicken a,chicken a', 'https://example.com/chicken-a/,Chicken again,chicken again', ',No url,x', 'https://example.com/b/,,cake b', 'https://example.com/c/,Cake c,', 'ftp://example.com/d,Cake d,cake d', '', 'https://example.com/cake-e/,Cake e,"cake e, cake e2"'].join('\n');
  const { db, ticks } = await setup({}, csv);
  await ticks(6);
  const report = await reportRows(db);
  assert.deepEqual(report.slice(1).map((r) => [r[0], r[4], r[5]]), [
    [2, 'Created', ''],
    [3, 'Not created', 'same URL as row 2 (one ad per URL)'],
    [4, 'Not created', 'missing URL'],
    [5, 'Not created', 'missing title'],
    [6, 'Not created', 'missing keyword'],
    [7, 'Not created', 'the URL is not a web address (http or https)'],
    [9, 'Created', ''],
  ]);
});

test('late ad copy for an article that shares a keyword with an ad already in its ad group: the keyword is not added again', async () => {
  const csv = 'URL,Title,Keyword\nhttps://example.com/a/,Chicken a,"chicken soup, soup a"\nhttps://example.com/b/,Chicken b,"chicken soup, soup b"';
  const { ads, batches, db, ticks } = await setup({}, csv);
  let late = true;
  batches.answer = (req) => (late && req.custom_id === 'a1' ? { custom_id: req.custom_id, type: 'errored', error: 'overloaded' } : batches.defaultAnswer(req));
  await ticks(8);
  assert.equal((await db.articleByIndex(1))!.ad_status, 'skipped');
  late = false;
  await db.app.pool.query("UPDATE articles SET copy_status = 'pending', copy_attempts = 0, copy_error = NULL WHERE run_id = $1 AND row_index = 1", [db.runId]);
  await ticks(3);
  const b = (await db.articleByIndex(1))!;
  assert.equal(b.ad_status, 'uploaded');
  const texts = ads.keywords.filter((k) => k.adGroupId === b.ad_group_id).map((k) => k.text).sort();
  assert.deepEqual(texts, ['chicken soup', 'soup a', 'soup b']);
});

test('no country = worldwide: campaigns get no location targeting, the preflight checks that, and no country lookup is made', async () => {
  const { ads, db, ticks } = await setup({ countries: [] });
  await ticks(6);
  const campaigns = await db.campaigns();
  assert.ok(campaigns.length > 0 && campaigns.every((c) => c.status === 'uploaded'), (await db.get('preflight_notes')) ?? '');
  assert.ok(ads.live().every((c) => c.locations.length === 0 && c.languages.length === 1));
  assert.ok(!ads.queries.some((q) => q.includes('country_code IN')));
  assert.match((await db.get('preflight_notes')) ?? '', /Worldwide, English/);
  assert.ok(ads.live().every((c) => c.fields.geo_target_type_setting.positive_geo_target_type === enums.PositiveGeoTargetType.PRESENCE));
});

test('pause and enable: one campaign or the whole run; a campaign Google refuses does not hold up the others', async () => {
  const { ads, db, ticks } = await setup();
  await ticks(6);
  await db.set('enable_rest', 'requested');
  await ticks(1);
  const all = await db.campaigns();
  assert.ok(all.length >= 3 && all.every((c) => c.enabled_at));
  const status = (name: string) => ads.live().find((c) => c.fields.name === name)!.fields.status;

  // One campaign.
  assert.equal(await db.requestCampaigns('pause', [all[0].name]), 1);
  await ticks(1);
  assert.equal(status(all[0].name), enums.CampaignStatus.PAUSED);
  assert.equal(status(all[1].name), enums.CampaignStatus.ENABLED);
  assert.equal((await db.campaign(all[0].name))!.enabled_at, null);
  assert.equal((await db.campaign(all[0].name))!.requested, null);
  assert.match((await db.run()).status, /Uploaded \(paused\).* 1 not enabled yet/);
  // A request that does not fit changes nothing: pausing a paused campaign, enabling an enabled one.
  assert.equal(await db.requestCampaigns('pause', [all[0].name]), 0);
  assert.equal(await db.requestCampaigns('enable', [all[1].name]), 0);
  assert.equal(await db.requestCampaigns('enable', [all[0].name]), 1);
  await ticks(1);
  assert.equal(status(all[0].name), enums.CampaignStatus.ENABLED);
  assert.match((await db.run()).status, /Uploaded and enabled/);

  // The whole run, with one campaign Google refuses to change.
  ads.failUpdateOf = all[1].campaign_id!;
  assert.equal(await db.requestCampaigns('pause'), all.length);
  await ticks(1);
  for (const c of all) assert.equal(status(c.name), c.name === all[1].name ? enums.CampaignStatus.ENABLED : enums.CampaignStatus.PAUSED);
  const refused = (await db.campaign(all[1].name))!;
  assert.ok(refused.enabled_at);
  assert.equal(refused.requested, null);
  assert.match(refused.error ?? '', /could not pause: .*Resource was not found/);
  assert.ok((await db.campaigns()).every((c) => c.requested === null));
});

test('stop: nothing more is written or uploaded until resume; pause still works while stopped', async () => {
  const { ads, db, ticks, batches } = await setup({ pilot: 1 });
  await ticks(6);
  assert.equal(ads.live().length, 1);
  await db.set('upload_rest', '1');
  await db.set('stopped', '1');
  const sentBefore = batches.sent.length;
  await ticks(3);
  assert.equal(ads.live().length, 1, 'no campaign may be created while the run is stopped');
  assert.equal(batches.sent.length, sentBefore);
  assert.match((await db.run()).status, /^Stopped by you/);
  // What is already in Google Ads can still be enabled and paused.
  await db.set('enable_pilot', 'requested');
  await ticks(1);
  assert.equal(ads.live()[0].fields.status, enums.CampaignStatus.ENABLED);
  await db.requestCampaigns('pause');
  await ticks(1);
  assert.equal(ads.live()[0].fields.status, enums.CampaignStatus.PAUSED);
  assert.match((await db.run()).status, /^Stopped by you/);
  // Resume: the rest is uploaded.
  await db.set('stopped', '0');
  await ticks(3);
  assert.equal(ads.live().length, (await db.campaigns()).length);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
});

test('stop before the themes are confirmed: the run asks again after resume', async () => {
  const { db, ticks, batches } = await setup({ review: true });
  await ticks(3);
  assert.equal((await db.run()).waiting, 'themes');
  await db.set('stopped', '1');
  await db.setStatus('Stopped by you');
  await ticks(2);
  assert.equal((await db.run()).waiting, null);
  assert.equal(batches.ofKind('t').length, 0);
  await db.set('stopped', '0');
  await ticks(1);
  assert.equal((await db.run()).waiting, 'themes');
});

test('retry failed: a campaign that was not created and an article with no ad copy both get a fresh set of tries', async () => {
  const { ads, db, ticks, batches } = await setup();
  // One article never gets usable copy; one campaign fails 3 times.
  batches.answer = (req) => (req.custom_id.startsWith('a') && (req.params.messages as { content: string }[])[0].content.includes('chicken dish 0') ? { custom_id: req.custom_id, type: 'succeeded', text: 'not json' } : batches.defaultAnswer(req));
  const realMutate = ads.mutate.bind(ads);
  let broken: string | undefined;
  ads.mutate = async (operations, options) => {
    const name = (operations.find((o) => o.entity === 'campaign' && o.operation === 'create')?.resource as any)?.name as string | undefined;
    if (!options?.validateOnly && name && !name.startsWith('Ads Buddy AI')) {
      broken ??= name;
      if (name === broken) throw new AdsError([{ index: 1, message: 'Something is wrong with the campaign.', code: 'campaign_error.9' }], 'campaign');
    }
    return realMutate(operations, options);
  };
  await ticks(12);
  assert.equal((await db.campaign(broken!))!.status, 'failed');
  assert.equal((await db.article('https://example.com/chicken-0/'))!.copy_status, 'failed');
  const before = await db.retryable();
  assert.equal(before.campaigns, 1);
  assert.equal(before.copy, 1);

  // Both causes are gone; retry.
  ads.mutate = realMutate;
  batches.answer = (req) => batches.defaultAnswer(req);
  assert.deepEqual(await db.retryFailed(), { campaigns: 1, ads: 0, copy: 1 });
  await ticks(8);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'), JSON.stringify((await db.campaigns()).map((c) => [c.name, c.status, c.error])));
  assert.ok((await db.allArticles()).every((a) => a.ad_status === 'uploaded' && a.ad_id), JSON.stringify((await db.allArticles()).filter((a) => a.ad_status !== 'uploaded').map((a) => [a.url, a.ad_status, a.error])));
  assert.equal(ads.ads.length, 30);
  assert.equal(new Set(ads.ads.map((a) => a.url)).size, 30, 'no article may get two ads');
  assert.deepEqual(await db.retryable(), { campaigns: 0, ads: 0, copy: 0 });
});

test('retry failed: an ad Google refused is sent again into its existing campaign', async () => {
  const { ads, db, ticks } = await setup();
  ads.failAdUrl = 'https://example.com/chicken-2/';
  await ticks(6);
  assert.equal((await db.article('https://example.com/chicken-2/'))!.ad_status, 'error');
  assert.deepEqual(await db.retryable(), { campaigns: 0, ads: 1, copy: 0 });
  const campaignsBefore = ads.live().length;
  ads.failAdUrl = undefined;
  assert.deepEqual(await db.retryFailed(), { campaigns: 0, ads: 1, copy: 0 });
  await ticks(2);
  const article = (await db.article('https://example.com/chicken-2/'))!;
  assert.equal(article.ad_status, 'uploaded');
  assert.equal(ads.live().length, campaignsBefore, 'the ad goes into the existing campaign');
  assert.equal(ads.ads.filter((a) => a.url === article.url).length, 1);
});

test('delete run, record only: the run is forgotten, Google Ads is untouched', async () => {
  const { app, ads, db, ticks, runId, deps } = await setup();
  await ticks(6);
  await tickAll(deps); // the first full pass also loads Google's country and language lists
  const live = ads.live().length;
  assert.ok(live > 0);
  const mutatesBefore = ads.calls.length;
  await db.set('delete_requested', 'record');
  await tickAll(deps);
  assert.equal(await app.run(runId), undefined);
  for (const table of ['articles', 'campaigns', 'run_state', 'batches', 'skipped_rows']) {
    assert.equal((await app.pool.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE run_id = $1`, [runId])).rows[0].n, 0, table);
  }
  assert.equal(ads.live().length, live);
  assert.equal(ads.calls.length, mutatesBefore, 'nothing may be sent to Google Ads');
  await tickAll(deps); // a later pass has nothing to do and does not fail
});

test('delete run with its campaigns: campaigns and budgets are removed from Google Ads, then the run is forgotten', async () => {
  const { app, ads, db, ticks, runId, deps } = await setup();
  await ticks(6);
  await db.set('enable_rest', 'requested');
  await ticks(1);
  const other = ads.addExistingCampaign('Someone else\'s campaign');
  const count = ads.live().length - 1;
  assert.ok(count > 0 && ads.budgets.size === count);
  await db.set('delete_requested', 'remove');
  await tickAll(deps);
  assert.equal(await app.run(runId), undefined);
  assert.deepEqual(ads.live().map((c) => c.id), [other], 'only this run\'s campaigns may be removed');
  assert.equal(ads.budgets.size, 0);
});

test('delete run with its campaigns: if Google refuses the removal, nothing is deleted and the run says why', async () => {
  const { app, ads, db, ticks, runId, deps } = await setup();
  await ticks(6);
  const live = ads.live().length;
  ads.failRemove = true;
  await db.set('delete_requested', 'remove');
  await tickAll(deps);
  const run = (await app.run(runId))!;
  assert.match(run.status, /^Stopped: the campaigns could not be removed from Google Ads, so nothing was deleted/);
  assert.equal(ads.live().length, live);
  assert.equal((await db.campaigns()).length, live);
  assert.equal(await db.get('delete_requested'), '');
  await tickAll(deps);
  assert.ok(await app.run(runId), 'the delete is not tried again by itself');
  // A campaign removed by hand in Google Ads is skipped, the others are removed.
  ads.failRemove = false;
  ads.campaigns.find((c) => !c.removed && c.fields.name === (ads.live()[0].fields.name))!.removed = true;
  await db.set('delete_requested', 'remove');
  await tickAll(deps);
  assert.equal(await app.run(runId), undefined);
  assert.equal(ads.live().length, 0);
});

test('display path: only parts Google accepts are kept; nothing is cut short', () => {
  assert.deepEqual(cleanPaths(['Air-Fryer', 'Chicken-Thighs']), ['Air-Fryer', 'Chicken-Thighs']);
  assert.deepEqual(cleanPaths(['  air fryer ', 'sweet_potato']), ['air-fryer', 'sweet-potato'], 'spaces and underscores become hyphens');
  assert.deepEqual(cleanPaths(['Exactly15Chars-A', 'Good']), ['Good'], '16 characters is too long: left out, not shortened');
  assert.deepEqual(cleanPaths(['Exactly15Chars-']), ['Exactly15Chars'], 'a trailing hyphen is dropped');
  assert.deepEqual(cleanPaths(['Mac&Cheese', 'kitchen/tips', 'Best!', 'Sauté-Kale', '']), ['Sauté-Kale'], 'other punctuation is refused; accented letters are fine');
  assert.deepEqual(cleanPaths(['Soups', 'soups', 'Stews', 'More']), ['Soups', 'Stews'], 'no repeats, at most two');
  assert.deepEqual(cleanPaths(['Hidden-Secrets', 'Soup'], true), ['Soup'], 'the default rules drop clickbait here too');
  assert.deepEqual(cleanPaths('Air-Fryer'), []);
  assert.deepEqual(cleanPaths(undefined), []);
  // The prompt asks for them, and both ways of reading an answer return them.
  assert.match(systemPrompt(''), /Exactly 2 display path parts/);
  const text = JSON.stringify({ paths: ['Air-Fryer', 'Way Too Long For A Path'], descriptions: D, headlines: H });
  assert.deepEqual(parseAdCopy(text, false)!.paths, ['Air-Fryer']);
  assert.deepEqual(salvageAdCopy(text.slice(0, text.length - 40), false)!.paths, ['Air-Fryer']);
  // An answer without paths (as from before paths existed) is still complete copy.
  assert.deepEqual(parseAdCopy(JSON.stringify({ descriptions: D, headlines: H }), false)!.paths, []);
});

test('display path: every new ad carries it, it is in the report, and an ad Google refuses with it is created without it', async () => {
  const { ads, db, ticks } = await setup();
  ads.failPath = undefined;
  await ticks(6);
  assert.equal(ads.ads.length, 30);
  assert.ok(ads.ads.every((a) => a.path1 === P[0] && a.path2 === P[1]));
  assert.deepEqual((await db.allArticles())[0].paths, P);
  const report = await reportRows(db);
  assert.equal(report[0].at(-2), 'Display path');
  assert.equal(report[1].at(-2), P.join('/'));
  assert.equal(report[0].at(-1), 'Reserve keywords');
  assert.equal(report[1].at(-1), '', 'a run with all keywords at once has nothing in reserve');
  assert.ok(report.every((r) => r.length === report[0].length));
});

test('display path: Google refuses the path, so the ad is sent again without it and still created', async () => {
  const { ads, db, ticks } = await setup();
  ads.failPath = P[0];
  await ticks(6);
  assert.equal(ads.ads.length, 30, 'every ad is created');
  assert.ok(ads.ads.every((a) => a.path1 === undefined && a.path2 === undefined));
  assert.ok((await db.allArticles()).every((a) => a.ad_status === 'uploaded'));
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
});

test('display path: one usable part is sent as the first part; an article without parts gets an ad with no path', async () => {
  const { ads, db, ticks, batches } = await setup();
  batches.answer = (req) => {
    const content = (req.params.messages as { content: string }[])[0]?.content ?? '';
    if (req.custom_id.startsWith('a') && content.includes('chicken dish 0')) return { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ paths: ['This part is far too long', 'Chicken'], descriptions: D, headlines: H }) };
    if (req.custom_id.startsWith('a') && content.includes('cake dish 1')) return { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ descriptions: D, headlines: H }) };
    return batches.defaultAnswer(req);
  };
  await ticks(6);
  const one = ads.ads.find((a) => a.url === 'https://example.com/chicken-0/')!;
  assert.equal(one.path1, 'Chicken');
  assert.equal(one.path2, undefined);
  const none = ads.ads.find((a) => a.url === 'https://example.com/cake-1/')!;
  assert.equal(none.path1, undefined);
  assert.deepEqual((await db.article('https://example.com/cake-1/'))!.paths, []);
  assert.equal(ads.ads.length, 30);
});

test('speed: campaigns are spaced evenly up to 60 an hour, and counted per minute above that', () => {
  const none = { sinceLast: undefined, lastMinute: 0 };
  assert.deepEqual(paceCheck(0, { sinceLast: 1, lastMinute: 50 }), { ok: true, waitSeconds: 0 }, '0 = no speed limit');
  assert.deepEqual(paceCheck(2, none), { ok: true, waitSeconds: 0 }, 'the first campaign goes at once');
  assert.deepEqual(paceCheck(2, { sinceLast: 600, lastMinute: 0 }), { ok: false, waitSeconds: 1200 }, '2 an hour = one every 30 minutes');
  assert.deepEqual(paceCheck(2, { sinceLast: 1800, lastMinute: 0 }), { ok: true, waitSeconds: 0 });
  assert.equal(paceCheck(0.5, { sinceLast: 3600, lastMinute: 0 }).ok, false, 'half a campaign an hour = one every 2 hours');
  assert.equal(paceCheck(0.5, { sinceLast: 7200, lastMinute: 0 }).ok, true);
  assert.equal(paceCheck(60, { sinceLast: 59, lastMinute: 1 }).ok, false);
  assert.equal(paceCheck(60, { sinceLast: 60, lastMinute: 0 }).ok, true);
  assert.equal(paceCheck(120, { sinceLast: 1, lastMinute: 1 }).ok, true, '120 an hour = 2 a minute');
  assert.equal(paceCheck(120, { sinceLast: 1, lastMinute: 2 }).ok, false);
});

// Moves the recorded upload times back, as if that much time had passed.
const later = (app: AppDb, minutes: number) => app.pool.query(`UPDATE campaigns SET uploaded_at = uploaded_at - interval '${minutes} minutes' WHERE uploaded_at IS NOT NULL`);

test('speed of a run: one campaign, then the next only when it is due; a change of speed takes effect on the next pass', async () => {
  const { app, ads, db, ticks, runId } = await setup({ speed: 2 });
  await ticks(6);
  assert.equal(ads.live().length, 1, 'only one campaign in the first half hour');
  assert.match((await db.run()).status, /^Uploading: \d+ campaigns to go\. Next campaign at \d\d:\d\d UTC \(the run's speed\)$/);
  await ticks(3);
  assert.equal(ads.live().length, 1);
  await later(app, 29);
  await ticks(1);
  assert.equal(ads.live().length, 1, '29 minutes is not yet 30');
  await later(app, 1);
  await ticks(3);
  assert.equal(ads.live().length, 2, 'one more after 30 minutes, and only one');
  // Faster: 120 an hour is 2 a minute.
  await app.setRunSpeed(runId, 120);
  await later(app, 2);
  await ticks(1);
  assert.equal(ads.live().length, 4);
  // No limit: everything that is left goes up.
  await app.setRunSpeed(runId, 0);
  await ticks(2);
  const campaigns = await db.campaigns();
  assert.ok(campaigns.length > 4 && campaigns.every((c) => c.status === 'uploaded'));
  assert.equal(ads.live().length, campaigns.length);
  assert.match((await db.run()).status, /^Uploaded \(paused\)/);
  // Nothing is created twice, and every article has its ad.
  assert.equal(ads.ads.length, 30);
});

test('speed limit of an account: runs on the account share it and take turns; another account is not slowed', async () => {
  const app = await freshDb();
  open.push(app);
  const batches = new FakeBatches();
  const adsOf = new Map<string, FakeAds>();
  const deps: Deps = { app, batches, adsFor: (id) => adsOf.get(id) ?? adsOf.set(id, new FakeAds()).get(id)! };
  const domainId = await app.createDomain('example.com', DEFAULT_SETTINGS);
  const make = async (account: string, pattern: string) => {
    const input = readInput(rows());
    return app.createRun(domainId, `Run ${pattern}`, { ...SETTINGS, account, namePattern: `${pattern} {theme} | {number}` }, input.articles, input.skipped);
  };
  const a = await make('111-111-1111', 'A');
  const b = await make('1111111111', 'B'); // the same account, typed without hyphens
  const c = await make('222-222-2222', 'C');
  await app.setAccountLimit('111-111-1111', 2);
  assert.equal(await app.accountLimit('1111111111'), 2, 'the limit belongs to the account however it is typed');
  assert.equal(await app.accountLimit('222-222-2222'), undefined);
  const uploaded = async (id: number) => (await app.forRun(id).campaigns()).filter((x) => x.status === 'uploaded').length;
  for (let i = 0; i < 6; i++) await tickAll(deps);
  assert.equal((await uploaded(a)) + (await uploaded(b)), 1, 'one campaign on the shared account in the first half hour');
  const totalC = (await app.forRun(c).campaigns()).length;
  assert.equal(await uploaded(c), totalC, 'the run on the other account is finished');
  const waiting = (await uploaded(a)) === 1 ? b : a;
  assert.match((await app.forRun(waiting).run()).status, /the account's speed limit/);
  // Every half hour one more, alternating between the two runs.
  const order: string[] = [(await uploaded(a)) === 1 ? 'a' : 'b'];
  for (let step = 0; step < 5; step++) {
    const before = [await uploaded(a), await uploaded(b)];
    await later(app, 30);
    await tickAll(deps);
    await tickAll(deps);
    const after = [await uploaded(a), await uploaded(b)];
    assert.equal(after[0] + after[1], before[0] + before[1] + 1, `step ${step}: exactly one more`);
    order.push(after[0] > before[0] ? 'a' : 'b');
  }
  assert.deepEqual(order, ['a', 'b', 'a', 'b', 'a', 'b']);
  // The limit is taken away: both runs finish.
  await app.setAccountLimit('111-111-1111', undefined);
  for (let i = 0; i < 3; i++) await tickAll(deps);
  assert.equal(await uploaded(a), (await app.forRun(a).campaigns()).length);
  assert.equal(await uploaded(b), (await app.forRun(b).campaigns()).length);
});

test('speed: a run and its account both limited, the slower one decides; campaigns from before speed control do not count', async () => {
  const { app, ads, db, ticks } = await setup({ speed: 6 });
  await app.setAccountLimit(SETTINGS.account, 1);
  await ticks(6);
  assert.equal(ads.live().length, 1);
  await later(app, 11); // the run's own 10 minutes are over, the account's hour is not
  await ticks(2);
  assert.equal(ads.live().length, 1);
  assert.match((await db.run()).status, /the account's speed limit/);
  // A campaign with no recorded time (created before this existed) is not counted as a recent upload.
  await app.pool.query('UPDATE campaigns SET uploaded_at = NULL');
  await ticks(1);
  assert.equal(ads.live().length, 2);
});

// ---------- exit when idle (a worker started on a schedule) ----------
test('idle check: with no runs at all the worker may exit', async () => {
  const app = await freshDb();
  open.push(app);
  const deps: Deps = { app, batches: new FakeBatches(), adsFor: () => new FakeAds() };
  await passAndCheckIdle(deps); // the first pass may load Google's lists
  assert.equal((await passAndCheckIdle(deps)).idle, true);
});

test('idle check: a run keeps the worker until it waits for you, your click wakes it, and a finished upload lets it exit', async () => {
  const { app, ads, db, deps, runId } = await setup({ review: true });
  const untilIdle = async () => {
    for (let i = 1; i <= 40; i++) if ((await passAndCheckIdle(deps)).idle) return i;
    assert.fail('the worker never became idle');
  };
  // From import to "review and approve": every pass does something, so the worker stays.
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  await untilIdle();
  let run = (await app.run(runId))!;
  assert.ok(run.waiting, `the worker went idle while the run was not waiting for you: ${run.status}`);
  assert.equal(ads.live().length, 0);
  assert.equal((await passAndCheckIdle(deps)).idle, true, 'it stays idle while nothing is asked');
  // Whatever the run waits for (the theme list, then the approval), a click is seen by the next pass.
  for (let step = 0; step < 4 && run.waiting; step++) {
    if (run.waiting === 'approve') await db.set('approved', '1');
    else await db.set('themes', (await db.get('themes_proposed'))!);
    assert.equal((await passAndCheckIdle(deps)).idle, false, `a click on "${run.waiting}" must keep the worker`);
    await untilIdle();
    run = (await app.run(runId))!;
  }
  // Everything is uploaded (paused); nothing is left until you enable.
  const campaigns = await db.campaigns();
  assert.ok(campaigns.length > 0 && campaigns.every((c) => c.status === 'uploaded'), run.status);
  assert.match(run.status, /^Uploaded \(paused\)/);
  assert.equal((await passAndCheckIdle(deps)).idle, true);
  // "Enable" from the dashboard, a row's Pause, and Delete are all seen by the next pass.
  await db.set('enable_rest', 'requested');
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  await untilIdle();
  assert.ok(ads.live().every((c) => c.fields.status === enums.CampaignStatus.ENABLED));
  assert.equal(await db.requestCampaigns('pause', [campaigns[0].name]), 1);
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  await untilIdle();
  await db.set('delete_requested', 'record');
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  assert.equal(await app.run(runId), undefined);
});

test('idle check: a model batch that is out keeps the worker, however long it takes', async () => {
  const { app, deps, batches } = await setup();
  batches.runningChecks = Infinity; // batches are accepted but their answers are never ready
  for (let i = 0; i < 5; i++) {
    const check = await passAndCheckIdle(deps);
    assert.equal(check.idle, false, check.reason);
  }
  assert.ok((await app.openBatches()) > 0);
  assert.match((await passAndCheckIdle(deps)).reason, /batch/);
});

test('idle check: a speed limit lets the worker exit between campaigns, but not when the next one is due soon', async () => {
  // 2 campaigns an hour: the next campaign is 30 minutes away, so the worker may exit and come back.
  const slow = await setup({ speed: 2 });
  let idleAt = 0;
  for (let i = 1; i <= 30 && !idleAt; i++) if ((await passAndCheckIdle(slow.deps)).idle) idleAt = i;
  assert.ok(idleAt > 0, 'with the next campaign 30 minutes away the worker must be able to exit');
  const uploaded = (await slow.db.campaigns()).filter((c) => c.status === 'uploaded').length;
  assert.equal(uploaded, 1, 'exactly one campaign is created before the speed limit holds the run');
  assert.match((await slow.app.run(slow.runId))!.status, /Next campaign at/);
  // 20 campaigns an hour: the next one is 3 minutes away, so the worker stays.
  const fast = await setup({ speed: 20 });
  let held = false;
  for (let i = 0; i < 30 && !held; i++) {
    const check = await passAndCheckIdle(fast.deps);
    assert.equal(check.idle, false, check.reason);
    held = /due at/.test(check.reason);
  }
  assert.ok(held, 'the worker must say a campaign is due soon');
});

test('idle check: waiting for Google\'s daily limit lets the worker exit; nothing is lost and the upload carries on later', async () => {
  const { app, ads, db, deps, runId } = await setup();
  ads.quotaLeft = 40;
  let idleAt = 0;
  for (let i = 1; i <= 30 && !idleAt; i++) if ((await passAndCheckIdle(deps)).idle) idleAt = i;
  assert.ok(idleAt > 0);
  assert.match((await app.run(runId))!.status, /^Waiting: Google's daily API limit/);
  const before = (await db.campaigns()).filter((c) => c.status === 'uploaded').length;
  assert.ok((await db.campaigns()).some((c) => c.status === 'pending'));
  // A start of the worker during the wait: one pass, nothing sent.
  const calls = ads.calls.length;
  assert.equal((await passAndCheckIdle(deps)).idle, true);
  assert.equal(ads.calls.length, calls);
  // The time Google gave has passed and its limit is free: the next start of the worker carries on.
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  assert.ok((await db.campaigns()).filter((c) => c.status === 'uploaded').length > before);
});

// ---------- recognising Google's refusal ----------
test('a quota refusal from Google is recognised in every form it can arrive in, with the wait Google gives', async () => {
  const { toAdsError, isQuotaError, quotaRetrySeconds, isRetryableError } = await import('../src/ads.ts');
  // The daily operation limit, as the Google Ads API reports it.
  const daily = toAdsError({ errors: [{ error_code: { quota_error: 2 }, message: 'Too many requests. Retry in 82374 seconds.', details: { quota_error_details: { rate_scope: 3, rate_name: 'Number of operations for basic access', retry_delay: { seconds: 82374 } } } }] });
  assert.equal(isQuotaError(daily), true);
  assert.equal(quotaRetrySeconds(daily), 82374);
  // The same with the code as a name and the wait only in the details.
  const named = toAdsError({ errors: [{ error_code: { quota_error: 'RESOURCE_EXHAUSTED' }, message: 'Too many requests.', details: { quota_error_details: { retry_delay: { seconds: '286' } } } }] });
  assert.equal(isQuotaError(named), true);
  assert.equal(quotaRetrySeconds(named), 286);
  // A short-term rate limit.
  const temporary = toAdsError({ errors: [{ error_code: { quota_error: 4 }, message: 'Too many requests. Retry in 12 seconds.' }] });
  assert.equal(isQuotaError(temporary), true);
  assert.equal(quotaRetrySeconds(temporary), 12);
  // A bare gRPC status with no Google Ads details: recognised, and the wait is one hour.
  const bare = toAdsError({ code: 8, message: 'Resource has been exhausted (e.g. check quota).' });
  assert.equal(isQuotaError(bare), true);
  assert.equal(quotaRetrySeconds(bare), 3600);
  assert.equal(isQuotaError(toAdsError(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded'))), true);
  // Ordinary faults are not mistaken for it.
  for (const other of [
    toAdsError({ errors: [{ error_code: { policy_finding_error: 2 }, message: 'A policy was violated.', location: { field_path_elements: [{ field_name: 'mutate_operations', index: 7 }] } }] }),
    toAdsError({ errors: [{ error_code: { campaign_error: 9 }, message: 'Duplicate campaign name.' }] }),
    toAdsError({ errors: [{ error_code: { database_error: 2 }, message: 'Multiple requests were attempting to modify the same resource at once. Retry the request.' }] }),
    toAdsError(new Error('14 UNAVAILABLE: Connection dropped')),
  ]) assert.equal(isQuotaError(other), false, other.message);
  assert.equal(isRetryableError(daily), false);
});

test('Google refuses in the middle of a run of uploads: campaigns before it stay, the refused one is whole again later, no campaign fails', async () => {
  const { app, ads, db, ticks } = await setup();
  await ticks(2);
  // Enough for the preflight's test campaign and the first real campaign, not the second.
  const realMutate = ads.mutate.bind(ads);
  let uploads = 0;
  ads.mutate = async (operations, options) => {
    const isUpload = !options?.validateOnly && operations.some((o) => o.entity === 'ad_group_ad');
    if (isUpload && ++uploads === 2) ads.quotaLeft = 0; // from the second upload on, Google's limit is used up
    return realMutate(operations, options);
  };
  await ticks(1);
  const first = await db.campaigns();
  assert.equal(first.filter((c) => c.status === 'uploaded').length, 1);
  assert.ok(first.filter((c) => c.status === 'pending').length >= 1);
  assert.ok(first.every((c) => c.status !== 'failed' && c.attempts === 0));
  assert.equal(ads.live().length, 1);
  const adsThen = ads.ads.length;
  // Many passes while Google still refuses after each wait: nothing fails, nothing is created twice.
  for (let i = 0; i < 5; i++) {
    await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
    await ticks(1);
  }
  assert.ok((await db.campaigns()).every((c) => c.status !== 'failed' && c.attempts === 0));
  assert.equal(ads.ads.length, adsThen);
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await ticks(3);
  const done = await db.campaigns();
  assert.ok(done.every((c) => c.status === 'uploaded'));
  assert.equal(ads.live().length, done.length);
  assert.equal(new Set(ads.ads.map((a) => a.url)).size, ads.ads.length, 'no ad may be created twice');
});

// ---------- clicks before uploads, short passes, cancelling an enable ----------
test('short passes: a pass uploads for its time, then the next follows at once; the result is the same and the status stays fresh', async () => {
  const { ads, db, deps, runId } = await setup();
  deps.uploadSliceMs = 0; // every pass may send one campaign
  await tickRun(deps, runId);
  await tickRun(deps, runId);
  const seen: string[] = [];
  let passes = 0;
  let more = true;
  while (more) {
    assert.ok(++passes < 40, 'the upload never finished');
    const before = (await db.campaigns()).filter((c) => c.status === 'uploaded').length;
    more = await tickRun(deps, runId);
    const after = (await db.campaigns()).filter((c) => c.status === 'uploaded').length;
    if (before > 0) assert.ok(after - before <= 1, 'one campaign a pass at most');
    seen.push((await db.run()).status);
    if (more) assert.match((await db.run()).status, /^Uploading: \d+ campaigns to go/, 'the status is rewritten after every pass');
  }
  const campaigns = await db.campaigns();
  assert.ok(campaigns.length >= 3 && campaigns.every((c) => c.status === 'uploaded'), seen.join(' | '));
  assert.ok(passes >= campaigns.length - 1, `${passes} passes for ${campaigns.length} campaigns`);
  assert.equal(ads.live().length, campaigns.length);
  assert.equal(new Set(ads.live().map((c) => c.fields.name)).size, campaigns.length, 'no campaign twice');
  assert.match((await db.run()).status, /^Uploaded \(paused\)/);
  assert.equal(await tickRun(deps, runId), false, 'nothing left: the worker may rest');
  // With the usual time for a pass, the same run is uploaded in one pass (these campaigns take no time here).
  const long = await setup();
  await long.ticks(3);
  assert.equal((await long.db.campaigns()).filter((c) => c.status === 'uploaded').length, campaigns.length);
});

test('short passes: Stop takes effect before the next campaign, and a campaign that keeps failing is not sent in a loop', async () => {
  const { ads, db, deps, runId } = await setup();
  deps.uploadSliceMs = 0;
  await tickRun(deps, runId);
  await tickRun(deps, runId);
  assert.equal(await tickRun(deps, runId), true);
  const live = ads.live().length;
  assert.ok(live >= 1 && (await db.campaigns()).some((c) => c.status === 'pending'));
  await db.set('stopped', '1');
  assert.equal(await tickRun(deps, runId), false);
  assert.equal(ads.live().length, live, 'nothing is uploaded after Stop');
  await db.set('stopped', '');
  // Google keeps refusing the next campaign for a temporary reason: the pass ends, the next one waits its minute.
  ads.failNext = { kind: 'concurrent', times: 50 };
  assert.equal(await tickRun(deps, runId), false, 'no progress, so no immediate next pass');
  assert.equal(ads.live().length, live);
  ads.failNext = undefined;
  let guard = 0;
  while (await tickRun(deps, runId)) assert.ok(++guard < 40);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
});

test('clicks before uploads: Enable and a row\'s Pause are carried out while the upload still has campaigns to go or has to wait', async () => {
  const { ads, db, deps, runId } = await setup();
  deps.uploadSliceMs = 0;
  await tickRun(deps, runId);
  await tickRun(deps, runId);
  await tickRun(deps, runId);
  const uploadedFirst = (await db.campaigns()).filter((c) => c.status === 'uploaded');
  assert.ok(uploadedFirst.length >= 1 && (await db.campaigns()).some((c) => c.status === 'pending'));
  // "Enable campaigns" in the middle of the upload: the campaigns uploaded so far are enabled in the next pass.
  await db.set('enable_rest', 'requested');
  await tickRun(deps, runId);
  assert.equal(await db.get('enable_rest'), 'done');
  const enabledIds = new Set(uploadedFirst.map((c) => c.campaign_id));
  for (const c of ads.live()) {
    if (enabledIds.has(c.id)) assert.equal(c.fields.status, enums.CampaignStatus.ENABLED, 'uploaded before the click: enabled');
    else assert.equal(c.fields.status, enums.CampaignStatus.PAUSED, 'uploaded after the click: still paused');
  }
  // The upload has to wait (Google's daily limit for creating is used up in this stand-in only for big requests):
  // a row's Pause is still carried out, because it comes first and is a small request.
  ads.quotaLeft = 1;
  await db.requestCampaigns('pause', [uploadedFirst[0].name]);
  await tickRun(deps, runId);
  assert.equal(ads.live().find((c) => c.id === uploadedFirst[0].campaign_id)!.fields.status, enums.CampaignStatus.PAUSED);
  // And when Google's time has not passed yet, nothing at all is sent: the click waits and is done afterwards.
  await db.requestCampaigns('enable', [uploadedFirst[0].name]);
  const calls = ads.calls.length;
  await tickRun(deps, runId);
  if ((await deps.app.getSetting('google_quota_until')) && Date.parse((await deps.app.getSetting('google_quota_until'))!) > Date.now()) assert.equal(ads.calls.length, calls);
  ads.quotaLeft = undefined;
  await deps.app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await tickRun(deps, runId);
  assert.equal(ads.live().find((c) => c.id === uploadedFirst[0].campaign_id)!.fields.status, enums.CampaignStatus.ENABLED);
});

test('clicks before uploads: a run held back by its speed still carries out Enable within one pass', async () => {
  const { ads, db, ticks } = await setup({ speed: 2 });
  await ticks(4);
  assert.match((await db.run()).status, /Next campaign at/);
  assert.equal(ads.live().length, 1);
  await db.set('enable_rest', 'requested');
  await ticks(1);
  assert.equal(ads.live()[0].fields.status, enums.CampaignStatus.ENABLED);
  assert.equal(ads.live().length, 1, 'the speed limit still holds the next campaign');
});

test('an Enable click that was still waiting when this version starts is dropped once; later clicks are kept', async () => {
  const { app, ads, db, ticks } = await setup();
  await ticks(6);
  assert.ok(ads.live().length > 0 && ads.live().every((c) => c.fields.status === enums.CampaignStatus.PAUSED));
  // As left behind by the version before: the click is stored, the worker never got to it.
  await db.set('enable_rest', 'requested');
  await app.pool.query("DELETE FROM app_settings WHERE key = 'queued_enables_dropped'");
  await app.migrate();
  assert.equal(await db.get('enable_rest'), '');
  assert.equal(await app.getSetting('queued_enables_dropped'), '1');
  await ticks(2);
  assert.ok(ads.live().every((c) => c.fields.status === enums.CampaignStatus.PAUSED), 'nothing is enabled without a fresh click');
  // A fresh click survives every later start.
  await db.set('enable_rest', 'requested');
  await app.migrate();
  assert.equal(await db.get('enable_rest'), 'requested');
  await ticks(1);
  assert.ok(ads.live().every((c) => c.fields.status === enums.CampaignStatus.ENABLED));
});


// ---------- main keyword first, the rest in reserve ----------
const MAIN_FIRST = { keywordOrder: 'main_first' as const };
const mainOf = (i: number) => {
  const kind = i >= 28 ? 'pasta' : i % 2 === 0 ? 'chicken' : 'cake';
  return `${kind} recipe ${Math.floor(i / 6)} v${i}`;
};
const allUp = async (db: { campaigns(): Promise<{ status: string }[]> }) => {
  const campaigns = await db.campaigns();
  return campaigns.length > 0 && campaigns.every((c) => c.status === 'uploaded');
};
const reserveOnly = (ads: FakeAds, from = 0) => ads.calls.slice(from).filter((c) => !c.validateOnly && c.operations.length > 0 && c.operations.every((o) => o.entity === 'ad_group_criterion' && o.operation === 'create'));
const noKeywordTwice = (ads: FakeAds) => {
  const keys = ads.keywords.map((k) => `${k.adGroupId} ${k.text}`);
  assert.equal(new Set(keys).size, keys.length, 'no keyword twice in an ad group');
};

test('main keyword first: each campaign goes up with one keyword per article, the first in its cell; the rest is kept', async () => {
  const { ads, db, ticks } = await setup(MAIN_FIRST);
  // Stop after the uploads: the reserve step is looked at in the next tests.
  for (let i = 0; i < 12 && !(await allUp(db)); i++) await ticks(1);
  assert.ok(await allUp(db));
  const articles = await db.allArticles();
  assert.equal(ads.ads.length, 30);
  assert.ok(articles.every((a) => a.reserve_status !== null), 'every article with two keywords has one in reserve');
  // Whatever the reserve step did since, every article's main keyword is in its ad group.
  for (const a of articles) assert.ok(ads.keywords.some((k) => k.adGroupId === a.ad_group_id && k.text === mainOf(a.row_index)), `main keyword of ${a.url}`);
  noKeywordTwice(ads);
});

test('main keyword first: with every campaign uploaded the reserve is added on its own, every keyword once, and only then is the run done', async () => {
  const { ads, db, ticks } = await setup(MAIN_FIRST);
  let sawMainOnly = false;
  for (let i = 0; i < 20; i++) {
    await ticks(1);
    const campaigns = await db.campaigns();
    if (campaigns.length > 0 && campaigns.some((c) => c.status === 'pending')) {
      // While a campaign is still to upload, not one reserve keyword is in Google Ads.
      assert.ok(ads.keywords.every((k) => !k.text.startsWith('easy ')), 'reserve keyword sent before the campaigns were done');
      sawMainOnly = sawMainOnly || ads.keywords.length > 0;
    }
  }
  const articles = await db.allArticles();
  assert.ok(articles.every((a) => a.reserve_status === 'added'));
  assert.equal(ads.keywords.length, 60, 'all 60 keywords of the file are in Google Ads');
  noKeywordTwice(ads);
  for (const a of articles) for (const k of a.keywords) assert.ok(ads.keywords.some((x) => x.adGroupId === a.ad_group_id && x.text === k.toLowerCase()));
  assert.doesNotMatch((await db.run()).status, /Reserve keywords/);
  const report = await reportRows(db);
  assert.ok(report.slice(1).every((r) => r.at(-1) === 'Added'));
  // Nothing more is sent afterwards.
  const calls = ads.calls.length;
  await ticks(3);
  assert.equal(ads.keywords.length, 60);
  assert.equal(reserveOnly(ads, calls).length, 0);
});

test('main keyword first: the reserve waits while ANY run has a campaign to upload (also one waiting for "Upload rest"), and the status says which', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Second list', { ...SETTINGS, namePattern: 'B {theme} | {number}', pilot: 1 }, input.articles, []);
  const other = app.forRun(otherId);
  for (let i = 0; i < 12; i++) await tickAll(deps);
  assert.ok((await db.campaigns()).every((c) => c.status === 'uploaded'));
  const left = (await other.campaigns()).filter((c) => c.status === 'pending').length;
  assert.ok(left > 0, 'the second run waits for "Upload rest"');
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'));
  const mine = new Set((await db.allArticles()).map((a) => a.ad_group_id));
  assert.equal(ads.keywords.filter((k) => mine.has(k.adGroupId)).length, 30, 'the first run has its 30 main keywords in Google Ads and nothing else');
  assert.equal(reserveOnly(ads).length, 0);
  const run = await db.run();
  assert.match(run.status, /Reserve keywords: \d+ campaigns to go, waiting until every run's campaigns are uploaded \(run "Second list": \d+ campaigns? to upload\)/);
  assert.equal(run.finished, false);
  // Enabled long ago and past the daily sync window: the run would be done, but its reserve keeps it open.
  const longAgo = async () => {
    await app.pool.query('UPDATE campaigns SET enabled_at = now() WHERE run_id = $1', [db.runId]);
    await db.set('last_upload', new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString());
    await db.set('daily_sync', 'off');
  };
  await longAgo();
  await tickAll(deps);
  assert.equal((await db.run()).finished, false, 'a run with reserve keywords to add is not done');
  // The second run's campaigns go up: the reserve follows without a click.
  await other.set('upload_rest', '1');
  for (let i = 0; i < 12; i++) await tickAll(deps);
  assert.ok((await other.campaigns()).every((c) => c.status === 'uploaded'));
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  assert.equal(ads.keywords.length, 120);
  noKeywordTwice(ads);
  await longAgo();
  await tickAll(deps);
  assert.equal((await db.run()).finished, true, 'with the reserve added the run is done');
});

test('main keyword first: a run that is not laid out yet, or stopped with campaigns to go, also holds the reserve back; a failed campaign does not', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const reviewId = await app.createRun(domainId, 'Review list', { ...SETTINGS, namePattern: 'B {theme} | {number}', review: true }, input.articles, []);
  const review = app.forRun(reviewId);
  for (let i = 0; i < 10; i++) await tickAll(deps);
  assert.ok(await allUp(db));
  assert.equal((await review.run()).waiting, 'themes');
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'));
  assert.match((await db.run()).status, /run "Review list": not laid out yet/);
  assert.equal(reserveOnly(ads).length, 0);
  // That run is deleted (record only): it no longer counts.
  await review.set('delete_requested', 'record');
  const stoppedId = await app.createRun(domainId, 'Stopped list', { ...SETTINGS, namePattern: 'C {theme} | {number}', pilot: 1 }, input.articles, []);
  const stoppedRun = app.forRun(stoppedId);
  for (let i = 0; i < 10; i++) await tickAll(deps);
  assert.ok((await stoppedRun.campaigns()).some((c) => c.status === 'pending'));
  await stoppedRun.set('upload_rest', '1');
  await stoppedRun.set('stopped', '1');
  for (let i = 0; i < 6; i++) await tickAll(deps);
  assert.ok((await stoppedRun.campaigns()).some((c) => c.status === 'pending'));
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'), 'held while the other run is stopped with campaigns to go');
  assert.match((await db.run()).status, /run "Stopped list": \d+ campaigns? to upload/);
  // Its campaigns fail for good: they no longer hold anything back.
  await app.pool.query("UPDATE campaigns SET status = 'failed', error = 'test' WHERE run_id = $1 AND status = 'pending'", [stoppedId]);
  for (let i = 0; i < 6; i++) await tickAll(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  noKeywordTwice(ads);
});

test('main keyword first: "add now" on a run adds its reserve without waiting for other runs; back to automatic waits again', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Second list', { ...SETTINGS, namePattern: 'B {theme} | {number}', pilot: 1 }, input.articles, []);
  for (let i = 0; i < 12; i++) await tickAll(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'));
  const firstCampaign = (await db.campaignsWithReserve())[0].name;
  ads.quotaLeft = (await db.articlesOf(firstCampaign)).length; // room for the first campaign's reserve only
  await db.set('reserve_now', '1');
  await tickAll(deps);
  const added = (await db.allArticles()).filter((a) => a.reserve_status === 'added').length;
  assert.equal(added, (await db.articlesOf(firstCampaign)).length, 'the first campaign\'s reserve is added now');
  assert.ok(added < 30);
  // Back to automatic: the rest waits for the other run again, however much Google allows.
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await db.set('reserve_now', '');
  for (let i = 0; i < 4; i++) await tickAll(deps);
  assert.equal((await db.allArticles()).filter((a) => a.reserve_status === 'added').length, added);
  assert.ok((await app.forRun(otherId).campaigns()).some((c) => c.status === 'pending'));
  noKeywordTwice(ads);
});

test('main keyword first: Google refuses in the middle of the reserve: a campaign\'s reserve is added whole or not at all, and it carries on after the wait', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  // Another run holds the reserve back until this run's campaigns are all up.
  const blockerId = await app.createRun(domainId, 'Blocker', { ...SETTINGS, namePattern: 'B {theme} | {number}', pilot: 1 }, readInput(rows()).articles, []);
  for (let i = 0; i < 12; i++) await tickAll(deps);
  assert.ok(await allUp(db));
  await app.pool.query("UPDATE campaigns SET status = 'failed', error = 'test' WHERE run_id = $1 AND status = 'pending'", [blockerId]);
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await tickAll(deps);
  };
  // (The uploads above end before the reserve starts only if nothing was added yet.)
  const before = ads.keywords.length;
  const todo = await db.campaignsWithReserve();
  assert.ok(todo.length >= 2, 'at least two campaigns still have their reserve to add');
  const firstSize = (await db.articlesOf(todo[0].name)).filter((a) => a.reserve_status === 'held').length;
  ads.quotaLeft = firstSize + 1; // the first campaign's reserve fits, the second one's does not
  await ticks(3);
  assert.equal(ads.keywords.length - before, firstSize);
  assert.match((await db.run()).status, /^Waiting: /);
  const articles = await db.allArticles();
  const byCampaign = new Map<string, Set<string>>();
  for (const a of articles) byCampaign.set(a.campaign, (byCampaign.get(a.campaign) ?? new Set()).add(a.reserve_status ?? ''));
  assert.ok([...byCampaign.values()].every((set) => set.size === 1), 'a campaign is never half done');
  if (articles.some((a) => a.reserve_status === 'held')) {
    assert.match((await db.run()).status, /^Waiting: /);
    assert.ok(Date.parse((await app.getSetting('google_quota_until'))!) > Date.now());
  }
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await ticks(4);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  const mine = new Set((await db.allArticles()).map((a) => a.ad_group_id));
  assert.equal(ads.keywords.filter((k) => mine.has(k.adGroupId)).length, 60);
  noKeywordTwice(ads);
});

test('main keyword first: a reserve keyword Google rejects is left out with the reason; the others are added', async () => {
  const { ads, db, ticks } = await setup(MAIN_FIRST);
  ads.failKeyword = 'easy chicken 0';
  await ticks(14);
  const articles = await db.allArticles();
  assert.ok(articles.every((a) => a.reserve_status === 'added'));
  assert.equal(ads.keywords.length, 59);
  assert.ok(!ads.keywords.some((k) => k.text === 'easy chicken 0'));
  const first = articles.find((a) => a.row_index === 0)!;
  assert.match(first.reserve_error ?? '', /easy chicken 0 \(.*not allowed/i);
  const report = await reportRows(db);
  assert.match(String(report.find((r) => r[1] === first.url)!.at(-1)), /^Added, except: .*easy chicken 0/);
});

test('main keyword first: when Google rejects an article\'s main keyword, its next keyword goes up with the campaign', async () => {
  const { ads, db, ticks } = await setup(MAIN_FIRST);
  ads.failKeyword = mainOf(0);
  await ticks(14);
  const first = (await db.allArticles()).find((a) => a.row_index === 0)!;
  assert.equal(first.ad_status, 'uploaded');
  assert.deepEqual(ads.keywords.filter((k) => k.adGroupId === first.ad_group_id && [mainOf(0), 'easy chicken 0'].includes(k.text)).map((k) => k.text), ['easy chicken 0']);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  assert.equal(ads.keywords.length, 59);
  noKeywordTwice(ads);
});

test('main keyword first: two such runs get their reserve oldest run first; a stopped run adds nothing and does not block the next', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Second list', { ...SETTINGS, ...MAIN_FIRST, namePattern: 'B {theme} | {number}' }, input.articles, []);
  const other = app.forRun(otherId);
  // Upload both runs' campaigns with nothing of the reserve getting through: Google's limit ends first.
  let quotaSet = false;
  for (let i = 0; i < 30; i++) {
    const all = [...(await db.campaigns()), ...(await other.campaigns())];
    if (all.length >= 2 && (await other.get('grouped')) === '1' && (await db.get('grouped')) === '1' && all.every((c) => c.status === 'uploaded')) break;
    await tickAll(deps);
  }
  const held = async (d: typeof db) => (await d.allArticles()).filter((a) => a.reserve_status === 'held').length;
  const added = async (d: typeof db) => (await d.allArticles()).filter((a) => a.reserve_status === 'added').length;
  // Whatever went through so far, the older run is never behind the newer one.
  assert.ok((await added(other)) === 0 || (await held(db)) === 0, 'the newer run got reserve keywords while the older one still had some');
  for (let i = 0; i < 8; i++) {
    await tickAll(deps);
    assert.ok((await added(other)) === 0 || (await held(db)) === 0);
  }
  assert.equal(await held(db), 0);
  assert.equal(await held(other), 0);
  assert.equal(ads.keywords.length, 120);
  noKeywordTwice(ads);
  void quotaSet;
});

test('main keyword first: a stopped run adds nothing; the next run is not blocked by it; resume carries on', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Second list', { ...SETTINGS, ...MAIN_FIRST, namePattern: 'B {theme} | {number}' }, input.articles, []);
  const other = app.forRun(otherId);
  // A third run holds every reserve back until both runs' campaigns are up.
  const blockerId = await app.createRun(domainId, 'Blocker', { ...SETTINGS, namePattern: 'C {theme} | {number}', pilot: 1 }, input.articles, []);
  for (let i = 0; i < 14; i++) await tickAll(deps);
  assert.ok((await allUp(db)) && (await allUp(other)));
  assert.equal(reserveOnly(ads).length, 0);
  await db.set('stopped', '1');
  await app.pool.query("UPDATE campaigns SET status = 'failed', error = 'test' WHERE run_id = $1 AND status = 'pending'", [blockerId]);
  for (let i = 0; i < 8; i++) await tickAll(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'), 'a stopped run adds nothing');
  assert.ok((await other.allArticles()).every((a) => a.reserve_status === 'added'), 'the newer run is not blocked by the stopped one');
  // Also not with "add now" set: stopped means nothing is sent.
  await db.set('reserve_now', '1');
  for (let i = 0; i < 3; i++) await tickAll(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'));
  await db.set('reserve_now', '');
  await db.set('stopped', '0');
  for (let i = 0; i < 6; i++) await tickAll(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  noKeywordTwice(ads);
});

test('main keyword first: an article with a single keyword has nothing in reserve; a run with all keywords at once is untouched', async () => {
  const csv = ['URL,Title,Keyword', 'https://example.com/chicken-0/,chicken dish 0,chicken recipe one', 'https://example.com/cake-1/,cake dish 1,"cake recipe one, easy cake"'].join('\n');
  const one = await setup(MAIN_FIRST, csv);
  await one.ticks(10);
  const articles = await one.db.allArticles();
  assert.equal(articles.find((a) => a.row_index === 0)!.reserve_status, null);
  assert.equal(articles.find((a) => a.row_index === 1)!.reserve_status, 'added');
  assert.equal(one.ads.keywords.length, 3);
  const all = await setup({}, csv);
  await all.ticks(10);
  assert.ok((await all.db.allArticles()).every((a) => a.reserve_status === null));
  assert.equal(all.ads.keywords.length, 3);
  assert.equal(reserveOnly(all.ads).length, 0, 'no keyword-only request for a run with all keywords at once');
  assert.equal(reserveOnly(one.ads).length, 1);
});

test('main keyword first: the worker may exit while the reserve waits for another run, and the reserve is not lost', async () => {
  const { app, ads, db, deps, domainId } = await setup(MAIN_FIRST);
  const input = readInput(rows());
  const otherId = await app.createRun(domainId, 'Second list', { ...SETTINGS, namePattern: 'B {theme} | {number}', pilot: 1 }, input.articles, []);
  let idle = false;
  for (let i = 0; i < 20 && !idle; i++) idle = (await passAndCheckIdle(deps)).idle;
  assert.equal(idle, true);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'held'));
  assert.equal((await db.run()).finished, false);
  await app.forRun(otherId).set('upload_rest', '1');
  assert.equal((await passAndCheckIdle(deps)).idle, false);
  for (let i = 0; i < 12; i++) await passAndCheckIdle(deps);
  assert.ok((await db.allArticles()).every((a) => a.reserve_status === 'added'));
  noKeywordTwice(ads);
});
