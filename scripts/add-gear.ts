/**
 * One-off: attach a named Garmin gear item to every Tonal activity this
 * service has already synced — without touching Tonal or re-uploading
 * anything. Safe to re-run; already-attached activities just get the same
 * `add_gear_to_activity` call again (Garmin treats it as a no-op).
 *
 *   npm run add-gear -- Tonal
 *   npm run add-gear -- Tonal --dry     # list what would be attached, no API call
 *
 * For NEW syncs going forward, set GARMIN_GEAR_NAME in the environment —
 * src/sync.ts attaches gear automatically right after each upload. This
 * script exists only to catch activities synced before that env var was set.
 */
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Garmin } from '../src/garmin.js';

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry');
  const gearName = args.find((a) => !a.startsWith('--'));

  if (!gearName) {
    console.error('Usage: npm run add-gear -- <gear name> [--dry]');
    process.exit(1);
  }

  const config = loadConfig();
  const store = new Store(config.dataDir);
  await store.init();

  const records = Object.values(store.allRecords()).filter(
    (r) => r.garminStatus === 'uploaded' && r.garminUploadId !== undefined,
  );

  if (records.length === 0) {
    console.log('No synced activities with a Garmin upload id found — nothing to do.');
    return;
  }

  console.log(`Found ${records.length} synced activities to tag with gear "${gearName}":`);
  for (const r of records) {
    console.log(`  ${r.syncedAt.slice(0, 10)}  ${r.name}  (garmin id ${r.garminUploadId})`);
  }

  if (dryRun) {
    console.log('\nDRY RUN — nothing attached.');
    return;
  }

  const garmin = new Garmin(config.garminEmail, config.dataDir);
  await garmin.connect();

  const results = await garmin.attachGear(
    gearName,
    records.map((r) => r.garminUploadId!),
  );

  console.log('\nResults:');
  let okCount = 0;
  for (const result of results) {
    const record = records.find((r) => String(r.garminUploadId) === result.activityId);
    const label = record ? record.name : result.activityId;
    if (result.attached) {
      okCount++;
      console.log(`  OK      ${label}`);
    } else {
      console.log(`  FAILED  ${label} — ${result.error ?? 'unknown error'}`);
    }
  }
  console.log(`\n${okCount}/${results.length} attached.`);
}

main().catch((err) => {
  console.error('add-gear failed:', (err as Error).message);
  process.exit(1);
});
