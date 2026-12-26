/**
 * One-off: give every already-synced activity its Tonal title, the matching
 * Garmin activity type (Meditation, Yoga, …) and, if GARMIN_EVENT_TYPE is
 * set, that event type — without re-uploading anything. Safe to re-run, but it
 * replaces any title you typed in Garmin yourself; --dry shows the current ones.
 *
 *   npm run apply-details            # apply
 *   npm run apply-details -- --dry   # show what would change
 *
 * Run `npm run fix-garmin-ids` first if your records predate the activity-id
 * fix — this script trusts the stored Garmin id.
 *
 * New syncs do this automatically (src/sync.ts) right after upload.
 */
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Garmin } from '../src/garmin.js';
import { Tonal, activityIdOf } from '../src/tonal.js';
import { detailsFor } from '../src/garmin-types.js';
import type { TonalActivitySummaryLoose } from '../src/types.js';

async function main() {
  const dryRun = process.argv.includes('--dry');
  const config = loadConfig();
  const store = new Store(config.dataDir);
  await store.init();

  const records = Object.values(store.allRecords()).filter((r) => r.garminUploadId !== undefined);
  if (records.length === 0) {
    console.log('No synced activities with a Garmin id found — nothing to do.');
    return;
  }

  // Program and training type aren't in the store; read them from Tonal's
  // full activity list (the default page is only the latest 50).
  const tonal = await Tonal.connect(config.tonalEmail, config.tonalPassword);
  const byId = new Map<string, TonalActivitySummaryLoose>();
  for (const s of await tonal.getAllActivitySummaries()) byId.set(activityIdOf(s), s);

  const plan = records.map((r) => {
    const summary = byId.get(r.activityId);
    return { record: r, summary, details: detailsFor(r.name, summary, config) };
  });

  const garmin = new Garmin(config.garminEmail, config.dataDir);
  await garmin.connect();
  const titles = new Map((await garmin.listRecent(1000)).map((a) => [a.activityId, a.name]));

  console.log(`${plan.length} synced activities:`);
  for (const p of plan) {
    const type = p.details.activityType?.typeKey ?? '(unchanged)';
    const seen = p.summary ? (p.summary.primaryTrainingTypeName ?? 'no label') : 'not in Tonal list';
    console.log(
      `  ${p.record.garminUploadId}  "${titles.get(String(p.record.garminUploadId)) ?? '(not found)'}" -> "${p.details.name ?? '(title unchanged)'}"  type ${type} [Tonal: ${seen}]  event ${p.details.eventType?.typeKey ?? '(unchanged)'}`,
    );
  }
  if (dryRun) {
    console.log('\nDRY RUN — nothing changed.');
    return;
  }

  let ok = 0;
  for (const p of plan) {
    const { name, activityType, eventType } = p.details;
    if (!name && !activityType && !eventType) continue;
    try {
      const res = await garmin.setDetails(String(p.record.garminUploadId), p.details);
      if (res.status === 'updated') ok++;
      console.log(`  ${res.status.padEnd(8)} ${p.record.garminUploadId}  now ${JSON.stringify(res.now)}${res.errors && Object.keys(res.errors).length ? '  ' + JSON.stringify(res.errors) : ''}`);
    } catch (err) {
      console.log(`  error    ${p.record.garminUploadId}  ${(err as Error).message}`);
    }
  }
  console.log(`\nUpdated ${ok} of ${plan.length}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
