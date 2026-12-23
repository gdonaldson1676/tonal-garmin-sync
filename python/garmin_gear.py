"""Attach a named piece of Garmin gear to one or more activities.

Usage:
    python garmin_gear.py <tokenstore_dir> <gear_name> <activity_id> [<activity_id> ...]

Logs in with the saved OAuth tokens (never re-prompts for a password), looks
up the gear's UUID by display name ONCE, then attaches it to every activity id
given. Prints one line per activity:
    RESULT:{"activityId": "...", "status": "attached", "gearUuid": "..."}
    RESULT:{"activityId": "...", "status": "error", "error": "..."}
A gear-lookup failure (no such gear, API error) prints a single RESULT: line
and exits non-zero before touching any activity.

Uses the same tokenstore flock as the upload script so a concurrent
sync/backfill can't race it for the token file.
"""

import fcntl
import json
import os
import sys


def out(payload: dict) -> None:
    print("RESULT:" + json.dumps(payload), flush=True)


def resolve_gear_uuid(g, gear_name: str):
    """Returns (uuid, available_names) — uuid is None if nothing matched."""
    device = g.get_device_last_used()
    profile_num = device.get("userProfileNumber") if isinstance(device, dict) else None
    if not profile_num:
        raise RuntimeError("could not resolve userProfileNumber from get_device_last_used()")

    gear_list = g.get_gear(profile_num)
    if not isinstance(gear_list, list):
        raise RuntimeError(f"unexpected gear list shape: {type(gear_list).__name__}")

    def name_of(item):
        return str(item.get("displayName") or item.get("customMakeModel") or "").strip()

    target = gear_name.strip().lower()
    available = [name_of(item) for item in gear_list]

    for item in gear_list:
        if name_of(item).lower() == target:
            return item.get("uuid"), available
    for item in gear_list:
        if target in name_of(item).lower():
            return item.get("uuid"), available
    return None, available


def main() -> int:
    if len(sys.argv) < 4:
        out({"status": "error", "error": "usage: garmin_gear.py <tokenstore> <gear_name> <activity_id> [...]"})
        return 2

    tokenstore, gear_name = sys.argv[1], sys.argv[2]
    activity_ids = sys.argv[3:]

    os.makedirs(tokenstore, exist_ok=True)
    lock_path = os.path.join(tokenstore, ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return run(tokenstore, gear_name, activity_ids)
    finally:
        os.close(fd)


def run(tokenstore: str, gear_name: str, activity_ids: list[str]) -> int:
    from garminconnect import Garmin

    try:
        g = Garmin()
        g.login(tokenstore)
    except Exception as e:  # noqa: BLE001 - surfaced to caller as JSON, not raised
        out({"status": "auth_error", "error": str(e)})
        return 3

    try:
        gear_uuid, available = resolve_gear_uuid(g, gear_name)
    except Exception as e:  # noqa: BLE001
        out({"status": "error", "error": f"gear lookup failed: {e}"})
        return 4

    if not gear_uuid:
        out({
            "status": "error",
            "error": f"no gear named '{gear_name}' found",
            "availableGear": available,
        })
        return 4

    exit_code = 0
    for activity_id in activity_ids:
        try:
            g.add_gear_to_activity(gear_uuid, activity_id)
            out({"activityId": activity_id, "status": "attached", "gearUuid": gear_uuid})
        except Exception as e:  # noqa: BLE001 - one bad id shouldn't abort the batch
            out({"activityId": activity_id, "status": "error", "error": str(e)})
            exit_code = 1
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
