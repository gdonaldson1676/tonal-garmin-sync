/**
 * Recovers correct Garmin activity ids for sync records written before
 * garmin_upload.py was fixed to read `successes[0].internalId` instead of
 * the import-batch `uploadId`. Those earlier records point at ids that
 * 404 on every Garmin API that expects a real activity (e.g. gear attach).
 *
 * Matches each affected Tonal workout to a real Garmin activity by start
 * time (pulled fresh from Tonal for each record, compared against Garmin's
 * own recent-activity list) rather than guessing — no delete, no resync.
 *
 * IMPORTANT: stop the running sync service before running this, then start
 * it again after. The live service keeps its own in-memory copy of the sync
 * records, and Store.refresh()'s disk/memory merge favors memory on conflict
 * — so if the service is still running, its next write (or its own
 * recordSync call) writes the old, wrong id straight back over the fix this
 * script just made.
 *
 *   npm run fix-garmin-ids -- --dry     # show proposed matches, change nothing
 *   npm run fix-garmin-ids --            # apply: rewrite sync-state.json in place
 */
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Garmin } from '../src/garmin.js';
import { Tonal } from '../src/tonal.js';

const MATCH_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

async function main() {
  const dryRun = process.argv.includes('--dry');
  const config = loadConfig();

  const store = new Store(config.dataDir);
  await store.init();

  const records = Object.values(store.allRecords()).filter((r) => r.garminStatus === 'uploaded');
  if (records.length === 0) {
    console.log('No uploaded records to check.');
    return;
  }

  const tonal = await Tonal.connect(config.tonalEmail, config.tonalPassword);
  const garmin = new Garmin(config.garminEmail, config.dataDir);
  await garmin.connect();

  console.log(`Fetching Tonal start times for ${records.length} synced workouts...`);
  const withTimes: Array<{ activityId: string; name: string; garminUploadId: string | number | undefined; beginTime: number }> = [];
  for (const r of records) {
    try {
      const detail = await tonal.getWorkoutDetail(r.activityId);
      const beginIso = (detail as { beginTime?: string }).beginTime;
      if (!beginIso) {
        console.warn(`  ${r.name} (${r.activityId}): no beginTime from Tonal, skipping`);
        continue;
      }
      withTimes.push({
        activityId: r.activityId,
        name: r.name,
        garminUploadId: r.garminUploadId,
        beginTime: Date.parse(beginIso),
      });
    } catch (err) {
      console.warn(`  ${r.name} (${r.activityId}): Tonal lookup failed: ${(err as Error).message}`);
    }
  }

  console.log('Fetching recent Garmin activities...');
  const recent = await garmin.listRecent(100);
  const recentWithTimes = recent
    .map((a) => ({ ...a, t: a.startTimeGMT ? Date.parse(a.startTimeGMT + 'Z') : NaN }))
    .filter((a) => !Number.isNaN(a.t));

  console.log(`\nMatching ${withTimes.length} Tonal workouts against ${recentWithTimes.length} recent Garmin activities (±30 min):\n`);

  const used = new Set<string>();
  const toFix: Array<{ activityId: string; name: string; oldId: string | number | undefined; newId: string }> = [];
  const unmatched: string[] = [];

  for (const w of withTimes) {
    let best: { activityId: string; diff: number } | undefined;
    for (const a of recentWithTimes) {
      if (used.has(a.activityId)) continue;
      const diff = Math.abs(a.t - w.beginTime);
      if (diff <= MATCH_WINDOW_MS && (!best || diff < best.diff)) {
        best = { activityId: a.activityId, diff };
      }
    }
    if (!best) {
      unmatched.push(`${w.name} (${w.activityId}) — no Garmin activity within 30 min of ${new Date(w.beginTime).toISOString()}`);
      continue;
    }
    used.add(best.activityId);
    const changed = String(w.garminUploadId) !== best.activityId;
    console.log(
      `  ${changed ? 'FIX ' : 'OK  '}${w.name}: stored ${w.garminUploadId} -> real ${best.activityId} (off by ${Math.round(best.diff / 1000)}s)`,
    );
    if (changed) {
      toFix.push({ activityId: w.activityId, name: w.name, oldId: w.garminUploadId, newId: best.activityId });
    }
  }

  if (unmatched.length) {
    console.log('\nUnmatched (left untouched):');
    for (const m of unmatched) console.log(`  ${m}`);
  }

  if (toFix.length === 0) {
    console.log('\nNothing to fix.');
    return;
  }

  if (dryRun) {
    console.log(`\nDRY RUN — ${toFix.length} record(s) would be corrected. Re-run without --dry to apply.`);
    return;
  }

  for (const fix of toFix) {
    const record = store.getRecord(fix.activityId)!;
    await store.recordSync({ ...record, garminUploadId: fix.newId });
  }
  console.log(`\nCorrected ${toFix.length} record(s) in sync-state.json.`);
  console.log('Re-run `npm run add-gear -- <name>` now if you were trying to tag gear.');
}

main().catch((err) => {
  console.error('fix-garmin-ids failed:', (err as Error).message);
  process.exit(1);
});
