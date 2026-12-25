import unittest
from datetime import datetime
from unittest.mock import patch
from fastapi.testclient import TestClient

import experience
import main
import market
import refresh_jobs


class ZhaopinExperienceLabels(unittest.TestCase):
    def row(self, key, labels=(), requirement="本科及以上学历，有独立交付智能客服产品和协同研发经验。", other_list=""):
        label_html = "".join(f"<li>{label}</li>" for label in labels)
        body = "岗位职责：设计企业问答助手，分析业务数据和评测数据，规划产品模块与迭代，负责推进客服产品用户体验和持续改进。"
        if requirement:
            body += "任职资格：" + requirement
        raw = dict(platform="zhaopin", url=f"https://www.zhaopin.com/jobdetail/CC{key}.htm",
                   checked_at=datetime.now(market.TZ).isoformat())
        html = f"""<title>AI产品经理招聘_示例科技招聘 - 智联招聘</title><h1>AI产品经理</h1>
        <ul><li>上海</li>{label_html}</ul>{other_list}
        <h2>职位描述</h2><div>{body}</div>
        <h2>工作地点</h2>办公楼<h2>公司信息</h2><a>示例科技</a>"""
        return market.validate(refresh_jobs.parse_detail(raw, html), datetime.now(market.TZ))

    def test_label_keeps_original_excerpt_and_does_not_invent_other_fields(self):
        normal = self.row("001")
        senior = self.row("002", ("6-10年", "10-15K"))
        self.assertEqual(senior["jd_description"], normal["jd_description"])
        self.assertEqual(senior["summary"], normal["summary"])
        self.assertEqual(senior["requirements"], normal["requirements"] + "；原页工作经验标签：6-10年")
        self.assertIsNone(senior["salary_range"])
        for years in (0, 3, 5):
            self.assertTrue(experience.evaluate(senior, years)[0])
        for years in (6, 10):
            self.assertFalse(experience.evaluate(senior, years)[0])
        self.assertTrue(experience.evaluate(senior, None)[1])
        only_label = self.row("003", ("6–10年",), requirement=None)
        self.assertEqual(only_label["requirements"], "原页摘录：原页工作经验标签：6–10年")
        self.assertIsNone(only_label["jd_description"])

    def test_missing_ambiguous_or_invalid_header_does_not_infer_years(self):
        for labels in ((), ("10-20K", "公司成立于2022年", "成立6-10年"),
                       ("6-10年优先",), ("10-6年",), ("50-60年",), ("3-5年", "6-10年")):
            with self.subTest(labels=labels):
                row = self.row("004", labels, other_list="<ul><li>6-10年</li></ul>")
                self.assertNotIn("原页工作经验标签", row["requirements"])
                self.assertFalse(experience.evaluate(row, 0)[0])
        conflicting = self.row("005", ("6-10年",), requirement="3-5年工作经验，具备独立交付智能客服产品与协同研发能力。")
        self.assertIn("3-5年工作经验", conflicting["requirements"])
        self.assertIn("原页工作经验标签：6-10年", conflicting["requirements"])
        for years in (3, 6):
            self.assertTrue(experience.evaluate(conflicting, years)[0])

    def test_explicit_single_bound_labels_preserve_real_limits(self):
        lower = self.row("009", ("6年及以上",))
        upper = self.row("010", ("3年以下",))
        self.assertIn("原页工作经验标签：6年及以上", lower["requirements"])
        self.assertIn("原页工作经验标签：3年以下", upper["requirements"])
        for row, outside, inside in ((lower, 5, 6), (upper, 4, 3)):
            self.assertTrue(experience.evaluate(row, outside)[0])
            self.assertFalse(experience.evaluate(row, inside)[0])

    def test_actual_job_search_filters_labels_without_guessing_unknown_years(self):
        senior = self.row("006", ("6-10年",))
        mid = self.row("007", ("3-5年",))
        unknown = self.row("008", ("10-20K", "公司成立6-10年"))
        rows = market.merge([], [senior, mid, unknown], datetime.now(market.TZ))
        api = TestClient(main.app)
        with patch.object(main, "current_market", return_value=rows), \
                patch.object(main, "JSEARCH_API_KEY", ""), \
                patch.object(main, "_baidu_search_jobs", return_value=[]) as discover:
            for years, expected in ((0, [unknown]), (3, [mid, unknown]), (5, [mid, unknown]),
                                    (6, [senior, unknown]), (10, [senior, unknown])):
                with self.subTest(years=years):
                    response = api.post("/api/v1/jobs/search", json=dict(query="AI产品", city="上海", platforms="zhaopin",
                            years_experience=years, refresh=True))
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.json()["total"], len(expected))
                    self.assertEqual({job["url"] for job in response.json()["jobs"]}, {row["url"] for row in expected})
                    self.assertTrue(all(job["source_status"] == "indexed_detail" for job in response.json()["jobs"]))
        self.assertEqual(discover.call_count, 5)
