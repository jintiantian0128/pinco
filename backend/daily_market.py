"""Discover public job links via fixed aliases. Never send profiles to third parties."""
import argparse
from datetime import datetime
from itertools import zip_longest
import json
import os
import sys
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


def discover(search, day, delay=time.sleep):
    """Rotate aliases across sites. A failing provider never silently becomes a successful crawl."""
    buckets, failures = [], 0
    for i, platform in enumerate(market.SITES):
        for family in KEYWORDS:
            query = family[(day + i) % len(family)]
            try:
                results = search(query, None, platform, 5)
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


def publish(rows):
    token = os.environ.get("PINCO_MARKET_IMPORT_TOKEN", "")
    if not token:
        raise RuntimeError("missing market import credential")
    request = Request(ENDPOINT, data=json.dumps(rows).encode("utf8"),
                      headers={"Content-Type": "application/json", "X-Pinco-Market-Token": token})
    with build_opener(refresh_jobs.NoRedirect).open(request, timeout=25) as resp:
        receipt = json.load(resp)
    if receipt.get('received') != len(rows):
        raise RuntimeError("incomplete market import receipt")
    return {key: receipt.get(key) for key in ("received", "eligible", "history")}


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument('--reviewed', action='store_true', help="Read reviewed JSON records from stdin")
    parser.add_argument('--publish', action='store_true', help="Import via the dedicated market endpoint")
    parser.add_argument('--check', action='store_true', help="Validate only; no writes")
    args = parser.parse_args()
    if args.reviewed:
        data = json.load(sys.stdin)
    else:
        from main import _baidu_search_jobs
        links, failures = discover(_baidu_search_jobs, datetime.now(market.TZ).toordinal())
        print(json.dumps({"direct_links": len(links), "discovery_errors": failures}))
        data = list(refresh_jobs.crawl(links))
    now = datetime.now(market.TZ)
    records = market.merge([], data, now)
    # Do not erase a valid record when a provider temporarily refuses a check.
    if not args.reviewed:
        records = [r for r in records if r["status"] in ("detail", "closed")]
    eligible = sum(market.fresh(r, now) for r in records)
    print(json.dumps({"verified_records": len(records), "fresh_details": eligible}))
    if not records:
        raise SystemExit("No usable detail or closure. Previous timestamps are unchanged.")
    if not args.check:
        print(json.dumps(publish(records) if args.publish else refresh_jobs.update(records)))
    if not args.reviewed and not eligible:
        raise SystemExit("No fresh details; check source coverage.")


if __name__ == '__main__':
    run()
