"""Tie a role exploration to public market signals and private, user-reported outcomes."""
import re
from collections import Counter

import experience
import market
import seeker

# These are prompts for an exercise, never universal hiring criteria.
GUIDES = {
    "产品": ("从场景选择到效果验证", "用一个功能说明为何做、如何取舍、上线后用什么指标验证。"),
    "运营": ("从问题分类到干预复查", "选一组反馈，解释如何分类、采取什么动作、怎样检查改进。"),
    "算法": ("从样本设计到实验解释", "给出基线、样本切分和失败例，说明如何排除数据泄漏。"),
    "研发": ("从功能实现到可靠交付", "用一个项目说明调用路径、超时处理和效果或性能测试。"),
}
TERMS = ("评测", "数据分析", "SQL", "Python", "Java", "Go", "Agent", "智能体", "用户调研",
         "大模型", "工作流", "原型", "多模态", "推理", "后训练", "标注", "检索", "推荐系统",
         "项目管理", "需求分析", "跨团队", "深度学习", "模型训练", "实验", "策略", "前端", "后端")
INTERVIEWS = {"interview1", "interview2", "hr"}


def signals(text):
    return [term for term in TERMS if re.search(r"(?<![a-z])" + term + r"(?![a-z])", text, re.I)]


def record(job, status, when):
    """A transition is self-report. Never infer application or rejection from a click."""
    history = job.setdefault("outcomes", [])
    if not history and job.get("status") and job.get("status") != "saved":
        history.append({"status": job["status"], "at": job.get("updated_at"), "source": "previous_status"})
    if job.get("status") != status:
        history.append({"status": status, "at": when, "source": "user",
                        "material_version": (job.get("materials") or {}).get("generated_at")})
        job["outcomes"] = history[-50:]
    job.update(status=status, updated_at=when)


def progress(user):
    counts = Counter()
    for job in user.get("jobs", []):
        stages = {event["status"] for event in job.get("outcomes", [])} | {job.get("status")}
        for key in ("applied", "offer", "rejected"):
            counts[key] += int(key in stages)
        counts["interview"] += int(bool(INTERVIEWS & stages))
    return {key: counts[key] for key in ("applied", "interview", "offer", "rejected")}


def evidence_map(user):
    result = {}
    for item in user.get("evidence", []):
        if not item.get("id"):
            continue
        for term in signals(" ".join(str(item.get(k) or "") for k in ("action", "result", "skills"))):
            result.setdefault(term, item["id"])
    return result


def assessment(job, user):
    title = job.get("title", "")
    body = " ".join(job.get(k) or "" for k in ("jd_text", "summary", "jd_description", "requirements"))
    if job.get("jd_kind") == "user_text" and job.get("jd_text"):
        body = job["jd_text"]
    family = market.family(title, body)
    terms = signals(body)
    evidence = evidence_map(user)
    overlap = [k for k in terms if k in evidence]
    missing = [k for k in terms if k not in evidence]
    profile = user.get("career_profile") or {}
    conflicts, flags = experience.evaluate(job, experience.profile_years(user))
    criteria = job.get("jd_text") or job.get("requirements") or job.get("summary") or ""
    education = profile.get("education")
    if education in {"本科", "大专"} and re.search("硕士(?:研究生)?(?:及以上|以上|起步)", criteria) and not re.search("本科或硕士|本科及以上", criteria):
        conflicts.append("学历不满足硕士及以上的要求")
    for clause in re.split("[，,。；;\n]", criteria):
        if re.search("优先|加分|可放宽|不限|或以上者佳", clause):
            continue
        if re.search("在读|在校|届|校招|硕士|本科|每周|需有|须有|需用|要求|必须", clause):
            flags.append(clause.strip()[:80])
    stage = job.get("status")
    exercise = GUIDES.get(family, ("", "选择一项关键职责，用真实经历说明个人行动和结果。"))[1]
    if stage == "rejected":
        exercise = "复盘这次被追问的一个问题，区分对方明确反馈和自己的猜测。"
    elif stage == "offer":
        exercise = "对照最初目标，核实实际职责、成长机会和工作条件。"
    elif stage in INTERVIEWS:
        exercise = "准备面试追问。" + exercise
    elif stage == "applied":
        exercise = "已投递，先准备一段可追问的经历。" + exercise
    if missing and stage not in {"rejected", "offer"}:
        exercise += " 可先核实「" + missing[0] + "」有没有真实例子。"
    return {"family": family, "conflicts": list(dict.fromkeys(conflicts)), "check": list(dict.fromkeys(flags))[:4],
            "evidence_links": [{"term": t, "id": evidence[t]} for t in overlap[:5]],
            "missing": missing[:4], "exercise": exercise, "terms": terms}


def briefing(user, rows, now, limit=3):
    """Search locally on return. Never send a user's profile to an external search engine."""
    profile = user.get("career_profile") or {}
    memory = user.get("career_memory") or {}
    def confirmed(key):
        slot = memory.get(key)
        return str(slot.get("value") or "") if isinstance(slot, dict) else ""
    roles = (profile.get("target_roles") or [q for q in re.split("[、,，]", confirmed("target_role")) if q])[:8]
    cities = "、".join(profile.get("cities", [])) or confirmed("target_city")
    saved = user.get("jobs", [])
    existing = {market.identity(j.get("source_url")) for j in saved}
    years = experience.profile_years(user)
    matched = set()
    seen = set()
    filtered = {"experience": 0, "saved": 0, "conflict": 0}
    candidates = []
    counts = Counter()
    for query in roles:
        for item in market.matching(rows, query, cities, market.SITES, now):
            key = market.identity(item["url"])
            if key in matched:
                continue
            matched.add(key)
            if experience.evaluate(item, years)[0]:
                filtered["experience"] += 1
                continue
            seen.add(item["url"])
            fit = assessment(item, user)
            counts.update(fit["terms"])
            if key in existing or fit["conflicts"]:
                filtered["saved" if key in existing else "conflict"] += 1
                continue
            item.update(assessment=fit, query=query)
            candidates.append(item)
    def career_stage(item):
        return int(years == 0 and bool(experience.student_role(item)))

    candidates.sort(key=lambda item: (career_stage(item), len(item["assessment"]["evidence_links"]),
                                     item["match_kind"] == "关键词命中", item["retrieved_at"]), reverse=True)
    focus = sorted(saved, key=lambda j: j.get("updated_at") or "", reverse=True)
    latest = focus[0] if focus else None
    examples = [v for v in seeker.CATALOG["sources"].values() if v.get("status") == "reference_only"
                and not experience.evaluate({**v, "summary": v["note"]}, years)[0]
                and v["url"] not in seen and (not cities or any(c in ("不限","全国") or c in v["location"] for c in cities.split("、")))
                and any(market.cohort_match(q, v["title"] + v["note"]) and market.relevance(q, v["title"], v["note"]) for q in roles)]
    reason = None
    if not candidates:
        if not roles:
            reason = "no_role"
        elif not matched:
            reason = "no_match" if any(market.local_details(rows, cities, market.SITES, now)) else "no_details"
        elif not seen:
            reason = "experience"
        elif not filtered["conflict"]:
            reason = "saved"
        else:
            reason = "conflict"
    return {"roles": roles, "cities": cities, "sample_size": len(seen), "examples": examples[:3],
            "empty_reason": reason, "filtered": filtered,
            "signals": [{"term": k, "count": v} for k, v in counts.most_common(5)],
            "catalog_version": seeker.CATALOG["version"], "candidates": candidates[:limit],
            "progress": progress(user),
            "next": dict(job_id=latest["id"], title=latest["title"], status=latest["status"],
                         **assessment(latest, user)) if latest else None}
