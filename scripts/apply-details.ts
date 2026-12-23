/**
 * One-off: give every already-synced activity its Tonal title, the matching
 * Garmin activity type (Meditation, Yoga, …) and, if GARMIN_EVENT_TYPE is
 * set, that event type — without re-uploading anything. Safe to re-run.
 *
 *   npm run apply-details            # apply
 *   npm run apply-details -- --dry   # show what would change, no Garmin calls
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
import { garminTypeForTonal } from '../src/garmin-types.js';

async function main() {
  const dryRun = process.argv.includes('--dry');
  const config = loadConfig();
  const store = new Store(config.dataDir);
  await store.init();

  const records = Object.values(store.allRecords()).filter(
    (r) => r.garminStatus === 'uploaded' && r.garminUploadId !== undefined,
  );
  if (records.length === 0) {
    console.log('No synced activities with a Garmin id found — nothing to do.');
    return;
  }

  // Training type isn't in the store; read it from Tonal's activity list.
  const tonal = await Tonal.connect(config.tonalEmail, config.tonalPassword);
  const summaries = await tonal.getRecentCompletedActivities(records.length + 20);
  const typeById = new Map<string, string | undefined>();
  for (const s of summaries) typeById.set(activityIdOf(s), s.primaryTrainingTypeName as string | undefined);

  const plan = records.map((r) => {
    const trainingType = typeById.get(r.activityId);
    return {
      record: r,
      trainingType,
      details: {
        name: config.garminSetTitle !== false ? r.name : undefined,
        activityType: garminTypeForTonal(trainingType),
        eventType: config.garminEventType,
      },
    };
  });

  console.log(`${plan.length} synced activities:`);
  for (const p of plan) {
    const type = p.details.activityType?.typeKey ?? '(unchanged)';
    const seen = typeById.has(p.record.activityId) ? (p.trainingType ?? 'no label') : 'not in Tonal list';
    console.log(
      `  ${p.record.garminUploadId}  "${p.details.name ?? '(title unchanged)'}"  type ${type} [Tonal: ${seen}]  event ${p.details.eventType?.typeKey ?? '(unchanged)'}`,
    );
  }
  if (dryRun) {
    console.log('\nDRY RUN — nothing changed.');
    return;
  }

  const garmin = new Garmin(config.garminEmail, config.dataDir);
  await garmin.connect();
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
