import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ActivityDetails } from './garmin-types.js';

const execFileAsync = promisify(execFile);

const PYTHON_BIN = process.env.GARMIN_PYTHON ?? '/opt/garmin-venv/bin/python';
const UPLOAD_SCRIPT = process.env.GARMIN_UPLOAD_SCRIPT ?? '/app/python/garmin_upload.py';
const GEAR_SCRIPT = process.env.GARMIN_GEAR_SCRIPT ?? '/app/python/garmin_gear.py';
const RECENT_SCRIPT = process.env.GARMIN_RECENT_SCRIPT ?? '/app/python/garmin_recent.py';
const DETAILS_SCRIPT = process.env.GARMIN_DETAILS_SCRIPT ?? '/app/python/garmin_details.py';

export interface DetailsResult {
  activityId?: string;
  status: 'updated' | 'partial' | 'error' | 'auth_error';
  applied?: string[];
  errors?: Record<string, string>;
  now?: { name?: string; typeKey?: string; eventTypeKey?: string } | null;
  error?: string;
}

export interface RecentActivity {
  activityId: string;
  name?: string;
  startTimeGMT?: string;
  startTimeLocal?: string;
}

export interface UploadResult {
  status: 'uploaded' | 'duplicate';
  /** Real Garmin Connect activity id; undefined if Garmin never reported it. */
  activityId?: string;
  /** Garmin's import-batch id. Diagnostic only — NOT an activity id. */
  importId?: string | number;
}

interface UploaderResult {
  status: 'uploaded' | 'duplicate' | 'auth_error' | 'error';
  activityId?: string | null;
  importId?: string | number | null;
  error?: string;
}

interface GearResult {
  activityId?: string;
  status: 'attached' | 'auth_error' | 'error';
  gearUuid?: string;
  error?: string;
  availableGear?: string[];
}

/**
 * Garmin Connect upload via the maintained Python `garminconnect` library.
 *
 * Garmin's 2026 auth (Cloudflare WAF + DI-token scheme) is handled by
 * garminconnect, whose token store is incompatible with the Node garmin-connect
 * library — so we mint tokens once (see README "Garmin MFA") and shell out to
 * python/garmin_upload.py for the single upload call. The Python side loads the
 * token store from DATA_DIR/garmin-tokens and refreshes tokens as needed; no
 * password or MFA code is used at runtime.
 */
export class Garmin {
  private readonly tokenDir: string;

  constructor(_email: string | undefined, dataDir: string) {
    this.tokenDir = path.join(dataDir, 'garmin-tokens');
  }

  /** Confirm a token store exists; actual auth happens in the Python uploader. */
  async connect(): Promise<void> {
    try {
      await fs.access(path.join(this.tokenDir, 'garmin_tokens.json'));
    } catch {
      throw new Error(
        `Garmin token store missing at ${this.tokenDir}/garmin_tokens.json. ` +
          `Run the one-time token bootstrap (see README "Garmin MFA").`,
      );
    }
  }

  /** Upload FIT bytes; Garmin's 409 (already exists) maps to a duplicate. */
  async uploadFit(bytes: Uint8Array, baseName: string): Promise<UploadResult> {
    const tmp = path.join(os.tmpdir(), `${sanitize(baseName)}-${Date.now()}.fit`);
    await fs.writeFile(tmp, bytes);
    try {
      const { stdout } = await execFileAsync(PYTHON_BIN, [UPLOAD_SCRIPT, tmp, this.tokenDir], {
        maxBuffer: 16 * 1024 * 1024,
      });
      return interpret(parseResult(stdout));
    } catch (err) {
      // execFile rejects on non-zero exit; the script still prints a RESULT line.
      const e = err as { stdout?: string; message?: string };
      if (e.stdout) return interpret(parseResult(e.stdout));
      throw new Error(`Garmin uploader failed to run: ${e.message ?? String(err)}`);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /**
   * Set title / activity type / event type on an already-uploaded activity.
   * Best-effort: returns what Garmin applied and what it now holds; throws only
   * if the helper couldn't run or couldn't authenticate.
   */
  async setDetails(activityId: string, details: ActivityDetails): Promise<DetailsResult> {
    const spec = JSON.stringify([{ activityId, ...details }]);
    let stdout: string;
    try {
      const res = await execFileAsync(PYTHON_BIN, [DETAILS_SCRIPT, this.tokenDir, spec], {
        maxBuffer: 16 * 1024 * 1024,
      });
      stdout = res.stdout;
    } catch (err) {
      const e = err as { stdout?: string; message?: string };
      if (!e.stdout) throw new Error(`Garmin details update failed to run: ${e.message ?? String(err)}`);
      stdout = e.stdout;
    }
    const line = stdout.split(/\r?\n/).find((l) => l.startsWith('RESULT:'));
    if (!line) throw new Error(`Garmin details update returned no RESULT line: ${stdout.slice(0, 300)}`);
    const parsed = JSON.parse(line.slice('RESULT:'.length)) as DetailsResult;
    if (!parsed.activityId) throw new Error(`Garmin details update failed: ${parsed.error ?? parsed.status}`);
    return parsed;
  }

  /**
   * Attach a named gear item (e.g. "Tonal") to one or more already-uploaded
   * Garmin activities. Best-effort per activity id — one bad id in a batch
   * does not throw; check each returned entry's `attached` flag. Throws only
   * on an outright failure to resolve the gear (bad name, auth, API error),
   * since that affects every id in the batch identically.
   */
  async attachGear(
    gearName: string,
    activityIds: Array<string | number>,
  ): Promise<Array<{ activityId: string; attached: boolean; error?: string }>> {
    if (activityIds.length === 0) return [];
    const ids = activityIds.map(String);
    let stdout: string;
    try {
      const res = await execFileAsync(PYTHON_BIN, [GEAR_SCRIPT, this.tokenDir, gearName, ...ids], {
        maxBuffer: 16 * 1024 * 1024,
      });
      stdout = res.stdout;
    } catch (err) {
      const e = err as { stdout?: string; message?: string };
      if (!e.stdout) throw new Error(`Garmin gear-attach failed to run: ${e.message ?? String(err)}`);
      stdout = e.stdout;
    }

    const lines = stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith('RESULT:'))
      .map((l) => {
        try {
          return JSON.parse(l.slice('RESULT:'.length)) as GearResult;
        } catch {
          return { status: 'error', error: `unparseable RESULT: ${l.slice(0, 300)}` } as GearResult;
        }
      });

    // A lookup-level failure (bad gear name, auth) has no activityId and
    // applies to the whole batch.
    const batchFailure = lines.find((l) => !l.activityId && l.status !== 'attached');
    if (batchFailure) {
      const hint = batchFailure.availableGear ? ` Available gear: ${batchFailure.availableGear.join(', ')}.` : '';
      throw new Error(`Garmin gear lookup for "${gearName}" failed: ${batchFailure.error ?? 'unknown error'}.${hint}`);
    }

    return ids.map((activityId) => {
      const line = lines.find((l) => l.activityId === activityId);
      if (!line) return { activityId, attached: false, error: 'no result returned for this activity id' };
      return { activityId, attached: line.status === 'attached', error: line.error };
    });
  }

  /**
   * Recent activities from Garmin's own history, newest first. Used to
   * recover a correct activity id when a stored one turns out to be wrong
   * (e.g. the pre-fix uploader bug that stored the import batch id instead
   * of the real activity id) by matching on start time.
   */
  /**
   * Find our upload in Garmin's activity list by start time (see
   * matchByStart). Used when the uploader couldn't get the activity id from
   * Garmin directly. Retries briefly since a fresh upload can take a few
   * seconds to show up in the activity list.
   */
  async findActivityByStart(
    start: Date,
    name: string,
    tries = 3,
    delayMs = 5000,
  ): Promise<string | undefined> {
    for (let attempt = 1; attempt <= tries; attempt++) {
      const recent = await this.listRecent(20);
      const match = matchByStart(recent, start, name);
      if (match) return match.activityId;
      if (attempt < tries) await new Promise((r) => setTimeout(r, delayMs));
    }
    return undefined;
  }

  async listRecent(limit = 50): Promise<RecentActivity[]> {
    let stdout: string;
    try {
      const res = await execFileAsync(PYTHON_BIN, [RECENT_SCRIPT, this.tokenDir, String(limit)], {
        maxBuffer: 16 * 1024 * 1024,
      });
      stdout = res.stdout;
    } catch (err) {
      const e = err as { stdout?: string; message?: string };
      if (!e.stdout) throw new Error(`Garmin recent-activities lookup failed to run: ${e.message ?? String(err)}`);
      stdout = e.stdout;
    }

    const results: RecentActivity[] = [];
    for (const l of stdout.split(/\r?\n/)) {
      if (!l.startsWith('RESULT:')) continue;
      try {
        const parsed = JSON.parse(l.slice('RESULT:'.length));
        if (parsed.status === 'error' || parsed.status === 'auth_error') {
          throw new Error(parsed.error ?? 'unknown error listing recent activities');
        }
        results.push(parsed as RecentActivity);
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
    return results;
  }
}

/**
 * The Garmin activity that is our upload of a workout started at `start`.
 *
 * The window is tight on purpose: our upload keeps Tonal's start time, while a
 * watch recording of the same workout can start minutes away and would
 * otherwise be picked whenever the upload isn't listed.
 *
 * Refuses to guess: if more than one activity is in the window, only an exact
 * name match is accepted; otherwise returns undefined.
 */
export function matchByStart(recent: RecentActivity[], start: Date, name: string): RecentActivity | undefined {
  const inWindow = pickByStart(recent, start, 10 * 1000);
  if (inWindow.length <= 1) return inWindow[0];
  const named = inWindow.filter((a) => (a.name ?? '').trim() === name.trim());
  return named.length === 1 ? named[0] : undefined;
}

/** Activities whose GMT start is within `toleranceMs` of `start`. */
export function pickByStart(recent: RecentActivity[], start: Date, toleranceMs: number): RecentActivity[] {
  return recent.filter((a) => {
    if (!a.startTimeGMT) return false;
    const t = Date.parse(a.startTimeGMT.replace(' ', 'T') + 'Z');
    return !Number.isNaN(t) && Math.abs(t - start.getTime()) <= toleranceMs;
  });
}

function interpret(res: UploaderResult): UploadResult {
  if (res.status === 'duplicate') return { status: 'duplicate' };
  if (res.status === 'uploaded') {
    return {
      status: 'uploaded',
      activityId: res.activityId ? String(res.activityId) : undefined,
      importId: res.importId ?? undefined,
    };
  }
  throw new Error(`Garmin upload ${res.status}: ${res.error ?? 'unknown error'}`);
}

function parseResult(stdout: string): UploaderResult {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('RESULT:'));
  if (!line) {
    return { status: 'error', error: `no RESULT from uploader: ${stdout.slice(-400)}` };
  }
  try {
    return JSON.parse(line.slice('RESULT:'.length)) as UploaderResult;
  } catch {
    return { status: 'error', error: `unparseable RESULT: ${line.slice(0, 300)}` };
  }
}

function sanitize(s: string): string {
  return s.replace(/[^a-z0-9-_]+/gi, '_').slice(0, 40) || 'tonal';
}
