import asyncio
from datetime import datetime, timedelta
import json
import unittest
from unittest.mock import patch

import career_loop
import daily_market
import main
import market


class MarketCoverage(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(market.TZ)

    def row(self, i, city="上海", title="AI产品经理", **changes):
        return dict(dict(platform="zhaopin", url=f"https://www.zhaopin.com/jobdetail/CC{i}.htm",
                         title=title, company="示例科技", location=city, summary="负责产品设计",
                         status="detail", checked_at=(self.now - timedelta(hours=3)).isoformat()), **changes)

    def test_balanced_primary_slots_even_with_a_full_discovery_queue(self):
        known = [self.row(10 * i + j, city, "AI" + family)
                 for i, city in enumerate(daily_market.CITIES) for j, family in enumerate(market.FAMILIES)]
        new = [self.row(i + 100) for i in range(40)]
        with patch.object(market, "snapshot", return_value=known):
            diagnostics = {}
            links = daily_market.revisit(new, 11, diagnostics=diagnostics)
        self.assertEqual(diagnostics["primary_new_links"], 12)
        self.assertEqual(diagnostics["planned_known_by_city_family"], daily_market.coverage(known))
        self.assertEqual(len(links), 40)
        self.assertEqual(links[0]["url"], new[0]["url"])
        self.assertEqual({x["url"] for x in links[12:32]}, {x["url"] for x in known})
        self.assertTrue(all(set(group.values()) == {1} for group in daily_market.coverage(known).values()))

    def test_no_resurrection_and_rotation_when_discovery_empty(self):
        closed = self.row(0, status="closed", checked_at=self.now.isoformat())
        known = [closed, self.row(0), self.row(1), self.row(2, title="AI产品实习生"), self.row(3, "苏州")]
        with patch.object(market, "snapshot", return_value=known):
            first = daily_market.revisit([], 1)
            second = daily_market.revisit([], 2)
            repeated = daily_market.revisit([known[1], known[2], known[2]], 1)
        self.assertNotEqual(first[0], second[0])
        for batch in (first, second, repeated):
            self.assertEqual(len(batch), 3)
            self.assertEqual({r["url"] for r in batch}, {r["url"] for r in known[2:]})
            self.assertTrue(all(set(r) == {"url", "platform"} for r in batch))

    def test_empty_reasons_are_local_deduplicated_and_time_bounded(self):
        profile = dict(target_roles=["AI产品经理", "AI产品"], cities=["上海"], years_experience=2, education="本科")
        user = dict(career_profile=profile)
        def brief(*rows):
            return career_loop.briefing(user, rows, self.now)
        r = self.row(1)
        self.assertEqual(brief(self.row(2, "深圳"), self.row(3, status="closed"),
                               self.row(4, checked_at=(self.now - timedelta(hours=49)).isoformat()),
                               self.row(5, expires_at=self.now.isoformat()))["empty_reason"], "no_details")
        self.assertEqual(brief(self.row(2, title="AI运营"))["empty_reason"], "no_match")
        intern = self.row(3, title="AI产品实习生")
        self.assertEqual(brief(intern)["empty_reason"], "experience")
        self.assertIsNone(brief(r)["empty_reason"])
        self.assertEqual(brief(r)["sample_size"], 1)
        user["jobs"] = [dict(id="1", source_url=r["url"], title=r["title"], status="saved")]
        self.assertEqual(brief(r, intern)["empty_reason"], "saved")
        result = brief(r, intern, self.row(4, requirements="硕士及以上"))
        self.assertEqual(result["empty_reason"], "conflict")
        self.assertEqual(result["filtered"], dict(saved=1, experience=1, conflict=1))
        self.assertEqual(result["candidates"], [])

    def test_provider_failure_is_distinct_from_year_filters(self):
        with patch.object(main, "JSEARCH_API_KEY", "test"), \
             patch.object(main, "current_market", return_value=[self.row(2, title="AI产品实习生")]), \
             patch.object(main, "_jsearch_api_search", side_effect=RuntimeError), \
             patch.object(main, "_baidu_search_jobs", side_effect=TimeoutError):
            req = main.JobSearchRequest(query="AI产品经理", city="上海", years_experience=3)
            result = asyncio.run(main.search_jobs(req))
        self.assertEqual(result.jobs, [])
        self.assertEqual(result.query_analysis["index_experience_filtered"], 1)
        statuses = {p["provider"]: p["ok"] for p in result.query_analysis["providers"]}
        self.assertTrue(statuses.pop("daily_index"))
        self.assertIn("jsearch", statuses)
        self.assertFalse(any(statuses.values()))

    def test_external_source_cannot_invent_a_city(self):
        with patch.object(main, "JSEARCH_API_KEY", "test"), patch("urllib.request.urlopen") as fetch:
            data = [dict(job_city=city) for city in ("", "Shanghai", "深圳")]
            fetch.return_value.__enter__.return_value.read.return_value = json.dumps(dict(status="OK", data=data)).encode()
            result = main._jsearch_api_search("AI产品", "南京")
        self.assertEqual(result, [])
