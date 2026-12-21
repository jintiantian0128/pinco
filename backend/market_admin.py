"""Operator controls are independent of crawl observations and never extend their TTL."""
import hashlib
import json

import market

FIELDS = ("title", "company", "location", "summary", "jd_description", "requirements", "salary_range")
SEED_VERSION = "2026-12-21.v1"


def migrate(state, now, require_seed=False):
    observations = list(market.snapshot())
    if require_seed and not observations:
        raise RuntimeError("岗位初始数据缺失，停止迁移")
    legacy = state.get("market_history", {})
    for key, old in legacy.items():
        if old.get("detail"):
            observations.append(old["detail"])
        if old["status"] != "detail":
            observations.append(dict(platform=key.split(":")[0], url=old["url"],
                                     checked_at=old["last_seen"], status=old["status"]))
    history = market.history({}, observations + state.pop("market_index", []), now)
    for key, old in legacy.items():
        entry = history[key]
        entry["first_seen"] = min(old["first_seen"], entry["first_seen"], key=market.stamp)
        for field in ("overrides", "control", "modified_at", "prior_detail"):
            if field in old:
                entry[field] = old[field]
    state["market_history"] = history
    state["market_version"] = SEED_VERSION


def effective(key, record):
    item = dict(record.get("detail", {}))
    item.update(record.get("overrides", {}))
    item.update(platform=key.split(":")[0], url=record["url"], checked_at=record["last_seen"],
                status=record["status"])
    return item


def visible_index(history, now):
    # Keep negative identities even after serving TTL, including for live search providers.
    rows = []
    for key, record in history.items():
        item = effective(key, record)
        if record.get("control"):
            item = dict(platform=item["platform"], url=item["url"], status="closed", checked_at=item["checked_at"])
        rows.append(item)
    return sorted(rows, key=lambda x: market.stamp(x["checked_at"]), reverse=True)


def describe(key, record, now):
    item = effective(key, record)
    revision = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
    status = record.get("control") or (("active" if market.fresh(item, now) else "expired")
                                      if item["status"] == "detail" else item["status"])
    return dict(item, key=key, revision=revision, state=status, first_seen=record["first_seen"],
                detail_at=record.get("detail", {}).get("checked_at"), modified_at=record.get("modified_at"),
                source=market.SITES[item["platform"]][0], edited=list(record.get("overrides", {})))


def listing(history, now, q, status, page):
    items, counts = [], {}
    for key, record in history.items():
        item = describe(key, record, now)
        kind = item["state"]
        counts[kind] = counts.get(kind, 0) + 1
        if (kind == "deleted" if not status else kind != status):
            continue
        if q and q.strip().lower() not in " ".join(item.get(k) or "" for k in
                ("title", "company", "location", "source", "url")).lower():
            continue
        items.append(item)
    items.sort(key=lambda x: market.stamp(x["checked_at"]), reverse=True)
    start = (page - 1) * 20
    return dict(items=items[start:start+20], total=len(items), page=page, counts=counts)


def apply(history, change, now):
    key = change.key
    record = history[key]
    info = describe(key, record, now)
    if change.revision != info["revision"]:
        raise RuntimeError("岗位已更新，请刷新后再操作")
    action = change.action
    control = record.get("control")
    if control == "deleted" and action != "restore":
        raise ValueError("请先从回收站恢复")
    if action in ("edit", "verify"):
        if not set(change.fields).issubset(FIELDS):
            raise ValueError("仅可编辑岗位内容")
        if action == "edit" and not record.get("detail"):
            raise ValueError("暂无详情，请先打开来源，核验并填写岗位信息")
        candidate = {**info, **change.fields, "status": "detail"}
        if action == "verify":
            candidate["checked_at"] = now.isoformat()
        try:
            clean = market.validate(candidate, now)
        except (ValueError, TypeError, AttributeError) as exc:
            raise ValueError("请核对名称、公司、城市、摘要及长度，不可含链接、联系方式或换行") from exc
        if action == "verify":
            if not market.fresh(clean, now):
                raise ValueError("已超过来源截止时间，不能重新核验上架")
            record.update(detail=clean, status="detail", last_seen=clean["checked_at"])
        overrides = record.setdefault("overrides", {})
        for field in change.fields:
            if clean.get(field) != info.get(field):
                overrides[field] = clean.get(field)
    elif action == "hide":
        record["control"] = "hidden"
    elif action == "delete":
        record["control"] = "deleted"
    elif action == "restore" and control == "deleted":
        record["control"] = "hidden"
    elif action == "show" and control == "hidden":
        if not market.fresh(info, now):
            raise ValueError("请先重新核验原页，已关闭或过期的岗位不能直接上架")
        record.pop("control")
    else:
        raise ValueError("操作与岗位状态不匹配")
    record["modified_at"] = now.isoformat()
    return describe(key, record, now)
