/**
 * Offline self-test.
 *
 *   npm run selftest
 *
 * Runs with no network and no credentials, so CI can execute it. It covers the
 * activity-feed edge cases that only appear on *some* accounts — the kind of
 * thing that otherwise gets found by a user rather than by us:
 *
 *  - Activities imported from Apple Health ("External"), and deleted ones, are
 *    filtered out before anything tries to fetch per-set detail for them.
 *  - One activity failing with a 404 mid-batch does not abandon the workouts
 *    after it.
 *  - A 404 is not mistaken for an expired session, which would otherwise force
 *    a pointless re-login for every skipped activity.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { barLoadFactor, normalizeWorkout } from '../src/fit.js';
import { Garmin } from '../src/garmin.js';
import type { RecentActivity } from '../src/garmin.js';
import { garminTitle, garminTypeForTonal } from '../src/garmin-types.js';
import type { ActivityDetails } from '../src/garmin-types.js';
import type { Movements } from '../src/movements.js';
import { Tonal, isSyncable, isAuthFailure, isHttpStatus } from '../src/tonal.js';
import { SyncService } from '../src/sync.js';
import type { SyncResult } from '../src/sync.js';

let failures = 0;
const check = (label: string, ok: boolean, extra = ''): void => {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures++;
};

const err404 = Object.assign(new Error('HTTP 404'), { name: 'TonalClientError', statusCode: 404 });
const errAuth = new Error('Token expired and refresh failed. Call authenticate() first.');

console.log('\n== issue #2: unsyncable activities are filtered out ==');
check('internal activity is syncable', isSyncable({ activityType: 'Internal' }));
check('external activity is NOT syncable', !isSyncable({ activityType: 'External' }));
check('deleted activity is NOT syncable', !isSyncable({ deletedAt: '2026-01-01T00:00:00Z' }));
check('missing activityType is treated as syncable', isSyncable({ name: 'x' }));

// Real Tonal instance with only the network call stubbed out.
const tonal = Object.create(Tonal.prototype) as Tonal;
const feed = [
  { id: 'a', name: 'Real 1', completed: true, activityType: 'Internal', timestamp: '2026-01-01T10:00:00Z' },
  { id: 'b', name: 'Apple Health Run', completed: true, activityType: 'External', workoutId: null, timestamp: '2026-01-02T10:00:00Z' },
  { id: 'c', name: 'Real 2 (404s)', completed: true, activityType: 'Internal', timestamp: '2026-01-03T10:00:00Z' },
  { id: 'd', name: 'Deleted', completed: true, activityType: 'Internal', deletedAt: '2026-01-04T00:00:00Z', timestamp: '2026-01-04T10:00:00Z' },
  { id: 'e', name: 'Real 3', completed: true, activityType: 'Internal', timestamp: '2026-01-05T10:00:00Z', programName: 'Pumped', primaryTrainingTypeName: 'Yoga' },
];
(tonal as unknown as Record<string, unknown>).getActivitySummaries = async () => feed;

const picked = await tonal.getRecentCompletedActivities(10);
check(
  'external + deleted excluded, real workouts kept in order',
  JSON.stringify(picked.map((s) => s.id)) === '["a","c","e"]',
  `got ${JSON.stringify(picked.map((s) => s.id))}`,
);

console.log('\n== error classification ==');
check('404 is not an auth failure', !isAuthFailure(err404));
check('expired-token message is an auth failure', isAuthFailure(errAuth));
check('401 is an auth failure', isAuthFailure(Object.assign(new Error('x'), { statusCode: 401 })));
check('isHttpStatus detects 404', isHttpStatus(err404, 404));

console.log('\n== barbell moves log the bar, not one cable ==');
check('barbell doubles', barLoadFactor('Barbell Front Squat') === 2);
check('two-handed handles stay per hand', barLoadFactor('Bench Press') === 1);
{
  const wo = normalizeWorkout(
    { id: 'w' },
    { workoutSetActivity: [{ movementId: 'm1', repCount: 8, baseWeight: 65.5, movementSide: 'Both' }] },
    { nameFor: () => 'Barbell Front Squat', fitFor: () => undefined } as unknown as Movements,
    'lb',
  );
  check('65.5 lb per cable uploads as 131 lb', Math.abs(wo.sets[0].weightKg / 0.45359237 - 131) < 0.01, String(wo.sets[0].weightKg));
}

console.log('\n== issue #1: a 404 mid-batch does not abandon the rest ==');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tgs-test-'));
const service = new SyncService({
  tonalEmail: 'x', tonalPassword: 'x', webhookSecret: 'x', port: 0, dataDir: dir,
  tonalWeightUnit: 'lb', garminDisplayUnit: 'kg', pollIntervalMinutes: 0, pollLookback: 3,
});
await service.init();

// Inject stubs so no network is touched; dryRun keeps Garmin out of it entirely.
const priv = service as unknown as Record<string, unknown>;
priv.tonal = Object.assign(Object.create(Tonal.prototype), {
  getActivitySummaries: async () => feed,
  getWorkoutDetail: async (id: string) => {
    if (id === 'c') throw err404; // the middle real workout fails
    return { name: `detail-${id}`, workoutSetActivity: [{ movementId: 'm1', repCount: 5, baseWeight: 100 }] };
  },
});
priv.movements = { nameFor: () => 'Exercise', fitFor: () => undefined, load: async () => {} };

const results: SyncResult[] = await service.runSyncRecent(10, { dryRun: true });
const byId = Object.fromEntries(results.map((r) => [r.activityId, r.status]));
check('all three real workouts produced a result', results.length === 3, `got ${results.length}`);
check('workout before the 404 still processed', byId.a === 'would-sync', `a=${byId.a}`);
check('the 404 workout is recorded as failed', byId.c === 'failed', `c=${byId.c}`);
check('workout AFTER the 404 still processed', byId.e === 'would-sync', `e=${byId.e}`);
check(
  'failure carries a human-readable reason',
  (results.find((r) => r.activityId === 'c')?.error ?? '').includes('no per-set detail'),
);

console.log('\n== GET /sets: weight and 1RM are the bar, volume is untouched ==');
priv.tonal = Object.assign(Object.create(Tonal.prototype), {
  getAllActivitySummaries: async () => [{ id: 'h', name: 'H', timestamp: '2026-11-26T18:00:00Z', activityType: 'Internal' }],
  getWorkoutDetail: async () => ({
    workoutSetActivity: [
      { movementId: 'bar', repCount: 8, baseWeight: 65.5, oneRepMax: 87.5, volume: 1147, movementSide: 'Both' },
      { movementId: 'bar', repCount: 8, baseWeight: 40, movementSide: 'Left' },
      { movementId: 'handle', repCount: 8, baseWeight: 31, oneRepMax: 41.5, movementSide: 'Both' },
      { movementId: 'bar', repCount: 8, baseWeight: null, avgWeight: null, oneRepMax: null },
    ],
  }),
});
priv.movements = {
  nameFor: (id: string) => (id === 'bar' ? 'Barbell Front Squat' : 'Bench Press'), fitFor: () => undefined, load: async () => {},
};
const hist = await service.setHistory();
check('barbell row', hist[0].weight === 131 && hist[0].oneRepMax === 175 && hist[0].volume === 1147, JSON.stringify(hist[0]));
check('one-sided barbell row doubles too', hist[1].weight === 80);
check('handle row unchanged', hist[2].weight === 31 && hist[2].oneRepMax === 41.5);
check('missing weight stays missing, not 0', hist[3].weight === undefined && hist[3].oneRepMax === undefined);

await fs.rm(dir, { recursive: true, force: true });

console.log('\n== an expired session is retried, not lost ==');
const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'tgs-test-'));
const svc = new SyncService({
  tonalEmail: 'x', tonalPassword: 'x', webhookSecret: 'x', port: 0, dataDir: dir2,
  tonalWeightUnit: 'lb', garminDisplayUnit: 'kg', pollIntervalMinutes: 0, pollLookback: 3,
});
await svc.init();

// ts-tonal-client keeps using a bearer token ~14h past its real expiry, so a
// call can 401 even though the client believes it is logged in.
const err401 = Object.assign(new Error('HTTP 401: token is expired by 10m0s'), { statusCode: 401 });
let sessionDead = true;
let logins = 0;
const client = Object.assign(Object.create(Tonal.prototype), {
  getActivitySummaries: async () => feed,
  getWorkoutDetail: async (id: string) => {
    if (sessionDead) throw err401;
    return { name: `detail-${id}`, workoutSetActivity: [{ movementId: 'm1', repCount: 5, baseWeight: 100 }] };
  },
});
const movementsStub = { nameFor: () => 'Exercise', fitFor: () => undefined, load: async () => {} };
const stubs = svc as unknown as Record<string, unknown>;
// Stand in for a real login. dropTonalClient() clears both the client and the
// movement cache that references it, so restore both — same as ensureConnected.
stubs.ensureConnected = async () => {
  logins++;
  if (logins > 1) sessionDead = false;
  stubs.tonal = client;
  stubs.movements = movementsStub;
};
await (stubs.ensureConnected as () => Promise<void>)();
logins = 0;
sessionDead = true;

const retried = await svc.runSyncRecent(1, { dryRun: true });
check('workout still syncs despite the stale token', retried[0]?.status === 'would-sync', `got ${retried[0]?.status}`);
check('the retry re-authenticated', logins === 2, `logins=${logins}`);
await fs.rm(dir2, { recursive: true, force: true });

console.log('\n== a watch recording is not mistaken for the upload ==');
{
  const start = new Date('2026-11-26T18:00:00Z');
  const watch = { activityId: 'watch', name: 'Strength', startTimeGMT: '2026-11-26 18:03:52' };
  const ours = { activityId: 'ours', name: 'Strength', startTimeGMT: '2026-11-26 18:00:01' };
  const find = (recent: RecentActivity[]): Promise<string | undefined> => {
    const garmin = Object.assign(Object.create(Garmin.prototype), { listRecent: async () => recent }) as Garmin;
    return garmin.findActivityByStart(start, 'W', 1);
  };
  check('upload not listed yet: watch recording is not picked', (await find([watch])) === undefined);
  check('both listed: the upload is picked', (await find([watch, ours])) === 'ours');
  const twin = { ...ours, activityId: 'twin' };
  check('two at the same time: no guess', (await find([ours, twin])) === undefined);
  check('two at the same time: exact name wins', (await find([ours, { ...twin, name: 'W' }])) === 'twin');
}

console.log('\n== Garmin title and activity type ==');
check('program name goes in front', garminTitle('WO13 (W3D3)', 'Pumped') === 'Pumped - WO13 (W3D3)');
check('no program: just the workout name', garminTitle('Leg Day', undefined) === 'Leg Day' && garminTitle('Leg Day', ' ') === 'Leg Day');
check('program already in the name is not repeated', garminTitle('Pumped: Finale', 'Pumped') === 'Pumped: Finale');
check('program inside another word is still added', garminTitle('Hardcore Abs', 'Core') === 'Core - Hardcore Abs');
check('Mat Pilates is Pilates', garminTypeForTonal('Mat Pilates')?.typeKey === 'pilates');
check('High Intensity stays as uploaded', garminTypeForTonal('High Intensity') === undefined);
check('no label stays as uploaded', garminTypeForTonal(null) === undefined);

console.log('\n== a duplicate still gets its Garmin id, gear and details ==');
{
  const dir3 = await fs.mkdtemp(path.join(os.tmpdir(), 'tgs-test-'));
  const dup = new SyncService({
    tonalEmail: 'x', tonalPassword: 'x', webhookSecret: 'x', port: 0, dataDir: dir3,
    tonalWeightUnit: 'lb', garminDisplayUnit: 'kg', pollIntervalMinutes: 0, pollLookback: 3, garminGearName: 'Tonal',
  });
  await dup.init();
  const tagged: string[] = [];
  let sent: ActivityDetails | undefined;
  sessionDead = false;
  Object.assign(dup, {
    tonal: client,
    movements: movementsStub,
    garmin: {
      uploadFit: async () => ({ status: 'duplicate' }),
      findActivityByStart: async () => 'g1',
      attachGear: async (_gear: string, ids: string[]) => {
        tagged.push(...ids);
        return ids.map((activityId) => ({ activityId, attached: true }));
      },
      setDetails: async (activityId: string, details: ActivityDetails) => {
        sent = details;
        return { activityId, status: 'updated' };
      },
    },
  });
  const [res] = await dup.runSyncRecent(1);
  const saved = JSON.parse(await fs.readFile(path.join(dir3, 'sync-state.json'), 'utf8'));
  check('still reported as a duplicate', res.status === 'duplicate', `got ${res.status}`);
  check('its Garmin id is saved', saved.syncedActivities.e?.garminUploadId === 'g1');
  check('gear is attached', tagged.join() === 'g1');
  check('title and type are set', sent?.name === 'Pumped - detail-e' && sent.activityType?.typeKey === 'yoga', JSON.stringify(sent));
  const odd = { ...feed[4], id: 'odd', programName: { unexpected: true } };
  Object.assign(dup, { tonal: Object.assign(Object.create(client), { getActivitySummaries: async () => [odd] }) });
  const [oddRes] = await dup.runSyncRecent(1);
  check('unexpected Tonal data does not fail the sync', oddRes.status === 'duplicate', `got ${oddRes.status}`);
  await fs.rm(dir3, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nALL PASS\n' : `\n${failures} FAILURE(S)\n`);
process.exit(failures === 0 ? 0 : 1);
