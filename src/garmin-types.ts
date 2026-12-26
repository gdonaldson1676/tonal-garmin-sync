/**
 * Garmin Connect activity / event types, and the mapping from Tonal's
 * training-type label to a Garmin activity type.
 *
 * Ids are Garmin's own, from /activity-service/activity/activityTypes and
 * /activity-service/activity/eventTypes.
 */

import type { Config } from './config.js';
import type { TonalActivitySummaryLoose } from './types.js';

export interface GarminActivityType {
  typeId: number;
  typeKey: string;
  parentTypeId: number;
}

export interface GarminEventType {
  typeId: number;
  typeKey: string;
}

/** What to set on a Garmin activity; undefined fields are left as they are. */
export interface ActivityDetails {
  name?: string;
  activityType?: GarminActivityType;
  eventType?: GarminEventType;
}

/**
 * Tonal `primaryTrainingTypeName` (lowercased) -> Garmin activity type.
 * Anything not listed — including no label at all, which is what custom
 * workouts carry, "Strength" and "High Intensity" (logged sets, like any
 * strength workout) — stays Strength Training.
 */
const BY_TONAL_TRAINING_TYPE: Record<string, GarminActivityType> = {
  meditation: { typeId: 202, typeKey: 'meditation', parentTypeId: 4 },
  yoga: { typeId: 163, typeKey: 'yoga', parentTypeId: 29 },
  mobility: { typeId: 255, typeKey: 'mobility', parentTypeId: 29 },
  pilates: { typeId: 160, typeKey: 'pilates', parentTypeId: 29 },
  'mat pilates': { typeId: 160, typeKey: 'pilates', parentTypeId: 29 },
};

export const EVENT_TYPES: Record<string, GarminEventType> = {
  race: { typeId: 1, typeKey: 'race' },
  recreation: { typeId: 2, typeKey: 'recreation' },
  special_event: { typeId: 3, typeKey: 'specialEvent' },
  training: { typeId: 4, typeKey: 'training' },
  transportation: { typeId: 5, typeKey: 'transportation' },
  touring: { typeId: 6, typeKey: 'touring' },
  geocaching: { typeId: 7, typeKey: 'geocaching' },
  fitness: { typeId: 8, typeKey: 'fitness' },
  uncategorized: { typeId: 9, typeKey: 'uncategorized' },
};

/** Garmin activity type for a Tonal workout, or undefined to leave it as uploaded (Strength Training). */
export function garminTypeForTonal(trainingType: string | undefined | null): GarminActivityType | undefined {
  if (!trainingType) return undefined;
  return BY_TONAL_TRAINING_TYPE[trainingType.trim().toLowerCase()];
}

/** "Pumped - WO13 (W3D3)" for a program workout, otherwise just the workout name. */
export function garminTitle(workoutName: string, programName: string | undefined | null): string {
  const program = programName?.trim();
  if (!program || workoutName.toLowerCase().startsWith(program.toLowerCase())) return workoutName;
  return `${program} - ${workoutName}`;
}

/** The title, activity type and event type a synced workout should have in Garmin. */
export function detailsFor(
  workoutName: string,
  summary: TonalActivitySummaryLoose | undefined,
  config: Config,
): ActivityDetails {
  return {
    name: config.garminSetTitle !== false ? garminTitle(workoutName, summary?.programName) : undefined,
    activityType: garminTypeForTonal(summary?.primaryTrainingTypeName),
    eventType: config.garminEventType,
  };
}

/** Parse GARMIN_EVENT_TYPE. Accepts the key ("fitness") or the dropdown label ("Special Event"). */
export function parseEventType(raw: string): GarminEventType {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const alias: Record<string, string> = { recreational: 'recreation', specialevent: 'special_event' };
  const hit = EVENT_TYPES[alias[key] ?? key];
  if (!hit) {
    throw new Error(
      `GARMIN_EVENT_TYPE must be one of: ${Object.keys(EVENT_TYPES).join(', ')} — got "${raw}"`,
    );
  }
  return hit;
}
