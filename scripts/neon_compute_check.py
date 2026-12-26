"""Private, read-only Neon Free compute alert. No SQL, migration, or cron.

Use locally with NEON_PROJECT_ID and NEON_API_KEY already set. Exit 2 when
projected over budget, 1 if unverified. Never print identifiers/credentials.
"""
from __future__ import annotations

import json
import os
import re
import sys
from datetime import UTC, datetime
from math import isfinite

import httpx

from alpha_agent.paper.market_clock import as_utc

FREE_CU_HOURS = 100


def report(project, now):
    if project["owner"]["subscription_type"] != "free_v3":
        raise ValueError("Unexpected subscription")
    start = as_utc(project["consumption_period_start"])
    end = as_utc(project["consumption_period_end"])
    seconds = project["compute_time_seconds"]
    if (not start < now < end or type(seconds) not in (int, float)
            or not isfinite(seconds) or seconds < 0):
        raise ValueError("Unverified usage")
    used = seconds / 3600
    left = max(0, FREE_CU_HOURS - used)
    pace = used * ((end - start) / (now - start))
    return {
        "status": "at_risk" if pace >= FREE_CU_HOURS or left <= 5 else "within_pace",
        "reset_utc": end.isoformat(),
        "used_cu_hours": round(used, 3),
        "remaining_cu_hours": round(left, 3),
        "hours_if_0.25_cu_only": round(left / 0.25, 2),
        "linear_projection_cu_hours": round(pace, 2),
    }


def main():
    try:
        key = os.environ["NEON_API_KEY"]
        project_id = os.environ["NEON_PROJECT_ID"]
        if not key or not re.fullmatch(r"[a-z0-9-]+", project_id):
            raise ValueError("Missing settings")
        response = httpx.get(
            f"https://console.neon.tech/api/v2/projects/{project_id}",
            headers={"Authorization": "Bearer " + key}, timeout=10, follow_redirects=False,
        )
        response.raise_for_status()
        status = report(response.json()["project"], datetime.now(UTC))
    except (KeyError, ValueError, TypeError, httpx.HTTPError, OverflowError):
        print("Neon Free compute usage unverified", file=sys.stderr)
        return 1
    print(json.dumps(status))
    return 2 if status["status"] == "at_risk" else 0


if __name__ == "__main__":
    sys.exit(main())
