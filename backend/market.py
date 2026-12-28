"""Bounded public vacancy index. No profiles, cookies or raw JD bodies."""
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

BASE = Path(__file__).resolve().parent
SEED = BASE / "market_seed.json"
LOCAL = BASE / "data" / "job_index.json"
SITES = {
    "liepin": ("猎聘", "liepin.com", r"/(?:job|a)/\d+(?:\.shtml)?"),
    "maimai": ("脉脉", "maimai.cn", r"/n/job/geo/[\w-]+"),
    "boss": ("BOSS直聘", "zhipin.com", r"/job_detail/[\w~-]+\.html"),
    "zhaopin": ("智联招聘", "zhaopin.com", r"/(?:jobdetail|jobs)/[\w-]+\.htm"),
    "xiaohongshu": ("小红书招聘", "job.xiaohongshu.com", r"/(?:campus|social)/(?:intern/)?position/\d+"),
}
TZ = timezone(timedelta(hours=8))
TTL = timedelta(hours=48)
BLOCKED = re.compile(r"暂停招聘|停止招聘|已下线|已关闭|职位已过期|招聘已结束|已招满")
UNSAFE = re.compile(r"https?://|[\r\n<>@]|1[3-9]\d{9}|微信号|联系方式|系统提示|忽略指令")


def canonical(source, url):
    if source not in SITES or not isinstance(url, str):
        return ""
    _, host, pattern = SITES[source]
    try:
        parts = urlsplit(url)
    except ValueError:
        return ""
    if parts.scheme != "https" or parts.netloc not in {host, "www."+host, "m."+host, "h3."+host}:
        return ""
    if not re.fullmatch(pattern, parts.path, re.ASCII):
        return ""
    return "https://" + parts.netloc + parts.path


def identity(url):
    # Ignore tracking parameters only on recognized job detail sites.
    for source in SITES:
        value = canonical(source, url)
        if value:
            return source + ":" + urlsplit(value).path
    return url


def stamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("timezone required")
    return parsed


def validate(row, now):
    if not isinstance(row, dict):
        raise ValueError("invalid item")
    source = row.get("platform")
    url = canonical(source, row.get("url"))
    status = row.get("status")
    if not url or status not in ("detail", "closed", "unverified", "blocked"):
        raise ValueError("unsupported link or status")
    checked = stamp(row["checked_at"])
    if checked > now + timedelta(minutes=5):
        raise ValueError("future check")
    clean = dict(platform=source, url=url, status=status, checked_at=checked.isoformat())
    clean["source_job_id"] = urlsplit(url).path.rsplit("/",1)[-1].split(".")[0]
    if status != "detail":
        return clean
    for key, size in (("title", 80), ("company", 80), ("location", 70), ("summary", 230)):
        value = row.get(key)
        if not isinstance(value, str) or not 2 <= len(value.strip()) <= size or UNSAFE.search(value):
            raise ValueError("invalid " + key)
        clean[key] = value.strip()
    if re.search("某某?公司|未知|猎头顾问|保密|^某|来源页", clean["company"]) or BLOCKED.search(str(clean)):
        raise ValueError("no identified active employer")
    # Never promote a search snippet or an extracted clause into a complete JD.
    for key, limit in {"jd_description": 6000, "requirements": 4000, "salary_range": 80}.items():
        value = row.get(key)
        if value is not None:
            if not isinstance(value, str) or len(value) > limit or UNSAFE.search(value):
                raise ValueError("invalid " + key)
            value = value.strip() or None
        clean[key] = value
    if row.get("expires_at"):
        clean["expires_at"] = stamp(row["expires_at"]).isoformat()
    return clean


def fresh(row, now):
    return (row["status"] == "detail" and now - stamp(row["checked_at"]) <= TTL
            and (not row.get("expires_at") or stamp(row["expires_at"]) > now))


def merge(previous, incoming, now):
    if not isinstance(incoming, list) or len(incoming) > 1000:
        raise ValueError("expected list up to 1000 rows")
    index = {}
    for raw in previous + incoming:
        row = validate(raw, now)
        when = stamp(row["checked_at"])
        identity = (row["platform"], urlsplit(row["url"]).path)
        if identity not in index or stamp(index[identity]["checked_at"]) <= when:
            index[identity] = row
    return sorted((r for r in index.values() if now - stamp(r["checked_at"]) <= timedelta(days=14)),
                  key=lambda r: stamp(r["checked_at"]), reverse=True)[:2000]


def history(previous, incoming, now):
    """Keep first/last observation and last readable fields independently of serving TTL."""
    result = dict(previous)
    for raw in incoming:
        row = validate(raw, now)
        key = row["platform"] + ":" + urlsplit(row["url"]).path
        record = dict(result.get(key, {}))
        ts = row["checked_at"]
        if not record or stamp(ts) < stamp(record["first_seen"]):
            record["first_seen"] = ts
        if not record.get("last_seen") or stamp(ts) >= stamp(record["last_seen"]):
            record.update(last_seen=ts, status=row["status"], url=row["url"])
        if row["status"] == "detail" and (not record.get("detail") or
                                         stamp(ts) >= stamp(record["detail"]["checked_at"])):
            old = record.get("detail")
            if old and not (old.get("jd_description") or "").startswith("原页摘录：") and any(
                    old.get(k) and (not row.get(k) or row[k].startswith("原页摘录："))
                    for k in ("jd_description", "requirements", "salary_range")):
                record["prior_detail"] = old  # Preserve richer evidence without renewing its timestamp.
            record["detail"] = row
        result[key] = record
    return result


def snapshot():
    try:
        if LOCAL.is_file():
            return json.loads(LOCAL.read_text(encoding="utf8"))
        base = json.loads(SEED.read_text(encoding="utf8"))
        # Extend the original snapshot with dated public observations only.
        # Do not renew timestamps on deployment, replay or local reads.
        if SEED == BASE / "market_seed.json":
            base.extend(json.loads((BASE / "reviewed_20261228.json").read_text(encoding="utf8")))
        return base
    except (ValueError, OSError):
        return []


def cohort_match(query, description):
    if "实习" in query:
        return "实习" in description
    if re.search("校招|应届", query):
        return bool(re.search(r"\d{2}届|校招|校园招聘|应届", description))
    return True


FAMILIES = {
    "产品": ("ai产品", "ai产品经理", "ai产品专家", "ai应用产品经理", "大模型产品", "大模型产品经理",
           "agent产品经理", "智能体产品经理", "模型评测产品经理", "ai平台产品"),
    "运营": ("ai运营", "ai产品运营", "ai用户运营", "模型数据与评测运营", "ai生态合作运营"),
    "算法": ("ai算法", "ai算法工程师", "大模型算法", "大模型后训练算法工程师", "模型评估算法工程师", "推荐算法工程师"),
    "研发": ("ai研发", "ai开发", "ai应用开发工程师", "ai推理与平台工程师", "大模型研究工程师", "大模型应用开发"),
}
AI_SIGNAL = re.compile(r"(?<![a-z])ai(?![a-z])|agent|大模型|人工智能|智能体|机器学习|多模态|llm|生成式|智能问答|推荐算法|深度学习", re.I)


def family(title, body=""):
    t = re.sub(r"\s+", "", title.lower())
    if not AI_SIGNAL.search(title + " " + body) and not re.search("ai产品|ai运营|ai研发|ai算法", t):
        return ""
    if re.search("运营|推广", t):
        return "运营"
    if re.search("产品设计师|产品设计实习|产品数据分析|产品分析师|交互设计|视觉设计", t):
        return ""
    if re.search("产品开发工程师|产品研发工程师|软件开发|应用开发工程师|后端开发|前端开发", t):
        return "研发"
    if "产品工程师" in t or "productengineer" in t:
        return "研发"
    if "产品" in t or "productmanager" in t:
        return "产品"
    if "算法" in t:
        return "算法"
    if re.search("开发|研发|研究员|工程师|后端|前端|全栈", t):
        return "研发"
    return ""


def relevance(query, title, body):
    """Keep explicit specialties ahead of related roles and avoid title homonyms."""
    q = re.sub(r"\s+|校招|应届生?|实习生?|招聘", "", query.lower())
    t = re.sub(r"\s+", "", title.lower())
    full = t + re.sub(r"\s+", "", body.lower())
    target = next((f for f, aliases in FAMILIES.items() if q in aliases), None)
    if target and family(title, body) != target:
        return 0
    if q in t:
        return 3
    if q in full:
        return 2
    if target:
        return 1
    return 0


def local_details(rows, city, platforms, now):
    cities = [c.strip() for c in re.split("[、,，]", city or "") if c.strip()]
    for row in rows:
        if row["platform"] not in platforms or not fresh(row, now):
            continue
        if cities and not any(c in ("不限", "全国") or c in row["location"] for c in cities):
            continue
        yield row


def matching(rows, query, city, platforms, now):
    result = []
    for row in local_details(rows, city, platforms, now):
        body = " ".join(row.get(k) or "" for k in ("summary", "jd_description", "requirements"))
        if not cohort_match(query, row["title"] + body):
            continue
        rank = relevance(query, row["title"], body)
        if not rank:
            continue
        label = SITES[row["platform"]][0]
        job = {key: row.get(key) for key in ("title", "company", "location", "summary", "url",
                                              "jd_description", "requirements", "salary_range")}
        job.update(source=label, platform=row["platform"], verified_source=True, salary=row.get("salary_range"),
                   retrieved_at=row["checked_at"], source_status="indexed_detail",
                   match_kind="相关方向" if rank == 1 else "关键词命中",
                   verification_note="公开详情曾可读，非实时在招证明，请到原页确认。")
        result.append((rank, job))
    return [job for _, job in sorted(result, key=lambda item: -item[0])]


UNKNOWN_LOCATION = "地点见来源页"
_CITY_ALIASES = {english.casefold(): chinese for chinese, english in {
    "北京":"Beijing", "上海":"Shanghai", "广州":"Guangzhou", "深圳":"Shenzhen",
    "杭州":"Hangzhou", "成都":"Chengdu", "武汉":"Wuhan", "西安":"Xi'an",
    "南京":"Nanjing", "苏州":"Suzhou", "长沙":"Changsha", "重庆":"Chongqing",
    "厦门":"Xiamen", "青岛":"Qingdao", "大连":"Dalian", "天津":"Tianjin",
    "合肥":"Hefei", "郑州":"Zhengzhou", "远程":"Remote",
}.items()}
_PLACE_NOISE = re.compile(r"总部|培训|面试|注册|出差|公司|企业|岗位|职责|职位|任职|要求|招聘|负责|薪资|未知|来源|地点|城市|联系|等地|优先|不限|全国")
_LIEPIN_HEADING = re.compile(r"^[【〖](\S+)\s+(.+?)招聘[】〗]-(.+?)\1招聘信息")
_FIELD_BOUNDARY = re.compile(r"[，,\s]+(?=(?:岗位职责|职位描述|任职要求|岗位要求|工作职责|工作内容|薪资|经验|学历|总部|培训|面试|公司信息|招聘人数)\s*[：:]?)")


def _base_names(value):
    return [part.strip() for part in re.split(r"[、，,；;/]", value or "") if part.strip()]


def _city_key(value):
    base = re.split(r"[·-]", value.strip(), maxsplit=1)[0].removesuffix("市").casefold()
    if base in ("居家", "居家办公"):
        return "远程"
    return _CITY_ALIASES.get(base, base)


def unrestricted_city(city):
    asked = _base_names(city)
    return not asked or any(v in ("不限", "全国") for v in asked)


def _remote_requested(value):
    return value.strip().casefold() in {"远程", "远程办公", "remote", "remote work", "居家", "居家办公"}


def includes_remote(city):
    return any(_remote_requested(value) for value in _base_names(city))


_REMOTE_NEGATION = re.compile(
    r"(?:非|不(?:支持|接受|提供|允许|可|能|是)?|禁止|无)\s*(?:远程|居家)|"
    r"仅(?:限)?\s*(?:现场|线下|到岗)|\b(?:no|not)\s+(?:fully\s+)?remote\b|"
    r"\bremote\s+(?:not allowed|unavailable)\b|\b(?:on[- ]?site|in[- ]?office)\s+only\b", re.I)


def _affirmative_remote(base):
    return bool(re.search(r"(?:^|[（(·\-\s])(?:(?:全|纯|可|支持|完全)?(?:远程(?:办公|工作|岗位)?|居家(?:办公)?)|"
                          r"(?:fully\s+)?remote(?:\s+work)?)(?:$|[）)·\-\s])", base, re.I))


def location_matches(location, city):
    asked = _base_names(city)
    if unrestricted_city(city):
        return True
    if (location or "").strip().startswith(UNKNOWN_LOCATION):
        return False
    bases = [value for value in _base_names(location) if value != UNKNOWN_LOCATION]
    local = {_city_key(value) for value in asked if not _remote_requested(value)}
    if local & {_city_key(value) for value in bases}:
        return True
    return includes_remote(city) and not _REMOTE_NEGATION.search(location or "") and any(
        _affirmative_remote(value) for value in bases)


def _source_bases(value):
    parts = re.split(r"\s*[、，,；;/]\s*", value.strip())
    if not parts or any(not part or _PLACE_NOISE.search(part) or UNSAFE.search(part) or not (
            re.fullmatch(r"[\u4e00-\u9fff]{2,12}(?:[·-][\u4e00-\u9fff]{1,16})?", part)
            or part.casefold() in _CITY_ALIASES) for part in parts):
        return []
    return parts


def snippet_location(key, title, snippet):
    fields = []
    for text in (title, snippet):
        for field in re.finditer(r"(?:^|[，,。；;！？])\s*(?:工作地点|工作城市|base)\s*[:：]\s*([^。；;！？\r\n]{1,80})", text, re.I):
            value = _FIELD_BOUNDARY.split(field[1], maxsplit=1)[0]
            bases = _source_bases(value)
            if not bases:
                return ""
            fields.append(bases)
    if key == "liepin" and (heading := _LIEPIN_HEADING.match(title)):
        bases = _source_bases(heading[1])
        if not bases:
            return ""
        fields.append(bases)
    if not fields:
        return ""
    # Preserve a single explicit multi-base field; never union contradictory claims.
    keys = {_city_key(value) for value in fields[0]}
    if any({_city_key(value) for value in field} != keys for field in fields[1:]):
        return ""
    return "、".join(dict.fromkeys(fields[0]))


def provider_place(value):
    """Only return a usable source field; never derive geography from the query."""
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if (not value or len(value) > 80 or _PLACE_NOISE.search(value) or UNSAFE.search(value)
            or value.casefold() in ("unknown", "n/a", "none", "null", "-", "不限", "全国")):
        return ""
    return value


def candidate_search_city(city):
    # Remote and city-or-remote queries need a broad upstream discovery pass;
    # the same downstream predicate enforces the original constraint.
    if unrestricted_city(city) or includes_remote(city):
        return None
    return city


def candidate_location_matches(job, city):
    """Shared downstream eligibility; a provider's display country is not a Base."""
    if unrestricted_city(city):
        return True
    status = job.get("source_status")
    location = str(job.get("location") or "").strip()
    if status in {"provider_listing", "listing_signals_verified"}:
        # Legacy discovery results without actual source city evidence need a new search.
        location = provider_place(job.get("source_city"))
    if not location or location.startswith(UNKNOWN_LOCATION):
        return False
    local_cities = {_city_key(value) for value in _base_names(city) if not _remote_requested(value)}
    if location_matches(location, city):
        return True
    if status == "indexed_detail":
        # Only verified indexed location may retain the existing city/district convention.
        known_cities = set(_CITY_ALIASES.values())
        for base in _base_names(location):
            for part in re.split(r"[·-]", base):
                part = re.split(r"[（(]", part, maxsplit=1)[0].strip()
                if _city_key(part) in local_cities:
                    return True
                for target in local_cities & known_cities:
                    if re.fullmatch(re.escape(target) + r"(?:市)?[\u4e00-\u9fff]{1,16}(?:区|县|市|镇|园区|新区|开发区)", part):
                        return True
    return False


def filtered_snippets(key, entries, city, excluded):
    """Restrict supplemental keyword discovery to known direct listing paths."""
    clean = []
    for item in entries:
        url = canonical(key, item.get("url"))
        if not url or (key, urlsplit(url).path) in excluded:
            continue
        title, snippet = item.get("title") or "", item.get("snippet") or ""
        text = title + " " + snippet
        if BLOCKED.search(text) or UNSAFE.search(text) or re.search("某某?公司|猎头顾问|验证码|安全验证", text):
            continue
        location = snippet_location(key, title, snippet)
        if not location_matches(location, city):
            continue
        match = re.match(r"^(.+?)招聘_(.+?)招聘\s*-\s*智联招聘", title)
        if match:
            title = match[1] + "招聘 - " + match[2]
        if key == "liepin":
            match = re.match(r"^[【〖](\S+)\s+(.+?)招聘[】〗]-(.+?)\1招聘信息", title)
            if match:
                title = match[2] + "招聘 - " + match[3]
        if key == "boss":
            match = re.match(r"^[「【](.+?)招聘[」】[ _-]*(.+?)(?:招聘|\s*-\s*BOSS直聘)", title)
            if not match:
                continue
            title = match[1] + "招聘 - " + match[2]
        clean.append({"url": url, "title": title, "snippet": snippet, "_source_location": location})
    return clean
