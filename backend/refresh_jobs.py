"""Refresh the local market from reviewed public listings or allowed public detail pages.

stdin: JSON array; use --check-urls for [{"platform": ..., "url": ...}].
Never send user data to a provider or follow login/challenge redirects.
"""
import argparse
import fcntl
from html import unescape
from html.parser import HTMLParser
import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.robotparser import RobotFileParser

import market

AGENT = "PincoCareersBot/1.0"
class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_page(url):
    with build_opener(NoRedirect).open(Request(url, headers={"User-Agent": AGENT}), timeout=8) as page:
        if page.status != 200:
            raise ValueError("not available")
        return page.read(1_500_000).decode("utf8", "replace")


class Metadata(HTMLParser):
    def __init__(self):
        super().__init__()
        self.capture = False
        self.items = []

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.capture = "ld+json" in (dict(attrs).get("type") or "")

    def handle_endtag(self, tag):
        if tag == "script":
            self.capture = False

    def handle_data(self, data):
        if self.capture:
            try:
                raw = json.loads(data)
                self.items.extend(raw if isinstance(raw, list) else raw.get("@graph", [raw]))
            except (ValueError, AttributeError):
                pass


def zhaopin_detail(result, html, related):
    """Read only the public listing, never infer a posting from search cards or a login shell."""
    from bs4 import BeautifulSoup, Comment, NavigableString
    from urllib.parse import urljoin

    doc = BeautifulSoup(html, "html.parser")
    for hidden in doc.select("script, style, template, noscript, [hidden], [aria-hidden=true]"):
        hidden.decompose()
    title = doc.title.get_text(" ", strip=True) if doc.title else ""
    parts = re.fullmatch(r"(.+?)招聘_(.+?)招聘\s*[-_－]\s*智联招聘", title)
    headings = doc.find_all("h1")
    if not parts or len(headings) != 1:
        return result
    role, company = (x.strip() for x in parts.groups())
    compact = lambda s: re.sub(r"\s+", "", s).casefold()
    h1 = headings[0]
    if compact(h1.get_text()) != compact(role):
        return result
    labels = [h for h in doc.select("h2, h3") if h.get_text(strip=True) == "职位描述"]
    if len(labels) != 1:
        return result
    description = labels[0]
    before, body = [], []
    for node in h1.next_elements:
        if node is description:
            break
        if node.name == "li":
            before.append(node)
    if not before:
        return result
    # Only split explicitly separated bases inside the existing location field.
    raw_location = "·".join(before[0].stripped_strings)
    cities = [p.strip(" ·") for p in re.split(r"[、，,；;/]", raw_location)]
    if not all(re.fullmatch(r"[\u4e00-\u9fff]{2,12}(?:[·-][\u4e00-\u9fff]{1,16})?", city)
               for city in cities):
        return result
    location = "、".join(dict.fromkeys(cities))
    for node in description.next_elements:
        if node.name in ("h2", "h3", "footer", "aside") or (node.name is None and str(node).strip() in
                ("工作地点", "公司信息", "职位福利", "职位发布者", "相似职位", "职位亮点", "点击查看地图")):
            break
        if isinstance(node, NavigableString) and not isinstance(node, Comment) and str(node).strip() != "职位描述":
            body.append(str(node))
    text = " ".join(" ".join(body).split())
    visible = doc.get_text(" ", strip=True)
    if "公司信息" not in visible or compact(company) not in compact(visible.split("公司信息",1)[1].split("相似职位")[0]):
        return result
    if len(text) < 50 or not market.AI_SIGNAL.search(role + " " + text) or market.UNSAFE.search(text):
        return result
    # Keep short source excerpts separate from full JD fields and ignore masked compensation.
    sections = re.split(r"(?:任职要求|岗位要求|任职资格|应聘条件|硬性要求|职位要求|任职条件)\s*[：:]?", text, maxsplit=1)
    summary = sections[0][:112].strip()
    if len(sections) == 2 and sections[1].strip():
        summary += " 要求摘录：" + sections[1].strip()[:96]
    if len(summary) < 12:
        return result
    result.update(status="detail", title=role, company=company, location=location, summary=summary)
    if len(sections) == 2 and len(sections[0].strip()) >= 15 and len(sections[1].strip()) >= 15:
        result.update(jd_description="原页摘录：" + sections[0].strip()[:112],
                      requirements="原页摘录：" + sections[1].strip()[:96])
    # Years in the same explicit header list as the verified base are source labels,
    # not inferred from salary, company age or body text.
    experience_tags = []
    for node in before[1:]:
        if node.parent is not before[0].parent:
            continue
        tag = re.sub(r"\s+", "", " ".join(node.stripped_strings))
        band = re.fullmatch(r"(\d{1,2})[-~至–—～](\d{1,2})年", tag)
        bound = re.fullmatch(r"(\d{1,2})年(?:及)?(?:以上|以下)", tag)
        if ((band and 0 <= int(band[1]) <= int(band[2]) <= 50)
                or (bound and 0 <= int(bound[1]) <= 50)):
            experience_tags.append(tag)
    experience_tags = list(dict.fromkeys(experience_tags))
    if len(experience_tags) == 1:
        label = "原页工作经验标签：" + experience_tags[0]
        prior = result.get("requirements")
        result["requirements"] = (prior + "；" if prior else "原页摘录：") + label
    if related is not None:
        for link in doc.find_all("a", href=True):
            if not market.AI_SIGNAL.search(link.get_text(" ", strip=True)):
                continue
            url = market.canonical("zhaopin", urljoin(result["url"], link["href"]))
            if url and market.identity(url) != market.identity(result["url"]):
                related.append(dict(platform="zhaopin", url=url))
    return result


def parse_detail(raw, html, related=None):
    result = dict(raw, status="unverified")
    if re.search("验证码|安全验证|请稍候|请完成验证|captcha|访问受限", html[:16000], re.I):
        return dict(result, status="blocked")
    if market.BLOCKED.search(html):
        return dict(result, status="closed")
    parser = Metadata()
    parser.feed(html)
    listings = [item for item in parser.items if isinstance(item, dict) and item.get("@type") == "JobPosting"]
    if not listings and raw.get("platform") == "zhaopin":
        return zhaopin_detail(result, html, related)
    if len(listings) != 1:
        return result
    jd = listings[0]
    locations = jd.get("jobLocation")
    if not isinstance(locations, list):
        locations = [locations]
    cities = []
    for place in locations:
        address = place.get("address") if isinstance(place, dict) else None
        city = address.get("addressLocality") if isinstance(address, dict) else None
        if isinstance(city, str) and city.strip() and not market.UNSAFE.search(city.strip()):
            cities.append(city.strip())
    location = "、".join(dict.fromkeys(cities))
    company = (jd.get("hiringOrganization") or {}).get("name")
    text = " ".join(unescape(re.sub(r"<[^>]*>", " ", jd.get("description") or "")).split())
    if not text or not company or not jd.get("title") or not location:
        return result
    result.update(status="detail", title=jd["title"], company=company,
                  location=location, summary=text[:85])
    sections = re.split(r"(?:任职要求|岗位要求|任职资格|应聘条件)\s*[：:]?", text, maxsplit=1)
    if len(sections) == 2:
        result.update(jd_description=sections[0].strip(), requirements=sections[1].strip())
    elif isinstance(jd.get("qualifications"), str):
        result.update(jd_description=text, requirements=jd["qualifications"])
    salary = jd.get("baseSalary")
    if isinstance(salary, dict) and isinstance(salary.get("value"), dict):
        pay = salary["value"]
        if all(pay.get(k) for k in ("minValue", "maxValue", "unitText")) and salary.get("currency"):
            result["salary_range"] = f"{pay['minValue']}-{pay['maxValue']} {salary['currency']}/{pay['unitText']}"
    end = jd.get("validThrough")
    if end:
        result["expires_at"] = end + "T23:59:59+08:00" if len(end) == 10 else end
    return result


def crawl(items, discover_related=False):
    policies, last = {}, {}
    queue = list(items[:40])
    seen = {market.identity(item["url"]) for item in queue}
    extra = 0
    for index in range(40):
        if index >= len(queue):
            break
        entry = queue[index]
        key = entry["platform"]
        url = market.canonical(key, entry["url"])
        if not url:
            raise ValueError("unknown source or listing path")
        origin = "https://" + urlsplit(url).netloc
        row = dict(platform=key, url=url, checked_at=datetime.now(market.TZ).isoformat())
        try:
            if origin not in policies:
                policies[origin] = None
                rules = RobotFileParser()
                rules.parse(read_page(origin + "/robots.txt").splitlines())
                policies[origin] = rules
                last[origin] = time.monotonic()
            policy = policies[origin]
            if not policy or not policy.can_fetch(AGENT, url):
                print(key, "skip: unavailable or disallowed", file=sys.stderr)
                continue
            delay = max(5, policy.crawl_delay(AGENT) or 0)
            rate = policy.request_rate(AGENT)
            if rate:
                delay = max(delay, rate.seconds / max(rate.requests, 1))
            if delay > 60:
                continue
            time.sleep(max(0, last[origin] + delay - time.monotonic()))
            last[origin] = time.monotonic()
            related = [] if discover_related else None
            page = read_page(url)
            record = parse_detail(row, page, related)
            if record["status"] == "unverified" and key == "zhaopin":
                # Diagnostic counts only. No source body, URLs, user data or challenge values in logs.
                print(key, "missing detail signals", {
                    "title": "招聘_" in page, "h1": "<h1" in page,
                    "description": "职位描述" in page, "company": "公司信息" in page,
                }, file=sys.stderr)
            if record["status"] == "blocked":
                policies[origin] = None
            try:
                clean = market.validate(record, datetime.now(market.TZ))
            except (ValueError, TypeError, KeyError, AttributeError):
                print(key, "skip: invalid detail", file=sys.stderr)
                continue
            yield clean
            for suggestion in related or []:
                identity = market.identity(suggestion["url"])
                if extra >= 8 or index >= 32:
                    break
                if identity not in seen:
                    seen.add(identity)
                    # Check the same domain policy and throttling as any other direct URL.
                    queue.insert(min(len(queue), 32 + extra), suggestion)
                    extra += 1
                    break
        except HTTPError as exc:
            policies[origin] = None
            print(key, "stop: HTTP", exc.code, file=sys.stderr)
            if exc.code in (401, 403, 429):
                yield dict(row, status="blocked")
        except (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError) as exc:
            policies[origin] = None
            print(key, "skip:", type(exc).__name__, file=sys.stderr)


def update(items):
    path = market.LOCAL
    path.parent.mkdir(exist_ok=True, parents=True)
    with (path.parent / "index.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        now = datetime.now(market.TZ)
        previous = json.loads((path if path.exists() else market.SEED).read_text(encoding="utf8"))
        new = market.merge(previous, items, now)
        archive = path.with_name("job_history.json")
        saved = json.loads(archive.read_text(encoding="utf8")) if archive.is_file() else {}
        history = market.history(saved, previous + items, now)
        with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf8") as backup:
            json.dump(history, backup, ensure_ascii=False)
            backup.flush()
            os.fsync(backup.fileno())
        os.replace(backup.name, archive)
        with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf8") as f:
            json.dump(new, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name, path)
        fresh = [r for r in new if market.fresh(r, now)]
        return {"received": len(items), "history": len(history), "eligible": len(fresh), "excluded": len(new) - len(fresh),
                "by_platform": {s: sum(r["platform"] == s for r in fresh) for s in market.SITES}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-urls", action="store_true")
    args = parser.parse_args()
    incoming = json.load(sys.stdin)
    if args.check_urls:
        incoming = list(crawl(incoming))
        if not incoming:
            sys.exit("No verifiable response; snapshot unchanged")
    print(json.dumps(update(incoming), ensure_ascii=False))
