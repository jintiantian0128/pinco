import asyncio
from contextlib import ExitStack
import unittest
from unittest.mock import patch

import experience
import main


class ExperienceFilterTests(unittest.TestCase):
    def test_student_only_signals(self):
        for job in ({"title": "AI产品实习生"}, {"title": "Product Intern (AI)"},
                    {"title": "【2027校招】产品经理"}, {"title": "算法工程师（27届）"},
                    {"summary": "AI产品实习生，负责评测"}, {"summary": "仅限在校学生"}, {"requirements": "面向2027届毕业生"},
                    {"requirements": "在读本科生，每周实习4天"}, {"summary": "岗位类型：实习"},
                    {"url": "https://job.example.org/campus/position/1"}):
            for years in range(1, 6):
                self.assertTrue(experience.evaluate(job, years)[0], (job, years))
            for years in (None, 0):
                self.assertFalse(experience.evaluate(job, years)[0])

    def test_full_time_false_positives_and_boundaries(self):
        for text in ("产品实习经历优先", "带教实习生", "接受应届生", "本科（含应届博士）",
                     "3–5年经验", "5年以上产品经验", "经验不限", "1-3年经验优先",
                     "约1–3年经验", "公司成立于2022年", "实习及工作经历优先"):
            self.assertFalse(experience.evaluate({"title": "AI产品经理", "requirements": text}, 5)[0], text)
        for text in ("1-3年经验", "标签 1–3 年", "至少6年相关经验", "工作年限不超过3年", "6年及以上开发经验"):
            self.assertTrue(experience.evaluate({"requirements": text}, 5)[0], text)
        self.assertTrue(experience.evaluate({"requirements": "3–5年经验"}, 0)[0])
        self.assertIsNone(experience.profile_years({"career_profile": {"years_experience": 0}}))
        self.assertEqual(experience.search_years("5年经验"), 5)
        self.assertIsNone(experience.search_years("2027年"))
        self.assertIsNone(experience.search_years("3-5年"))

    def test_explicit_years_override_profile_before_limit_and_no_backfill(self):
        jobs = [main.JobResult(title=title, company="示例企业", location="上海", summary=summary,
                               url=f"https://jobs.example.org/{n}", source="测试", verified_source=True)
                for n, (title, summary) in enumerate([
                    ("AI产品实习生", "需求分析"), ("AI产品经理", "仅限在校生"),
                    ("AI产品经理（校招）", "原型设计"), ("AI产品经理", "3–5年经验，带教实习生")])]
        viewer = {"career_profile": {"years_experience": 5, "years_confirmed": True}}
        def find(**kwargs):
            req = main.JobSearchRequest(query="AI产品", user_id="test", platforms="liepin", limit=1, **kwargs)
            return asyncio.run(main.search_jobs(req)).jobs
        with ExitStack() as stack:
            for key, value in (("JSEARCH_API_KEY", ""), ("_baidu_search_jobs", lambda *a: []),
                               ("_jobs_from_search_results", lambda *a: jobs),
                               ("get_agent_user_context", lambda uid: viewer)):
                stack.enter_context(patch.object(main, key, value))
            if hasattr(main, "current_market"):
                stack.enter_context(patch.object(main, "current_market", return_value=[]))
            self.assertEqual(find()[0].url, jobs[3].url)
            self.assertEqual(find(years_experience=0)[0].url, jobs[0].url)
            self.assertEqual(find(ignore_profile_years=True)[0].url, jobs[0].url)
            self.assertEqual(find(years_experience=5)[0].url, jobs[3].url)
            self.assertEqual(find(years_experience=1), [])
            self.assertEqual(viewer["career_profile"]["years_experience"], 5)
