import asyncio
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import main
from state_store import JsonFileStateStore


async def collect_sse(response):
    return [chunk.decode("utf-8") if isinstance(chunk, bytes) else str(chunk) async for chunk in response.body_iterator]


class ConversationAgentTests(unittest.TestCase):
    def test_chat_request_id_replays_completed_response_without_reexecuting_agent(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "chat-idempotency-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            store.save(state)
            request = main.ChatRequest(
                request_id="chat-recovery-001",
                user_id=user_id,
                messages=[main.Message(id="user-1", role="user", content="帮我看看求职方向")],
            )
            calls = []

            async def fake_core(_request, on_response_chunk=None):
                calls.append(True)
                if on_response_chunk:
                    on_response_chunk("先看你的真实经历。")
                return main.ChatResponse(response="先看你的真实经历。")

            with patch.object(main, "_state_store", store), patch.object(main, "_chat_core_uncached", side_effect=fake_core):
                first = asyncio.run(main._chat_core(request))
                replayed_chunks = []
                second = asyncio.run(main._chat_core(request, on_response_chunk=replayed_chunks.append))
                record = store.load()["users"][user_id]["chat_request_records"]["chat-recovery-001"]

        self.assertEqual(calls, [True])
        self.assertEqual(first.response, second.response)
        self.assertEqual("".join(replayed_chunks), first.response)
        self.assertEqual(record["status"], "completed")

    def test_chat_request_id_rejects_reuse_for_a_different_user_turn(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "chat-idempotency-conflict-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["chat_request_records"] = {
                "chat-recovery-002": {
                    "fingerprint": "different-fingerprint", "status": "completed",
                    "updated_at_epoch": main.time.time(), "response": {"response": "old"},
                }
            }
            store.save(state)
            request = main.ChatRequest(
                request_id="chat-recovery-002", user_id=user_id,
                messages=[main.Message(role="user", content="换一个完全不同的问题")],
            )
            with patch.object(main, "_state_store", store):
                with self.assertRaises(main.HTTPException) as conflict:
                    asyncio.run(main._chat_core(request))
        self.assertEqual(conflict.exception.status_code, 409)

    def test_chat_request_id_does_not_start_a_second_live_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "chat-idempotency-running-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            request = main.ChatRequest(
                request_id="chat-recovery-running", user_id=user_id,
                messages=[main.Message(role="user", content="帮我梳理简历")],
            )
            fingerprint_source = {
                "latest_user_message": "帮我梳理简历", "scenario": "general",
                "replace_from_message_id": None, "interview_mode": False,
                "interview_round": 0, "interview_position": None,
            }
            user["chat_request_records"] = {
                "chat-recovery-running": {
                    "fingerprint": main.hashlib.sha256(json.dumps(fingerprint_source, ensure_ascii=False, sort_keys=True).encode()).hexdigest(),
                    "status": "running", "updated_at_epoch": main.time.time(),
                }
            }
            store.save(state)
            with patch.object(main, "_state_store", store):
                with self.assertRaises(main.HTTPException) as pending:
                    asyncio.run(main._chat_core(request))
        self.assertEqual(pending.exception.status_code, 409)
        self.assertEqual(pending.exception.detail["code"], "CHAT_REQUEST_IN_PROGRESS")

    def test_community_author_choice_uses_generated_alias_or_user_supplied_nickname(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "community-author-device", "微信资料昵称", "weapp")
            user_id = user["profile"]["user_id"]
            store.save(state)
            with patch.object(main, "_state_store", store), patch.object(main, "COMMUNITY_USER_CONTENT_ENABLED", True):
                anonymous = main.create_community_post(main.CommunityPostCreateRequest(
                    user_id=user_id, title="匿名帖子", content="匿名内容", post_type="help",
                    author_mode="anonymous",
                ))["post"]
                public = main.create_community_post(main.CommunityPostCreateRequest(
                    user_id=user_id, title="公开帖子", content="公开内容", post_type="share",
                    author_mode="nickname", display_name="小明同学",
                ))["post"]

        self.assertRegex(anonymous["author"], r"^求职者-[A-F0-9]{4}$")
        self.assertEqual(anonymous["authorMode"], "anonymous")
        self.assertEqual(public["author"], "小明同学")
        self.assertEqual(public["authorMode"], "nickname")

    def test_admin_booking_list_is_token_protected_and_keeps_contact_consent(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            state["expert_bookings"] = [{
                "id": "booking-new",
                "created_at": "2026-10-10T10:00:00",
                "user_id": "private-user-id",
                "expert_owner_user_id": "private-expert-id",
                "candidate_alias": "匿名求职者 ABCD",
                "share_contact_with_expert": False,
                "contact_wechat": "should-not-leak",
                "status_code": "intent_submitted",
            }]
            store.save(state)
            with patch.object(main, "_state_store", store), patch.object(main, "PINCO_ADMIN_TOKEN", "admin-test-token"):
                with self.assertRaises(main.HTTPException) as denied:
                    main.list_admin_expert_bookings(None)
                result = main.list_admin_expert_bookings("admin-test-token")

        self.assertEqual(denied.exception.status_code, 403)
        self.assertEqual(len(result["bookings"]), 1)
        self.assertNotIn("user_id", result["bookings"][0])
        self.assertNotIn("contact_wechat", result["bookings"][0])

    def test_admin_cannot_confirm_unbound_expert_and_admin_list_exposes_current_safe_state(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            candidate = main.ensure_user(state, "admin-booking-candidate", "求职者微信名", "weapp")
            candidate_id = candidate["profile"]["user_id"]
            expert = state["experts"][0]
            expert["owner_user_id"] = None
            slot = expert["slots"][0]
            store.save(state)
            with patch.object(main, "_state_store", store), patch.object(main, "PINCO_ADMIN_TOKEN", "admin-test-token"):
                booking = main.create_booking(main.BookingCreateRequest(
                    user_id=candidate_id,
                    expert_id=expert["id"],
                    expert_name=expert["name"],
                    topic="简历诊断",
                    slot=slot,
                    desc="希望讨论项目经历",
                    consultation_type="chat",
                ))["booking"]
                listed = main.list_admin_expert_bookings("admin-test-token")["bookings"][0]
                with self.assertRaises(main.HTTPException) as unbound:
                    main.admin_decide_expert_booking(
                        booking["id"],
                        main.ExpertBookingDecisionRequest(decision="confirmed", confirmed_slot=slot),
                        "admin-test-token",
                    )
                state = store.load()
                next(item for item in state["expert_bookings"] if item["id"] == booking["id"])["expert_owner_user_id"] = "real-expert-user"
                store.save(state)
                confirmed = main.admin_decide_expert_booking(
                    booking["id"],
                    main.ExpertBookingDecisionRequest(decision="confirmed", confirmed_slot=slot),
                    "admin-test-token",
                )["booking"]

        self.assertFalse(listed["expert_account_bound"])
        self.assertNotIn("user_id", listed)
        self.assertNotIn("expert_owner_user_id", listed)
        self.assertEqual(unbound.exception.status_code, 409)
        self.assertIn("尚未绑定", unbound.exception.detail)
        self.assertEqual(confirmed["status_code"], "confirmed")
        self.assertEqual(confirmed["status"], "图文咨询中")

    def test_expert_availability_requires_future_beijing_datetime_slots(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            expert_user = main.ensure_user(state, "availability-picker-expert", "专家", "weapp")
            expert_user_id = expert_user["profile"]["user_id"]
            expert = state["experts"][0]
            # Use a user-owned expert rather than a curated demo profile, whose
            # slots are intentionally replenished by the catalogue seeder.
            expert["id"] = "expert-availability-picker-test"
            expert["owner_user_id"] = expert_user_id
            store.save(state)
            with patch.object(main, "_state_store", store):
                with self.assertRaises(main.HTTPException) as invalid:
                    main.update_expert_availability(
                        expert["id"], main.ExpertAvailabilityRequest(user_id=expert_user_id, slots=["下周找时间"])
                    )
                valid_slots = main.suggested_expert_slots(2)
                result = main.update_expert_availability(
                    expert["id"], main.ExpertAvailabilityRequest(user_id=expert_user_id, slots=valid_slots)
                )
                public_expert = next(
                    item for item in main.list_experts()["experts"] if item["id"] == expert["id"]
                )

        self.assertEqual(invalid.exception.status_code, 422)
        self.assertEqual(result["expert"]["slots"], valid_slots)
        self.assertEqual(public_expert["slots"], valid_slots)
        self.assertEqual(public_expert["nextSlot"], valid_slots[0])

    def test_failed_client_turn_is_synced_without_transient_error_and_can_be_edited(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "chat-recovery-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["messages"] = [
                {"id": "u-ok", "role": "user", "content": "我做过AI客服项目", "createdAt": "10:00"},
                {"id": "a-ok", "role": "assistant", "content": "我们继续拆这个项目。", "createdAt": "10:01"},
            ]
            store.save(state)
            client = [
                main.Message(id="u-ok", role="user", content="我做过AI客服项目"),
                main.Message(id="a-ok", role="assistant", content="我们继续拆这个项目。"),
                main.Message(id="u-failed", role="user", content="负责知识库召回和评估"),
                main.Message(id="temporary-error", role="assistant", content="模型断开，请稍后", transient=True),
                main.Message(id="u-continue", role="user", content="继续帮我完善"),
            ]

            with patch.object(main, "_state_store", store):
                context = main.sync_client_chat_history(user_id, client)
                saved = store.load()["users"][user_id]["messages"]
                self.assertTrue(any(item["id"] == "u-failed" for item in saved))
                self.assertFalse(any("模型断开" in item.get("content", "") for item in saved))
                self.assertTrue(any("负责知识库召回" in item["content"] for item in context))

                edited_client = [client[0], client[1], main.Message(
                    id="u-failed", role="user", content="负责知识库召回，并搭建离线评估集"
                )]
                edited_context = main.sync_client_chat_history(user_id, edited_client, "u-failed")

            saved = store.load()["users"][user_id]["messages"]
            self.assertEqual([item["id"] for item in saved], ["u-ok", "a-ok", "u-failed"])
            self.assertEqual(saved[-1]["content"], "负责知识库召回，并搭建离线评估集")
            self.assertIn("搭建离线评估集", edited_context[-1]["content"])

    def test_new_conversation_does_not_inherit_old_chat_or_job_search_task(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "chat-isolation-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["messages"] = [
                {"id": "old-u", "role": "user", "content": "帮我找AI产品经理岗位", "createdAt": "10:00"},
                {"id": "old-a", "role": "assistant", "content": "请补充工作城市。", "createdAt": "10:01"},
            ]
            user["active_agent_task"] = {"type": "job_search", "role": "AI产品经理", "city": "", "missing": ["工作城市或‘不限’"]}
            store.save(state)
            fresh_client = [main.Message(id="new-u", role="user", content="请回答：2+2等于几？只回复数字。")]

            with patch.object(main, "_state_store", store):
                context = main.sync_client_chat_history(user_id, fresh_client)
                saved = store.load()["users"][user_id]

            self.assertEqual(context, [{"role": "user", "content": "请回答：2+2等于几？只回复数字。"}])
            self.assertNotIn("active_agent_task", saved)
            self.assertEqual(len(saved["messages"]), 3)

    def test_career_profile_is_source_of_truth_and_memory_can_be_forgotten(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "profile-memory-device", "职业用户", "weapp")
            user_id = user["profile"]["user_id"]
            user["career_memory"] = {
                "target_role": {"value": "旧岗位", "confidence": 0.9, "source": "conversation"},
                "current_company": {"value": "示例公司", "confidence": 0.9, "source": "conversation"},
            }
            store.save(state)

            with patch.object(main, "_state_store", store):
                updated = main.update_career_profile(main.CareerProfileRequest(
                    user_id=user_id,
                    target_roles=["AI产品经理"],
                    years_experience=3,
                    cities=["上海"],
                    strengths=["Agent评测"],
                ))
                forgotten = main.forget_career_memory(main.CareerMemoryForgetRequest(
                    user_id=user_id, key="目标岗位"
                ))

            self.assertEqual(updated["career_memory"]["target_role"]["value"], "AI产品经理")
            self.assertEqual(updated["career_memory"]["years_experience"]["value"], "3.0")
            self.assertIn("current_company", updated["career_memory"])
            self.assertTrue(forgotten["removed"])
            self.assertNotIn("target_role", forgotten["career_memory"])
            self.assertEqual(forgotten["career_profile"]["target_roles"], [])
            self.assertNotIn("旧岗位", main.build_agent_memory_context(store.load()["users"][user_id]))

    def test_profile_statement_does_not_trigger_job_search(self):
        message = [{"role": "user", "content": "请记住：我的目标岗位是AI产品经理，目标城市上海"}]
        self.assertIsNone(main.detect_search_intent(message))
        self.assertEqual(
            main.detect_search_intent([{"role": "user", "content": "帮我搜索上海在招的AI产品经理岗位"}]),
            "帮我搜索上海在招的AI产品经理岗位",
        )

    def test_advice_about_job_search_is_not_misrouted_to_live_search(self):
        self.assertIsNone(main.detect_search_intent([{
            "role": "user", "content": "我目前在产假，想找新工作，面试时需要主动说明吗？"
        }]))
        self.assertIsNone(main.detect_search_intent([{
            "role": "user", "content": "我想找工作，帮我看看"
        }]))
        self.assertEqual(
            main.detect_search_intent([{"role": "user", "content": "帮我找上海的AI产品经理岗位"}]),
            "帮我找上海的AI产品经理岗位",
        )

    def test_explicit_city_choices_preserve_order_and_distinguish_other_context(self):
        cases=[
            ("上海或北京均可","上海、北京"),
            ("北京和上海、北京都可以","北京、上海"),
            ("上海与杭州以及北京","上海、杭州、北京"),
            ("上海，北京","上海、北京"),
            ("上海或远程","上海、远程"),
            ("总部在北京，培训在杭州，工作地点上海","上海"),
            ("之前说上海，现在按杭州","杭州"),
            ("不要上海，北京或杭州","北京、杭州"),
            ("城市不限","不限"),("全国","不限"),("都可以","不限"),
            ("不要全国，只看上海","上海"),
            ("不支持远程",None),("总部在北京",None),("全国培训",None),
            ("上海或北京，经验不限","上海、北京"),
            ("上海、北京均不考虑",None),("上海和北京均不考虑",None),
            ("上海或北京都不行",None),("上海之外的城市都可以",None),
            ("上海以外的城市都可以",None),("面试方式都可以",None),
        ]
        for text,expected in cases:
            with self.subTest(text=text): self.assertEqual(main._job_city_choice(text)[0],expected)
        self.assertIn("远程",main._job_city_choice("不支持远程")[1])

    def test_denied_city_does_not_refill_from_remembered_selection(self):
        user={"active_agent_task":{"type":"job_search","role":"AI产品经理","city":"上海","years":""},
              "career_profile":{"target_roles":["AI产品经理"],"cities":["上海"]}}
        task=main.resolve_job_search_task(user,"不要上海",None)
        self.assertEqual(task["city"],"")
        self.assertTrue(task["city_needs_confirmation"])
        self.assertIn("工作城市或‘不限’",task["missing"])
        continued=main.resolve_job_search_task({**user,"active_agent_task":task},"上海、北京",None)
        self.assertEqual(continued["city"],"上海、北京")
        self.assertFalse(continued["city_needs_confirmation"])

    def test_natural_multicity_ordinary_chat_filters_real_source_places(self):
        for text,expected,cities in [
            ("推荐适合我的AI产品岗位，上海或北京均可","上海、北京",{"上海","北京"}),
            ("帮我找AI产品经理岗位，上海或远程均可",None,{"上海","居家办公"}),
        ]:
            with self.subTest(text=text), tempfile.TemporaryDirectory() as directory:
                store=JsonFileStateStore(os.path.join(directory,"state.json"),main.default_beta_state)
                state=main.default_beta_state()
                user=main.ensure_user(state,"synthetic-city","合成用户","weapp")
                uid=user["profile"]["user_id"]
                user["conversation_profile"]={**main.default_conversation_profile(),"user_declined_to_answer":["city"]}
                store.save(state)
                jobs=[main.JobResult(title="AI产品经理",company="合成公司",location=city,summary="来源摘要",
                        url=f"https://example.com/job/{i}",source="测试",verified_source=True)
                      for i,city in enumerate(("上海","北京","杭州","居家办公"))]
                payload=json.dumps({"response":"以下为候选岗位","intent":"job_search","next_action":"选择岗位",
                     "memory_updates":[],"used_memory_keys":[],"profile_update":{},"progress_suggestion":None})
                with patch.object(main,"_state_store",store),patch.object(main,"llm_chat_with_fallback",return_value=payload), \
                     patch.object(main,"search_jobs",return_value=SimpleNamespace(jobs=jobs,query_analysis={})) as search:
                    reply=asyncio.run(main.chat(main.ChatRequest(user_id=uid,messages=[main.Message(id="multicity",role="user",content=text)])))
                self.assertEqual(search.call_args.args[0].city,expected)
                self.assertEqual({j["location"] for j in reply.search_results},cities)

    def test_search_city_correction_prefers_the_latest_explicit_city(self):
        task = main.resolve_job_search_task(
            {"active_agent_task": {"type": "job_search", "role": "AI产品经理", "city": "上海", "years": ""}},
            "更正：之前说上海，这次改按杭州找工作",
            None,
        )
        self.assertEqual(task["city"], "杭州")
        self.assertEqual(task["missing"], [])

    def test_grounding_guards_block_fabricated_resume_and_salary_claims(self):
        resume = main._safe_resume_claim_response("我写了负责智能客服项目，帮我写得更厉害，加上带领20人团队")
        self.assertIn("不能把未经核实", resume)
        self.assertIn("确实发生过吗", resume)
        salary = main._safe_salary_response(
            "我现在月薪2万，想跳槽要多少合适",
            "通常能涨20%-30%，也就是2.4万到2.6万。",
            None,
        )
        self.assertIn("当前薪资是2万", salary)
        self.assertNotIn("20%-30%", salary)

    def test_sensitive_interview_question_gets_relevant_non_legal_answer(self):
        answer = main._safe_sensitive_interview_response("我目前在产假，想找新工作，面试时需要主动说明吗？")
        self.assertIn("面试沟通", answer)
        self.assertIn("由你决定", answer)
        self.assertIn("官方劳动部门", answer)

    def test_direct_context_recall_answers_from_explicit_user_history(self):
        conversation = [
            {"role": "user", "content": "我有3年AI运营经验，目标是AI产品运营，面试下周三，帮我列准备重点"},
            {"role": "assistant", "content": "我们来准备面试。"},
            {"role": "user", "content": "复述一下我的目标岗位和面试时间。"},
        ]
        user = {"career_memory": {"target_role": {"value": "AI产品运营"}}}
        answer = main._direct_context_recall_response(conversation, user, conversation[-1]["content"])
        self.assertIn("AI产品运营", answer)
        self.assertIn("下周三", answer)

    def test_search_failure_does_not_leak_model_market_claims_or_old_city(self):
        async def no_results(request):
            captured["request"] = request
            return SimpleNamespace(jobs=[], query_analysis={})

        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "search-correction-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["active_agent_task"] = {
                "type": "job_search", "role": "AI产品经理", "city": "上海", "years": ""
            }
            store.save(state)
            captured = {}

            def fake_llm(_messages, **_kwargs):
                return json.dumps({
                    "response": "杭州岗位主要在示例公司，年薪15-30万。",
                    "intent": "job_search", "next_action": "继续搜索",
                    "used_memory_keys": [], "memory_updates": [], "progress_suggestion": None,
                }, ensure_ascii=False)

            with patch.object(main, "_state_store", store):
                with patch.object(main, "llm_chat_with_fallback", side_effect=fake_llm):
                    with patch.object(main, "search_jobs", side_effect=no_results):
                        result = asyncio.run(main.chat(main.ChatRequest(
                            user_id=user_id,
                            messages=[main.Message(
                                id="city-correction", role="user",
                                content="更正：之前说上海，这次改按杭州，帮我搜索AI产品经理岗位",
                            )],
                        )))

        self.assertEqual(captured["request"].city, "杭州")
        self.assertIn("杭州", result.response)
        self.assertNotIn("上海", result.response)
        self.assertNotIn("15-30万", result.response)
        self.assertNotIn("示例公司", result.response)

    def test_job_search_task_waits_for_missing_inputs_then_continues(self):
        user = {"career_profile": {"target_roles": [], "cities": [], "years_experience": 0}}
        initial = main.resolve_job_search_task(user, "帮我找一些岗位", "帮我找一些岗位")
        self.assertEqual(initial["missing"], ["目标岗位", "工作城市或‘不限’"])
        continued = main.resolve_job_search_task(
            {**user, "active_agent_task": initial},
            "AI产品经理，上海，3年经验",
            None,
        )
        self.assertEqual(continued["role"], "AI产品经理")
        self.assertEqual(continued["city"], "上海")
        self.assertEqual(continued["years"], "3年经验")
        self.assertEqual(continued["missing"], [])

    def test_incomplete_job_search_does_not_hijack_unrelated_chat_turns(self):
        task = {
            "type": "job_search",
            "role": "",
            "city": "上海",
            "years": "",
            "missing": ["目标岗位"],
        }
        user = {
            "active_agent_task": task,
            "conversation_profile": {"pending_field": "target_role"},
            "career_profile": {"target_roles": [], "cities": [], "years_experience": 0},
        }

        self.assertIsNone(main.resolve_job_search_task(user, "你好，帮我看下这个简历怎么改", None))
        resumed = main.resolve_job_search_task(user, "我想找AI产品经理岗位", None)
        self.assertEqual(resumed["role"], "AI产品经理")
        self.assertEqual(resumed["city"], "上海")
        self.assertEqual(resumed["missing"], [])

    def test_job_search_accepts_unlimited_city_as_an_explicit_answer(self):
        user = {"career_profile": {"target_roles": [], "cities": [], "years_experience": 0}}
        task = main.resolve_job_search_task(
            {**user, "active_agent_task": {"type": "job_search", "role": "AI产品经理", "city": "", "years": ""}},
            "城市不限",
            None,
        )
        self.assertEqual(task["city"], "不限")
        self.assertEqual(task["missing"], [])

    def test_chat_persists_search_clarification_and_uses_verified_results(self):
        async def fake_search(request):
            captured["search_request"] = request
            return SimpleNamespace(
                jobs=[main.JobResult(
                    title="AI产品经理", company="示例公司", location="上海", summary="来源职位摘要",
                    url="https://example.com/job/1", source="provider", verified_source=True,
                )],
                query_analysis={"query": request.query},
            )

        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "agent-search-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            store.save(state)
            captured = {"llm_calls": 0}

            def fake_llm(messages, **kwargs):
                captured["llm_calls"] += 1
                return json.dumps({
                    "response": "我先确认目标岗位和城市，再开始检索。",
                    "intent": "job_search",
                    "next_action": "补充岗位与城市后继续搜索",
                    "used_memory_keys": [],
                    "memory_updates": [],
                    "progress_suggestion": None,
                }, ensure_ascii=False)

            with patch.object(main, "_state_store", store):
                with patch.object(main, "llm_chat_with_fallback", side_effect=fake_llm):
                    with patch.object(main, "search_jobs", side_effect=fake_search) as search_mock:
                        first = asyncio.run(main.chat(main.ChatRequest(
                            user_id=user_id,
                            messages=[main.Message(id="search-start", role="user", content="帮我找一些岗位")],
                        )))
                        self.assertFalse(search_mock.called)
                        self.assertIn("岗位候选", first.response)
                        self.assertIn("你优先考虑哪类岗位？", first.response)
                        self.assertNotIn("工作城市", first.response)
                        self.assertNotIn("这两点", first.response)
                        self.assertEqual(first.response.count("？"), 1)
                        self.assertIsNotNone(store.load()["users"][user_id].get("active_agent_task"))

                        second = asyncio.run(main.chat(main.ChatRequest(
                            user_id=user_id,
                            messages=[
                                main.Message(id="search-start", role="user", content="帮我找一些岗位"),
                                main.Message(role="assistant", content=first.response),
                                main.Message(id="search-followup", role="user", content="AI产品经理，上海，3年经验"),
                            ],
                        )))

            self.assertEqual(search_mock.call_count, 1)
            self.assertIn("AI产品经理", captured["search_request"].query)
            self.assertEqual(captured["search_request"].city, "上海")
            self.assertEqual(len(second.search_results or []), 1)
            self.assertIn("example.com/job/1", second.response)
            self.assertNotIn("active_agent_task", store.load()["users"][user_id])

    def test_stream_route_uses_same_agent_and_emits_action_metadata(self):
        expected = main.ChatResponse(
            response="已沿用你的简历记忆。",
            agent={"next_action": "挑选一个目标岗位"},
            progress_suggestion=None,
        )

        async def fake_chat(_request, on_response_chunk=None):
            if on_response_chunk:
                on_response_chunk("已沿用你的简历记忆。")
            return expected

        with patch.object(main, "_chat_core", side_effect=fake_chat):
            response = asyncio.run(main.chat_stream(main.ChatRequest(
                messages=[main.Message(role="user", content="继续")]
            )))
            events = asyncio.run(collect_sse(response))
        self.assertTrue(any("已沿用你的简历记忆。" in event for event in events))
        self.assertTrue(any('"next_action": "挑选一个目标岗位"' in event for event in events))


    def test_localized_memory_keys_are_normalized(self):
        result = main.sanitize_agent_result({
            "response": "已经记住。",
            "used_memory_keys": ["工作经验", "目标岗位", "所在城市"],
            "memory_updates": [
                {"key": "工作年限", "value": "3年", "confidence": 0.95},
                {"key": "目标岗位", "value": "AI产品经理", "confidence": 0.95},
                {"key": "目标城市", "value": "上海", "confidence": 0.95},
            ],
        })
        self.assertEqual(
            result["used_memory_keys"],
            ["years_experience", "target_role", "target_city"],
        )
        self.assertEqual(
            [item["key"] for item in result["memory_updates"]],
            ["years_experience", "target_role", "target_city"],
        )

    def test_used_memory_keys_are_recovered_when_model_omits_metadata(self):
        result = main.sanitize_agent_result({
            "response": "面试官好，我有3年经验，目前在上海，目标是AI产品经理。",
            "used_memory_keys": [],
        })
        user = {
            "career_memory": {
                "years_experience": {"value": "3.0", "confidence": 0.95},
                "target_role": {"value": "AI产品经理", "confidence": 0.95},
                "target_city": {"value": "上海", "confidence": 0.95},
                "current_company": {"value": "未在回答出现的公司", "confidence": 0.95},
            }
        }

        used = main.reconcile_agent_used_memory_keys(result, user, result["response"])

        self.assertEqual(used, ["years_experience", "target_role", "target_city"])
        self.assertNotIn("current_company", used)

    def test_agent_uses_resume_memory_without_leaking_prior_chat_and_deduplicates_progress(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "agent-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["messages"].append({"id": "u-old", "role": "user", "content": "我有三年产品经验", "createdAt": "10:00"})
            user["resume_memory"] = {
                "filename": "resume.pdf",
                "analysis_summary": "有 AI 产品项目经历",
                "text_excerpt": "负责大模型评测产品，推动核心指标提升 30%",
                "updated_at": main.now_iso(),
            }
            store.save(state)
            captured = {}

            def fake_llm(messages, **kwargs):
                captured["messages"] = messages
                captured["system"] = kwargs.get("system_prompt", "")
                return json.dumps({
                    "response": "我会沿用你简历里的大模型评测经历，不再让你重复粘贴。",
                    "intent": "resume_follow_up",
                    "next_action": "完善岗位匹配表达",
                    "used_memory_keys": ["latest_resume"],
                    "memory_updates": [{"key": "target_role", "value": "AI 产品经理", "confidence": 0.96}],
                    "progress_suggestion": {
                        "milestone": "resume_completed",
                        "company": "目标公司",
                        "position": "AI 产品经理",
                        "status": "saved",
                        "prompt": "要顺手记录这版简历对应的岗位吗？",
                    },
                }, ensure_ascii=False)

            request = main.ChatRequest(
                user_id=user_id,
                scenario="resume",
                messages=[main.Message(role="user", content="继续帮我优化项目经历")],
            )
            with patch.object(main, "_state_store", store), patch.object(main, "llm_chat_with_fallback", side_effect=fake_llm):
                first = asyncio.run(main.chat(request))
                second = asyncio.run(main.chat(request))

            self.assertFalse(any("三年产品经验" in item["content"] for item in captured["messages"]))
            self.assertTrue(any("继续帮我优化项目经历" in item["content"] for item in captured["messages"]))
            self.assertIn("负责大模型评测产品", captured["system"])
            self.assertTrue(first.agent["memory_updated"])
            self.assertIsNotNone(first.progress_suggestion)
            self.assertIsNone(second.progress_suggestion)
            saved_user = store.load()["users"][user_id]
            self.assertEqual(saved_user["career_memory"]["target_role"]["value"], "AI 产品经理")

    def test_memory_allowlist_rejects_sensitive_or_low_confidence_updates(self):
        result = main.sanitize_agent_result({
            "response": "收到。",
            "intent": "profile",
            "next_action": "继续",
            "used_memory_keys": [],
            "memory_updates": [
                {"key": "phone", "value": "13800000000", "confidence": 0.99},
                {"key": "target_city", "value": "上海", "confidence": 0.5},
                {"key": "target_role", "value": "AI 产品运营", "confidence": 0.9},
            ],
            "progress_suggestion": {"milestone": "ordinary_chat", "status": "applied"},
        })
        self.assertEqual(result["memory_updates"], [{"key": "target_role", "value": "AI 产品运营", "confidence": 0.9}])
        self.assertIsNone(result["progress_suggestion"])

    def test_conversation_profile_keeps_confirmed_facts_and_assumptions_separate(self):
        updated, question = main.apply_conversation_profile_update(
            None,
            {
                "need_type": "job_selection",
                "confirmed_facts": [{"field": "years_of_experience", "value": "2年", "confidence": 0.95}],
                "assumptions": [{"field": "target_role", "value": "AI产品运营"}],
                "ask_field": "target_role",
            },
            "我做了2年运营，但不知道想做什么岗位",
        )
        self.assertEqual(updated["fields"]["years_of_experience"]["status"], "confirmed")
        self.assertEqual(updated["fields"]["target_role"]["status"], "assumption")
        self.assertEqual(updated["confirmed_facts"], ["years_of_experience: 2年"])
        self.assertEqual(updated["assumptions"], ["target_role: AI产品运营"])
        self.assertIsNone(question)

    def test_clarification_is_single_bounded_and_does_not_repeat_declined_field(self):
        profile = main.default_conversation_profile()
        profile["need_type"] = "interview_prep"
        profile["fields"]["need_type"] = {"value": "interview_prep", "status": "inferred"}
        profile, question = main.apply_conversation_profile_update(
            profile, {"need_type": "interview_prep", "ask_field": "target_role"}, "帮我准备面试"
        )
        self.assertEqual(question, main.CLARIFICATION_QUESTIONS["target_role"])
        self.assertEqual(profile["clarification_turns"], 1)

        profile, repeated = main.apply_conversation_profile_update(
            profile, {"need_type": "interview_prep", "ask_field": "target_role"}, "不知道"
        )
        self.assertIsNone(repeated)
        self.assertIsNone(profile["pending_field"])

        profile = main.default_conversation_profile()
        profile["need_type"] = "interview_prep"
        profile["clarification_turns"] = 3
        capped, question = main.apply_conversation_profile_update(
            profile, {"need_type": "interview_prep", "ask_field": "interview_round"}, "准备面试"
        )
        self.assertIsNone(question)
        self.assertEqual(capped["clarification_turns"], 3)

        profile = main.default_conversation_profile()
        profile["need_type"] = "interview_prep"
        profile["pending_field"] = "interview_round"
        profile["asked_fields"] = ["interview_round"]
        declined, question = main.apply_conversation_profile_update(
            profile, {"need_type": "interview_prep", "ask_field": "interview_round"}, "这项不方便说"
        )
        self.assertIsNone(question)
        self.assertIn("interview_round", declined["user_declined_to_answer"])

    def test_conflicting_explicit_profile_value_is_not_silently_overwritten(self):
        profile = main.default_conversation_profile()
        profile["need_type"] = "job_selection"
        profile["fields"]["target_role"] = {"value": "AI产品经理", "status": "confirmed"}
        updated, question = main.apply_conversation_profile_update(
            profile,
            {
                "need_type": "job_selection",
                "confirmed_facts": [{"field": "target_role", "value": "AI产品运营", "confidence": 0.96}],
            },
            "我现在想找AI产品运营",
        )
        self.assertEqual(updated["fields"]["target_role"]["value"], "AI产品经理")
        self.assertEqual(updated["open_questions"][0]["reason"], "conflict")
        self.assertIn("这次应该以哪个为准", question)

    def test_long_conversation_summary_is_saved_only_after_eight_turns(self):
        early, _ = main.apply_conversation_profile_update(
            None, {"need_type": "career_planning", "summary": "太早"}, "继续", turn_count=7
        )
        self.assertEqual(early["summary"], "")
        due, _ = main.apply_conversation_profile_update(
            early, {"need_type": "career_planning", "summary": "确认的事实和待办"}, "继续", turn_count=8
        )
        self.assertEqual(due["summary"], "确认的事实和待办")
        self.assertEqual(due["last_summary_turn"], 8)

    def test_sensitive_questions_are_not_allowlisted_and_question_sentences_can_be_removed(self):
        update = main.normalize_conversation_profile_update({
            "need_type": "job_selection",
            "ask_field": "age",
            "confirmed_facts": [{"field": "age", "value": "28", "confidence": 0.99}],
        })
        self.assertEqual(update["ask_field"], "")
        self.assertEqual(update["confirmed_facts"], [])
        self.assertEqual(main._strip_question_sentences("你多大？先看你做过的项目，再判断可迁移能力。"), "先看你做过的项目，再判断可迁移能力。")

    def test_question_filter_preserves_previous_lines_and_removes_detached_choices(self):
        intro = "- **面试练习**：行为面和专业面都能练\n- **岗位检索**：打开原页面确认"
        for label in ["**A** 技术深挖", "- **A.** 技术深挖", "A、技术深挖"]:
            text = intro + "\n你上次卡在哪？\n\n" + label + "\n**B** 案例题\n\n回一个字母，我就出题。\n保留这句。"
            self.assertEqual(main._strip_question_sentences(text), intro + "\n\n保留这句。")
        self.assertEqual(main._strip_question_sentences("先看项目。准备好了吗？\n**A** 项目\n**B** 职责"), "先看项目。")

    def test_preserve_coaching_script_only_with_explicit_context(self):
        for line in ('给负责人对齐的一句话：\n"本周先确认口径，再报基线，您看可以吗？"',
                     '面试官追问：“为什么不直接换模型？”先查召回。',
                     '问主管：「周五交首份诊断，可以吗？」'):
            self.assertEqual(main._strip_question_sentences(line + "你方便说说吗？"), line)
        self.assertEqual(main._strip_question_sentences('“你准备好了吗？”'), '')
        self.assertNotIn('多大', main._strip_question_sentences('问主管：“你多大？”'))
        self.assertEqual(main._strip_question_sentences('给上级：“先做抽样？”\n你有哪些经历？'), '给上级：“先做抽样？”')

    def test_support_preserves_quoted_feedback_not_new_questions(self):
        msg = '同事说“这也算方案？”让我很难受。'
        echo = '“这也算方案？”听起来很伤人。'
        self.assertEqual(main._strip_question_sentences(echo + '你在哪家公司？', msg), echo)
        self.assertEqual(main._strip_question_sentences(echo), '听起来很伤人。')
        self.assertEqual(main._strip_question_sentences('“你几岁？”先谈工作。', '对方问“你几岁？”'), '先谈工作。')
        self.assertTrue(main._is_direct_answer_request('请只要一条成稿，100字以内。'))
        self.assertTrue(main._is_direct_answer_request('先陪我聊聊'))
        self.assertFalse(main._is_direct_answer_request('想聊聊职业方向'))

    def test_question_filter_keeps_reference_links_and_real_comparisons(self):
        text = "A. 研发\nB. 产品\n来源：https://example.org/job?id=42&city=sh"
        self.assertEqual(main._strip_question_sentences(text), text)

    def test_conversation_profile_fields_can_be_forgotten(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "profile-forget-device", "用户", "weapp")
            user_id = user["profile"]["user_id"]
            user["conversation_profile"] = {
                **main.default_conversation_profile(),
                "fields": {"current_status": {"value": "在职", "status": "confirmed"}},
                "confirmed_facts": ["current_status: 在职"],
            }
            store.save(state)
            with patch.object(main, "_state_store", store):
                result = main.forget_career_memory(main.CareerMemoryForgetRequest(
                    user_id=user_id, key="current_status"
                ))
            self.assertTrue(result["removed"])
            self.assertNotIn("current_status", result["conversation_profile"]["fields"])
            self.assertEqual(result["conversation_profile"]["confirmed_facts"], [])

    def test_draft_review_uses_only_user_actions_and_does_not_upgrade_scope(self):
        turns = [{"role": "user", "content": "我用SQL整理60条问题，画了原型，没做归因。"},
                 {"role": "assistant", "content": "你可以把60条问题归类，独立绘制原型。"},
                 {"role": "user", "content": "请改成一条能直接写进简历的项目经历"}]
        self.assertTrue(main._is_evidence_draft(turns[-1]["content"]))
        self.assertFalse(main._is_evidence_draft("入职第一周周五该交什么"))
        bad = "用SQL整理60条问题并归类，独立绘制原型。"
        safe = "用SQL整理60条问题，画了原型。"
        with patch.object(main, "llm_chat_with_fallback", return_value=safe) as rewrite:
            self.assertEqual(asyncio.run(main._check_evidence_draft(turns, bad)), safe)
            self.assertEqual(rewrite.call_count, 1)
            self.assertEqual(rewrite.call_args.args[0], [turns[0], turns[-1]])
            self.assertEqual(asyncio.run(main._check_evidence_draft(turns, safe)), safe)
            self.assertEqual(rewrite.call_count, 1)
        with patch.object(main, "llm_chat_with_fallback", return_value=bad) as rewrite:
            answer = asyncio.run(main._check_evidence_draft(turns, bad))
            self.assertNotIn("独立绘制", answer)
            self.assertIn("未经确认", answer)
            self.assertEqual(rewrite.call_count, 1)

    def test_draft_keeps_confirmed_actions_and_future_tense(self):
        turns = [{"role":"user", "content":"我已把问题分类，独立绘制了原型。"}]
        self.assertEqual(main._draft_evidence_gaps(turns, "整理并归类，独立绘制原型"), [])
        self.assertEqual(main._draft_evidence_gaps([], "我打算把这批问题归类。"), [])
        self.assertEqual(main._draft_evidence_gaps(
            [{"role":"user", "content":"我还没归类。"}], "我把问题归了类"
        ), ["已归类"])

    def test_onboarding_drops_stale_interview_round_and_can_switch_back(self):
        profile = main.default_conversation_profile()
        profile["need_type"] = "interview_prep"
        profile["fields"]["target_role"] = {"value": "AI产品经理", "status": "confirmed"}
        profile["pending_field"] = "interview_round"
        profile["open_questions"] = [{"field": "interview_round"}]
        stale = {"need_type": "interview_prep", "ask_field": "interview_round"}
        for message in ("假设我入职了一家做智能客服的公司，周五前该交什么？",
                        "接着这个入职情境，开会被否定了，先陪我聊聊。"):
            profile, question = main.apply_conversation_profile_update(profile, stale, message)
            self.assertIsNone(question)
            self.assertEqual(profile["need_type"], "workplace_support")
            self.assertIsNone(profile["pending_field"])
            self.assertEqual(profile["open_questions"], [])
            self.assertEqual(profile["clarification_turns"], 0)
        profile, question = main.apply_conversation_profile_update(
            profile, stale, "准备面试，面试官问入职后第一周计划"
        )
        self.assertEqual(question, main.CLARIFICATION_QUESTIONS["interview_round"])

    def test_support_does_not_start_generic_intake_on_followup(self):
        profile = main.default_conversation_profile()
        profile["need_type"] = "workplace_support"
        profile, question = main.apply_conversation_profile_update(
            profile, {"ask_field": "city"}, "我还是很难过"
        )
        self.assertIsNone(question)
        self.assertEqual(profile["asked_fields"], [])

    def test_chat_persists_profile_update_and_backend_question_policy(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "profile-loop-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            store.save(state)

            def fake_llm(_messages, **_kwargs):
                return json.dumps({
                    "response": "你有运营经验，可以先从相邻岗位盘点可迁移能力。请问你想找哪类岗位？另外几年经验？",
                    "intent": "job_selection",
                    "next_action": "确认目标岗位",
                    "used_memory_keys": [],
                    "memory_updates": [],
                    "profile_update": {
                        "need_type": "job_selection",
                        "confirmed_facts": [{"field": "years_of_experience", "value": "2年", "confidence": 0.95}],
                        "assumptions": [],
                        "user_declined_to_answer": [],
                        "ask_field": "target_role",
                        "summary": "",
                    },
                    "progress_suggestion": None,
                }, ensure_ascii=False)

            with patch.object(main, "_state_store", store), patch.object(main, "llm_chat_with_fallback", side_effect=fake_llm):
                response = asyncio.run(main.chat(main.ChatRequest(
                    user_id=user_id,
                    messages=[main.Message(id="profile-loop-u1", role="user", content="我有2年运营经验，帮我想想转什么岗位")],
                )))
            saved = store.load()["users"][user_id]["conversation_profile"]
            self.assertEqual(saved["fields"]["years_of_experience"]["value"], "2年")
            self.assertEqual(saved["fields"]["years_of_experience"]["status"], "confirmed")
            self.assertEqual(saved["pending_field"], "target_role")
            self.assertEqual(response.response.count("？") + response.response.count("?"), 1)
            self.assertIn("为了给你更贴合的建议", response.response)

    def test_conversation_history_sync_restore_delete_and_clear(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JsonFileStateStore(os.path.join(directory, "state.json"), main.default_beta_state)
            state = main.default_beta_state()
            user = main.ensure_user(state, "conversation-history-device", "小程", "weapp")
            user_id = user["profile"]["user_id"]
            user["messages"] = [
                {"id": "legacy-u", "role": "user", "content": "帮我看下简历"},
                {"id": "legacy-a", "role": "assistant", "content": "先看目标岗位和项目证据。"},
            ]
            store.save(state)
            with patch.object(main, "_state_store", store):
                recovered = main.list_conversation_sessions(user_id)
                self.assertTrue(recovered["sessions"][0]["recovered"])
                self.assertEqual(recovered["sessions"][0]["id"], "legacy-recovered")

                saved = main.sync_conversation_session(main.ConversationSessionSyncRequest(
                    user_id=user_id,
                    session={
                        "id": "session-new",
                        "title": "我想做职业规划",
                        "scenario": "general",
                        "messages": [
                            {"id": "welcome", "role": "assistant", "content": "欢迎"},
                            {"id": "u-new", "role": "user", "content": "我想做职业规划"},
                            {"id": "a-error", "role": "assistant", "content": "请求失败", "transient": True},
                        ],
                    },
                ))
                self.assertTrue(saved["saved"])
                sessions = main.list_conversation_sessions(user_id)["sessions"]
                current = next(item for item in sessions if item["id"] == "session-new")
                self.assertEqual([item["id"] for item in current["messages"]], ["u-new"])
                self.assertTrue(any(item["id"] == "legacy-recovered" for item in sessions))

                main.delete_conversation_session("legacy-recovered", user_id)
                self.assertFalse(any(item["id"] == "legacy-recovered" for item in main.list_conversation_sessions(user_id)["sessions"]))
                main.clear_account_messages(main.CommunityActionRequest(user_id=user_id))
                self.assertEqual(main.list_conversation_sessions(user_id)["sessions"], [])


if __name__ == "__main__":
    unittest.main()
