"""Deliver immutable public observations. Executed from backend with PYTHONPATH=."""
import argparse
from datetime import date, datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError

import daily_market as daily
import market
import refresh_jobs


def emit(**fields):
    print(json.dumps(fields, ensure_ascii=False), flush=True)


def prepare(rows, now, day):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 1000:
        raise ValueError("invalid batch size")
    chosen, bad, skipped = {}, [], 0
    for i, raw in enumerate(rows, 1):
        try:
            if raw.get("status") in ("blocked", "unverified"):
                skipped += 1
                continue
            row = market.validate(raw, now)
            ts = market.stamp(row["checked_at"])
            if day and ts.astimezone(market.TZ).date() != day:
                raise ValueError("wrong observation date")
            key = market.identity(row["url"])
            rank = (ts, row["status"] == "closed")
            if key not in chosen or rank > chosen[key][0]:
                chosen[key] = (rank, row)
        except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
            bad.append(i)
    return [v[1] for v in chosen.values()], bad, skipped


def snapshot(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf8")
    temp.replace(path)


def discover(state):
    day = datetime.now(market.TZ).toordinal()
    links, failures = daily.discover(daily.timed_search, day, cities=daily.CITIES)
    emit(direct_links=len(links), discovery_errors=failures)
    diagnostics = {}
    queue = daily.revisit(links, day, diagnostics=diagnostics)
    emit(**diagnostics)
    data = list(refresh_jobs.crawl(queue, discover_related=True))
    now = datetime.now(market.TZ)
    records, bad, skipped = prepare(data, now, None)
    fresh = [r for r in records if market.fresh(r, now)]
    emit(verified_records=len(records), fresh_details=len(fresh), skipped=skipped,
         rejected=bad, fresh_details_by_city_family=daily.coverage(fresh))
    if records:
        snapshot(state / ("crawl-" + digest(records) + ".json"), records)
    return bool(fresh) and not bad


def digest(rows):
    # Same ID as daily_market.publish and the production handler.
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode("utf8")).hexdigest()[:16]


def deliver_file(path, state, now, *, crawl=False, check=False):
    if path.is_symlink() or path.stat().st_size > 2_000_000:
        raise ValueError("refuse oversized or linked file")
    day = None
    if not crawl:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}\.json", path.name):
            raise ValueError("invalid dated filename")
        day = date.fromisoformat(path.stem)
    rows, bad, skipped = prepare(json.loads(path.read_text(encoding="utf8")), now, day)
    batch = digest(rows)
    label = path.name
    emit(source=label, batch=batch, verified_records=len(rows), skipped=skipped, rejected=bad,
         fresh_details=sum(market.fresh(r, now) for r in rows))
    if not rows:
        return False
    if check:
        return not bad
    marker = state / (batch + ".ok")
    if marker.is_file() and not marker.is_symlink():
        ack = json.loads(marker.read_text(encoding="utf8"))
        if ack.get("batch") == batch and ack.get("received") == len(rows):
            if crawl:
                path.unlink()
            emit(source=label, previous_receipt=batch, received_before=ack["received"])
            return not bad
    receipt = daily.deliver(rows)
    # daily.deliver already rejects incomplete or mismatched production receipts.
    if receipt.get("received") != len(rows):
        raise RuntimeError("mismatched receipt")
    result = dict(source=label, batch=batch, **receipt)
    snapshot(marker, result)
    emit(**result)
    if crawl:
        path.unlink()  # Remove only the acknowledged temporary spool file.
    return not bad


def process(paths, state, *, check=False):
    ok = True
    for path in paths:
        try:
            if not deliver_file(path, state, datetime.now(market.TZ),
                                crawl=path.parent == state, check=check):
                ok = False
        except (ValueError, TypeError, UnicodeError) as exc:
            emit(source=path.name, validation_error=type(exc).__name__)
            ok = False
        except (OSError, RuntimeError, HTTPError) as exc:
            emit(source=path.name, delivery_unconfirmed=type(exc).__name__)
            # Stop on unavailable service or missing authorization. Preserve pending files.
            return False
    return ok


def summary(root):
    print("### Production listing refresh")
    print("|Source|Batch|Received|Added|Eligible|History|")
    print("|---|---|---:|---:|---:|---:|")
    receipts, notices, added = 0, [], {}
    for name in ("inbox", "crawl"):
        path = root / (name + ".log")
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf8", errors="replace").splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            batch = row.get("batch")
            if "acknowledged_attempt" in row:
                added[batch] = row.get("added")
            if "received" in row and batch:
                receipts += 1
                print("|", row["source"], "|", batch, "|", row["received"], "|",
                      added.get(batch, "unknown"), "|", row["eligible"], "|", row["history"], "|")
            if "direct_links" in row:
                notices.append(f"Search direct links: {row['direct_links']}. Discovery errors: {row['discovery_errors']}.")
            if row.get("rejected"):
                notices.append(f"Rejected row numbers in {row.get('source', name)}: {row['rejected']}.")
            if "delivery_unconfirmed" in row or "validation_error" in row:
                notices.append(f"Unconfirmed file: {row['source']}.")
    if not receipts:
        notices.append("No new receipt. Check earlier acknowledgments and pending files.")
    for note in notices:
        print("\n" + note)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("check", "inbox", "crawl", "summary"))
    parser.add_argument("--inbox", type=Path, default=Path("../market-inbox"))
    args = parser.parse_args()
    state = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "pinco-market-v1"
    if args.mode == "summary":
        summary(state.parent)
        return True
    if args.mode != "check" and (os.getenv("GITHUB_REF") != "refs/heads/main"
                                or os.getenv("GITHUB_ACTIONS") != "true"):
        raise SystemExit("Use the trusted main publisher")
    if args.mode == "crawl":
        # Recover previous unacknowledged work even when today's sources fail.
        if not process(sorted(state.glob("crawl-*.json")), state):
            return False
        valid = discover(state)
        return process(sorted(state.glob("crawl-*.json")), state) and valid
    files = sorted(args.inbox.glob("*.json"), reverse=True)
    if not files:
        raise SystemExit("No dated snapshots found")
    # Serve the newest batch first. Timestamp-aware history prevents older replays
    # from undoing closures or overwriting manual controls.
    return process(files, state, check=args.mode == "check")


if __name__ == "__main__":
    sys.exit(0 if main() else 1)
