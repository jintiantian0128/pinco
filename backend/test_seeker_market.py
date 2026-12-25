import asyncio
from datetime import datetime, timedelta
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import main
import market
import refresh_jobs
import seeker
from state_store import JsonFileStateStore


class SeekerMarketTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = JsonFileStateStore(str(Path(temp.name) / "state.json"), main.default_beta_state)
        state = main.default_beta_state()
        self.user = main.ensure_user(state, "campus-sample", "测试", "weapp")
        self.uid = self.user["profile"]["user_id"]
        self.token = main.issue_user_session(self.user)
        self.other = main.ensure_user(state, "other-sample", "测试乙", "weapp")["profile"]["user_id"]
        self.store.save(state)
        for obj, name, val in ((main, "_state_store", self.store), (market, "LOCAL", Path(temp.name) / "index.json"),
                               (market, "SEED", Path(temp.name) / "seed.json")):
            mock = patch.object(obj, name, val)
            mock.start()
            self.addCleanup(mock.stop)
        market.SEED.write_text("[]", encoding="utf8")
        self.now = datetime.now(market.TZ)
        self.job = dict(platform="zhaopin", url="https://www.zhaopin.com/jobdetail/CC100.htm?foo=bar",
                        title="AI产品实习生", location="武汉", company="示例公司", summary="实习，产品原型",
                        checked_at=self.now.isoformat(), status="detail")

    def test_catalog_refs_and_coverage(self):
        catalog = main.public_career_catalog()
        self.assertEqual({r["family"] for r in catalog["roles"]}, set(("产品", "运营", "算法", "研发")))
        for role in catalog["roles"]:
            self.assertTrue(role["trial"] and role["tradeoff"] and role["probe"])
            self.assertGreaterEqual(len(role["sources"]), 2)
            for key in role["sources"]:
                self.assertTrue(catalog["sources"][key]["url"].startswith("https://"))
        self.assertEqual(len(seeker.retrieve("我没实习，不知道适合做什么")), 4)
        self.assertEqual(seeker.retrieve("想了解推荐算法")[0]["name"], "推荐算法工程师")

    def test_memory_confirm_new_chat_edit_isolate_and_forget(self):
        quote = "我喜欢给社团活动做复盘"
        update = dict(key="interests", value=quote, confidence=0.94)
        main.persist_chat_turn(self.uid, quote, "好", memory_updates=[update])
        workspace = main.get_workspace(self.uid)
        self.assertEqual(workspace["memory_proposals"]["interests"]["value"], quote)
        self.assertNotIn(quote, main.build_agent_memory_context(main.get_agent_user_context(self.uid)))
        req = main.SeekerMemoryEdit(user_id=self.uid, key="interests", value=quote)
        with self.assertRaises(main.HTTPException):
            main.review_seeker_memory(req, "wrong")
        main.review_seeker_memory(req, self.token)
        prompt = {}
        def llm(messages, **kwargs):
            prompt.update(kwargs)
            return json.dumps({"response": "可以比较运营与产品。", "intent": "career_planning",
                "exploration_question": "哪一步最让你投入？你在哪个城市？",
                "profile_update": {"need_type": "career_planning", "ask_field": "target_role"}})
        with patch.object(main, "llm_chat_with_fallback", side_effect=llm):
            result = asyncio.run(main.chat(main.ChatRequest(user_id=self.uid, messages=[
                main.Message(role="user", content="我是应届生，没实习，不知道适合做什么")])))
        self.assertIn(quote, prompt["system_prompt"])
        self.assertIn("职业探索资料", prompt["system_prompt"])
        self.assertEqual(result.response.count("？"), 1)
        self.assertNotIn("目标岗位", result.response)
        self.assertNotIn(quote, main.build_agent_memory_context(main.get_agent_user_context(self.other)))
        req.value = "我更喜欢观察用户"
        main.review_seeker_memory(req, self.token)
        main.persist_chat_turn(self.uid, quote, "好", memory_updates=[update])
        self.assertEqual(main.get_workspace(self.uid)["career_memory"]["interests"]["value"], req.value)
        main.forget_career_memory(main.CareerMemoryForgetRequest(user_id=self.uid, key="interests"))
        self.assertNotIn(req.value, main.build_agent_memory_context(main.get_agent_user_context(self.uid)))
        self.assertFalse(main.get_workspace(self.uid)["memory_proposals"])

    def test_profile_consent_and_progress_refusal_are_independent(self):
        text = ("这是我的长期求职档案，请记住三项信息：工作年限是3年，"
                "目标岗位是AI产品经理，目标城市是上海。只确认你理解了什么，不要记录求职进度。")
        profile = {"years_experience": "3年", "target_role": "AI产品经理", "target_city": "上海"}
        result = {}
        suggestion = main.persist_chat_turn(
            self.uid, text, "收到", memory_result=result,
            memory_updates=[dict(key=k, value=v, confidence=1) for k, v in profile.items()],
            progress_suggestion={"milestone": "resume_completed"})
        self.assertTrue(result["memory_updated"])
        stored = self.store.load()["users"][self.uid]
        self.assertEqual({k: v["value"] for k, v in stored["career_memory"].items()}, profile)
        self.assertIsNone(suggestion)
        self.assertFalse(stored.get("agent_prompt_history"))

    def test_scoped_refusal_does_not_bypass_other_memory_refusals(self):
        for text in ("不要记录求职进度。目标城市上海。", "请记住上海，不要记录求职进度和城市。",
                     "请记住上海，但别保存城市，不要记录求职进度。",
                     "不要记住上海，不要记录求职进度。", "请记住上海，但不要记。"):
            with self.subTest(text=text):
                user = {}
                seeker.remember(user, dict(key="target_city", value="上海", confidence=1), text, "now")
                self.assertFalse(user.get("career_memory"))

    def test_no_unverified_or_sensitive_automatic_memory(self):
        user = {}
        for text, value in [("请记住我喜欢访谈", "擅长领导团队"), ("别记我喜欢画图", "喜欢画图"),
                            ("请记住我在产假", "产假"), ("岗位职责：整理错例", "整理错例")]:
            seeker.remember(user, dict(key="interests", value=value, confidence=1), text, "now")
        self.assertFalse(user.get("memory_proposals"))
        self.assertFalse(user.get("career_memory"))
        seeker.remember(user, dict(key="interests", value="喜欢访谈", confidence=1), "请记住我喜欢访谈", "now")
        self.assertEqual(user["career_memory"]["interests"]["value"], "喜欢访谈")

    def test_index_merge_closed_and_expiry(self):
        current = market.merge([], [self.job, self.job], self.now)
        self.assertEqual(len(current), 1)
        self.assertNotIn("?", current[0]["url"])
        closed = dict(self.job, status="closed")
        self.assertEqual(market.matching(market.merge(current, [closed], self.now), "AI产品", "", ["zhaopin"], self.now), [])
        self.assertFalse(market.fresh(current[0], self.now + timedelta(hours=49)))
        self.assertFalse(market.fresh(dict(current[0], expires_at=self.now.isoformat()), self.now))
        self.assertFalse(market.canonical("maimai", self.job["url"]))
        self.assertFalse(market.canonical("boss", "https://www.zhipin.com/web/passport/zp/security.html"))
        self.assertFalse(market.canonical("liepin", "https://www.liepin.com.evil.com/job/23.shtml"))

    def test_admin_and_cached_search(self):
        with patch.object(main, "PINCO_ADMIN_TOKEN", "admin-example"):
            with self.assertRaises(main.HTTPException):
                main.import_market([self.job], "wrong")
            main.import_market([self.job], "admin-example")
            with self.assertRaises(main.HTTPException):
                main.import_market([dict(self.job, location="")], "admin-example")
        with patch.object(main, "_baidu_search_jobs") as search:
            result = asyncio.run(main.search_jobs(main.JobSearchRequest(query="AI产品经理实习", city="武汉", platforms="zhaopin")))
            search.assert_not_called()
        self.assertEqual(result.total, 1)
        self.assertEqual(result.jobs[0].source_status, "indexed_detail")
        self.assertFalse(market.matching([self.job], "校招", "武汉", ["zhaopin"], self.now))
        self.assertFalse(market.matching([self.job], "产品", "北京", ["zhaopin"], self.now))

    def test_crawler_stops_at_gate_and_parses_only_jobposting(self):
        item = dict(platform="zhaopin", url=self.job["url"])
        for text, status in [("安全验证", "blocked"), ("该职位已暂停招聘", "closed"), ("搜索结果", "unverified")]:
            self.assertEqual(refresh_jobs.parse_detail(item, text)["status"], status)
        data = {"@type": "JobPosting", "title": "算法开发", "hiringOrganization": {"name": "示例科技"},
                "jobLocation": {"address": {"addressLocality": "杭州"}}, "description": "负责推荐排序"}
        html = '<script type="application/ld+json">' + json.dumps(data) + '</script>'
        with patch.object(refresh_jobs, "read_page", side_effect=["User-agent: *\nDisallow: /", html]) as fetch:
            self.assertFalse(list(refresh_jobs.crawl([item])))
            self.assertEqual(fetch.call_count, 1)
        with patch.object(refresh_jobs, "read_page", side_effect=["User-agent: *\nAllow: /", html]), patch.object(refresh_jobs.time, "sleep"):
            self.assertEqual(list(refresh_jobs.crawl([item]))[0]["location"], "杭州")

    def test_atomic_refresh_rejects_bad_batch(self):
        refresh_jobs.update([self.job])
        with self.assertRaises(ValueError):
            refresh_jobs.update([dict(self.job, status="closed"), dict(self.job, company="某公司")])
        self.assertEqual(market.snapshot()[0]["status"], "detail")

    def test_chat_campus_search(self):
        for text, query in [("帮我找北京大模型算法校招岗位", "大模型算法"), ("寻找武汉AI产品实习岗位", "AI产品实习")]:
            task = main.resolve_job_search_task({}, text, text)
            self.assertEqual(task["role"], query)
            self.assertIn(task["cohort"], ["校招", "实习"])


    def test_one_year_candidate_and_hard_requirement(self):
        inputs = {"inputs": {"city": "上海", "role": "AI产品经理"}}
        person = {"career_profile": {"years_experience": 1}}
        def score(summary):
            return main._task_job_match_score({"title": "AI产品经理", "location": "上海", "summary": summary}, inputs, person)[0]
        self.assertLess(score("硬性要求八年以上管理经验"), score("接受应届生"))
        self.assertEqual(score("要求三年经验优先"), score("接受应届生"))
        self.assertIsNone(main.detect_agentic_task_request("不要根据JD优化简历，我只想聊下心情"))
        self.assertEqual(main.detect_agentic_task_request("按这份JD改简历"), "jd_resume")

    def test_evidence_examples_do_not_promote_inflated_claims(self):
        ev = [{"id":"E1", "action":"参与客服知识库优化，标注120条问答，团队命中率从60%升至70%。"}]
        cases = ["主导客服知识库优化，带领20人团队", "客服知识库优化使转化率提升70%",
                 "主导客服知识库优化并负责全公司上线", "客服知识库优化，标注20条问答", "优化客服知识库，标注120人"]
        for line in cases + ["参与客服知识库优化，标注120条问答"]:
            draft = {"resume_bullets": [{"text": line, "evidence_ids": ["E1"]}]}
            self.assertEqual(bool(main._verify_resume_draft(draft, ev)["resume_bullets"]), line not in cases)

    def test_discovery_direct_links_and_city(self):
        for platform, path, heading in [
                ("zhaopin", "www.zhaopin.com/jobdetail/CC9.htm", "AI产品经理招聘_示例科技招聘 - 智联招聘"),
                ("boss", "www.zhipin.com/job_detail/aa.html", "「AI产品经理招聘」示例科技招聘 - BOSS直聘"),
                ("maimai", "maimai.cn/n/job/geo/-ab", "AI产品经理 - 示例科技 - 脉脉"),
                ("liepin", "www.liepin.com/job/123.shtml", "〖上海 AI产品经理招聘〗-示例科技上海招聘信息-猎聘")]:
            raw = [{"url": "https://" + path, "title": heading, "snippet": "工作地点：上海；岗位职责 产品规划"}]
            self.assertFalse(market.filtered_snippets(platform, raw, "杭州", set()))
            rows = market.filtered_snippets(platform, raw, "上海", set())
            jobs = main._jobs_from_search_results("AI产品经理", "上海", market.SITES[platform][0], rows)
            self.assertEqual(jobs[0].company, "示例科技")
            self.assertEqual(jobs[0].location, "上海")

    def test_shared_pool_and_alias_recall(self):
        titles = ["AI平台产品培训生", "产品经理（AI Coding）", "AI产品专家", "AI产品推广运营", "产品工程师（AI Coding）"]
        rows = [dict(self.job, title=t, location="上海、北京", summary="校招" if i < 2 else "社招",
                     url=f"https://www.zhaopin.com/jobdetail/CC{i}.htm") for i,t in enumerate(titles)]
        found = lambda q: {x["title"] for x in market.matching(rows, q, "上海", market.SITES, self.now)}
        self.assertEqual(found("AI产品"), set(titles[:3]))
        self.assertEqual(found("AI 产品经理 校招"), set(titles[:2]))
        self.assertEqual(found("AI运营"), {titles[3]})
        self.assertEqual(found("AI研发"), {titles[4]})

    def test_summary_and_salary_are_distinct_and_history_survives_closure(self):
        row = dict(self.job, jd_description="负责产品设计", requirements="需掌握 SQL", salary_range="15-25K")
        refresh_jobs.update([row])
        got = market.snapshot()[0]
        self.assertEqual(got["salary_range"], "15-25K")
        self.assertEqual(got["requirements"], row["requirements"])
        self.assertIsNone(market.validate(self.job,self.now)["salary_range"])
        archived = market.history({}, [row,dict(row,status="closed")],self.now)
        item = next(iter(archived.values()))
        self.assertEqual(item["status"], "closed")
        self.assertEqual(item["detail"]["jd_description"], row["jd_description"])
        self.assertEqual(market.merge([row], [], self.now+timedelta(days=20)), [])

    def test_authenticated_loop_and_isolation(self):
        from fastapi.testclient import TestClient
        client = TestClient(main.app)
        token = {"X-Pinco-Session":self.token}
        job = dict(self.job, title="AI产品专家",summary="AI 产品设计与评测，熟悉 SQL",requirements="本科及以上")
        refresh_jobs.update([job])
        path = "/api/v1/workspace/briefing"
        self.assertEqual(client.get(path,params={"user_id":self.other},headers=token).status_code,401)
        resp=client.post("/api/v1/workspace/profile",json=dict(user_id=self.uid,target_roles=["AI产品"],cities=["武汉"],years_experience=0),headers=token)
        self.assertEqual(resp.status_code,200)
        def brief():
            return client.get(path,params={"user_id":self.uid},headers=token).json()
        state=self.store.load()
        state["users"][self.uid]["evidence"]=[dict(id="e",action="做过SQL评测")]
        self.store.save(state)
        first=brief()
        self.assertEqual(first["sample_size"],1)
        self.assertTrue(first["candidates"][0]["assessment"]["evidence_links"])
        url="/api/v1/workspace/jobs"
        payload=dict(user_id=self.uid,title=job["title"],company=job["company"],source="智联",source_url=job["url"],summary=job["summary"])
        new=client.post(url,json=payload,headers=token).json()["job"]
        self.assertEqual(new["jd_text"],"")
        self.assertFalse(client.post(url,json=payload,headers=token).json()["created"])
        self.assertFalse(brief()["candidates"])
        url+="/"+new["id"]
        self.assertEqual(client.post(url+"/materials",json=dict(user_id=self.uid),headers=token).status_code,400)
        updated=client.put(url+"/jd",json=dict(user_id=self.uid,jd_text="产品职责，至少3年以上相关经验"),headers=token)
        self.assertEqual(updated.json()["job"]["jd_kind"],"user_text")
        self.assertTrue(brief()["next"]["conflicts"])
        for status in ("applied","applied","interview1","rejected"):
            result=client.post(url+"/status",json=dict(user_id=self.uid,status=status),headers=token)
            self.assertEqual(result.status_code,200)
        self.assertEqual(len(result.json()["job"]["outcomes"]),3)
        self.assertEqual(brief()["progress"],dict(applied=1,interview=1,offer=0,rejected=1))
        self.assertIn("复盘",brief()["next"]["exercise"])
        self.assertEqual(main.get_workspace(self.other)["jobs"],[])

    def test_zero_years_is_not_missing_and_explicit_forget_stops_matching(self):
        row=dict(self.job,title="AI产品专家",summary="至少3年以产品经验为主",requirements="需3年以上产品经验")
        refresh_jobs.update([row])
        for confirmed, count in [(False,1),(True,0)]:
            main.update_career_profile(main.CareerProfileRequest(user_id=self.uid,target_roles=["AI产品"],cities=["武汉"],years_experience=0,years_confirmed=confirmed))
            self.assertEqual(len(main.career_briefing(self.uid,self.token)["candidates"]), count)
        main.forget_career_memory(main.CareerMemoryForgetRequest(user_id=self.uid,key="target_role"))
        self.assertEqual(main.career_briefing(self.uid,self.token)["sample_size"],0)

    def test_workbench_filters_before_counts_search_and_recommendations(self):
        rows = [self.job, dict(self.job, url=self.job["url"].replace("100","101"),
                               title="AI产品经理", summary="仅限在读硕士，产品原型"),
                dict(self.job, url=self.job["url"].replace("100","102"),
                     title="AI产品专家", summary="3–5年产品经验，负责评测，带教实习生")]
        refresh_jobs.update(rows)
        main.update_career_profile(main.CareerProfileRequest(user_id=self.uid, target_roles=["AI产品"],
                                   cities=["武汉"], years_experience=5))
        brief = main.career_briefing(self.uid, self.token)
        self.assertEqual(brief["sample_size"], 1)
        self.assertEqual([job["title"] for job in brief["candidates"]], ["AI产品专家"])
        self.assertNotIn("原型", [x["term"] for x in brief["signals"]])
        with patch.object(main, "_baidu_search_jobs") as remote:
            result = asyncio.run(main.search_jobs(main.JobSearchRequest(
                query="AI产品", city="武汉", user_id=self.uid, platforms="zhaopin")))
        remote.assert_not_called()
        self.assertEqual([job.title for job in result.jobs], ["AI产品专家"])

    def test_social_case_not_a_live_result(self):
        main.update_career_profile(main.CareerProfileRequest(user_id=self.uid,target_roles=["AI产品"],cities=["上海"]))
        with patch.object(market,"snapshot",return_value=[]):
            brief=main.career_briefing(self.uid,self.token)
        self.assertTrue(brief["examples"])
        self.assertFalse(brief["candidates"])
        self.assertEqual(brief["sample_size"],0)

    def test_misattribution_is_not_evidence(self):
        ev=[dict(id="e",action="参与客服知识库优化，团队命中率从60%升至70%")]
        for text in ("个人优化客服知识库，命中率提升70%","参与客服知识库优化，命中率从70%提升至60%"):
            draft={"resume_bullets":[dict(text=text,evidence_ids=["e"])]}
            self.assertFalse(main._verify_resume_draft(draft,ev)["resume_bullets"])

    def test_follow_up_search_does_not_erase_other_opportunities(self):
        import career_loop
        graduate = {"career_profile": {"years_experience": 0, "years_confirmed": True}}
        for req in ("至少3年互联网产品经验", "2–5年相关经验", "需有3年以上产品经验"):
            self.assertTrue(career_loop.assessment({"requirements": req}, graduate)["conflicts"])
        for req in ("3年以上产品经验优先", "约1–2年经验", "本科及以上"):
            self.assertFalse(career_loop.assessment({"requirements": req}, graduate)["conflicts"])
        self.assertFalse(market.relevance("AI产品", "AI产品数据分析师", "负责数据看板"))
        self.assertFalse(market.relevance("AI产品", "AI产品设计师", "用户体验"))
