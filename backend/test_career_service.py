"""HTTP and retrieval regressions with isolated state and deterministic providers."""
from datetime import timedelta
import json
import os
from unittest import TestCase
from unittest.mock import patch

from fastapi.testclient import TestClient

import career_service as service
import daily_market
import main
import market
import seeker
import test_seeker_market


class CareerServiceTests(TestCase):
    def setUp(self):
        test_seeker_market.SeekerMarketTests.setUp(self)
        self.client = TestClient(main.app, headers={"X-Pinco-Session": self.token})
        self.path = "/api/v1/workspace/briefing"
        self.jobs = [dict(self.job, title="AI产品经理", summary="负责评测和需求分析", requirements="3-5年工作经验",
                          url=self.job["url"].replace("CC100", "CC10"+str(n))) for n in range(1, 6)]
        stub = patch.object(market, "snapshot", return_value=[self.job, *self.jobs])
        stub.start()
        self.addCleanup(stub.stop)

    def brief(self):
        result = self.client.get(self.path, params={"user_id": self.uid})
        self.assertEqual(result.status_code, 200)
        return result.json()

    def test_watch_filters_persists_and_isolates(self):
        profile = dict(user_id=self.uid, target_roles=["AI产品"], cities=["武汉"], years_experience=5)
        self.assertEqual(self.client.post("/api/v1/workspace/profile", json=profile).status_code, 200)
        data = self.brief()
        self.assertEqual(data["sample_size"], 5)
        self.assertEqual(len(data["notices"]), 3)
        for n in data["notices"]:
            self.assertNotIn("实习", n["title"])
            self.assertEqual(self.client.post(self.path, json=dict(user_id=self.uid, seen=n["id"])).status_code, 200)
        self.assertEqual(len(self.brief()["notices"]), 2)
        self.assertEqual(self.client.post(self.path, json=dict(user_id=self.other, watch=False)).status_code, 401)
        self.client.post(self.path, json=dict(user_id=self.uid, watch=False))
        self.assertFalse(self.brief()["notices"])
        self.assertFalse(self.brief()["watch"])

    def test_empty_brief_to_search_keeps_profile_and_city(self):
        profile = dict(user_id=self.uid, target_roles=["AI产品经理"], cities=["武汉"], years_experience=1,
                       years_confirmed=True)
        self.assertEqual(self.client.post("/api/v1/workspace/profile", json=profile).status_code, 200)
        data = self.brief()
        self.assertEqual(data["empty_reason"], "experience")
        self.assertEqual(data["filtered"]["experience"], 6)
        req = dict(user_id=self.uid, query=data["roles"][0], city=data["cities"], refresh=True)
        with patch.object(main, "JSEARCH_API_KEY", ""), patch.object(main, "_baidu_search_jobs", return_value=[]):
            def search(**changes):
                response = self.client.post("/api/v1/jobs/search", json={**req, **changes})
                self.assertEqual(response.status_code, 200)
                return response.json()
            self.assertEqual(search()["query_analysis"]["index_experience_filtered"], 6)
            self.assertEqual(search(years_experience=4, city="南京")["total"], 0)
            self.assertEqual(search(years_experience=4)["total"], 5)
        self.assertEqual(self.brief()["empty_reason"], "experience")

    def test_correct_intern_search_to_social(self):
        user = {"active_agent_task": {"type": "job_search", "role": "AI产品实习",
                "cohort": "实习", "city": "上海", "years": "校招"}}
        text = "请帮我找上海AI产品岗位，5年经验，不要实习"
        task = main.resolve_job_search_task(user, text, text)
        self.assertNotIn("cohort", task)
        self.assertEqual(task["years"], "5年经验")
        self.assertEqual(task["role"], "AI产品")

    def test_unknown_target_does_not_block_graduate(self):
        profile = dict(user_id=self.uid, years_experience=0, years_confirmed=True)
        self.assertEqual(self.client.post("/api/v1/workspace/profile", json=profile).status_code, 200)
        data = self.brief()
        self.assertEqual(data["stage"], "graduate")
        self.assertEqual(data["roles"], [])
        self.assertEqual(data["candidates"], [])

    def test_due_survives_optout_and_duplicate_suggestion(self):
        job = dict(id="a", title="研发", status="interview1")
        reminder = dict(id="r", job_id="a", due_at=self.now.isoformat(), note="复盘", status="pending")
        user = dict(jobs=[job], career_reminders=[reminder])
        for watch in (False, True):
            feed = service.feed(dict(user, career_watch=watch), [], self.now)
            self.assertEqual(feed["stage"], "interview")
            self.assertEqual([n["kind"] for n in feed["notices"]], ["due"])
        job.update(status="offer")
        self.assertEqual(service.stage(user), "offer")

    def test_open_exploration_and_coaching(self):
        guide = service.guidance("我是应届生，没实习，不知道适合做什么", {}, [], self.now)
        self.assertEqual({r["family"] for r in guide["directions"]}, {"产品","运营","算法","研发"})
        for role in seeker.CATALOG["roles"]:
            g = service.guidance(role["name"] + "面试", {}, [], self.now)
            d = g["directions"][0]
            self.assertEqual(d["role"], role["name"])
            self.assertTrue(d["interview"] and d["growth"] and d["reference_url"].startswith("https://"))
            self.assertEqual(d["sample_size"], 0)
            self.assertIn(service.CASES["kind"], service.context(g))
        self.assertIsNone(service.guidance("我求职不顺，先听我说", {}, [], self.now))

    def test_grounding_city_years_and_freshness(self):
        rows = market.merge([], [*self.jobs,self.job], self.now)
        for city, age, size in [("武汉",0,5),("上海",0,0),("武汉",49,0)]:
            g = service.guidance("AI产品经理岗位", {}, rows, self.now+timedelta(hours=age), years=5, city=city)
            self.assertEqual(g["directions"][0]["sample_size"],size)

    def test_chat_and_jd_pass_material_to_model(self):
        with patch.object(main,"llm_chat_with_fallback",return_value=json.dumps(
            dict(response="可以先试一次",intent="career_planning",profile_update={"need_type":"career_planning"}))) as model:
            resp = self.client.post("/api/v1/chat",json=dict(user_id=self.uid,messages=[
                dict(role="user",content="我还不知道该投什么岗位。请先查看你已经掌握的我的职业画像、简历和对话记忆，给我一个初步判断。")]))
            self.assertEqual(resp.status_code,200)
            self.assertEqual(resp.json()["agent"]["guide"]["kind"],"explore")
            self.assertIn("职业判断材料",model.call_args.kwargs["system_prompt"])
        with patch.object(main,"llm_chat_with_fallback",return_value=json.dumps(
            dict(summary="评测",core_requirements=["评测"],hidden_requirements=["待确认"],
                 interview_focus=["数据"],salary_negotiation_tips=["咨询"])) ) as model:
            resp=self.client.post("/api/v1/jd/analyze",json=dict(user_id=self.uid,jd_text="AI产品经理，负责评测体系和产品方案设计"))
            self.assertEqual(resp.status_code,200)
            self.assertEqual(resp.json()["guide"]["kind"],"coach")
            self.assertIn("职业判断材料",model.call_args.args[0][0]["content"])

    def test_import_token_is_scoped(self):
        url="/api/v1/admin/market/import"
        with patch.dict(os.environ, PINCO_MARKET_IMPORT_TOKEN="import-only", PINCO_ADMIN_TOKEN="separate"):
            self.assertNotEqual(self.client.post(url,json=self.jobs).status_code,200)
            reply=self.client.post(url,json=self.jobs,headers={"X-Pinco-Market-Token":"import-only"})
            self.assertEqual(reply.status_code,200)
            self.assertEqual(reply.json()["received"],5)

    def test_discovery_limits_and_failure(self):
        calls=[]
        def search(query, city, platform, cap):
            calls.append((query,platform))
            self.assertIsNone(city)
            if platform=="zhaopin":
                return [self.job, self.job, {"url":"https://example.org"}]
            raise OSError("offline")
        links, failures=daily_market.discover(search,1,delay=lambda _:None)
        self.assertEqual(len(calls),4*len(market.SITES))
        self.assertEqual(failures,len(calls)-4)
        self.assertEqual(len(links),1)
