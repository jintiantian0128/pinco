"""Shared eligibility checks. Never delete student opportunities from the market index."""
import re
from urllib.parse import urlsplit


def profile_years(user):
    profile = user.get("career_profile") or {}
    years = profile.get("years_experience")
    return years if profile.get("years_confirmed", bool(years)) else None


def search_years(value):
    """Read a single experience value, never a graduation year or a job range."""
    if value in ("应届", "校招", "在校生"):
        return 0
    match = re.fullmatch(r"(\d{1,2}(?:\.\d+)?)\s*(?:年(?:以上|经验)?)?", str(value or "").strip())
    if match and float(match[1]) <= 50:
        return float(match[1])
    return None


def student_role(job):
    title = job.get("title") or ""
    if re.search(r"实习(?!经历|经验)|(?<![a-z])intern(?:ship|s)?(?![a-z])", title, re.I):
        return "实习"
    try:
        path = urlsplit(job.get("url") or job.get("source_url") or "").path
    except ValueError:
        path = ""
    if re.search(r"/intern(?:ship)?(?:/|$)", path, re.I):
        return "实习"
    body = "\n".join(job.get(k) or "" for k in ("summary", "jd_description", "requirements", "jd_text"))
    if re.search(r"(?:日常|暑期|寒假|转正|岗位类型[：:]?|招聘|招募|本岗位为)\s*实习(?!经历|经验)"
                 r"|(?:^|[，,。；;\n【])[^，,。；;\n]{0,30}(?:产品|算法|运营|开发|工程师|研发)实习生"
                 r"|(?:每周|至少|连续|全职|要求|需|能|可)\s*实习\s*(?:至少|满|不少于)?\s*[\d一二三四五六]"
                 r"|实习(?:周期|时长|时间|期)[：:为至少不少于\s]*\d+\s*个?月"
                 r"|(?:^|[，,。；;\n【])\s*实习(?:生|岗)?(?:$|[，,。；;\n】])", body):
        return "实习"
    if re.search(r"社招和校招|校招和社招|社招[/、兼]校招|校招[/、兼]社招", title):
        return None
    if (re.search(r"(?:校招|校园招聘)(?!系统|平台|工具)|\d{2}\s*届|应届(?!生?亦可|生?可投|生?优先)", title)
            or re.search(r"/campus(?:/|$)", path, re.I)
            or re.search(r"(?:仅限|限招|面向|须为|必须是|只招|限|要求)\s*(?:应届|在读|在校|\d{2,4}届)"
                         r"|(?:^|[，。；\n])\s*(?:\d{2,4}届|在读|在校)(?:本科|硕士|研究生|博士|大学生|生)"
                         r"|(?:校招|应届生)专属|(?:标注|批次[：:])\s*(?:\d{2,4})?校招", body)):
        return "校招或在读限定"
    return None


def evaluate(job, years):
    conflicts, checks = [], []
    stage = student_role(job)
    if stage and years is not None and years > 0:
        conflicts.append(f"{stage}岗位，与 {years:g} 年工作经验筛选条件不符")
    elif stage:
        checks.append("核对届别或在读条件")
    criteria = job.get("jd_text") or "。".join(dict.fromkeys(
        job.get(k) or "" for k in ("title", "requirements", "summary", "jd_description")))
    for clause in re.split(r"[，,。；;\n]", criteria):
        clause = clause.strip()
        if re.search("优先|加分|可放宽|不限|或以上者佳|应届生亦可", clause):
            continue
        # A tagged numeric band sets the search range. Keep approximate and preferred bands advisory.
        band = re.search(r"(?<!\d)(\d{1,2})\s*[-~至–—～]\s*(\d{1,2})\s*年", clause)
        lower = re.search(r"(?:至少|不少于|最低|要求|满)\s*(\d{1,2})\s*年|(?<!\d)(\d{1,2})\s*年(?:及)?以上", clause)
        upper = re.search(r"(?:不超过|最多)\s*(\d{1,2})\s*年|(?<!\d)(\d{1,2})\s*年(?:及)?以下", clause)
        tagged_band = band and re.fullmatch(r"(?:标签\s*)?" + re.escape(band[0]), clause)
        if not (band or lower or upper) or not (tagged_band or re.search("经验|年限|工作经历", clause)):
            continue
        lo = hi = None
        if band:
            lo = int(band[1])
            if "以上" not in clause:
                hi = int(band[2])
        else:
            if lower:
                lo = int(lower[1] or lower[2])
            if upper:
                hi = int(upper[1] or upper[2])
        if years is None or re.search("左右|约", clause):
            checks.append("需核实经验年限：" + clause[:60])
        elif lo is not None and years < lo:
            conflicts.append(f"岗位年限下限为 {lo} 年，当前为 {years:g} 年")
        elif hi is not None and years > hi:
            conflicts.append(f"岗位年限上限为 {hi} 年，当前为 {years:g} 年")
    return list(dict.fromkeys(conflicts)), list(dict.fromkeys(checks))
