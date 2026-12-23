"""Upload a FIT file to Garmin Connect using the maintained `garminconnect`
library (the same one used to mint the token store).

Why Python for this one step: Garmin's 2026 auth changes (Cloudflare WAF + the
DI-token scheme) are handled by `garminconnect`, whose token store format is not
compatible with the Node garmin-connect library. The Node service shells out to
this script for the single upload call.

Usage:  python garmin_upload.py <fit_path> <tokenstore_dir>

Prints exactly one machine-readable line, prefixed with RESULT:, e.g.
  RESULT:{"status": "uploaded", "activityId": "123", "importId": 456, "httpStatus": 202}
      (activityId is null if Garmin never reported it -- see poll_upload_status)
  RESULT:{"status": "duplicate"}
  RESULT:{"status": "auth_error", "error": "..."}   (exit 3)
  RESULT:{"status": "error", "error": "..."}         (exit 4)
"""

import calendar
import fcntl
import json
import logging
import os
import sys
import time
from datetime import datetime


def out(payload):
    print("RESULT:" + json.dumps(payload))


def main():
    if len(sys.argv) < 3:
        out({"status": "error", "error": "usage: garmin_upload.py <fit> <tokenstore>"})
        sys.exit(2)

    fit_path, tokenstore = sys.argv[1], sys.argv[2]

    # A refresh can rotate the refresh token and rewrites garmin_tokens.json in
    # place, so two processes sharing this token store must not log in at once:
    # one would read a half-written file or keep a token Garmin just retired.
    # Any other tool that uses the same store should take this same lock.
    fd = os.open(os.path.join(tokenstore, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        upload(fit_path, tokenstore)
    finally:
        os.close(fd)


def upload(fit_path, tokenstore):
    from garminconnect import Garmin

    # Token-only login: loads the stored DI tokens and refreshes them as needed.
    # No password/MFA at runtime (and thus no SSO 429 risk) unless tokens expired.
    try:
        g = Garmin()
        g.login(tokenstore)
    except Exception as e:  # noqa: BLE001
        out({"status": "auth_error", "error": str(e)})
        sys.exit(3)

    try:
        res = g.upload_activity(fit_path)
    except Exception as e:  # noqa: BLE001
        msg = str(e)
        if "409" in msg or "conflict" in msg.lower() or "already" in msg.lower():
            out({"status": "duplicate"})
            return
        out({"status": "error", "error": msg})
        sys.exit(4)

    # Interpret a variety of possible return shapes (Response or parsed dict).
    status_code = getattr(res, "status_code", None)
    body = None
    if hasattr(res, "json"):
        try:
            body = res.json()
        except Exception:  # noqa: BLE001
            body = None
    elif isinstance(res, (dict, list)):
        body = res

    if status_code == 409:
        out({"status": "duplicate"})
        return

    # IMPORTANT: detailedImportResult.uploadId is the *import batch* id, not a
    # usable activity id (add_gear_to_activity/get_activity 404 on it). The
    # real Garmin Connect activity id is detailedImportResult.successes[0]
    # .internalId -- but Garmin often processes the file asynchronously and
    # replies (HTTP 202) with successes == [] and only an uploadUuid +
    # creationDate. In that case ask the same status endpoint Garmin's own
    # web uploader polls. Never fall back to uploadId as the activity id: a
    # wrong id is worse than none, because it silently 404s later.
    detailed = body.get("detailedImportResult") if isinstance(body, dict) else None
    detailed = detailed or {}
    import_id = detailed.get("uploadId")
    activity_id = first_internal_id(detailed)

    if activity_id is None:
        outcome, activity_id = poll_upload_status(g, detailed)
        if outcome == "duplicate":
            out({"status": "duplicate"})
            return

    out({
        "status": "uploaded",
        # null when Garmin never reported it; the Node side then resolves it
        # by start time instead of trusting the import-batch id.
        "activityId": str(activity_id) if activity_id is not None else None,
        "importId": import_id,
        "httpStatus": status_code,
    })


def first_internal_id(detailed):
    successes = detailed.get("successes") or []
    if successes and isinstance(successes[0], dict):
        return successes[0].get("internalId")
    return None


def creation_millis(text):
    """'2026-11-02 11:14:20.486 GMT' -> epoch ms, the form the status URL expects."""
    for fmt in ("%Y-%m-%d %H:%M:%S.%f GMT", "%Y-%m-%d %H:%M:%S GMT"):
        try:
            d = datetime.strptime(text, fmt)
            return calendar.timegm(d.timetuple()) * 1000 + d.microsecond // 1000
        except (TypeError, ValueError):
            continue
    return None


def poll_upload_status(g, detailed, tries=10, delay=2.0, first_delay=3.0):
    """GET /activity-service/activity/status/<creationDate ms>/<uploadUuid, no hyphens>.

    Returns (outcome, activity_id) with outcome 'ok', 'duplicate' or 'unknown'.
    Garmin needs a few seconds to process the file; an early check comes back
    empty (the library may raise on the empty body), which just means retry.
    """
    try:
        uuid = detailed["uploadUuid"]["uuid"].replace("-", "")
    except (KeyError, TypeError, AttributeError):
        return "unknown", None
    millis = creation_millis(detailed.get("creationDate"))
    if millis is None:
        return "unknown", None

    path = f"/activity-service/activity/status/{millis}/{uuid}"
    lib_log = logging.getLogger("garminconnect")
    previous = lib_log.level
    lib_log.setLevel(logging.CRITICAL)
    try:
        time.sleep(first_delay)
        for _ in range(tries):
            try:
                status = g.connectapi(path)
            except Exception:  # noqa: BLE001 -- empty body while still processing
                time.sleep(delay)
                continue
            result = (status.get("detailedImportResult") or {}) if isinstance(status, dict) else {}
            activity_id = first_internal_id(result)
            if activity_id is not None:
                return "ok", activity_id
            failures = result.get("failures") or []
            if failures:
                text = json.dumps(failures, default=str).lower()
                codes = [m.get("code") for f in failures for m in (f.get("messages") or []) if isinstance(m, dict)]
                if "duplicate" in text or 202 in codes:
                    return "duplicate", None
                return "unknown", None
            time.sleep(delay)
    finally:
        lib_log.setLevel(previous)
    return "unknown", None


if __name__ == "__main__":
    main()
