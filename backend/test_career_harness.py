import asyncio
import itertools
import json
import tempfile
import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

import main
import career_harness as h
import market
import market_admin
from state_store import JsonFileStateStore


def sample(city="上海", url="https://jobs.example/1"):
    return main.JobResult(title="AI产品经理", company="测试公司", source="测试源", location=city,
                          verified_source=True, summary="大模型知识库", url=url, retrieved_at=main.now_iso())


def result(*jobs):
    return SimpleNamespace(jobs=list(jobs), query_analysis={"ok": True})


def indexed_fixture(suffix, city="上海", title="AI产品经理", checked_at=None):
    now = datetime.now(market.TZ)
    row = market.validate(dict(platform="zhaopin", url=f"https://www.zhaopin.com/jobdetail/C10{suffix}.htm",
        status="detail", checked_at=checked_at or now.isoformat(), title=title,
        company="示例科技", location=city, summary="大模型知识库与产品设计"), now)
    job = main.JobResult(**market.matching([row], "AI产品", "", market.SITES, now)[0])
    return row, job


class HarnessTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = JsonFileStateStore(directory.name + "/state.json", main.default_beta_state)
        state = main.default_beta_state()
        user = main.ensure_user(state, "unit-qa", "qa", "weapp")
        self.uid = user["profile"]["user_id"]
        user["career_profile"] = {"target_roles": ["AI产品经理"], "cities": ["上海"],
                                  "years_experience": 3, "years_confirmed": True}
        user["evidence"] = [{"id": "ev", "action": "搭建知识库检索流程"}]
        self.store.save(state)
        self.token = "unit-only-" * 5
        for name, value in (("_state_store", self.store), ("PINCO_ADMIN_TOKEN", self.token)):
            mock = patch.object(main, name, value)
            mock.start()
            self.addCleanup(mock.stop)
        self.messages = []

    def say(self, message):
        self.messages.append(main.Message(id="m%d" % len(self.messages), role="user", content=message))
        res = asyncio.run(main.chat(main.ChatRequest(user_id=self.uid, messages=self.messages[:])))
        self.messages.append(main.Message(role="assistant", content=res.response))
        return res

    def current(self):
        return self.store.load()["users"][self.uid]["agent_tasks"][0]

    def plan(self, text="按我的背景推荐岗位并给出投递优先级"):
        kind = main.detect_agentic_task_request(text)
        with patch.object(main, "llm_chat_with_fallback", return_value=json.dumps({"steps":main.AGENTIC_TASK_PLANS[kind]})):
            return self.say(text)

    def test_all_sources_unavailable_keeps_same_task_and_query_retryable(self):
        self.plan("按我的背景推荐岗位并排序，想看1个岗位")
        task_id = self.current()["id"]
        unavailable = SimpleNamespace(jobs=[], query_analysis={"status": "sources_unavailable",
            "providers": [{"provider": "daily_index", "ok": True}, {"provider": "zhaopin", "ok": False}]})
        with patch.object(main, "search_jobs", return_value=unavailable) as search:
            reply = self.say("确认开始")
        failed=self.current()
        self.assertEqual(failed["status"],"failed")
        self.assertEqual(failed["failure"]["code"],"JOB_SOURCES_UNAVAILABLE")
        self.assertEqual(failed["search_checkpoint"]["tried"],[])
        self.assertIn("无法判断",reply.response)
        with patch.object(main,"search_jobs",return_value=result(sample())) as search:
            reply=self.say("重试")
        self.assertEqual(self.current()["id"],task_id)
        self.assertEqual(self.current()["status"],"completed")
        self.assertEqual(search.call_args.args[0].city,"上海")
        self.assertEqual(search.call_args.args[0].years_experience,3)
        self.assertNotIn("来源暂不可用",reply.response)

    def test_additional_source_failure_preserves_candidate_pool_and_scope(self):
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        unavailable = SimpleNamespace(jobs=[], query_analysis={"status":"sources_unavailable"})
        with patch.object(main,"llm_chat_with_fallback",return_value='{"action":"search","index":0}'), patch.object(
            main,"search_jobs",side_effect=[result(sample()),unavailable]) as search:
            reply=self.say("确认开始")
        task=self.current()
        self.assertEqual(task["status"],"completed")
        self.assertEqual(task["outcome"],"partial")
        self.assertTrue(task["outputs"]["search"]["source_incomplete"])
        self.assertEqual(len(task["outputs"]["search"]["tried"]),1)
        self.assertEqual(len(reply.search_results),1)
        self.assertIn("部分查询来源未完整返回",reply.response)
        self.assertEqual({c.args[0].city for c in search.call_args_list},{"上海"})

    def test_partial_empty_never_claims_complete_market_search(self):
        self.plan("按我的背景推荐岗位并排序，想看1个岗位")
        partial = SimpleNamespace(jobs=[],query_analysis={"status":"partial_no_qualified_candidates"})
        with patch.object(main,"llm_chat_with_fallback",return_value='{"action":"stop"}'), patch.object(main,"search_jobs",return_value=partial):
            reply=self.say("确认开始")
        self.assertEqual(self.current()["status"],"no_results")
        self.assertIn("不能判断市场没有岗位",reply.response)
    def test_all_permutations_only_canonical_order_accepted(self):
        for kind, template in main.AGENTIC_TASK_PLANS.items():
            for ordered in itertools.permutations(template):
                with patch.object(main, "llm_chat_with_fallback", return_value=json.dumps({"steps":ordered})):
                    plan, source = main._agent_task_plan_with_source(kind, {}, "test")
                self.assertEqual(source == "model_validated", list(ordered) == template)
                self.assertTrue(h.plan_ok({"steps": plan}, template))

    def test_negative_approval_cancel_and_stale_direct_api(self):
        self.plan()
        with patch.object(main, "search_jobs") as search, patch.object(main, "llm_chat_with_fallback") as llm:
            for msg in ("暂不确认", "我还没确认", "确认吗？", "先别重试", "不要继续任务", "确认开始（计划 00000000）"):
                self.say(msg)
                self.assertEqual(self.current()["status"], "awaiting_confirmation")
            task = self.current()
            self.say("不要执行计划")
            self.assertEqual(self.current()["status"], "cancelled")
            with self.assertRaises(main.HTTPException):
                asyncio.run(main.run_agent_task(task["id"], main.AgentTaskRunRequest(user_id=self.uid)))
            with self.assertRaises(main.HTTPException):
                main._save_agent_task(self.uid, task)
            search.assert_not_called()
            llm.assert_not_called()

    def test_scope_revisions_and_no_cross_task_approval(self):
        original = self.plan().agent["task"]["plan_code"]
        self.say("改成杭州")
        self.say("确认开始（计划 " + original + "）")
        self.assertEqual(self.current()["status"], "awaiting_confirmation")
        code = main.plan_code(self.current())
        with patch.object(main, "search_jobs", return_value=result(sample("杭州"))) as search:
            self.say("确认开始（计划 " + code + "）")
        self.assertEqual(search.call_args.args[0].city, "杭州")
        self.assertEqual(self.current()["outcome"], "met")

    def test_model_selects_next_tool_with_locked_city_and_years(self):
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        decisions = ['{"action":"search","index":1}', '{"action":"search","index":0}']
        with patch.object(main, "llm_chat_with_fallback", side_effect=decisions), patch.object(
                main, "search_jobs", side_effect=[result(sample("杭州")),result(sample()),result(sample(),sample(url="https://jobs.example/2"))]) as search:
            reply = self.say("确认开始。")
        self.assertEqual([c.args[0].query for c in search.call_args_list], ["AI产品经理","大模型产品经理","人工智能产品经理"])
        self.assertEqual({c.args[0].city for c in search.call_args_list}, {"上海"})
        self.assertEqual({c.args[0].years_experience for c in search.call_args_list}, {3})
        self.assertEqual(len(reply.search_results), 2)
        self.assertEqual(self.current()["outcome"], "met")
        self.assertIn("补充检索", reply.response)

    def test_natural_multicity_agent_plan_persists_or_and_filters(self):
        self.plan("按我的背景推荐岗位并排序，上海或北京均可，想看2个岗位")
        self.assertEqual(self.current()["inputs"]["city"],"上海、北京")
        a=sample("上海","https://jobs.example/city-a"); b=sample("北京","https://jobs.example/city-b"); wrong=sample("杭州","https://jobs.example/city-wrong")
        with patch.object(main,"current_market",return_value=[]),patch.object(main,"search_jobs",return_value=result(a,b,wrong)) as search,patch.object(main,"llm_chat_with_fallback",return_value='{"action":"stop"}'):
            reply=self.say("确认开始")
        self.assertEqual(search.call_args.args[0].city,"上海、北京")
        self.assertEqual({j["url"] for j in reply.search_results},{a.url,b.url})
        self.assertEqual(self.current()["inputs"]["city"],"上海、北京")

    def test_negative_city_revision_waits_then_accepts_multicity_same_task(self):
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        original=self.current()["id"]
        self.say("不要上海")
        self.assertEqual(self.current()["id"],original)
        self.assertEqual(self.current()["inputs"]["city"],"")
        self.assertTrue(self.current()["inputs"]["city_needs_confirmation"])
        self.assertEqual(self.current()["status"],"awaiting_confirmation")
        with patch.object(main,"search_jobs") as search,patch.object(main,"llm_chat_with_fallback") as model:
            self.say("确认开始")
            search.assert_not_called();model.assert_not_called()
        self.assertEqual(self.current()["next_input"],"city")
        a=sample("北京","https://jobs.example/beijing");b=sample("杭州","https://jobs.example/hangzhou")
        with patch.object(main,"current_market",return_value=[]),patch.object(main,"search_jobs",return_value=result(a,b)) as search:
            reply=self.say("北京、杭州")
        self.assertEqual(search.call_args.args[0].city,"北京、杭州")
        self.assertEqual(self.current()["id"],original)
        self.assertEqual(self.current()["inputs"]["city"],"北京、杭州")
        self.assertEqual({j["location"] for j in reply.search_results},{"北京","杭州"})

    def test_missing_city_plan_accepts_multicity_after_confirmation(self):
        state=self.store.load();state["users"][self.uid]["career_profile"]["cities"]=[];self.store.save(state)
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        tid=self.current()["id"]
        with patch.object(main,"search_jobs") as search:
            self.say("确认开始");search.assert_not_called()
        self.assertEqual(self.current()["next_input"],"city")
        with patch.object(main,"current_market",return_value=[]),patch.object(main,"search_jobs",return_value=result(sample("上海","https://jobs.example/a"),sample("北京","https://jobs.example/b"))) as search:
            reply=self.say("上海、北京")
        self.assertEqual(search.call_args.args[0].city,"上海、北京")
        self.assertEqual(self.current()["id"],tid)
        self.assertEqual({j["location"] for j in reply.search_results},{"上海","北京"})

    def test_multicity_agent_task_keeps_real_source_alias_and_excludes_country_unknown(self):
        state = self.store.load()
        state["users"][self.uid]["career_profile"]["cities"] = ["上海", "深圳"]
        self.store.save(state)
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        self.assertEqual(self.current()["inputs"]["city"], "上海、深圳")
        alias = sample("Shanghai, China", "https://jobs.example/alias").model_copy(update={"source_status":"provider_listing", "source_city":"Shanghai"})
        index_row, index = indexed_fixture("C5INDEX", "深圳·南山区")
        country = sample("Beijing, 上海", "https://jobs.example/country").model_copy(update={"source_status":"provider_listing", "source_city":"Beijing"})
        missing = sample("地点见来源页, 上海", "https://jobs.example/missing").model_copy(update={"source_status":"provider_listing"})
        wrong = sample("杭州", "https://jobs.example/wrong").model_copy(update={"source_status":"listing_signals_verified"})
        with patch.object(main, "current_market", return_value=[index_row]), patch.object(main, "search_jobs", return_value=result(alias,index,country,missing,wrong)) as search, \
                patch.object(main, "llm_chat_with_fallback", return_value='{"action":"stop"}'):
            reply = self.say("确认开始")
        self.assertEqual(search.call_args.args[0].city, "上海、深圳")
        task = self.current()
        self.assertEqual(task["status"], "completed")
        self.assertEqual(task["outcome"], "met")
        self.assertEqual({j["url"] for j in reply.search_results}, {alias.url,index.url})
        verified = task["outputs"]["verify"]["verified_jobs"]
        self.assertEqual({j["url"] for j in verified}, {alias.url,index.url})
        self.assertTrue(all("地点符合你的选择" in j["match_reasons"] for j in verified))
        self.assertEqual(task["outputs"]["verify"]["rejected_count"], 3)

    def test_city_or_remote_task_uses_broad_search_and_then_filters(self):
        state = self.store.load()
        state["users"][self.uid]["career_profile"]["cities"] = ["上海", "远程"]
        self.store.save(state)
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        self.assertEqual(self.current()["inputs"]["city"], "上海、远程")
        local_row, local = indexed_fixture("C5LOCAL", "上海")
        remote_row, remote = indexed_fixture("C5REMOTE", "居家办公")
        wrong_row, wrong = indexed_fixture("C5WRONG", "杭州")
        with patch.object(main, "current_market", return_value=[local_row,remote_row,wrong_row]), patch.object(main, "search_jobs", return_value=result(local,remote,wrong)) as search, \
                patch.object(main, "llm_chat_with_fallback", return_value='{"action":"stop"}'):
            reply = self.say("确认开始")
        self.assertIsNone(search.call_args.args[0].city)
        verified = self.current()["outputs"]["verify"]["verified_jobs"]
        self.assertEqual({j["url"] for j in verified}, {local.url,remote.url})
        self.assertEqual({j["url"] for j in reply.search_results}, {local.url,remote.url})

    def test_untrusted_action_not_executed_and_no_false_completion(self):
        self.plan()
        with patch.object(main, "llm_chat_with_fallback", return_value='{"action":"apply","city":"北京"}'), \
                patch.object(main, "search_jobs", return_value=result(sample("杭州"))) as search:
            reply = self.say("确认开始")
        self.assertEqual(search.call_count, 1)
        self.assertEqual(self.current()["status"], "no_results")
        self.assertIn("决策失败", reply.response)
        self.assertNotIn("杭州", str(reply.agent))
        self.assertEqual(main.get_agent_task_metrics(self.token)["completion_rate"], 0)

    def test_partial_results_and_operator_privacy(self):
        self.plan("按我的背景推荐岗位并排序，想看10个职位")
        with patch.object(main, "llm_chat_with_fallback", return_value='{"action":"stop"}'), \
                patch.object(main, "search_jobs", return_value=result(sample())):
            reply = self.say("确认开始")
        self.assertIn("仅核验通过 1", reply.response)
        data = main.get_career_skills(self.token)
        self.assertEqual(data["outcomes"]["partial"], 1)
        raw = json.dumps(data["runs"], ensure_ascii=False)
        for secret in ("上海", "jobs.example", self.uid, self.current()["id"], "搭建知识库", "AI产品经理"):
            self.assertNotIn(secret, raw)
        self.assertIn("model_stop", raw)

    def test_retry_restores_checkpoint_and_masks_provider_errors(self):
        self.plan()
        with patch.object(main, "llm_chat_with_fallback", return_value='{"action":"search","index":0}'), \
                patch.object(main, "search_jobs", side_effect=[result(),RuntimeError("sensitive upstream detail"),result(sample())]) as search:
            first = self.say("确认开始")
            self.assertNotIn("sensitive", first.response)
            self.assertEqual(self.current()["status"], "failed")
            self.say("重试")
        self.assertEqual([c.args[0].query for c in search.call_args_list].count("AI产品经理"), 1)
        self.assertEqual(self.current()["status"], "completed")

    def test_resume_checkpoint_rechecks_current_market_before_budgeted_search(self):
        self.plan("按我的背景推荐岗位并排序，想看8个岗位")
        ar,a=indexed_fixture("A")
        br,b=indexed_fixture("B")
        cr,c=indexed_fixture("C")
        dr,d=indexed_fixture("D",title="AI产品经理旧描述")
        mr,missing=indexed_fixture("MISSING")
        er,e=indexed_fixture("E")
        ext=sample("上海","https://jobs.example/external").model_copy(update={"source_status":"provider_listing","source_city":"上海"})
        managed=sample("上海",e.url+"?tracking=old").model_copy(update={"source_status":"listing_signals_verified","source_city":"上海"})
        current=[ar,br,cr,dr,mr]
        updated_row,updated=indexed_fixture("D",title="AI产品经理新描述")
        gr,g=indexed_fixture("G")
        with patch.object(main,"current_market",side_effect=lambda *_:current), \
                patch.object(main,"search_jobs",side_effect=[result(a,b,c,d,missing,ext,managed),RuntimeError("synthetic interruption"),result(updated,g)]) as search, \
                patch.object(main,"llm_chat_with_fallback",side_effect=['{"action":"search","index":0}','{"action":"search","index":0}','{"action":"stop"}']):
            self.say("确认开始")
            self.assertEqual(self.current()["status"],"failed")
            self.assertEqual(len(self.current()["search_checkpoint"]["candidates"]),7)
            current[:]=[ar,dict(br,status="closed"),dict(cr,checked_at=(datetime.now(market.TZ)-timedelta(hours=49)).isoformat()),updated_row,dict(er,status="closed"),gr]
            reply=self.say("重试")
        self.assertEqual(search.call_count,3)
        task=self.current()
        self.assertEqual(task["status"],"completed")
        self.assertEqual(task["outcome"],"partial")
        got={j["url"]:j for j in reply.search_results}
        self.assertEqual(set(got),{a.url,ext.url,updated.url,g.url})
        self.assertEqual(got[updated.url]["title"],"AI产品经理新描述")
        self.assertNotIn("旧描述",str(reply.agent))
        self.assertTrue(any(t.get("event")=="checkpoint_revalidated" for t in task["trace"]))

    def test_failed_verify_rechecks_completed_rank_without_replaying_fetch(self):
        self.plan("按我的背景推荐岗位并排序，想看2个岗位")
        ar,a=indexed_fixture("FINAL-A")
        br,b=indexed_fixture("FINAL-B")
        with patch.object(main,"current_market",side_effect=[[ar,br],RuntimeError("synthetic inventory unavailable"),[ar,dict(br,status="closed")]]) as inventory, \
                patch.object(main,"search_jobs",return_value=result(a,b)) as search:
            first=self.say("确认开始")
            failed=self.current()
            self.assertEqual(failed["status"],"failed")
            self.assertEqual(failed["failure"]["step_id"],"verify")
            self.assertIn("rank",failed["outputs"])
            self.assertNotIn("verify",failed["outputs"])
            self.assertNotIn("synthetic inventory unavailable",first.response)
            self.assertNotIn(b.url,str(first.agent))
            reply=self.say("重试")
        self.assertEqual(search.call_count,1)
        self.assertEqual(inventory.call_count,3)
        self.assertEqual(self.current()["status"],"completed")
        self.assertEqual(self.current()["outcome"],"partial")
        self.assertEqual([j["url"] for j in reply.search_results],[a.url])
        self.assertNotIn(b.url,str(reply.agent))

    def test_current_admin_hidden_blocked_and_unverified_reject_even_external(self):
        rows=[]; candidates=[]
        now=datetime.now(market.TZ)
        for status in ("hidden","blocked","unverified"):
            row,job=indexed_fixture("STATE-"+status)
            history=market.history({},[row],now)
            record=history[market.identity(row["url"])]
            if status=="hidden": record["control"]="hidden"
            else: record["status"]=status
            rows.extend(market_admin.visible_index(history,now))
            candidates.extend([job.model_dump(),sample("上海",job.url+"?tracking=1").model_copy(update={"source_status":"listing_signals_verified","source_city":"上海"}).model_dump()])
        with patch.object(main,"current_market",return_value=rows):
            self.assertEqual(main._revalidate_market_candidates(candidates,"上海"),[])

    def test_external_candidates_require_current_nonnegative_evidence(self):
        now=datetime.now(market.TZ)
        cases=[
            ("fresh", "provider_listing", main.now_iso(), True),
            ("fresh-offset", "listing_signals_verified", now.isoformat(), True),
            ("old", "provider_listing", (now-timedelta(hours=49)).isoformat(), False),
            ("old-naive", "listing_signals_verified", (datetime.utcnow()-timedelta(days=5)).isoformat(), False),
            ("invalid", "provider_listing", "not-a-date", False),
            ("date-only", "provider_listing", now.date().isoformat(), False),
            ("missing", "provider_listing", None, False),
            ("future", "listing_signals_verified", (now+timedelta(hours=1)).isoformat(), False),
            ("expired", "expired", now.isoformat(), False),
            ("unreachable", "unreachable", now.isoformat(), False),
            ("legacy", "source_link_only", None, True),
        ]
        jobs=[sample("上海","https://jobs.example/"+name).model_copy(update={"source_status":status,
               "retrieved_at":observed, "source_city":"上海"}).model_dump() for name,status,observed,_ in cases]
        with patch.object(main,"current_market",return_value=[]):
            checked=main._revalidate_market_candidates(jobs,"上海")
        self.assertEqual({j["url"] for j in checked},{"https://jobs.example/"+n for n,_,_,keep in cases if keep})
        for j in checked:
            self.assertEqual(j["retrieved_at"],next(x["retrieved_at"] for x in jobs if x["url"]==j["url"]))

    def test_strict_query_does_not_expand(self):
        self.plan("按我的背景推荐岗位，只搜AI产品经理")
        with patch.object(main, "llm_chat_with_fallback") as llm, patch.object(main, "search_jobs", return_value=result()) as search:
            self.say("确认开始")
        self.assertEqual(search.call_count, 1)
        llm.assert_not_called()

    def test_missing_jd_waits_without_model_then_same_task_requires_confirmation(self):
        with patch.object(main,"llm_chat_with_fallback") as model:
            first=self.say("按这个JD改简历")
            task=self.current(); tid=task["id"]; old_code=main.plan_code(task)
            self.assertEqual(task["status"],"awaiting_input")
            self.assertEqual(task["next_input"],"jd_text")
            self.assertEqual(task["inputs"]["jd_text"],"")
            self.assertIn("真实岗位",first.response)
            for message in ("确认开始","继续任务","https://example.invalid/job","AI产品经理","还没有JD","[agent_jd_resume]", "[agent_jd_resume] 请帮我优化简历吧", "[agent_jd_resume] 我想转AI产品", "[agent_jd_resume] 客服知识库"):
                self.say(message)
                self.assertEqual(self.current()["id"],tid)
                self.assertEqual(self.current()["status"],"awaiting_input")
            body="负责知识库检索流程，要求掌握Python"
            self.say(body)
            self.assertEqual(self.current()["id"],tid)
            self.assertEqual(self.current()["status"],"awaiting_confirmation")
            self.assertEqual(self.current()["inputs"]["jd_text"],body)
            self.assertFalse(self.current()["outputs"])
            self.say("确认开始（计划 "+old_code+"）")
            self.assertEqual(self.current()["status"],"awaiting_confirmation")
            model.assert_not_called()
        draft=json.dumps({"resume_bullets":[{"text":"搭建知识库检索流程","evidence_ids":["ev"]}]})
        with patch.object(main,"llm_chat_with_fallback",side_effect=[draft,'{"keep":[0]}']) as model:
            reply=self.say("确认开始")
        self.assertEqual(self.current()["status"],"completed")
        self.assertEqual(model.call_count,2)
        prompt=str(model.call_args_list[0])
        self.assertIn(body,prompt)
        self.assertIn("搭建知识库检索流程",reply.response)

    def test_pure_command_with_old_resume_still_needs_jd(self):
        state=self.store.load(); user=state["users"][self.uid]; user["evidence"]=[]
        user["resume_memory"]={"text_excerpt":"搭建知识库检索流程","filename":"synthetic.txt"}
        self.store.save(state)
        with patch.object(main,"llm_chat_with_fallback") as model:
            self.say("[agent_jd_resume]")
            self.assertEqual(self.current()["next_input"],"jd_text")
            self.say("确认开始")
            model.assert_not_called()
        self.assertNotIn("verify",self.current()["outputs"])

    def test_real_short_jd_with_no_resume_follows_existing_evidence_gate(self):
        state=self.store.load(); user=state["users"][self.uid]; user["evidence"]=[]; user.pop("resume_memory",None); self.store.save(state)
        self.plan("针对这个JD改简历：负责客服知识库")
        self.assertEqual(self.current()["inputs"]["jd_text"],"负责客服知识库")
        with patch.object(main,"llm_chat_with_fallback") as model:
            self.say("确认开始")
            model.assert_not_called()
        self.assertEqual(self.current()["next_input"],"resume_or_evidence")

    def test_pure_revision_preserves_existing_jd_and_marker_body_accepted(self):
        self.plan("[agent_jd_resume]\n岗位职责：负责知识库检索")
        prior=self.current()
        with patch.object(main,"llm_chat_with_fallback") as model:
            for message in ("改一下","按这个JD改简历"):
                self.say(message)
                self.assertEqual(self.current()["id"],prior["id"])
                self.assertEqual(self.current()["inputs"]["jd_text"],prior["inputs"]["jd_text"])
            self.say("改成：岗位职责：负责客服产品设计")
            self.assertEqual(self.current()["id"],prior["id"])
            self.assertEqual(self.current()["status"],"awaiting_confirmation")
            self.assertIn("客服产品设计",self.current()["inputs"]["jd_text"])
            self.assertFalse(self.current()["outputs"])
            model.assert_not_called()

    def test_old_approved_bad_jd_direct_run_cannot_skip_context_guard(self):
        self.plan("针对这个JD改简历：要求掌握知识库检索")
        state=self.store.load(); user=state["users"][self.uid]; task=user["agent_tasks"][0]
        task["inputs"]["jd_text"]="按这个JD改简历"; task["inputs"].pop("jd_body_supplied",None)
        task["status"]="approved"; task["approved_at"]=main.now_iso()
        task["outputs"]={"context":{"jd_characters":8},"analyze":{"resume_bullets":[{"text":"旧坏草稿","evidence_ids":["ev"]}]},
            "verify":{"resume_bullets":[{"text":"旧坏草稿","evidence_ids":["ev"]}]}}
        for step in task["steps"][:3]: step["status"]="completed"
        self.assertEqual(main.safe_task_outputs(task),{})
        self.store.save(state)
        with patch.object(main,"llm_chat_with_fallback") as model:
            result=asyncio.run(main.run_agent_task(task["id"],main.AgentTaskRunRequest(user_id=self.uid)))
            model.assert_not_called()
        saved=self.current()
        self.assertEqual(saved["status"],"awaiting_input")
        self.assertEqual(saved["next_input"],"jd_text")
        self.assertFalse(saved["outputs"])
        self.assertNotIn("approved_at",saved)
        self.assertNotIn("旧坏草稿",str(result))

    def test_unrelated_career_chat_not_consumed_as_jd_material(self):
        with patch.object(main,"llm_chat_with_fallback",return_value=json.dumps({"response":"可以先明确面试目标","intent":"interview_preparation","next_action":"练习项目复盘","used_memory_keys":[],"memory_updates":[],"profile_update":{},"progress_suggestion":None})) as model:
            self.say("按这个JD改简历")
            task=self.current()
            self.say("我负责知识库，但是想转运营，该怎么准备面试？")
        self.assertEqual(self.current()["id"],task["id"])
        self.assertEqual(self.current()["status"],"awaiting_input")
        self.assertEqual(self.current()["inputs"]["jd_text"],"")
        self.assertGreaterEqual(model.call_count,1)

    def test_jd_plain_body_requires_explicit_job_evidence(self):
        for text in ("我负责知识库但想转运营", "面试应该怎么准备？", "我有三年设计经验",
                     "你能帮我确认职责吗？", "AI产品经理", "https://example.invalid/job",
                     "按JD改简历", "岗位职责：", "[agent_jd_resume]", "没有提供JD",
                     "[agent_jd_resume] 请帮我优化简历，突出产品设计能力",
                     "针对这个JD改简历：请优化一下，不要编造",
                     "[agent_jd_resume] 按这个JD改简历", "[agent_jd_resume] 客服知识库",
                     "[agent_jd_resume] 希望你帮我设计一个更好的简历",
                     "[agent_jd_resume] 我负责知识库，有三年经验", "[agent_jd_resume] 互联网公司", "任职要求：https://example.invalid/job", "岗位职责：暂无",
                     "[agent_jd_resume] 请给我建议", "针对这个JD改简历：我想先聊聊职业规划"):
            with self.subTest(text=text):
                self.assertFalse(main._extract_task_jd(text,allow_plain=True))
        for text in ("负责知识库检索流程", "任职要求：掌握Python",
                     "AI产品经理\n岗位职责：负责知识库", "[agent_jd_resume] 负责客服知识库",
                     "针对这个JD改简历：负责客服知识库", "JD要求：SQL", "[agent_jd_resume] 任职要求：SQL", "[agent_jd_resume] 本科及以上", "3年以上产品经验"):
            with self.subTest(text=text):
                self.assertTrue(main._extract_task_jd(text,allow_plain=True))

    def test_resume_repair_and_rejected_text_not_exposed(self):
        self.plan("针对这个JD改简历：要求掌握知识库检索")
        def draft(text):
            return json.dumps({"resume_bullets":[{"text":text,"evidence_ids":["ev"]}]})
        with patch.object(main, "llm_chat_with_fallback", side_effect=[draft("搭建知识库检索流程，提升90%"),draft("搭建知识库检索流程"),'{"keep":[0]}']) as model:
            reply = self.say("确认开始")
        self.assertEqual(model.call_count, 3)
        self.assertEqual(self.current()["status"], "completed")
        self.assertNotIn("90%", str(reply.agent))
        self.assertIn("rewrite", str(reply.agent))
        self.assertIn("搭建知识库", reply.response)

    def test_failed_resume_rewrite_is_not_marked_complete(self):
        self.plan("针对这个JD改简历：要求掌握知识库检索")
        with patch.object(main, "llm_chat_with_fallback", return_value='{"resume_bullets":[{"text":"搭建知识库检索流程，提升90%","evidence_ids":["ev"]}]}') as model:
            reply = self.say("确认开始")
        self.assertEqual(model.call_count, 2)
        self.assertEqual(self.current()["status"], "no_results")
        self.assertNotIn("90%", str(reply))
        self.assertIn("未通过", reply.response)

    def test_skill_auth_conflict_pause_and_resume(self):
        with self.assertRaises(main.HTTPException):
            main.get_career_skills("invalid")
        edit = main.SkillUpdate(guide="给出三项对照", enabled=False, version=1)
        self.plan()
        main.set_career_skill("job-research",edit,self.token)
        with self.assertRaises(main.HTTPException) as stale:
            main.set_career_skill("job-research",edit,self.token)
        self.assertEqual(stale.exception.status_code,409)
        with patch.object(main,"search_jobs") as search:
            self.assertIn("暂停", self.say("确认开始").response)
            search.assert_not_called()
        main.set_career_skill("job-research",main.SkillUpdate(version=2,enabled=True,guide=edit.guide),self.token)
        with patch.object(main,"search_jobs",return_value=result()), patch.object(main,"llm_chat_with_fallback",return_value='{"action":"stop"}') as llm:
            self.say("确认开始")
        self.assertIn(edit.guide,llm.call_args.kwargs["system_prompt"])
        self.assertEqual(self.current()["skill_versions"]["job-research"],3)

    def test_budget_fail_closed(self):
        self.plan()
        with patch.object(h, "RUN_SECONDS", 0), patch.object(main, "search_jobs") as search:
            self.say("确认开始")
            search.assert_not_called()
        self.assertEqual(self.current()["failure"]["code"], "BUDGET_LIMIT")

    def test_independent_reviewer_only_vetoes_and_never_sees_jd(self):
        self.plan("针对这个JD改简历：机密职位说明，负责知识库检索")
        draft = {"resume_bullets":[{"text":"负责搭建知识库检索流程", "evidence_ids":["ev"]},
                                   {"text":"搭建知识库检索流程", "evidence_ids":["ev"]}]}
        with patch.object(main, "llm_chat_with_fallback", side_effect=[
                json.dumps(draft), '{"keep":[1],"add":"虚构内容"}']) as llm:
            reply = self.say("确认开始")
        self.assertEqual(llm.call_count, 2)
        self.assertEqual(set(json.loads(llm.call_args.args[0][0]["content"])["claims"]), {"0", "1"})
        self.assertNotIn("机密职位说明", str(llm.call_args))
        self.assertNotIn("负责搭建", str(reply))
        self.assertNotIn("虚构内容", str(reply))
        self.assertIn("搭建知识库检索", reply.response)

    def test_all_surviving_resume_claims_reviewed_against_own_citations(self):
        state = self.store.load()
        evidence = [dict(id="ev-py", title="客服机器人", situation="后台接口项目", action="后台接口使用 Python 搭建客服机器人",
                         result="接口可用", metrics="", skills=["Python"]),
                    dict(id="ev-other", title="另一个项目", situation="另一项目场景", action="另一项目使用 Java 搭建客服机器人",
                         result="另一项目验证完成", skills=["Java"]),
                    dict(id="ev-private", title="未引用秘密项目", action="无关隐私事实")]
        state["users"][self.uid]["evidence"] = evidence
        self.store.save(state)
        self.plan("针对这个JD改简历：机密职位说明，负责客服机器人")
        claims = [dict(text="后台接口使用 Java 搭建客服机器人", evidence_ids=["ev-py"]),
                  dict(text="另一项目使用 Go 搭建客服机器人", evidence_ids=["ev-other"]),
                  dict(text="后台接口使用 Python 搭建客服机器人", evidence_ids=["ev-py"])]
        draft = {"resume_bullets": claims}
        self.assertEqual(main._verify_resume_draft(draft, evidence)["resume_bullets"], claims)
        with patch.object(main, "llm_chat_with_fallback", side_effect=[json.dumps(draft), '{"keep":[2],"add":"假证据"}']) as llm:
            reply = self.say("确认开始")
        self.assertEqual(llm.call_count, 2)
        review_text = llm.call_args.args[0][0]["content"]
        review = json.loads(review_text)
        self.assertEqual(review["claims"], {str(i):row for i,row in enumerate(claims)})
        self.assertEqual({e["id"] for e in review["evidence"]}, {"ev-py", "ev-other"})
        self.assertTrue(all(e["source_type"] == "confirmed_evidence" for e in review["evidence"]))
        self.assertTrue(all("situation" in e and "skills" in e for e in review["evidence"]))
        self.assertNotIn("机密职位说明", review_text)
        self.assertNotIn("未引用秘密项目", review_text)
        self.assertIn("该条 evidence_ids", llm.call_args.kwargs["system_prompt"])
        task = self.current()
        self.assertEqual(task["status"], "completed")
        self.assertEqual(task["outputs"]["verify"]["resume_bullets"], [claims[2]])
        self.assertEqual(len(task["outputs"]["verify"]["rejected_suggestions"]), 2)
        self.assertIn(claims[2]["text"], reply.response)
        for row in claims[:2]:
            self.assertNotIn(row["text"], str(reply.agent))
            self.assertNotIn(row["text"], reply.response)
        self.assertNotIn("假证据", str(reply))

    def test_reviewer_vetoes_all_claims_without_public_draft(self):
        self.plan("针对这个JD改简历：负责客服知识库")
        raw = "搭建知识库检索流程，使用 Java"
        draft = json.dumps({"resume_bullets":[{"text":raw,"evidence_ids":["ev"]}]})
        with patch.object(main, "llm_chat_with_fallback", side_effect=[draft, '{"keep":[]}']) as model:
            reply = self.say("确认开始")
        self.assertEqual(model.call_count, 2)
        task = self.current()
        self.assertEqual(task["status"], "no_results")
        self.assertEqual(task["outputs"]["verify"]["resume_bullets"], [])
        self.assertNotIn(raw, reply.response)
        self.assertNotIn(raw, str(reply.agent))
        self.assertIn("未通过", reply.response)

    def _review_failure_no_public_draft(self, review_answer, code):
        self.plan("针对这个JD改简历：要求掌握知识库检索")
        raw = "搭建知识库检索流程，使用 Java"
        draft = json.dumps({"resume_bullets":[{"text":raw,"evidence_ids":["ev"]}]})
        with patch.object(main, "llm_chat_with_fallback", side_effect=[draft, review_answer]) as model:
            reply = self.say("确认开始")
        self.assertEqual(model.call_count, 2)
        task = self.current()
        self.assertEqual(task["status"], "failed")
        self.assertEqual((task["failure"]["step_id"],task["failure"]["code"]), ("verify",code))
        self.assertNotIn("verify", task["outputs"])
        self.assertNotIn(raw, str(reply.agent))
        self.assertNotIn(raw, reply.response)

    def test_invalid_review_schema_fails_closed(self):
        self._review_failure_no_public_draft('{"keep":[true]}', "STEP_FAILED")

    def test_review_timeout_fails_closed(self):
        self._review_failure_no_public_draft(asyncio.TimeoutError(), "BUDGET_LIMIT")

    def test_oversized_review_payload_fails_before_model_and_never_surfaces_raw_draft(self):
        state = self.store.load()
        state["users"][self.uid]["evidence"][0]["action"] += "，" + "甲" * 14500
        self.store.save(state)
        self.plan("针对这个JD改简历：要求掌握知识库检索")
        raw = "搭建知识库检索流程"
        draft = json.dumps({"resume_bullets":[{"text":raw,"evidence_ids":["ev"]}]})
        with patch.object(main, "llm_chat_with_fallback", side_effect=[draft]) as model:
            reply = self.say("确认开始")
        self.assertEqual(model.call_count, 1)
        task = self.current()
        self.assertEqual(task["status"], "failed")
        self.assertEqual((task["failure"]["step_id"],task["failure"]["code"]), ("verify","BUDGET_LIMIT"))
        self.assertIn("review_payload_limit", str(task["trace"]))
        self.assertNotIn("verify", task["outputs"])
        self.assertNotIn(raw, str(reply.agent))
        self.assertNotIn(raw, reply.response)

    def test_empty_review_makes_no_call_and_uploaded_source_stays_unconfirmed(self):
        with patch.object(main, "llm_chat_with_fallback", return_value='{"keep":[0]}') as model:
            run = h.Run({}, [], model, str.strip)
            asyncio.run(run.review({"resume_bullets":[],"rejected_suggestions":[]}, []))
            model.assert_not_called()
            item = dict(text="后台接口使用 Python", evidence_ids=["ev-upload"])
            verified = {"resume_bullets":[item],"rejected_suggestions":[]}
            evidence = [dict(id="ev-upload", action=item["text"], source_type="uploaded_resume_unconfirmed")]
            asyncio.run(run.review(verified, evidence))
            self.assertEqual(model.call_count, 1)
            payload = json.loads(model.call_args.args[0][0]["content"])
            self.assertEqual(payload["evidence"][0]["source_type"], "uploaded_resume_unconfirmed")
            self.assertIn("待用户确认", model.call_args.kwargs["system_prompt"])
            self.assertEqual(verified["resume_bullets"], [item])

    def test_illegal_review_indices_cannot_modify_verified_rows(self):
        for keep in ([True], [1], ["0"], [0, 0]):
            with self.subTest(keep=keep), patch.object(main, "llm_chat_with_fallback", return_value=json.dumps({"keep":keep})) as model:
                item = dict(text="搭建知识库检索流程", evidence_ids=["ev"])
                checked = {"resume_bullets":[item], "rejected_suggestions":[]}
                run = h.Run({}, [], model, str.strip)
                with self.assertRaises(ValueError):
                    asyncio.run(run.review(checked, [dict(id="ev",action=item["text"])]))
                self.assertEqual(checked, {"resume_bullets":[item],"rejected_suggestions":[]})
                self.assertEqual(model.call_count, 1)

    def test_http_session_required_and_workspace_redaction(self):
        from fastapi.testclient import TestClient
        self.plan("针对这个JD改简历：不回传的岗位描述，负责知识库检索")
        task = self.current()
        state = self.store.load()
        user = state["users"][self.uid]
        session = main.issue_user_session(user)
        self.store.save(state)
        api = TestClient(main.app)
        path = "/api/v1/agent/tasks/" + task["id"]
        self.assertEqual(api.get(path, params={"user_id":self.uid}).status_code, 401)
        headers = {"X-Pinco-Session":session}
        response = api.get(path, params={"user_id":self.uid}, headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("inputs",response.json()["task"])
        self.assertNotIn("inputs",main.serialize_workspace(user)["agent_tasks"][0])
        self.assertEqual(api.post(path+"/run",json={"user_id":self.uid},headers=headers).status_code,409)
        self.assertNotEqual(api.get("/api/v1/admin/career-skills").status_code,200)

    def test_model_action_budget_and_no_duplicate_expansion(self):
        self.plan("按我的背景推荐岗位，给出投递优先级，想看6个岗位")
        with patch.object(main, "search_jobs", return_value=result()) as search, \
                patch.object(main,"llm_chat_with_fallback",return_value='{"action":"search","index":0}') as model:
            self.say("确认开始")
        self.assertEqual(search.call_count, 3)
        self.assertEqual(model.call_count, 2)
        self.assertEqual(len({c.args[0].query for c in search.call_args_list}), 3)
        self.assertEqual(self.current()["status"], "no_results")
