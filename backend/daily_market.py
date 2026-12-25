"""Discover public job links via fixed aliases. Never send profiles to third parties."""
import argparse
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
from urllib.request import Request, build_opener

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


def revisit(links, day):
    # Include known direct URLs if search returns redirects or has no new links.
    candidates = {}
    for row in market.snapshot():
        if row.get("status") == "detail":
            candidates[market.identity(row["url"])] = dict(platform=row["platform"], url=row["url"])
    known = list(candidates.values())
    first = (day * 12) % max(1, len(known))
    unique = {}
    for row in links[:28] + known[first:] + known[:first] + links[28:]:
        unique.setdefault(market.identity(row["url"]), row)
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


def publish(rows):
    # A lost response can follow a successful commit. Replay the exact observations
    # once: the server merges by canonical job key and the original checked_at.
    payload = json.dumps(rows, ensure_ascii=False).encode("utf8")
    for attempt in range(2):
        request = Request(ENDPOINT, data=payload,
                          headers={"Content-Type": "application/json", **credentials()})
        try:
            with build_opener(refresh_jobs.NoRedirect).open(request, timeout=90) as resp:
                receipt = json.load(resp)
            break
        except (TimeoutError, socket.timeout, URLError) as exc:
            unavailable = isinstance(exc, HTTPError) and exc.code == 503
            timed_out = isinstance(getattr(exc, "reason", exc), (TimeoutError, socket.timeout))
            if attempt or not (unavailable or timed_out):
                raise
            if unavailable:
                exc.close()
            failure = "Market import returned HTTP 503" if unavailable else "Market receipt timed out"
            print(f"{failure}; retrying unchanged observations once.", file=sys.stderr)
            time.sleep(5)
    counts = ("received", "eligible", "history")
    if (not isinstance(receipt, dict)
            or any(type(receipt.get(key)) is not int or receipt[key] < 0 for key in counts)
            or receipt["received"] != len(rows)
            or receipt["eligible"] > receipt["history"]):
        raise RuntimeError("incomplete market import receipt")
    return {key: receipt[key] for key in counts}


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
        data = list(refresh_jobs.crawl(revisit(links, day), discover_related=True))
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
    eligible = sum(market.fresh(r, now) for r in market.merge([], records, now))
    print(json.dumps({"verified_records": len(records), "fresh_details": eligible}))
    if not records:
        raise SystemExit("No readable detail or confirmed closure. Previous timestamps are unchanged.")
    if not args.check:
        print(json.dumps(publish(records) if args.publish else refresh_jobs.update(records)))
    if not args.reviewed and not eligible:
        raise SystemExit("No fresh details; check source coverage.")


if __name__ == '__main__':
    run()
