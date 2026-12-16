"""List recent Garmin Connect activities (id, name, start time) so they can be
matched against this service's own sync records when a stored activity id
turns out to be wrong (see garmin_upload.py's internalId fix).

Usage: python garmin_recent.py <tokenstore_dir> <limit>

Prints one RESULT: line per activity:
  RESULT:{"activityId": "...", "name": "...", "startTimeGMT": "..."}
"""

import fcntl
import json
import os
import sys


def out(payload: dict) -> None:
    print("RESULT:" + json.dumps(payload), flush=True)


def main() -> int:
    if len(sys.argv) < 3:
        out({"status": "error", "error": "usage: garmin_recent.py <tokenstore> <limit>"})
        return 2

    tokenstore = sys.argv[1]
    limit = int(sys.argv[2])

    fd = os.open(os.path.join(tokenstore, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return run(tokenstore, limit)
    finally:
        os.close(fd)


def run(tokenstore: str, limit: int) -> int:
    from garminconnect import Garmin

    try:
        g = Garmin()
        g.login(tokenstore)
    except Exception as e:  # noqa: BLE001
        out({"status": "auth_error", "error": str(e)})
        return 3

    try:
        activities = g.get_activities(0, limit)
    except Exception as e:  # noqa: BLE001
        out({"status": "error", "error": f"get_activities failed: {e}"})
        return 4

    if not isinstance(activities, list):
        out({"status": "error", "error": f"unexpected activities shape: {type(activities).__name__}"})
        return 4

    for a in activities:
        out({
            "activityId": str(a.get("activityId")),
            "name": a.get("activityName"),
            "startTimeGMT": a.get("startTimeGMT"),
            "startTimeLocal": a.get("startTimeLocal"),
        })
    return 0


if __name__ == "__main__":
    sys.exit(main())
