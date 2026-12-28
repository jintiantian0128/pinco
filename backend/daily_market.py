"""Discover public job links via fixed aliases. Never send profiles to third parties."""
import argparse
import hashlib
from http.client import RemoteDisconnected
from datetime import datetime
from itertools import zip_longest
import json
import os
import sys
import signal
import socket
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
import time
from time import monotonic
from urllib.request import Request, build_opener

import experience
import market
import refresh_jobs

ENDPOINT = 'https://flask-jk7n-277209-9-1430442234.sh.run.tcloudbase.com/api/v1/admin/market/import'
KEYWORDS = (
    ("AI产品", "Agent产品", "智能产品经理", "模型评测产品"),
    ("AI运营", "模型评测运营", "数据标注运营", "AI生态运营"),
    ("AI算法", "大模型后训练", "推荐算法", "模型评估"),
    ("AI研发", "大模型应用开发", "推理工程师", "Agent开发"),
)


CITIES = ("上海", "北京", "深圳", "杭州", "南京")


def discover(search, day, delay=time.sleep, cities=()):
    """Rotate aliases across sites. A failing provider never silently becomes a successful crawl."""
    buckets, failures = [], 0
    for i, platform in enumerate(market.SITES):
        for j, family in enumerate(KEYWORDS):
            query = family[(day + i) % len(family)]
            try:
                city = cities[(day + i + j) % len(cities)] if cities else None
                results = search(query, city, platform, 5)
            except (RuntimeError, OSError, ValueError):
                failures += 1
                results = []
            buckets.append([dict(platform=platform, url=url) for r in results
                            if (url := market.canonical(platform, r.get("url")))])
            delay(2)
    links = {}
    for group in zip_longest(*buckets):
        for row in group:
            if row:
                links.setdefault(market.identity(row['url']), row)
    return list(links.values())[:40], failures


def segment(row):
    city = next((c for c in CITIES if c in row.get("location", "")), "")
    body = " ".join(row.get(k) or "" for k in ("summary", "requirements", "jd_description"))
    family = market.family(row.get("title", ""), body)
    return (city, family) if city and family else None


def coverage(rows):
    counts = {city: dict.fromkeys(market.FAMILIES, 0) for city in CITIES}
    for row in rows:
        key = segment(row)
        if key:
            counts[key[0]][key[1]] += 1
    return counts


def rotated(items, day):
    start = day % max(1, len(items))
    return items[start:] + items[:start]


def revisit(links, day, *, diagnostics=None):
    # crawl can spend the final eight slots on related URLs. Keep one slot
    # per populated city and family in the first 32, even on busy days.
    history = market.history({}, market.snapshot(), datetime.now(market.TZ))
    groups = {(city, family): [] for city in CITIES for family in market.FAMILIES}
    other = []
    for record in history.values():
        if record["status"] == "detail":
            row = record["detail"]
            groups.get(segment(row), other).append(row)

    queues = []
    for offset, rows in enumerate(groups.values()):
        if not rows:
            continue
        # Alternate career stages within each segment and stagger the first
        # choice across segments. A small campus pool must still get a turn.
        regular, student = [], []
        for row in rows:
            (student if experience.student_role(row) else regular).append(row)
        if regular and student:
            cycle, first = divmod(day + offset, 2)
            parts = [rotated(regular, cycle), rotated(student, cycle)]
            queue = [r for pair in zip_longest(*rotated(parts, first)) for r in pair if r]
        else:
            queue = rotated(rows, day)
        queues.append(queue)

    unique = {}
    def add(row):
        key = market.identity(row["url"])
        if key in history and history[key]["status"] != "detail":
            return
        unique.setdefault(key, {"platform": row["platform"], "url": row["url"]})

    for row in links[:12]:
        add(row)
    for queue in queues:
        add(queue[0])
    for row in links[12:]:
        add(row)
    # Spread extra slots across the pool instead of prefetching tomorrow's head.
    rest = [rotated(q[1:], (len(q) // 4) * 2) for q in queues]
    if other:
        rest.append(rotated(other, day))
    for batch in zip_longest(*rotated(rest, day)):
        for row in batch:
            if row:
                add(row)
        if len(unique) >= 40:
            break
    if diagnostics is not None:
        primary = list(unique)[:32]
        diagnostics["planned_known_by_city_family"] = coverage(
            history[key]["detail"] for key in primary if key in history)
        diagnostics["primary_new_links"] = sum(key not in history for key in primary)
    return list(unique.values())[:40]


def credentials():
    token = os.environ.get("PINCO_MARKET_IMPORT_TOKEN", "")
    if token:
        return {"X-Pinco-Market-Token": token}
    url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    bearer = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    if not bearer or urlsplit(url).scheme != "https" or not (urlsplit(url).hostname or "").endswith(".actions.githubusercontent.com"):
        raise RuntimeError("Use the main branch Actions workflow, an import credential, or admin JSON import")
    url += ("&" if "?" in url else "?") + urlencode({"audience": ENDPOINT})
    request = Request(url, headers={"Authorization": "Bearer " + bearer})
    with build_opener(refresh_jobs.NoRedirect).open(request, timeout=12) as resp:
        value = json.load(resp)["value"]
    if not value:
        raise RuntimeError("missing workload identity")
    return {"X-Pinco-Market-Oidc": value}


def publish(rows, *, delays=(5,)):
    # A lost response can follow a successful commit. Replay the exact observations
    # once: the server merges by canonical job key and the original checked_at.
    payload = json.dumps(rows, ensure_ascii=False).encode("utf8")
    batch = hashlib.sha256(payload).hexdigest()[:16]
    for attempt in range(len(delays)+1):
        started = monotonic()
        request = Request(ENDPOINT, data=payload,
                          headers={"Content-Type": "application/json", **credentials()})
        try:
            with build_opener(refresh_jobs.NoRedirect).open(request, timeout=90) as resp:
                receipt = json.load(resp)
            break
        except (TimeoutError, socket.timeout, URLError, RemoteDisconnected, ConnectionResetError) as exc:
            code = exc.code if isinstance(exc, HTTPError) else None
            transient = (code in (502, 503, 504) if code else
                         isinstance(getattr(exc, "reason", exc),
                                    (TimeoutError, socket.timeout, RemoteDisconnected, ConnectionResetError)))
            if code:
                exc.close()
            print(json.dumps({"batch":batch, "attempt":attempt+1, "rows":len(rows),
                              "failure":code or type(exc).__name__,
                              "seconds":round(monotonic()-started, 2)}), file=sys.stderr, flush=True)
            if not transient or attempt >= len(delays):
                raise
            time.sleep(delays[attempt])
    counts = ("received", "eligible", "history")
    if (not isinstance(receipt, dict)
            or any(type(receipt.get(key)) is not int or receipt[key] < 0 for key in counts)
            or receipt["received"] != len(rows)
            or receipt["eligible"] > receipt["history"]):
        raise RuntimeError("incomplete market import receipt")
    print(json.dumps({"batch":batch, "acknowledged_attempt":attempt+1,
                      "added":receipt.get("added")}), file=sys.stderr, flush=True)
    return {key: receipt[key] for key in counts}


def deliver(rows):
    """Warm the container without submitting a write during startup."""
    health = ENDPOINT.split("/api/")[0] + "/health"
    for wait in (0, 12, 36):
        if wait:
            time.sleep(wait)
        try:
            with build_opener(refresh_jobs.NoRedirect).open(health, timeout=15) as response:
                if json.load(response).get("status") == "online":
                    break
        except (OSError, ValueError, RemoteDisconnected) as exc:
            if isinstance(exc, HTTPError):
                exc.close()
            print("Liveness not confirmed:", type(exc).__name__, file=sys.stderr, flush=True)
    # The readiness probe never authorizes a write. Preserve the same payload
    # on transient gateway failures and stop immediately on invalid receipts.
    return publish(rows, delays=(8, 35, 75))


def timed_search(*args):
    def timeout(*_):
        raise TimeoutError("discovery timed out")
    previous = signal.signal(signal.SIGALRM, timeout)
    try:
        from main import _baidu_search_jobs
        signal.alarm(15)
        return _baidu_search_jobs(*args)
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument('--reviewed', action='store_true', help="Read reviewed JSON records from stdin")
    parser.add_argument('--publish', action='store_true', help="Import via the dedicated market endpoint")
    parser.add_argument('--check', action='store_true', help="Validate only; no writes")
    args = parser.parse_args()
    if args.reviewed:
        data = json.load(sys.stdin)
    else:
        day = datetime.now(market.TZ).toordinal()
        links, failures = discover(timed_search, day, cities=CITIES)
        print(json.dumps({"direct_links": len(links), "discovery_errors": failures}))
        diagnostics = {}
        queue = revisit(links, day, diagnostics=diagnostics)
        print(json.dumps(diagnostics, ensure_ascii=False))
        data = list(refresh_jobs.crawl(queue, discover_related=True))
    now = datetime.now(market.TZ)
    if not isinstance(data, list) or len(data) > 1000:
        raise SystemExit("Expected a JSON array of up to 1000 observations")
    # Preserve older detail observations and first-seen timestamps on historical backfill.
    records = [market.validate(row, now) for row in data]
    # A temporary parse failure is not evidence of closure. Preserve previous check times.
    if not args.reviewed:
        print(json.dumps({"by_status": {k: sum(r["status"] == k for r in records)
                                        for k in ("detail", "closed", "blocked", "unverified")}}))
        records = [r for r in records if r["status"] in ("detail", "closed")]
    recent = [r for r in market.merge([], records, now) if market.fresh(r, now)]
    eligible = len(recent)
    if not args.reviewed:
        print(json.dumps({"fresh_details_by_city_family": coverage(recent)}, ensure_ascii=False))
    print(json.dumps({"verified_records": len(records), "fresh_details": eligible}))
    if not records:
        raise SystemExit("No readable detail or confirmed closure. Previous timestamps are unchanged.")
    if not args.check:
        print(json.dumps(deliver(records) if args.publish else refresh_jobs.update(records)), flush=True)
    if not args.reviewed and not eligible:
        raise SystemExit("No fresh details; check source coverage.")


if __name__ == '__main__':
    run()
