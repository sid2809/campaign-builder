// One pass of the worker for one run (from the rsa repo's worker tick; the Sheet's boxes are now run state
// set by the dashboard's buttons).
//
// Run state keys set by the dashboard: themes (confirmed list), approved, upload_rest, enable_pilot,
// enable_rest, sync_requested, preflight ('' to try again), stopped ('1' while the user has stopped the run),
// delete_requested ('record' = forget the run; 'remove' = also remove its campaigns from Google Ads).
import type { AppDb, RunDb } from './db.ts';
import { collectCopyBatches, submitCopyBatch, type BatchClient } from './copy.ts';
import { runGrouping } from './grouping.ts';
import { AdsError, isQuotaError, type AdsPort } from './ads.ts';
import { preflight, resolveTargets, campaignsInAccount, uploadCampaign, topUpCampaign,
  addReserveKeywords, enableWave, applyCampaignRequests, removeRunCampaigns, speedGate, sync, QuotaReached, googleQuotaExhausted } from './upload.ts';
import { IDLE_STAY_MINUTES, SYNC_WHILE_UPLOADING_MINUTES, UPLOAD_SLICE_SECONDS, SYNC_EVERY_HOURS, UPLOAD_MAX_ATTEMPTS, type Wave } from './config.ts';
import type { RunSettings } from './settings.ts';
import { ensureLists } from './lists.ts';
import { log } from './log.ts';
import { tickBids } from './bids.ts';

export interface Deps {
  app: AppDb;
  batches: BatchClient;
  adsFor(customerId: string): AdsPort;
  listsAccount?: string; // asked first for Google's country and language lists (the MCC)
  uploadSliceMs?: number; // how long one pass uploads a run's campaigns before it looks at everything else
}

export const DAILY_SYNC_DAYS = 7; // the daily sync runs this long after a run's last upload; "Refresh now" always works


// One pass over one run. Returns true when it stopped uploading only because its time for this pass was up
// and campaigns are still waiting: the next pass should follow at once.
export async function tickRun(deps: Deps, runId: number): Promise<boolean> {
  const out = { more: false };
  await passRun(deps, runId, out);
  return out.more;
}

async function passRun(deps: Deps, runId: number, out: { more: boolean }): Promise<void> {
  const db = deps.app.forRun(runId);
  const run = await db.run();
  const settings = run.settings;

  // 0. "Delete run" comes before everything else: nothing more is written or uploaded for the run.
  const deleteRequest = await db.get('delete_requested');
  if (deleteRequest === 'record' || deleteRequest === 'remove') return deleteRun(deps, db, settings, deleteRequest);

  // A stopped run writes no ad copy and uploads nothing. Pause, enable and the sync still work for what
  // is already in Google Ads.
  const stopped = (await db.get('stopped')) === '1';
  if (!stopped) {
    // 1. Ad copy for every article, from the start (it doesn't depend on the grouping).
    await collectCopyBatches(db, deps.batches, settings);
    await submitCopyBatch(db, deps.batches, settings);

    // 2. Grouping. With review on, it waits for the theme list to be confirmed.
    if (!(await runGrouping(db, deps.batches, settings))) return;

    // 3. With review on, nothing goes to Google before Approve; the copy is shown once every answer is in.
    if (settings.review && (await db.get('approved')) !== '1') {
      const pending = await db.copyPending();
      if (pending > 0) await db.setStatus(`Writing ad copy: ${pending} articles to go`);
      else await db.setStatus('Waiting for you: review and approve', 'approve');
      return;
    }
  }

  // 4. Google Ads.
  const quotaUntil = await deps.app.getSetting('google_quota_until');
  if (quotaUntil && Date.parse(quotaUntil) > Date.now()) {
    await db.setStatus(stopped ? STOPPED_STATUS : `Waiting: Google's daily API limit is used up. Resuming at ${quotaUntil}`);
    return;
  }
  const ads = deps.adsFor(settings.account);
  try {
    // Your clicks first (pause or enable one campaign, Enable pilot, Enable rest), so uploads that take long
    // or have to wait never hold them up.
    await applyCampaignRequests(db, ads, settings);
    for (const wave of ['pilot', 'rest'] as const) {
      if ((await db.get(`enable_${wave}`)) === 'requested') {
        await enableWave(db, ads, settings, wave);
        await db.set(`enable_${wave}`, 'done');
      }
    }
    if (!stopped) out.more = await uploads(db, ads, settings, deps.uploadSliceMs ?? UPLOAD_SLICE_SECONDS * 1000);
    // In the middle of an upload the statuses are read back only now and then; at its end, always.
    const lastSync = await db.get('last_sync');
    if (!out.more || !lastSync || Date.now() - Date.parse(lastSync) > SYNC_WHILE_UPLOADING_MINUTES * 60_000) await syncIfDue(db, ads);
    if (!stopped && !out.more) out.more = await reserve(db, ads, settings, deps.uploadSliceMs ?? UPLOAD_SLICE_SECONDS * 1000);
  } catch (error) {
    // Google refused a query or an enable for quota (uploads handle this themselves).
    if (error instanceof AdsError && isQuotaError(error)) error = await googleQuotaExhausted(deps.app, error, runId);
    if (error instanceof QuotaReached) {
      await db.setStatus(`Waiting: ${error.message}`);
      log(`run ${runId}: ${error.message}`);
      return;
    }
    throw error;
  }
  if (stopped) return db.setStatus(STOPPED_STATUS);
  await describe(db, settings);
}

// Reserve keywords ("main keyword first" runs): a campaign goes up with one keyword per article, the others
// are added afterwards. Campaigns come first: on its own this step does nothing while any run still has a
// campaign to create, and then takes the runs oldest first. "Add reserve keywords now" on a run skips the wait.
// Returns true when it stopped only because its time for this pass was up, with more to add.
async function reserve(db: RunDb, ads: AdsPort, settings: RunSettings, sliceMs: number): Promise<boolean> {
  const todo = await db.campaignsWithReserve();
  if (todo.length === 0) return false;
  if ((await db.get('reserve_now')) !== '1') {
    if ((await db.app.runsWithCampaignsLeft()).length > 0) return false;
    if ((await db.app.reserveTurn()) !== db.runId) return false;
  }
  const started = Date.now();
  let done = 0;
  for (const campaign of todo) {
    if (done > 0 && Date.now() - started >= sliceMs) return true;
    if (!(await addReserveKeywords(db, ads, settings, campaign.name))) return false; // a temporary error: next pass
    done++;
  }
  return false;
}

export const STOPPED_STATUS = 'Stopped by you: nothing more is written or uploaded until you resume';

// Deletes the run. With 'remove', its campaigns are first removed from Google Ads; if that cannot be done,
// nothing is deleted and the reason is shown on the run.
async function deleteRun(deps: Deps, db: RunDb, settings: RunSettings, request: 'record' | 'remove'): Promise<void> {
  if (request === 'remove' && (await db.campaigns()).some((c) => c.campaign_id)) {
    try {
      await removeRunCampaigns(db, deps.adsFor(settings.account));
    } catch (error) {
      if (error instanceof AdsError && isQuotaError(error)) error = await googleQuotaExhausted(deps.app, error, db.runId);
      if (error instanceof QuotaReached) {
        await db.setStatus(`Waiting: ${error.message}`); // the delete carries on after the wait
        return;
      }
      const message = (error as Error).message ?? String(error);
      await db.set('delete_requested', '');
      await db.set('stopped', '1');
      await db.setStatus(`Stopped: the campaigns could not be removed from Google Ads, so nothing was deleted. ${message}`.slice(0, 600));
      log(`run ${db.runId}: delete failed: ${message}`);
      return;
    }
  }
  await deps.app.deleteRun(db.runId);
  log(`run ${db.runId}: deleted (${request === 'remove' ? 'campaigns removed from Google Ads' : 'campaigns in Google Ads left as they are'})`);
}

// Which waves may be uploaded now: the pilot first; the rest after "Upload rest" (or at once when there is no pilot).
async function wavesOn(db: RunDb, settings: RunSettings): Promise<Wave[]> {
  if (settings.pilot === 0) return ['rest'];
  return (await db.get('upload_rest')) === '1' ? ['pilot', 'rest'] : ['pilot'];
}

// Returns true when it stopped only because its time for this pass was up, with campaigns still waiting.
async function uploads(db: RunDb, ads: AdsPort, settings: RunSettings, sliceMs: number): Promise<boolean> {
  const started = Date.now();
  let tried = 0; // campaigns sent in this pass
  let done = 0; // of those, created (or their late ads added)
  let cut = false;
  const timeUp = () => tried > 0 && Date.now() - started >= sliceMs;
  const waves = await wavesOn(db, settings);
  const ready: Record<string, Awaited<ReturnType<RunDb['campaignsToUpload']>>> = {};
  for (const wave of waves) ready[wave] = await db.campaignsToUpload(wave, UPLOAD_MAX_ATTEMPTS);

  // Preflight once, before the run's first upload. A failure stops the run's uploads until "Try again".
  if ((await db.get('preflight')) !== 'passed') {
    if ((await db.get('preflight')) === 'failed') return false;
    if (!waves.some((w) => ready[w].length > 0)) return false; // preflight checks a real campaign, so wait for its copy
    try {
      const notes = await preflight(db, ads, settings);
      await db.set('preflight', 'passed');
      await db.set('preflight_notes', notes.join(' · '));
      log(`run ${db.runId}: preflight passed: ${notes.join(' · ')}`);
    } catch (error) {
      if (error instanceof QuotaReached) throw error;
      if (error instanceof AdsError && isQuotaError(error)) throw error;
      await db.set('preflight', 'failed');
      await db.set('preflight_notes', (error as Error).message);
      log(`run ${db.runId}: preflight failed: ${(error as Error).message}`);
      return false;
    }
  }

  const targets = await resolveTargets(db, ads, settings);
  // Speed: the run's own speed and its account's limit. When the next campaign is not due yet, the upload
  // waits; when it is, the time is cleared.
  let held: Awaited<ReturnType<typeof speedGate>> | undefined;
  for (const wave of waves) {
    if (held || cut) break;
    // The rest waits until every pilot campaign is done (uploaded or failed).
    if (wave === 'rest' && (await db.campaigns('pilot')).some((c) => c.status === 'pending')) continue;
    const todo = ready[wave];
    if (todo.length === 0) continue;
    // Protects against creating a campaign twice after a crash: a campaign of this run already in the account is taken over.
    const existing = await campaignsInAccount(db, ads, todo.map((c) => c.name));
    for (const campaign of todo) {
      if (timeUp()) {
        cut = true;
        break;
      }
      // A campaign already in the account (created just before a crash) is only recorded, so it is not held back.
      if (!existing.has(campaign.name)) {
        const gate = await speedGate(db, settings);
        if (!gate.ok) {
          held = gate;
          break;
        }
      }
      tried++;
      await uploadCampaign(db, ads, settings, targets, campaign.name, existing);
      if ((await db.campaigns(wave)).some((c) => c.name === campaign.name && c.status === 'uploaded')) done++;
      await db.set('sync_requested', '1');
      await db.set('last_upload', new Date().toISOString());
    }
  }
  await db.set('held', held ? JSON.stringify({ until: new Date(Date.now() + held.waitSeconds * 1000).toISOString(), by: held.by }) : '');
  // Ads whose copy came after their campaign was uploaded go into the existing campaign.
  for (const wave of waves) {
    if (cut) break;
    for (const campaign of await db.campaignsToTopUp(wave)) {
      if (timeUp()) {
        cut = true;
        break;
      }
      tried++;
      await topUpCampaign(db, ads, settings, campaign.name);
      done++;
      await db.set('sync_requested', '1');
      await db.set('last_upload', new Date().toISOString());
    }
  }
  // "More at once" only when this pass got something done: a campaign that keeps failing is not sent in a loop.
  return cut && done > 0;
}

async function syncIfDue(db: RunDb, ads: AdsPort): Promise<void> {
  if (!(await db.campaigns()).some((c) => c.status === 'uploaded')) return;
  const requested = (await db.get('sync_requested')) === '1';
  const lastSync = await db.get('last_sync');
  const lastUpload = await db.get('last_upload');
  const withinDailyWindow = !lastUpload || Date.now() - Date.parse(lastUpload) < DAILY_SYNC_DAYS * 24 * 3600 * 1000;
  const dailyOn = (await db.get('daily_sync')) !== 'off';
  const dailyDue = dailyOn && withinDailyWindow && (!lastSync || Date.now() - Date.parse(lastSync) > SYNC_EVERY_HOURS * 3600 * 1000);
  if (!requested && !dailyDue) return;
  await sync(db, ads);
  await db.set('sync_requested', '0');
}

// The run's status line, and whether the worker still has anything to do for it.
async function describe(db: RunDb, settings: RunSettings): Promise<void> {
  const state = await db.state();
  const campaigns = await db.campaigns();
  const pendingOf = (wave: Wave) => campaigns.filter((c) => c.wave === wave && c.status === 'pending').length;
  const uploaded = campaigns.filter((c) => c.status === 'uploaded');
  const notEnabled = uploaded.filter((c) => !c.enabled_at).length;
  const failed = campaigns.filter((c) => c.status === 'failed').length;
  const failedNote = failed > 0 ? `, ${failed} not created (see the report)` : '';
  const copyPending = await db.copyPending();

  if (state.preflight === 'failed') return db.setStatus(`Stopped: preflight failed: ${state.preflight_notes ?? ''}`.slice(0, 600));
  const hasPilot = settings.pilot > 0;
  // While the speed limit holds the next campaign back, the status says until when and which limit.
  let paced = '';
  try {
    const held = state.held ? (JSON.parse(state.held) as { until: string; by: string }) : undefined;
    if (held && Date.parse(held.until) > Date.now()) paced = `. Next campaign at ${held.until.slice(11, 16)} UTC (${held.by === 'account' ? "the account's speed limit" : "the run's speed"})`;
  } catch {
    paced = '';
  }
  if (hasPilot && pendingOf('pilot') > 0) return db.setStatus(`Uploading pilot: ${pendingOf('pilot')} campaigns to go${copyPending > 0 ? ' (waiting for ad copy)' : ''}${paced}`);
  if (hasPilot && state.upload_rest !== '1' && pendingOf('rest') > 0) {
    return db.setStatus(`Pilot uploaded (paused): ${uploaded.length} campaigns${failedNote}. Next: Enable pilot, Upload rest`);
  }
  if (pendingOf('rest') > 0) return db.setStatus(`Uploading: ${pendingOf('rest')} campaigns to go${copyPending > 0 ? ' (waiting for ad copy)' : ''}${paced}`);

  const toppingUp = (await db.campaignsToTopUp('pilot')).length + (await db.campaignsToTopUp('rest')).length;
  if (toppingUp > 0) return db.setStatus(`Adding late ads to ${toppingUp} campaigns`);
  const lastUpload = state.last_upload ? Date.parse(state.last_upload) : Date.now();
  const syncWindowOver = Date.now() - lastUpload >= DAILY_SYNC_DAYS * 24 * 3600 * 1000;
  // Nothing left for the worker once everything is uploaded and enabled and the daily sync window is over.
  // Reserve keywords still to add keep the run open, and the status says what they wait for.
  const reserveLeft = (await db.campaignsWithReserve()).length;
  let reserveNote = '';
  if (reserveLeft > 0) {
    const others = await db.app.runsWithCampaignsLeft();
    const of = `Reserve keywords: ${reserveLeft} ${reserveLeft === 1 ? 'campaign' : 'campaigns'} to go`;
    if (state.reserve_now === '1') reserveNote = `. ${of}, being added now`;
    else if (others.length > 0) {
      const first = others[0];
      const what = first.left === null ? 'not laid out yet' : `${first.left} ${first.left === 1 ? 'campaign' : 'campaigns'} to upload`;
      reserveNote = `. ${of}, waiting until every run's campaigns are uploaded (run "${first.name}": ${what}${others.length > 1 ? `, and ${others.length - 1} more ${others.length === 2 ? 'run' : 'runs'}` : ''})`;
    } else if ((await db.app.reserveTurn()) !== db.runId) reserveNote = `. ${of}, after the older runs' reserve keywords`;
    else reserveNote = `. ${of}, being added`;
  }
  await db.setFinished(notEnabled === 0 && syncWindowOver && copyPending === 0 && reserveLeft === 0);
  if (uploaded.length === 0) return db.setStatus(`Nothing was uploaded${failedNote}`);
  if (notEnabled > 0) return db.setStatus(`Uploaded (paused): ${uploaded.length} campaigns${failedNote}. ${notEnabled} not enabled yet${reserveNote}`.slice(0, 600));
  return db.setStatus(`Uploaded and enabled: ${uploaded.length} campaigns${failedNote}${reserveNote}`.slice(0, 600));
}

// One pass over every run that still needs the worker. One run's error never stops the others.
// Returns true when a run has campaigns it can upload right now: the next pass should follow at once.
export async function tickAll(deps: Deps): Promise<boolean> {
  let more = false;
  try {
    const accounts = [deps.listsAccount ?? '', ...(await deps.app.domains()).map((d) => d.defaults.account), ...(await deps.app.runs()).map((r) => r.settings.account)];
    await ensureLists(deps.app, deps.adsFor, accounts);
  } catch (error) {
    log(`lists: error: ${(error as Error).message}`);
  }
  // Bid changes, pauses and enables asked for on the Bids page: before the uploads, like every click.
  await tickBids(deps);
  const active = await deps.app.activeRuns();
  const requested = await deps.app.pool.query("SELECT run_id FROM run_state WHERE key = 'sync_requested' AND value = '1'");
  // The run whose last upload is oldest goes first, so runs that share an account's speed limit take turns.
  const lastUploads = await deps.app.pool.query('SELECT run_id, MAX(uploaded_at) AS last FROM campaigns WHERE uploaded_at IS NOT NULL GROUP BY run_id');
  const lastOf = new Map<number, number>(lastUploads.rows.map((r) => [r.run_id as number, new Date(r.last).getTime()]));
  const ids = [...new Set([...active.map((r) => r.id), ...requested.rows.map((r) => r.run_id as number)])].sort((a, b) => (lastOf.get(a) ?? 0) - (lastOf.get(b) ?? 0) || a - b);
  for (const id of ids) {
    try {
      if (await tickRun(deps, id)) more = true;
    } catch (error) {
      const message = (error as Error).message ?? String(error);
      // A stopped run stays "Stopped": its error is logged, and tried again on the next pass like any other.
      if ((await deps.app.forRun(id).get('stopped')) !== '1') await deps.app.forRun(id).setStatus(`Error (will retry next minute): ${message.slice(0, 300)}`);
      log(`run ${id}: error: ${(error as Error).stack ?? message}`);
    }
  }
  return more;
}

// One pass, then: may the worker exit until its next scheduled start? Only when all of this is true:
//   - the pass changed nothing and the dashboard asked for nothing while it ran;
//   - no model batch is out (their answers are collected as soon as they are ready);
//   - no campaign held back by a speed limit is due within IDLE_STAY_MINUTES.
// Every start of the worker makes at least one full pass before this is asked, so a wrong "idle" can only
// delay work until the next scheduled start; it can never stop it.
export async function passAndCheckIdle(deps: Deps): Promise<{ idle: boolean; reason: string; more: boolean }> {
  let before: string;
  try {
    before = await deps.app.workFingerprint();
  } catch (error) {
    const more = await tickAll(deps);
    return { idle: false, more, reason: `the state could not be read (${(error as Error).message})` };
  }
  const more = await tickAll(deps);
  if (more) return { idle: false, more, reason: 'campaigns are being uploaded' };
  try {
    if ((await deps.app.workFingerprint()) !== before) return { idle: false, more: false, reason: 'the pass made progress or something was asked for' };
    const open = await deps.app.openBatches();
    if (open > 0) return { idle: false, more: false, reason: `${open} model ${open === 1 ? 'batch is' : 'batches are'} out` };
    const now = Date.now();
    const soon = (await deps.app.heldUntil()).filter((until) => until > now - 60_000 && until <= now + IDLE_STAY_MINUTES * 60_000);
    if (soon.length > 0) return { idle: false, more: false, reason: `a campaign is due at ${new Date(Math.min(...soon)).toISOString().slice(11, 16)} UTC` };
    return { idle: true, more: false, reason: 'nothing changed, no model batch is out, no campaign is due soon' };
  } catch (error) {
    return { idle: false, more: false, reason: `the state could not be read (${(error as Error).message})` };
  }
}
