"""Set the title, activity type and/or event type of one or more Garmin activities.

Usage:
    python garmin_details.py <tokenstore_dir> <spec_json>

<spec_json> is a JSON array, one entry per activity:
    [{"activityId": "12345678901",
      "name": "Morning Meditation",                                         # optional
      "activityType": {"typeId": 202, "typeKey": "meditation", "parentTypeId": 4},  # optional
      "eventType": {"typeId": 8, "typeKey": "fitness"}}]                    # optional

Each field is applied with its own request so one rejected field doesn't take
the others down with it. Afterwards the activity is read back and the values
Garmin actually holds are reported. Prints one line per activity:
    RESULT:{"activityId": "...", "status": "updated"|"partial"|"error",
            "applied": [...], "errors": {...},
            "now": {"name": ..., "typeKey": ..., "eventTypeKey": ...}}
An auth failure prints a single RESULT: line without an activityId.

Uses the same tokenstore flock as the upload/gear scripts.
"""

import fcntl
import json
import os
import sys


def out(payload: dict) -> None:
    print("RESULT:" + json.dumps(payload), flush=True)


def main() -> int:
    if len(sys.argv) != 3:
        out({"status": "error", "error": "usage: garmin_details.py <tokenstore> <spec_json>"})
        return 2
    tokenstore = sys.argv[1]
    try:
        specs = json.loads(sys.argv[2])
        if not isinstance(specs, list):
            raise ValueError("spec must be a JSON array")
    except Exception as e:  # noqa: BLE001
        out({"status": "error", "error": f"bad spec: {e}"})
        return 2

    os.makedirs(tokenstore, exist_ok=True)
    fd = os.open(os.path.join(tokenstore, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return run(tokenstore, specs)
    finally:
        os.close(fd)


def put_activity(g, activity_id: str, fields: dict) -> None:
    url = f"{g.garmin_connect_activity}/{activity_id}"
    g.client.put("connectapi", url, json={"activityId": int(activity_id), **fields}, api=True)


def read_back(g, activity_id: str) -> dict:
    a = g.get_activity(activity_id) or {}
    return {
        "name": a.get("activityName"),
        "typeKey": (a.get("activityTypeDTO") or {}).get("typeKey"),
        "eventTypeKey": (a.get("eventTypeDTO") or {}).get("typeKey"),
    }


def apply_one(g, spec: dict) -> int:
    activity_id = str(spec.get("activityId") or "")
    if not activity_id.isdigit():
        out({"activityId": activity_id, "status": "error", "error": "activityId must be numeric"})
        return 1

    steps = []
    if spec.get("name"):
        steps.append(("name", {"activityName": str(spec["name"])}))
    if spec.get("activityType"):
        t = spec["activityType"]
        steps.append(("activityType", {"activityTypeDTO": {
            "typeId": int(t["typeId"]), "typeKey": str(t["typeKey"]), "parentTypeId": int(t["parentTypeId"]),
        }}))
    if spec.get("eventType"):
        e = spec["eventType"]
        steps.append(("eventType", {"eventTypeDTO": {"typeId": int(e["typeId"]), "typeKey": str(e["typeKey"])}}))

    applied, errors = [], {}
    for label, fields in steps:
        try:
            put_activity(g, activity_id, fields)
            applied.append(label)
        except Exception as e:  # noqa: BLE001 - one rejected field shouldn't stop the rest
            errors[label] = str(e)

    now = None
    try:
        now = read_back(g, activity_id)
    except Exception as e:  # noqa: BLE001
        errors["readBack"] = str(e)

    status = "updated" if not errors else ("partial" if applied else "error")
    out({"activityId": activity_id, "status": status, "applied": applied, "errors": errors, "now": now})
    return 0 if not errors else 1


def run(tokenstore: str, specs: list) -> int:
    from garminconnect import Garmin

    try:
        g = Garmin()
        g.login(tokenstore)
    except Exception as e:  # noqa: BLE001
        out({"status": "auth_error", "error": str(e)})
        return 3

    exit_code = 0
    for spec in specs:
        exit_code |= apply_one(g, spec)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
