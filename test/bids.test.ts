import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeAds, FakeBatches, freshDb } from './fakes.ts';
import { AppDb } from '../src/db.ts';
import { applyJob, BidDb, DEFAULT_BID_SETTINGS, nextStep, parseBid, parseBidSettings, readBidFile, stepsFor, stopJob, tickBids, urlKey, type BidSettings, type JobKind, type TargetRow } from '../src/bids.ts';
import { passAndCheckIdle, tickAll } from '../src/engine.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import { readInput } from '../src/csv.ts';

const open: AppDb[] = [];
after(async () => {
  for (const db of open) await db.close();
});

const ACCOUNT = '197-000-0000';
const M = (amount: number) => Math.round(amount * 1_000_000);
const U = (slug: string) => `https://ponly.com/kitchen/${slug}/`;

async function setup() {
  const app = await freshDb();
  open.push(app);
  const ads = new FakeAds();
  const db = new BidDb(app);
  const deps = { app, adsFor: () => ads };
  const pass = () => tickBids(deps);
  // Changes sent to Google Ads so far (updates only; nothing else is ever sent by a job).
  const sent = () => ads.calls.filter((c) => !c.validateOnly).flatMap((c) => c.operations);
  const job = async (kind: JobKind, csv: string, settings: Partial<BidSettings> = {}, name = 'Job') => {
    const file = readBidFile(csv, kind);
    assert.deepEqual(file.problems, []);
    const id = await db.createJob(ACCOUNT, kind, name, { ...DEFAULT_BID_SETTINGS, ...settings }, file.rows);
    await pass();
    return id;
  };
  const bids = (rows: [string, number | '', number][], settings: Partial<BidSettings> = {}, name = 'Job') => job('bids', ['Final URL,Current bid,New bid', ...rows.map((r) => r.join(','))].join('\n'), settings, name);
  const list = (kind: 'pause' | 'enable', urls: string[]) => job(kind, ['Final URL', ...urls].join('\n'));
  // Apply with one answer for every flagged change (or per campaign name).
  const approve = async (id: number, answer: 'apply' | 'skip' | Record<string, 'apply' | 'skip'> = 'apply', picked: Record<string, number> = {}) => {
    const targets = await db.targets(id);
    const decisions = new Map(targets.filter((t) => t.issues.length > 0).map((t) => [t.id, typeof answer === 'string' ? answer : (answer[t.campaign_name] ?? '')]));
    const choices = new Map(targets.filter((t) => picked[t.campaign_name] !== undefined).map((t) => [t.id, M(picked[t.campaign_name])]));
    return applyJob(app, id, decisions, choices);
  };
  const due = (id: number) => app.pool.query("UPDATE bid_targets SET next_at = now() - interval '1 minute' WHERE job_id = $1 AND state = 'waiting'", [id]);
  const target = async (id: number, campaign: string, kind?: string): Promise<TargetRow> => (await db.targets(id)).find((t) => t.campaign_name === campaign && (!kind || t.kind === kind))!;
  return { app, ads, db, deps, pass, sent, job, bids, list, approve, due, target };
}

// ---------- small parts ----------
test('a URL is compared without http/https, "www.", a final "/", or anything after "?"', () => {
  const key = urlKey('https://ponly.com/kitchen/chocolate-souffle/');
  assert.equal(key, 'ponly.com/kitchen/chocolate-souffle');
  for (const same of ['http://www.ponly.com/kitchen/chocolate-souffle', 'HTTPS://PONLY.com/kitchen/chocolate-souffle/?utm_source=x#top', 'ponly.com/kitchen/chocolate-souffle/', '  https://www.ponly.com/kitchen/chocolate-souffle//  ']) assert.equal(urlKey(same), key, same);
  assert.notEqual(urlKey('https://ponly.com/kitchen/Chocolate-Souffle/'), key, 'the path keeps its letter case');
  assert.notEqual(urlKey('https://fampy.com/kitchen/chocolate-souffle/'), key);
  assert.equal(urlKey('https://ponly.com/kitchen/soufflé/'), urlKey('https://ponly.com/kitchen/souffl%C3%A9'));
  for (const bad of ['', 'not a url', 'ftp://ponly.com/x', 'mailto:a@b.c']) assert.equal(urlKey(bad), '', bad);
});

test('a bid is read as an amount with at most 2 decimals; anything else is refused', () => {
  assert.equal(parseBid('4'), M(4));
  assert.equal(parseBid('4.5'), M(4.5));
  assert.equal(parseBid(' ₹4.50 '), M(4.5));
  assert.equal(parseBid('INR 1,200.50'), M(1200.5));
  assert.equal(parseBid('2.456'), M(2.46));
  for (const bad of ['', '0', '0.00', '-3', 'abc', '4,5,x', '3..2']) assert.equal(parseBid(bad), undefined, bad);
});

test('steps: 2 to 5 at 20% is 2.40, 2.88, 3.46, 4.15, 4.98, 5.00; a step never passes the new bid and always moves', () => {
  const steps = { ...DEFAULT_BID_SETTINGS, increase: 'steps' as const, decrease: 'steps' as const };
  assert.deepEqual(stepsFor(M(2), M(5), steps).map((m) => m / 1e6), [2.4, 2.88, 3.46, 4.15, 4.98, 5]);
  assert.deepEqual(stepsFor(M(5), M(2), steps).map((m) => m / 1e6), [4, 3.2, 2.56, 2.05, 2]);
  assert.deepEqual(stepsFor(M(2), M(5), DEFAULT_BID_SETTINGS), [M(5)], 'at once: one change');
  assert.deepEqual(stepsFor(M(2), M(5), { ...steps, increase: 'once' }), [M(5)]);
  assert.deepEqual(stepsFor(M(5), M(2), { ...steps, increase: 'once' }).length, 5, 'down in steps while up is at once');
  assert.deepEqual(stepsFor(M(3), M(3), steps), []);
  assert.equal(nextStep(M(0.02), M(1), 20), M(0.03), 'a step too small to show still moves by 0.01');
  assert.equal(nextStep(M(0.03), M(0.01), 20), M(0.02));
  assert.equal(nextStep(M(4.9), M(5), 20), M(5));
});

test('the job form: at once or in steps for each direction, the largest step and the days between steps', () => {
  assert.deepEqual(parseBidSettings({ increase: 'steps', decrease: 'once', stepPercent: '20', gapDays: '2' }), { settings: { increase: 'steps', decrease: 'once', stepPercent: 20, gapDays: 2 }, problems: [] });
  assert.equal(parseBidSettings({ increase: 'slow', decrease: 'once', stepPercent: '20', gapDays: '2' }).problems.length, 1);
  assert.equal(parseBidSettings({ increase: 'once', decrease: 'once', stepPercent: '0', gapDays: '2' }).problems.length, 1);
  assert.equal(parseBidSettings({ increase: 'once', decrease: 'once', stepPercent: '150', gapDays: '2' }).problems.length, 1);
  assert.equal(parseBidSettings({ increase: 'once', decrease: 'once', stepPercent: '20', gapDays: '1.5' }).problems.length, 1);
  assert.equal(parseBidSettings({ increase: 'once', decrease: 'once', stepPercent: '20', gapDays: '0' }).problems.length, 1);
});

test('the bid file: Final URL, Current bid, New bid; other columns are ignored; no row is dropped silently', () => {
  const file = readBidFile(
    ['Notes,Final URL,current_bid,New Bid,RPM', `x,${U('a')},3,4.5,9`, `x,${U('b')},,5,9`, `x,,3,4,9`, `x,not a url,3,4,9`, `x,${U('c')},3,,9`, `x,${U('d')},abc,4,9`, `x,${U('e')},3,0,9`, `x,http://www.ponly.com/kitchen/a,3,4,9`, ',,,,'].join('\r\n'),
    'bids',
  );
  assert.deepEqual(file.problems, []);
  assert.equal(file.rows.length, 8, 'the empty line is not a row');
  assert.deepEqual(file.rows.map((r) => r.problem), ['', '', 'missing URL', 'the URL is not a web address', 'missing new bid', 'current bid "abc" is not an amount', 'new bid "0" is not an amount above 0', 'same URL as row 2']);
  assert.deepEqual([file.rows[0].current, file.rows[0].next, file.rows[1].current, file.rows[1].next], [M(3), M(4.5), null, M(5)]);
  assert.deepEqual(readBidFile('URL,New bid\nx,1', 'bids').problems, ['no "Current bid" column in the first row']);
  assert.deepEqual(readBidFile('Page,Current bid\nx,1', 'bids').problems, ['no "Final URL" column in the first row', 'no "New bid" column in the first row']);
  assert.deepEqual(readBidFile('', 'bids').problems, ['the file is empty']);
  assert.deepEqual(readBidFile('Final URL,Current bid,New bid\n', 'bids').problems, ['the file has no rows under its first line']);
  assert.deepEqual(readBidFile('Final URL,Current bid,New bid\nnope,1,2', 'bids').problems, ['no row of the file can be used']);
  // A pause or enable list needs the URL column only.
  const pause = readBidFile(`Final URL\n${U('a')}\n${U('a')}\n`, 'pause');
  assert.deepEqual(pause.problems, []);
  assert.deepEqual(pause.rows.map((r) => r.problem), ['', 'same URL as row 2']);
});

// ---------- reading the account ----------
test('reading an account takes two queries however many ads it has, and stores where each URL\'s bid lives', async () => {
  const { app, ads, db, pass } = await setup();
  ads.addAccountCampaign({ name: 'Soup', limit: 3, groups: [{ name: 'g', ads: [U('soup')] }] });
  ads.addAccountCampaign({ name: 'Manual', strategy: 'manual', paused: true, groups: [{ name: 'g1', bid: 2.5, keywordBid: true, ads: [U('m1'), { url: U('m2'), paused: true }] }] });
  ads.addAccountCampaign({ name: 'Shared', limit: 4, portfolio: true, groups: [{ name: 'g', ads: [U('p')] }] });
  ads.addAccountCampaign({ name: 'Display', limit: 1, display: true, groups: [{ name: 'g', ads: [U('soup')] }] });
  for (let i = 0; i < 300; i++) ads.addAccountCampaign({ name: `Bulk ${i}`, limit: 2, groups: [{ name: 'g', ads: [U(`bulk-${i}`)] }] });
  await db.requestSync(ACCOUNT);
  await pass();
  assert.equal(ads.queries.length, 2, 'one query for the ads, one for keyword bids');
  assert.equal(ads.calls.length, 0, 'reading changes nothing');
  const [account] = await db.accounts();
  assert.equal(account.ads, 305);
  assert.equal(account.requested, false);
  assert.match(account.note, /1 Manual CPC ad group\(s\) have keywords with a bid of their own/);
  const rows = (await app.pool.query("SELECT * FROM url_map WHERE campaign_name IN ('Soup', 'Manual', 'Shared', 'Display') ORDER BY campaign_name, final_url")).rows;
  assert.deepEqual(
    rows.map((r) => [r.campaign_name, r.url_key, r.channel, r.strategy, r.portfolio, r.ceiling_micros && Number(r.ceiling_micros), r.ad_group_cpc_micros && Number(r.ad_group_cpc_micros), r.campaign_status, r.ad_status, r.keyword_bids]),
    [
      ['Display', 'ponly.com/kitchen/soup', 'DISPLAY', 'TARGET_SPEND', false, M(1), null, 'ENABLED', 'ENABLED', false],
      ['Manual', 'ponly.com/kitchen/m1', 'SEARCH', 'MANUAL_CPC', false, null, M(2.5), 'PAUSED', 'ENABLED', true],
      ['Manual', 'ponly.com/kitchen/m2', 'SEARCH', 'MANUAL_CPC', false, null, M(2.5), 'PAUSED', 'PAUSED', true],
      ['Shared', 'ponly.com/kitchen/p', 'SEARCH', 'TARGET_SPEND', true, M(4), null, 'ENABLED', 'ENABLED', false],
      ['Soup', 'ponly.com/kitchen/soup', 'SEARCH', 'TARGET_SPEND', false, M(3), null, 'ENABLED', 'ENABLED', false],
    ],
  );
  // A second read replaces the map: a campaign removed in Google Ads is gone from it.
  ads.campaigns.find((c) => c.fields.name === 'Soup')!.removed = true;
  await db.requestSync(ACCOUNT);
  await pass();
  assert.equal((await db.accounts())[0].ads, 304);
});

test('an account that cannot be read: the job says so and nothing is retried forever', async () => {
  const { ads, db, bids } = await setup();
  ads.query = async () => {
    throw new (await import('../src/ads.ts')).AdsError([{ index: undefined, message: 'The customer is not enabled.', code: 'authorization_error.24' }], 'x');
  };
  const id = await bids([[U('a'), 3, 4]]);
  const job = (await db.job(id))!;
  assert.equal(job.status, 'error');
  assert.match(job.note, /could not be read: authorization_error.24: The customer is not enabled/);
  assert.equal((await db.accounts())[0].requested, false);
});

// ---------- bid changes ----------
test('bids, one URL per campaign: nothing is sent before Apply; then each campaign\'s limit is set once and logged', async () => {
  const { ads, db, pass, sent, bids, approve } = await setup();
  const up = ads.addAccountCampaign({ name: 'Up', limit: 3, groups: [{ name: 'g', ads: [U('up')] }] });
  const down = ads.addAccountCampaign({ name: 'Down', limit: 3, groups: [{ name: 'g', ads: [U('down')] }] });
  const same = ads.addAccountCampaign({ name: 'Same', limit: 3, groups: [{ name: 'g', ads: [U('same')] }] });
  const id = await bids([[U('up'), 3, 4.5], ['http://www.ponly.com/kitchen/down', 3, 2.2], [U('same'), 3, 3], [U('nowhere'), 3, 4]]);
  assert.equal((await db.job(id))!.status, 'review');
  const targets = await db.targets(id);
  assert.deepEqual(targets.map((t) => [t.campaign_name, t.kind, t.live_micros, t.target_micros, t.issues, t.state, t.reason]), [
    ['Up', 'campaign_bid', M(3), M(4.5), [], 'preview', ''],
    ['Down', 'campaign_bid', M(3), M(2.2), [], 'preview', ''],
    ['Same', 'campaign_bid', M(3), M(3), [], 'skipped', 'already at this bid'],
  ]);
  assert.match((await db.rows(id))[3].outcome, /not found: no ad in the account shows this URL/);
  await pass();
  await pass();
  assert.equal(sent().length, 0, 'nothing is sent while the job waits for you');
  assert.deepEqual(await approve(id), []);
  assert.equal(sent().length, 0, 'Apply itself sends nothing: the worker does');
  const queriesBefore = ads.queries.length;
  await pass();
  assert.deepEqual([ads.limitOf(up.id), ads.limitOf(down.id), ads.limitOf(same.id)], [4.5, 2.2, 3]);
  assert.equal(sent().length, 2, 'one operation per campaign changed');
  assert.ok(sent().every((op) => op.entity === 'campaign' && op.operation === 'update' && Object.keys(op.resource as object).sort().join() === 'resource_name,target_spend'), 'only the bid limit is sent');
  assert.equal(ads.queries.length - queriesBefore, 1, 'one query to read the live bids before changing them');
  assert.equal((await db.job(id))!.status, 'done');
  const log = await db.logRows(id);
  assert.deepEqual(log.map((l) => [l.label, Number(l.old_micros), Number(l.new_micros), l.result]), [['Up', M(3), M(4.5), 'set: the new bid is reached'], ['Down', M(3), M(2.2), 'set: the new bid is reached']]);
  await pass();
  assert.equal(sent().length, 2, 'nothing more afterwards');
});

test('bids: Manual CPC changes the ad group\'s bid; a shared strategy, no limit, another strategy and a missing ad group bid are left alone with the reason', async () => {
  const { ads, db, pass, sent, bids, approve } = await setup();
  const manual = ads.addAccountCampaign({ name: 'Manual', strategy: 'manual', groups: [{ name: 'only', bid: 2, ads: [U('m')] }, { name: 'other', bid: 7, ads: [U('other')] }] });
  ads.addAccountCampaign({ name: 'Portfolio', limit: 3, portfolio: true, groups: [{ name: 'g', ads: [U('p')] }] });
  ads.addAccountCampaign({ name: 'No limit', groups: [{ name: 'g', ads: [U('n')] }] });
  ads.addAccountCampaign({ name: 'tCPA', strategy: 'target_cpa', groups: [{ name: 'g', ads: [U('t')] }] });
  ads.addAccountCampaign({ name: 'No bid', strategy: 'manual', groups: [{ name: 'g', ads: [U('nb')] }] });
  const id = await bids([[U('m'), 2, 2.6], [U('p'), 3, 4], [U('n'), 3, 4], [U('t'), 3, 4], [U('nb'), 3, 4]]);
  const targets = await db.targets(id);
  assert.deepEqual(targets.map((t) => [t.kind, t.ad_group_name, t.issues]), [['ad_group_bid', 'only', []]]);
  const outcomes = (await db.rows(id)).map((r) => r.outcome);
  assert.match(outcomes[0], /ad group's default bid: Manual › only/);
  assert.match(outcomes[1], /"Portfolio": not changed, its bid limit sits on a shared \(portfolio\) strategy/);
  assert.match(outcomes[2], /"No limit": not changed, it has no maximum CPC bid limit set/);
  assert.match(outcomes[3], /"tCPA": not changed, its bid strategy is Target CPA/);
  assert.match(outcomes[4], /ad group "g" of "No bid": not changed, it has no default bid/);
  assert.deepEqual(await approve(id), []);
  await pass();
  assert.deepEqual(ads.adGroups.filter((g) => g.campaignId === manual.id).map((g) => g.cpc), [M(2.6), M(7)], 'the other ad group of the campaign keeps its bid');
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].entity, 'ad_group');
});

test('bids: a campaign whose bid other URLs share is flagged; Apply is refused until you decide; Skip leaves it alone, Apply changes it', async () => {
  const { ads, db, pass, sent, bids, approve, target } = await setup();
  const shared = ads.addAccountCampaign({ name: 'Shared', limit: 3, groups: [{ name: 'g1', ads: [U('a'), U('b'), U('c')] }, { name: 'g2', ads: [U('d'), { url: U('e'), paused: true }] }] });
  const single = ads.addAccountCampaign({ name: 'Single', limit: 3, groups: [{ name: 'g', ads: [U('s')] }] });
  const id = await bids([[U('a'), 3, 4], [U('s'), 3, 4]]);
  const t = await target(id, 'Shared');
  assert.deepEqual(t.issues, ['shared']);
  assert.equal(t.other_urls, 3, 'b, c and d share the bid; the paused ad of e does not count');
  assert.deepEqual(await applyJob((await setup()).app, 999, new Map(), new Map()), ['The job no longer exists.']);
  const refused = await approve(id, {});
  assert.deepEqual(refused, ['1 flagged change still needs your decision: choose Apply or Skip for each.']);
  await pass();
  assert.equal(sent().length, 0, 'a refused Apply changes nothing, also not the unflagged campaign');
  assert.equal((await db.job(id))!.status, 'review');
  assert.deepEqual(await approve(id, { Shared: 'skip' }), []);
  await pass();
  assert.deepEqual([ads.limitOf(shared.id), ads.limitOf(single.id)], [3, 4]);
  assert.deepEqual([(await target(id, 'Shared')).state, (await target(id, 'Shared')).reason], ['skipped', 'you chose to skip it']);
  // The same file again, this time applied.
  const again = await bids([[U('a'), 3, 4]]);
  assert.deepEqual(await approve(again, { Shared: 'apply' }), []);
  await pass();
  assert.equal(ads.limitOf(shared.id), 4);
  // Every URL of the campaign in the file: not flagged.
  const all = await bids([[U('a'), 4, 5], [U('b'), 4, 5], [U('c'), 4, 5], [U('d'), 4, 5]]);
  assert.deepEqual((await target(all, 'Shared')).issues, []);
});

test('bids: two URLs under one bid with different new bids are flagged; you pick the bid or skip', async () => {
  const { ads, bids, approve, pass, target } = await setup();
  const c = ads.addAccountCampaign({ name: 'Both', limit: 3, groups: [{ name: 'g', ads: [U('a'), U('b')] }] });
  const id = await bids([[U('a'), 3, 4], [U('b'), 3, 2]]);
  const t = await target(id, 'Both');
  assert.deepEqual(t.issues, ['conflict']);
  assert.deepEqual(t.choices, [M(2), M(4)]);
  assert.equal(t.target_micros, null);
  assert.deepEqual(await approve(id, 'apply'), ['"Both": choose which new bid to use.']);
  assert.deepEqual(await approve(id, 'apply', { Both: 3.3 }), ['"Both": choose which new bid to use.'], 'only a bid from the file can be picked');
  assert.deepEqual(await approve(id, 'apply', { Both: 4 }), []);
  await pass();
  assert.equal(ads.limitOf(c.id), 4);
});

test('bids: a current bid in the file that is not the bid in Google Ads is flagged; an empty current bid is not checked', async () => {
  const { ads, bids, approve, pass, target } = await setup();
  const wrong = ads.addAccountCampaign({ name: 'Wrong', limit: 3.3, groups: [{ name: 'g', ads: [U('w')] }] });
  const right = ads.addAccountCampaign({ name: 'Right', limit: 3, groups: [{ name: 'g', ads: [U('r')] }] });
  const blank = ads.addAccountCampaign({ name: 'Blank', limit: 3, groups: [{ name: 'g', ads: [U('b')] }] });
  const id = await bids([[U('w'), 3, 4], [U('r'), 3, 4], [U('b'), '', 4]]);
  const w = await target(id, 'Wrong');
  assert.deepEqual([w.issues, w.file_current_micros, w.live_micros], [['mismatch'], M(3), M(3.3)]);
  assert.deepEqual((await target(id, 'Right')).issues, []);
  assert.deepEqual([(await target(id, 'Blank')).issues, (await target(id, 'Blank')).file_current_micros], [[], null]);
  assert.deepEqual(await approve(id, { Wrong: 'skip' }), []);
  await pass();
  assert.deepEqual([ads.limitOf(wrong.id), ads.limitOf(right.id), ads.limitOf(blank.id)], [3.3, 4, 4]);
});

test('bids: a URL that is in two Search campaigns is flagged on both; a Display campaign is left alone; keywords with their own bid are flagged', async () => {
  const { ads, db, bids, approve, pass, target } = await setup();
  const one = ads.addAccountCampaign({ name: 'Search 1', limit: 3, groups: [{ name: 'g', ads: [U('a')] }] });
  const two = ads.addAccountCampaign({ name: 'Search 2', limit: 2, groups: [{ name: 'g', ads: [U('a')] }] });
  const display = ads.addAccountCampaign({ name: 'Display', limit: 1, display: true, groups: [{ name: 'g', ads: [U('a'), U('d')] }] });
  const single = ads.addAccountCampaign({ name: 'Single', limit: 3, groups: [{ name: 'g', ads: [U('s')] }] });
  ads.addAccountCampaign({ name: 'Display 2', limit: 1, display: true, groups: [{ name: 'g', ads: [U('s')] }] });
  ads.addAccountCampaign({ name: 'Manual', strategy: 'manual', groups: [{ name: 'g', bid: 2, keywordBid: true, ads: [U('k')] }] });
  const id = await bids([[U('a'), '', 4], [U('k'), 2, 3], [U('s'), 3, 4], [U('d'), 1, 2]]);
  assert.deepEqual((await db.targets(id)).map((t) => t.campaign_name).sort(), ['Manual', 'Search 1', 'Search 2', 'Single'], 'no change is proposed for a Display campaign');
  assert.deepEqual([(await target(id, 'Search 1')).issues, (await target(id, 'Search 2')).issues], [['multi'], ['multi']]);
  assert.deepEqual((await target(id, 'Single')).issues, [], 'a URL in one Search and one Display campaign is not "in more than one place"');
  assert.deepEqual((await target(id, 'Manual')).issues, ['keyword_bids']);
  const outcomes = (await db.rows(id)).map((r) => r.outcome);
  assert.match(outcomes[0], /Display campaign "Display": left alone \(bid files change Search campaigns only\)/);
  assert.match(outcomes[3], /^Display campaign "Display": left alone/);
  assert.deepEqual(await approve(id, { 'Search 1': 'apply', 'Search 2': 'skip', Manual: 'apply' }), []);
  await pass();
  assert.deepEqual([ads.limitOf(one.id), ads.limitOf(two.id), ads.limitOf(single.id), ads.limitOf(display.id)], [4, 2, 4, 1]);
});

// ---------- in steps ----------
test('in steps: 2 to 5 takes six changes two days apart; a pass before a step is due changes nothing; bids going down at once go at once', async () => {
  const { app, ads, db, pass, sent, bids, approve, due, target } = await setup();
  const up = ads.addAccountCampaign({ name: 'Up', limit: 2, groups: [{ name: 'g', ads: [U('up')] }] });
  const down = ads.addAccountCampaign({ name: 'Down', limit: 5, groups: [{ name: 'g', ads: [U('down')] }] });
  const id = await bids([[U('up'), 2, 5], [U('down'), 5, 2]], { increase: 'steps', decrease: 'once', stepPercent: 20, gapDays: 2 });
  assert.deepEqual(await approve(id), []);
  await pass();
  assert.deepEqual([ads.limitOf(up.id), ads.limitOf(down.id)], [2.4, 2]);
  let t = await target(id, 'Up');
  assert.deepEqual([t.state, t.steps_done, t.last_set_micros], ['waiting', 1, M(2.4)]);
  const days = (t.next_at!.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 1.99 && days < 2.01, `the next step is due in 2 days (${days})`);
  assert.equal((await target(id, 'Down')).state, 'done');
  assert.equal((await db.job(id))!.status, 'active');
  const before = sent().length;
  const queries = ads.queries.length;
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(sent().length, before, 'not due: nothing sent');
  assert.equal(ads.queries.length, queries, 'not due: nothing asked of Google either');
  const seen = [2.4];
  for (let i = 0; i < 8 && (await db.job(id))!.status === 'active'; i++) {
    await due(id);
    await pass();
    seen.push(ads.limitOf(up.id)!);
  }
  assert.deepEqual(seen, [2.4, 2.88, 3.46, 4.15, 4.98, 5]);
  t = await target(id, 'Up');
  assert.deepEqual([t.state, t.steps_done, t.next_at], ['done', 6, null]);
  assert.equal((await db.job(id))!.status, 'done');
  assert.equal((await db.logRows(id)).filter((l) => l.label === 'Up').length, 6);
  assert.equal((await app.pool.query("SELECT COUNT(*)::int AS n FROM bid_targets WHERE state = 'waiting'")).rows[0].n, 0);
});

test('in steps: a bid changed by hand in Google Ads stops that change and flags it; nothing is overwritten; the others carry on', async () => {
  const { ads, db, pass, bids, approve, due, target } = await setup();
  const touched = ads.addAccountCampaign({ name: 'Touched', limit: 2, groups: [{ name: 'g', ads: [U('t')] }] });
  const fine = ads.addAccountCampaign({ name: 'Fine', limit: 2, groups: [{ name: 'g', ads: [U('f')] }] });
  const id = await bids([[U('t'), 2, 5], [U('f'), 2, 5]], { increase: 'steps' });
  await approve(id);
  await pass();
  ads.campaignOf(touched.id).fields.target_spend.cpc_bid_ceiling_micros = M(3.1); // someone edits it in Google Ads
  await due(id);
  await pass();
  const t = await target(id, 'Touched');
  assert.equal(t.state, 'stopped');
  assert.equal(t.reason, 'the bid was changed outside this tool: expected 2.40, found 3.10. Nothing was changed.');
  assert.equal(ads.limitOf(touched.id), 3.1, 'the hand-set bid is left as it is');
  assert.equal(ads.limitOf(fine.id), 2.88);
  await due(id);
  await pass();
  assert.equal(ads.limitOf(touched.id), 3.1);
  assert.equal(ads.limitOf(fine.id), 3.46);
  assert.ok((await db.logRows(id)).some((l) => l.label === 'Touched' && /^stopped: the bid was changed outside this tool/.test(l.result)));
  // Changed between the preview and Apply: the same, at the first step.
  const late = ads.addAccountCampaign({ name: 'Late', limit: 2, groups: [{ name: 'g', ads: [U('late')] }] });
  const second = await bids([[U('late'), 2, 3]]);
  ads.campaignOf(late.id).fields.target_spend.cpc_bid_ceiling_micros = M(2.5);
  await approve(second);
  await pass();
  assert.equal(ads.limitOf(late.id), 2.5);
  assert.equal((await target(second, 'Late')).state, 'stopped');
  assert.equal((await db.job(second))!.status, 'done');
});

test('in steps: a new instruction for the same campaign replaces the old one and carries on from the bid it had reached', async () => {
  const { ads, db, pass, bids, approve, due, target } = await setup();
  const c = ads.addAccountCampaign({ name: 'Ramp', limit: 2, groups: [{ name: 'g', ads: [U('r')] }] });
  const other = ads.addAccountCampaign({ name: 'Other', limit: 2, groups: [{ name: 'g', ads: [U('o')] }] });
  const first = await bids([[U('r'), 2, 5], [U('o'), 2, 5]], { increase: 'steps' }, 'First');
  await approve(first);
  await pass();
  await due(first);
  await pass();
  assert.equal(ads.limitOf(c.id), 2.88);
  // The revenue team now wants 3.20 for this URL. Its preview is made while the first job is still on its way.
  const second = await bids([[U('r'), '', 3.2]], { increase: 'steps' }, 'Second');
  await due(first);
  await pass(); // the first job takes one more step before the second is applied
  assert.equal(ads.limitOf(c.id), 3.46);
  assert.deepEqual(await approve(second), []);
  const old = await target(first, 'Ramp');
  assert.deepEqual([old.state, old.reason], ['replaced', `replaced by job ${second} "Second"`]);
  assert.equal((await db.job(first))!.status, 'active', 'the first job still has its other campaign');
  await due(first);
  await pass();
  assert.equal(ads.limitOf(c.id), 3.2, 'down from 3.46 to the new 3.20, at once (down is "at once")');
  assert.equal((await target(second, 'Ramp')).state, 'done', 'not mistaken for a change made by hand');
  assert.equal(ads.limitOf(other.id), 4.15, 'the first job goes on with what was not replaced');
  // Replacing the last waiting change of a job finishes that job.
  const third = await bids([[U('o'), '', 2]], {}, 'Third');
  await approve(third);
  assert.equal((await db.job(first))!.status, 'done');
});

test('the worker stops right after Google accepted a change, before recording it: the change is recognised, not flagged as made by hand, not sent twice', async () => {
  const { ads, db, pass, sent, bids, list, approve, due, target } = await setup();
  const c = ads.addAccountCampaign({ name: 'Crash', limit: 2, groups: [{ name: 'g', ads: [U('c')] }] });
  const p = ads.addAccountCampaign({ name: 'Pause me', limit: 2, groups: [{ name: 'g', ads: [U('p')] }] });
  const id = await bids([[U('c'), 2, 5]], { increase: 'steps' });
  const pauseId = await list('pause', [U('p')]);
  await approve(id);
  await approve(pauseId);
  const real = ads.mutate.bind(ads);
  ads.mutate = async (ops, options) => {
    await real(ops, options);
    throw new Error('connection lost');
  };
  await pass();
  assert.equal(ads.limitOf(c.id), 2.4, 'Google has the change');
  assert.equal((await target(id, 'Crash')).steps_done, 0, 'the tool has not recorded it');
  ads.mutate = real;
  const before = sent().length;
  await pass();
  let t = await target(id, 'Crash');
  assert.deepEqual([t.state, t.steps_done, t.last_set_micros, t.pending_micros], ['waiting', 1, M(2.4), null]);
  assert.equal(sent().length, before, 'nothing sent again');
  assert.equal(ads.campaignOf(p.id).fields.status, 3);
  assert.equal((await target(pauseId, 'Pause me')).state, 'done');
  assert.equal((await db.logRows(pauseId)).at(-1)!.result, 'paused', 'and it is remembered as paused by this tool');
  await due(id);
  await pass();
  t = await target(id, 'Crash');
  assert.equal(ads.limitOf(c.id), 2.88);
  assert.equal(t.steps_done, 2);
});

test('Google rejects one change of a request: that one fails with the reason, the others go through', async () => {
  const { ads, pass, bids, approve, target } = await setup();
  const ok1 = ads.addAccountCampaign({ name: 'Ok 1', limit: 2, groups: [{ name: 'g', ads: [U('a')] }] });
  const bad = ads.addAccountCampaign({ name: 'Bad', limit: 2, groups: [{ name: 'g', ads: [U('b')] }] });
  const ok2 = ads.addAccountCampaign({ name: 'Ok 2', limit: 2, groups: [{ name: 'g', ads: [U('c')] }] });
  ads.failResource = `customers/1970000000/campaigns/${bad.id}`;
  const id = await bids([[U('a'), 2, 3], [U('b'), 2, 3], [U('c'), 2, 3]]);
  await approve(id);
  await pass();
  assert.deepEqual([ads.limitOf(ok1.id), ads.limitOf(bad.id), ads.limitOf(ok2.id)], [3, 2, 3]);
  const t = await target(id, 'Bad');
  assert.deepEqual([t.state, t.reason], ['failed', 'Google rejected the change: bidding_error.17: The bid is not allowed.']);
});

test('Google\'s daily limit is used up in the middle: nothing is lost, the changes are made after the wait', async () => {
  const { app, ads, db, pass, sent, bids, approve } = await setup();
  const c = ads.addAccountCampaign({ name: 'Wait', limit: 2, groups: [{ name: 'g', ads: [U('w')] }] });
  const id = await bids([[U('w'), 2, 3]]);
  await approve(id);
  ads.quotaLeft = 0;
  await pass();
  assert.equal(ads.limitOf(c.id), 2);
  assert.ok(Date.parse((await app.getSetting('google_quota_until'))!) > Date.now());
  const queries = ads.queries.length;
  await pass();
  assert.equal(ads.queries.length, queries, 'while Google\'s limit is reached nothing is asked or sent');
  ads.quotaLeft = undefined;
  await app.setSetting('google_quota_until', new Date(Date.now() - 1000).toISOString());
  await pass();
  assert.equal(ads.limitOf(c.id), 3);
  assert.equal(sent().length, 2, 'the refused request and the one that went through');
  assert.equal((await db.job(id))!.status, 'done');
});

test('a campaign removed, or switched to another bid strategy, after Apply: reported, nothing sent for it', async () => {
  const { ads, pass, bids, approve, target } = await setup();
  const gone = ads.addAccountCampaign({ name: 'Gone', limit: 2, groups: [{ name: 'g', ads: [U('g')] }] });
  const switched = ads.addAccountCampaign({ name: 'Switched', limit: 2, groups: [{ name: 'g', ads: [U('s')] }] });
  const id = await bids([[U('g'), 2, 3], [U('s'), 2, 3]]);
  await approve(id);
  ads.campaignOf(gone.id).removed = true;
  ads.campaignOf(switched.id).fields.bidding_strategy_type = 6; // TARGET_CPA
  await pass();
  assert.deepEqual([(await target(id, 'Gone')).state, (await target(id, 'Gone')).reason], ['failed', 'the campaign is no longer in the account']);
  assert.equal((await target(id, 'Switched')).state, 'stopped');
  assert.match((await target(id, 'Switched')).reason, /bid strategy was changed in Google Ads \(now Target CPA\)/);
  assert.equal(ads.limitOf(switched.id), 2);
});

test('Stop on a job in steps: no further step is taken', async () => {
  const { app, ads, db, pass, bids, approve, due, target } = await setup();
  const c = ads.addAccountCampaign({ name: 'Stop', limit: 2, groups: [{ name: 'g', ads: [U('s')] }] });
  const id = await bids([[U('s'), 2, 5]], { increase: 'steps' });
  await approve(id);
  await pass();
  assert.equal(await stopJob(app, id), 1);
  await due(id);
  await pass();
  assert.equal(ads.limitOf(c.id), 2.4);
  assert.deepEqual([(await db.job(id))!.status, (await target(id, 'Stop')).state], ['stopped', 'stopped']);
});

// ---------- pause and enable ----------
test('pause: a campaign\'s only ad pauses the campaign alone; some ads of a campaign pause those ads; every ad of a campaign pauses the ads and the campaign', async () => {
  const { app, ads, db, pass, sent, list, approve } = await setup();
  const one = ads.addAccountCampaign({ name: 'One ad', limit: 2, groups: [{ name: 'g', ads: [U('one')] }] });
  const some = ads.addAccountCampaign({ name: 'Some', limit: 2, groups: [{ name: 'g1', ads: [U('s1'), U('s2')] }, { name: 'g2', ads: [U('s3')] }] });
  const every = ads.addAccountCampaign({ name: 'Every', limit: 2, groups: [{ name: 'g1', ads: [U('e1'), U('e2')] }, { name: 'g2', ads: [U('e3')] }] });
  const untouched = ads.addAccountCampaign({ name: 'Untouched', limit: 2, groups: [{ name: 'g', ads: [U('u')] }] });
  const id = await list('pause', [U('one'), U('s1'), U('s3'), U('e1'), U('e2'), U('e3'), U('nowhere')]);
  const targets = await db.targets(id);
  assert.deepEqual(targets.map((t) => `${t.kind} ${t.campaign_name}`).sort(), ['ad_pause Every', 'ad_pause Every', 'ad_pause Every', 'ad_pause Some', 'ad_pause Some', 'campaign_pause Every', 'campaign_pause One ad']);
  assert.ok(targets.every((t) => t.issues.length === 0));
  assert.equal(sent().length, 0);
  assert.deepEqual(await approve(id), []);
  await pass();
  const adStatus = (adId: string) => ads.ads.find((a) => a.id === adId)!.status;
  const status = (c: { id: string }) => ads.campaignOf(c.id).fields.status;
  assert.deepEqual([status(one), adStatus(one.ads[0])], [3, 2], 'only ad: the campaign is paused, the ad is left as it is');
  assert.deepEqual([status(some), ...some.ads.map(adStatus)], [2, 3, 2, 3], 'some ads: those ads are paused, the campaign stays on');
  assert.deepEqual([status(every), ...every.ads.map(adStatus)], [3, 3, 3, 3], 'every ad: the ads and the campaign are paused');
  assert.deepEqual([status(untouched), adStatus(untouched.ads[0])], [2, 2]);
  assert.equal(sent().length, 7);
  assert.ok(sent().every((op) => op.operation === 'update' && Object.keys(op.resource as object).sort().join() === 'resource_name,status'), 'only the status is sent');
  assert.equal((await db.job(id))!.status, 'done');
  assert.equal((await app.pool.query('SELECT COUNT(*)::int AS n FROM tool_paused WHERE enabled_at IS NULL')).rows[0].n, 7);
  assert.match((await db.rows(id)).at(-1)!.outcome, /not found/);
});

test('pause: what is already paused is left alone and not remembered as paused by this tool; a URL in two campaigns is flagged', async () => {
  const { app, ads, db, pass, sent, list, approve, target } = await setup();
  ads.addAccountCampaign({ name: 'Paused campaign', limit: 2, paused: true, groups: [{ name: 'g', ads: [U('pc')] }] });
  ads.addAccountCampaign({ name: 'Paused ad', limit: 2, groups: [{ name: 'g', ads: [{ url: U('pa'), paused: true }, U('x')] }] });
  const a = ads.addAccountCampaign({ name: 'Twice A', limit: 2, groups: [{ name: 'g', ads: [U('twice')] }] });
  const b = ads.addAccountCampaign({ name: 'Twice B', limit: 2, groups: [{ name: 'g', ads: [U('twice'), U('y')] }] });
  const late = ads.addAccountCampaign({ name: 'Late', limit: 2, groups: [{ name: 'g', ads: [U('late')] }] });
  const id = await list('pause', [U('pc'), U('pa'), U('twice'), U('late')]);
  const outcomes = (await db.rows(id)).map((r) => r.outcome);
  assert.match(outcomes[0], /campaign "Paused campaign" is already paused/);
  assert.match(outcomes[1], /its ad in "Paused ad" is already paused/);
  assert.deepEqual([(await target(id, 'Twice A')).issues, (await target(id, 'Twice B')).issues], [['multi'], ['multi']]);
  assert.equal((await approve(id, {})).length, 1, 'refused until you decide');
  ads.campaignOf(late.id).fields.status = 3; // paused by hand after the preview
  assert.deepEqual(await approve(id, { 'Twice A': 'apply', 'Twice B': 'skip' }), []);
  await pass();
  assert.deepEqual([ads.campaignOf(a.id).fields.status, ads.ads.find((x) => x.id === b.ads[0])!.status], [3, 2]);
  assert.equal(sent().length, 1);
  assert.deepEqual([(await target(id, 'Late')).state, (await target(id, 'Late')).reason], ['done', 'already paused in Google Ads: nothing was changed']);
  assert.deepEqual((await app.pool.query('SELECT campaign_id FROM tool_paused')).rows.map((r) => r.campaign_id), [a.id], 'only what this tool paused is remembered');
});

test('turn on: the URL\'s paused ad and its paused campaign are enabled, whoever paused them; one URL of a fully paused campaign leaves the other ads paused', async () => {
  const { app, ads, db, pass, sent, list, approve } = await setup();
  const one = ads.addAccountCampaign({ name: 'One ad', limit: 2, groups: [{ name: 'g', ads: [U('one')] }] });
  const every = ads.addAccountCampaign({ name: 'Every', limit: 2, groups: [{ name: 'g', ads: [U('e1'), U('e2'), U('e3')] }] });
  const byHand = ads.addAccountCampaign({ name: 'By hand', limit: 2, paused: true, groups: [{ name: 'g', ads: [U('h')] }] });
  const handAd = ads.addAccountCampaign({ name: 'Hand ad', limit: 2, groups: [{ name: 'g', ads: [{ url: U('ha'), paused: true }, U('z')] }] });
  const on = ads.addAccountCampaign({ name: 'On', limit: 2, groups: [{ name: 'g', ads: [U('on')] }] });
  const pauseId = await list('pause', [U('one'), U('e1'), U('e2'), U('e3')]);
  await approve(pauseId);
  await pass();
  const adStatus = (adId: string) => ads.ads.find((a) => a.id === adId)!.status;
  const status = (c: { id: string }) => ads.campaignOf(c.id).fields.status;
  assert.deepEqual([status(one), status(every), ...every.ads.map(adStatus)], [3, 3, 3, 3, 3]);
  const before = sent().length;
  const id = await list('enable', [U('one'), U('e2'), U('h'), U('ha'), U('on'), U('nowhere')]);
  const targets = await db.targets(id);
  assert.deepEqual(targets.map((t) => `${t.kind} ${t.campaign_name}`).sort(), ['ad_enable Every', 'ad_enable Hand ad', 'campaign_enable By hand', 'campaign_enable Every', 'campaign_enable One ad']);
  assert.ok(targets.every((t) => t.issues.length === 0), 'no other enabled URL is brought back by any of these');
  const outcomes = (await db.rows(id)).map((r) => r.outcome);
  assert.match(outcomes[4], /already on in "On": nothing to do/);
  assert.match(outcomes[5], /not found/);
  assert.equal(sent().length, before, 'nothing before Apply');
  assert.deepEqual(await approve(id), []);
  await pass();
  assert.deepEqual([status(one), adStatus(one.ads[0])], [2, 2]);
  assert.deepEqual([status(every), ...every.ads.map(adStatus)], [2, 3, 2, 3], 'the campaign and the asked ad are on; the other two ads stay paused');
  assert.deepEqual([status(byHand), adStatus(handAd.ads[0]), status(on)], [2, 2, 2], 'what was paused by hand is turned on too');
  assert.equal(sent().length - before, 5);
  assert.equal((await app.pool.query('SELECT COUNT(*)::int AS n FROM tool_paused WHERE enabled_at IS NULL')).rows[0].n, 2, 'the two ads still paused stay on record');
  // Later the next URL: only its ad (the campaign is already on).
  const next = await list('enable', [U('e1'), U('one')]);
  assert.deepEqual((await db.targets(next)).map((t) => `${t.kind} ${t.campaign_name}`), ['ad_enable Every']);
  assert.match((await db.rows(next))[1].outcome, /already on in "One ad"/);
  await approve(next);
  await pass();
  assert.deepEqual(every.ads.map(adStatus), [2, 2, 3]);
});

test('turn on: a paused campaign with other enabled ads is flagged, because turning it on brings those URLs back; a paused ad group is reported, not touched', async () => {
  const { ads, db, pass, sent, list, approve, target } = await setup();
  const big = ads.addAccountCampaign({ name: 'Big', limit: 2, paused: true, groups: [{ name: 'g', ads: [{ url: U('want'), paused: true }, U('other-1'), U('other-2'), { url: U('other-3'), paused: true }] }] });
  const grouped = ads.addAccountCampaign({ name: 'Grouped', limit: 2, groups: [{ name: 'paused group', ads: [{ url: U('pg'), paused: true }] }] });
  ads.adGroups.find((g) => g.campaignId === grouped.id)!.status = 3;
  const id = await list('enable', [U('want'), U('pg')]);
  const campaign = await target(id, 'Big', 'campaign_enable');
  assert.deepEqual([campaign.issues, campaign.other_urls], [['shared'], 2], 'the two other enabled ads would come back; the paused one would not');
  assert.deepEqual((await target(id, 'Big', 'ad_enable')).issues, []);
  assert.match((await db.rows(id))[1].outcome, /ad group "paused group" of "Grouped" is paused: this tool does not turn on ad groups/);
  assert.equal((await approve(id, {})).length, 1, 'refused until you decide');
  assert.deepEqual(await approve(id, { Big: 'skip' }), []);
  await pass();
  const adStatus = (adId: string) => ads.ads.find((a) => a.id === adId)!.status;
  assert.deepEqual([ads.campaignOf(big.id).fields.status, adStatus(big.ads[0])], [3, 2], 'skipped: the campaign stays paused; the ad itself is turned on');
  assert.equal(adStatus(grouped.ads[0]), 2);
  assert.equal(ads.adGroups.find((g) => g.campaignId === grouped.id)!.status, 3, 'the ad group is not touched');
  assert.equal(sent().length, 2);
});

test('the account can be read again at any time: new ads are found, and a preview can be redone', async () => {
  const { app, ads, db, pass, bids, target } = await setup();
  ads.addAccountCampaign({ name: 'Old', limit: 3, groups: [{ name: 'g', ads: [U('old')] }] });
  const id = await bids([[U('old'), 3, 4], [U('new'), 3, 4]]);
  assert.match((await db.rows(id))[1].outcome, /not found/);
  ads.addAccountCampaign({ name: 'New', limit: 3, groups: [{ name: 'g', ads: [U('new')] }] });
  // A job that waits for you: its account is read again and its preview redone.
  await db.setJob(id, 'new');
  const queries = ads.queries.length;
  await pass();
  assert.equal(ads.queries.length - queries, 2);
  assert.equal((await db.job(id))!.status, 'review');
  assert.deepEqual((await db.targets(id)).map((t) => t.campaign_name), ['Old', 'New']);
  assert.equal((await target(id, 'New')).live_micros, M(3));
  // Read on its own, without a job, also for an account no job has used yet.
  await db.requestSync('938-000-0000');
  await pass();
  assert.deepEqual((await db.accounts()).map((a) => [a.account, a.ads, a.requested]), [['1970000000', 2, false], ['9380000000', 2, false]]);
  assert.equal((await app.pool.query('SELECT COUNT(*)::int AS n FROM url_map')).rows[0].n, 4);
});

// ---------- with the rest of the app ----------
test('campaigns this app created are found by URL like any other, and a waiting job does not keep the worker from going idle', async () => {
  const { app, ads, db, deps, bids, approve, target } = await setup();
  const batches = new FakeBatches();
  const all = { app, batches, adsFor: () => ads };
  const domainId = await app.createDomain('example.com', DEFAULT_SETTINGS);
  const csv = ['URL,Title,Keyword', ...Array.from({ length: 6 }, (_, i) => `https://example.com/chicken-${i}/,Chicken dish ${i},chicken recipe ${i}`)].join('\n');
  const settings = { ...DEFAULT_SETTINGS, account: ACCOUNT, labels: ['T'], review: false, maxCpc: 3 };
  await app.createRun(domainId, 'Run', settings, readInput(csv).articles, []);
  for (let i = 0; i < 8; i++) await tickAll(all);
  assert.equal(ads.ads.length, 6);
  const id = await bids([['https://example.com/chicken-2', 3, 3.6]], { increase: 'steps' });
  const t = (await db.targets(id))[0];
  assert.deepEqual([t.kind, t.live_micros, t.issues, t.other_urls], ['campaign_bid', M(3), ['shared'], 5]);
  assert.equal((await passAndCheckIdle(all)).idle, true, 'a job waiting for you does not keep the worker up');
  await approve(id, 'apply');
  assert.equal((await passAndCheckIdle(all)).idle, false, 'Apply is work');
  assert.equal(ads.live().find((c) => c.id === t.campaign_id)!.fields.target_spend.cpc_bid_ceiling_micros, M(3.6));
  assert.equal((await target(id, t.campaign_name)).state, 'done');
  let idle = false;
  for (let i = 0; i < 4 && !idle; i++) idle = (await passAndCheckIdle(all)).idle;
  assert.equal(idle, true);
  void deps;
});
