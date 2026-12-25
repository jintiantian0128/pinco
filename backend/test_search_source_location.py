import io
import json
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient

import main
import market


class SearchSourceLocation(unittest.TestCase):
    def raw(self, key, snippet, company="示例科技"):
        return dict(url=f"https://www.zhaopin.com/jobdetail/{key}.htm",
                    title=f"AI产品经理招聘_{company}招聘 - 智联招聘", snippet=snippet)

    def test_live_snippet_locations_at_actual_route(self):
        items = [self.raw("M1", "工作地点：上海、北京；岗位职责：产品规划"),
                 self.raw("M2", "总部上海，培训地点：上海，工作地点：杭州；岗位职责：产品规划"),
                 self.raw("M3", "岗位职责：参与产品规划，培训在上海", company="上海珑京科技"),
                 self.raw("M4", "工作城市：深圳/北京；岗位职责：产品规划"),
                 self.raw("M5", "上海 岗位职责：产品规划"),
                 self.raw("M6", "Base：Beijing、Shanghai；岗位职责：产品规划")]
        api = TestClient(main.app)
        with patch.object(main, "current_market", return_value=[]), \
                patch.object(main, "JSEARCH_API_KEY", ""), \
                patch.object(main, "_baidu_search_jobs", return_value=items):
            for city, expected in (("上海", {"M1", "M6"}), ("北京", {"M1", "M4", "M6"}),
                                   ("上海、深圳", {"M1", "M4", "M6"}), ("杭州", {"M2"}),
                                   ("武汉", set()), ("全国", {"M1", "M2", "M3", "M4", "M5", "M6"}),
                                   ("不限", {"M1", "M2", "M3", "M4", "M5", "M6"})):
                with self.subTest(city=city):
                    response = api.post("/api/v1/jobs/search", json=dict(query="AI产品经理", city=city,
                                                                       platforms="zhaopin", refresh=True))
                    self.assertEqual(response.status_code, 200, response.text)
                    jobs = {j["url"].split("/")[-1].split(".")[0]:j for j in response.json()["jobs"]}
                    self.assertEqual(set(jobs), expected)
                    self.assertTrue(all(j["source_status"] == "listing_signals_verified" and j["posted_at"] is None for j in jobs.values()))
                    if "M1" in jobs:
                        self.assertEqual(jobs["M1"]["location"], "上海、北京")
                        self.assertEqual(jobs["M1"]["source_city"], "上海、北京")
                    if "M2" in jobs:
                        self.assertEqual(jobs["M2"]["location"], "杭州")
                    for key in ("M3", "M5"):
                        if key in jobs:
                            self.assertEqual(jobs[key]["location"], market.UNKNOWN_LOCATION)
                            self.assertIsNone(jobs[key]["source_city"])

    def test_known_liepin_original_title_before_normalization(self):
        raw = dict(url="https://www.liepin.com/job/123.shtml",
                   title="〖上海 AI产品经理招聘〗-示例科技上海招聘信息-猎聘", snippet="岗位职责：产品规划")
        self.assertFalse(market.filtered_snippets("liepin", [raw], "北京", set()))
        filtered = market.filtered_snippets("liepin", [raw], "上海", set())
        jobs = main._jobs_from_search_results("AI产品经理", "上海", "猎聘", filtered)
        self.assertEqual([(j.company, j.location) for j in jobs], [("示例科技", "上海")])
        self.assertFalse(market.filtered_snippets("liepin", [raw], "上海", {("liepin", "/job/123.shtml")}))

    def test_conflicting_location_signals_are_not_fused(self):
        raw = dict(url="https://www.liepin.com/job/123.shtml",
                   title="〖上海 AI产品经理招聘〗-示例科技上海招聘信息-猎聘", snippet="工作地点：北京；岗位职责：产品规划")
        repeated = self.raw("M9", "工作地点：上海；工作城市：北京；岗位职责：产品规划")
        agree = self.raw("M10", "工作地点：上海、北京；Base：Beijing、Shanghai；岗位职责：产品规划")
        self.assertFalse(market.filtered_snippets("liepin", [raw], "上海", set()))
        self.assertFalse(market.filtered_snippets("liepin", [raw], "北京", set()))
        self.assertFalse(market.filtered_snippets("zhaopin", [repeated], "上海、北京", set()))
        rows = market.filtered_snippets("liepin", [raw], "全国", set())
        jobs = main._jobs_from_search_results("AI产品经理", "全国", "猎聘", rows)
        self.assertEqual([job.location for job in jobs], [market.UNKNOWN_LOCATION])
        rows = market.filtered_snippets("zhaopin", [repeated, agree], "不限", set())
        jobs = main._jobs_from_search_results("AI产品经理", "不限", "智联招聘", rows)
        self.assertEqual([job.location for job in jobs], [market.UNKNOWN_LOCATION, "上海、北京"])

    def test_qualified_base_labels_and_unknown_country_are_not_job_locations(self):
        items = [self.raw("M11", "培训 Base：上海；岗位职责：产品规划"),
                 self.raw("M12", "总部 Base：上海；岗位职责：产品规划"),
                 self.raw("M13", "工作地点：上海；岗位职责：产品规划")]
        api = TestClient(main.app)
        with patch.object(main, "current_market", return_value=[]), \
                patch.object(main, "JSEARCH_API_KEY", ""), \
                patch.object(main, "_baidu_search_jobs", return_value=items):
            for city, expected in (("上海", {"M13"}), ("全国", {"M11", "M12", "M13"})):
                response = api.post("/api/v1/jobs/search", json=dict(query="AI产品经理", city=city,
                                                                      platforms="zhaopin", refresh=True))
                self.assertEqual(response.status_code, 200, response.text)
                jobs = {j["url"].split("/")[-1].split(".")[0]: j["location"] for j in response.json()["jobs"]}
                self.assertEqual(set(jobs), expected)
                for key in ("M11", "M12"):
                    if key in jobs:
                        self.assertEqual(jobs[key], market.UNKNOWN_LOCATION)
        self.assertFalse(market.location_matches(market.UNKNOWN_LOCATION + ", 上海", "上海"))

    def test_direct_remote_location_filter_does_not_accept_negation(self):
        for value in ("非远程", "不支持居家办公", "No remote", "远程-不支持远程", "远程、不支持远程"):
            self.assertFalse(market.location_matches(value, "远程"))
        self.assertTrue(market.location_matches("居家办公", "远程"))
        self.assertTrue(market.location_matches("Remote work", "远程"))
        self.assertTrue(market.location_matches("上海、不可远程", "上海、远程"))

    def test_jsearch_actual_city_and_country_only_at_actual_route(self):
        def item(key, city=None, country="China"):
            return dict(job_title="AI产品经理", employer_name="示例科技", job_city=city, job_country=country,
                        job_description="负责AI产品规划，工作职责与需求分析", job_apply_link=f"https://jobs.example.invalid/{key}",
                        job_offer_expiration_datetime_utc="2026-12-31T00:00:00Z")
        raw = [item("real", "Shanghai"), item("other", "Beijing"), item("unknown"), item("country-only", None, "上海")]
        def response(*args, **kwargs):
            return io.BytesIO(json.dumps(dict(status="OK", data=raw)).encode())
        api = TestClient(main.app)
        with patch.object(main, "current_market", return_value=[]), \
                patch.object(main, "JSEARCH_API_KEY", "fixture"), \
                patch.object(main, "translate_job_query", return_value="AI产品经理"), \
                patch.object(main, "_baidu_search_jobs", return_value=[]), \
                patch("urllib.request.urlopen", side_effect=response):
            for city, expected in (("上海", {"real"}), ("北京", {"other"}),
                                   ("上海、北京", {"real", "other"}), ("武汉", set()),
                                   (None, {"real", "other", "unknown", "country-only"})):
                with self.subTest(city=city):
                    result = api.post("/api/v1/jobs/search", json=dict(query="AI产品经理", city=city))
                    self.assertEqual(result.status_code, 200, result.text)
                    jobs = {job["url"].rsplit("/", 1)[-1]:job for job in result.json()["jobs"]}
                    self.assertEqual(set(jobs), expected)
                    self.assertTrue(all(j["source_status"] == "provider_listing" and j["posted_at"] is None for j in jobs.values()))
                    if "real" in jobs:
                        self.assertEqual(jobs["real"]["location"], "Shanghai, China")
                        self.assertEqual(jobs["real"]["source_city"], "Shanghai")
                    if "unknown" in jobs:
                        self.assertEqual(jobs["unknown"]["location"], market.UNKNOWN_LOCATION)
                        self.assertIsNone(jobs["unknown"]["source_city"])
                    if "country-only" in jobs:
                        self.assertEqual(jobs["country-only"]["location"], market.UNKNOWN_LOCATION)
                        self.assertIsNone(jobs["country-only"]["source_city"])
