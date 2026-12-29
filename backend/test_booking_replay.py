import os
import tempfile
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import main
from state_store import JsonFileStateStore


class BookingReplayTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = JsonFileStateStore(os.path.join(directory.name, "state.json"), main.default_beta_state)
        for name, value in (("_state_store", self.store), ("exchange_wechat_code", lambda *_: None)):
            mock = patch.object(main, name, value)
            mock.start()
            self.addCleanup(mock.stop)
        state = main.default_beta_state()
        self.candidate = main.ensure_user(state, "replay-candidate", "合成客户", "weapp")
        self.other = main.ensure_user(state, "replay-other", "合成其他客户", "weapp")
        self.owner = main.ensure_user(state, "replay-expert", "合成专家", "weapp")
        self.uid = self.candidate["profile"]["user_id"]
        self.other_id = self.other["profile"]["user_id"]
        self.owner_id = self.owner["profile"]["user_id"]
        self.headers = {"X-Pinco-Session": main.issue_user_session(self.candidate)}
        self.other_headers = {"X-Pinco-Session": main.issue_user_session(self.other)}
        self.owner_headers = {"X-Pinco-Session": main.issue_user_session(self.owner)}
        expert = next(x for x in state["experts"] if x["id"] == "expert-demo-ai-pm")
        expert["owner_user_id"] = self.owner_id
        self.candidate["jobs"] = [{"id":"fixture-job", "company":"合成公司", "title":"AI产品经理", "jd_text":"负责产品设计"}]
        self.candidate["evidence"] = [{"id":"fixture-evidence", "title":"合成经历", "action":"完成原型验证"}]
        self.payload = dict(user_id=self.uid, expert_id=expert["id"], expert_name="客户端显示名", topic="求职建议",
                            slot=expert["slots"][0], desc="需要梳理项目经历", consultation_type="chat",
                            job_id="fixture-job", share_context_with_expert=True,
                            share_contact_with_expert=False, contact_wechat="fixture-private")
        self.store.save(state)
        self.api = TestClient(main.app)

    def post(self, payload=None, headers=None):
        return self.api.post("/api/v1/bookings", json=self.payload if payload is None else payload,
                             headers=self.headers if headers is None else headers)

    def create(self):
        response = self.post()
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_mysql_listing_row_is_independent_and_versioned(self):
        from unittest.mock import MagicMock
        db = MagicMock()
        cursor = db.cursor.return_value.__enter__.return_value
        cursor.fetchone.side_effect = [('{}',), ('{"a":{"listed":false,"revision":1}}',)]
        store = MagicMock(backend_name="mysql", table="fixture_state")
        store._connect.return_value = db
        with patch.object(main, "get_state_store", return_value=store):
            main.expert_listings({}, lambda rows: rows.update(a={"listed": False, "revision": 1}))
            db.commit.assert_called_once()
            self.assertTrue(any("FOR UPDATE" in call.args[0] for call in cursor.execute.call_args_list))
            for call in cursor.execute.call_args_list:
                self.assertIn("expert_listings", call.args[1])
                self.assertNotIn("pinco_state", call.args[1])
            def conflict(rows):
                self.assertFalse(main.is_listed(rows, "a"))
                raise main.HTTPException(409, "stale")
            with self.assertRaises(main.HTTPException):
                main.expert_listings({}, conflict)
            db.rollback.assert_called_once()
            db.commit.assert_called_once()

    def test_listing_controls_are_private_and_do_not_cancel_or_duplicate_bookings(self):
        expert_id = self.payload["expert_id"]
        path = "/api/v1/admin/experts"
        target = path + "/" + expert_id + "/listing"
        body = {"listed": False, "expected_revision": 0}
        self.assertNotEqual(self.api.get(path).status_code, 200)
        self.assertNotEqual(self.api.put(target, json=body).status_code, 200)
        state = self.store.load()
        state["experts"][0]["legal_name"] = "合成实名"
        state["experts"].append({"id": "not-approved", "status": "pending"})
        self.store.save(state)
        committed = self.create()
        admin = {"X-Pinco-Admin-Token": "fixture"}
        with patch.object(main, "PINCO_ADMIN_TOKEN", "fixture"):
            rows = self.api.get(path, headers=admin).json()["experts"]
            self.assertEqual(rows[0]["legal_name"], "合成实名")
            self.assertNotIn("owner_user_id", rows[0])
            self.assertNotIn("not-approved", [x["id"] for x in rows])
            self.assertEqual(self.api.put(path+"/not-approved/listing", headers=admin, json=dict(body, listed=True)).status_code, 404)
            self.assertEqual(self.api.put(target, headers=admin, json=dict(body, listed="false")).status_code, 422)
            self.assertEqual(self.api.put(target, headers=admin, json=body).status_code, 200)
            self.assertEqual(self.api.put(target, headers=admin, json=dict(body, listed=True)).status_code, 409)
            public = self.api.get("/api/v1/experts").json()["experts"]
            self.assertNotIn(expert_id, [x["id"] for x in public])
            self.assertEqual(self.create()["booking"]["id"], committed["booking"]["id"])
            self.assertEqual(self.post(dict(self.payload, slot="other")).status_code, 409)
            self.assertEqual(len(self.store.load()["expert_bookings"]), 1)
            self.assertEqual(self.api.put(target, headers=admin, json={"listed":True, "expected_revision":1}).status_code, 200)
            public = self.api.get("/api/v1/experts").json()["experts"]
            self.assertIn(expert_id, [x["id"] for x in public])
            self.assertNotIn("合成实名", str(public))

    def test_lost_success_retry_after_curated_rotation_and_confirmation(self):
        with patch.object(main, "build_expert_briefing", wraps=main.build_expert_briefing) as briefing:
            committed = self.create()
            bid = committed["booking"]["id"]
            snapshot = self.store.load()
            public = self.api.get("/api/v1/experts").json()["experts"]
            expert = next(item for item in public if item["id"] == self.payload["expert_id"])
            self.assertNotIn(self.payload["slot"], expert["slots"])
            self.assertEqual(len(snapshot["expert_bookings"]), 1)
            self.assertEqual(committed["booking"]["reference_price"], 0)
            self.assertEqual(committed["booking"]["payment_status"], "not_charged_beta")
            self.assertFalse(snapshot["orders"])
            self.assertEqual(len(snapshot["booking_messages"][bid]), 1)
            self.assertEqual(len(snapshot["users"][self.owner_id]["notifications"]), 1)
            self.assertEqual(len([e for e in snapshot["events"] if e.get("name") == "expert.booking.created"]), 1)
            with patch.object(self.store, "save", wraps=self.store.save) as save:
                for _ in range(2):
                    retry = self.post()
                    self.assertEqual(retry.status_code, 200, retry.text)
                    self.assertEqual(retry.json(), committed)
                save.assert_not_called()
            self.assertEqual(self.store.load(), snapshot)
            self.assertEqual(briefing.call_count, 1)
            listed = self.api.get("/api/v1/experts/bookings", params={"expert_user_id":self.owner_id}, headers=self.owner_headers)
            self.assertEqual(listed.status_code, 200, listed.text)
            self.assertNotIn("_create_intent", listed.json()["bookings"][0])
            self.assertNotIn("contact_wechat", listed.json()["bookings"][0])
            confirmation = self.api.post(f"/api/v1/experts/bookings/{bid}/decision", headers=self.owner_headers,
                                         json=dict(expert_user_id=self.owner_id, decision="confirmed"))
            self.assertEqual(confirmation.status_code, 200, confirmation.text)
            confirmed_snapshot = self.store.load()
            retry = self.post()
            self.assertEqual(retry.status_code, 200, retry.text)
            self.assertEqual(retry.json()["booking"]["id"], bid)
            self.assertEqual(retry.json()["booking"]["status_code"], "confirmed")
            self.assertEqual(self.store.load(), confirmed_snapshot)
            self.assertEqual(briefing.call_count, 1)

    def test_changed_intent_and_other_user_auth_conflict_never_mutate(self):
        committed = self.create()
        snapshot = self.store.load()
        for changed in ({"desc":"另一问题"}, {"consultation_type":"phone"}, {"job_id":"other-job"},
                        {"share_context_with_expert":False}, {"share_contact_with_expert":True}, {"contact_wechat":"other-fixture"}):
            with self.subTest(changed=changed):
                response = self.post({**self.payload, **changed})
                self.assertEqual(response.status_code, 409, response.text)
                self.assertIn("我的预约", response.json()["detail"])
        unauthorized = self.post(headers=self.other_headers)
        self.assertEqual(unauthorized.status_code, 401)
        other = self.post({**self.payload, "user_id":self.other_id}, self.other_headers)
        self.assertEqual(other.status_code, 409, other.text)
        self.assertNotIn("我的预约", other.json()["detail"])
        self.assertNotIn(committed["booking"]["id"], other.text)
        self.assertNotIn(self.payload["desc"], other.text)
        self.assertEqual(self.store.load(), snapshot)

    def test_empty_contact_raw_consent_is_not_guessed_and_legacy_is_clear_conflict(self):
        self.payload.update(contact_wechat="", share_contact_with_expert=True)
        original = self.create()
        self.assertFalse(original["booking"]["share_contact_with_expert"])
        snapshot = self.store.load()
        self.assertEqual(self.post().status_code, 200)
        changed = self.post({**self.payload, "share_contact_with_expert":False})
        self.assertEqual(changed.status_code, 409)
        self.assertEqual(self.store.load(), snapshot)
        legacy = self.store.load()
        legacy["expert_bookings"][0].pop("_create_intent", None)
        legacy["users"][self.uid]["bookings"][0].pop("_create_intent", None)
        self.store.save(legacy)
        retry = self.post()
        self.assertEqual(retry.status_code, 409)
        self.assertIn("我的预约", retry.json()["detail"])
        self.assertEqual(self.store.load(), legacy)

    def test_nonzero_price_never_replay(self):
        state = self.store.load()
        next(x for x in state["experts"] if x["id"] == self.payload["expert_id"])["reference_price"] = 99
        self.store.save(state)
        priced = self.create()
        self.assertNotIn("_create_intent", priced["booking"])
        snapshot = self.store.load()
        retry = self.post()
        self.assertEqual(retry.status_code, 409)
        self.assertNotIn("我的预约", retry.json()["detail"])
        self.assertEqual(self.store.load(), snapshot)


    def test_linked_order_cannot_replay_even_if_booking_still_looks_free(self):
        committed = self.create()
        state = self.store.load()
        state["orders"].append({"id":"synthetic-order-metadata-only", "product_type":"expert",
                                "metadata":{"booking_id":committed["booking"]["id"]}})
        self.store.save(state)
        retry = self.post()
        self.assertEqual(retry.status_code, 409)
        self.assertNotIn("我的预约", retry.json()["detail"])
        self.assertEqual(self.store.load(), state)

    def test_cancelled_booking_is_not_replayed_after_original_slot_reopens(self):
        committed = self.create()
        bid = committed["booking"]["id"]
        canceled = self.api.post(f"/api/v1/bookings/{bid}/cancel", headers=self.headers,
                                json=dict(user_id=self.uid, reason="合成测试取消"))
        self.assertEqual(canceled.status_code, 200, canceled.text)
        self.assertEqual(canceled.json()["booking"]["status_code"], "cancelled")
        available = self.api.post(f"/api/v1/experts/{self.payload['expert_id']}/availability", headers=self.owner_headers,
                                 json=dict(user_id=self.owner_id, slots=[self.payload["slot"]]))
        self.assertEqual(available.status_code, 200, available.text)
        new = self.create()
        self.assertNotEqual(new["booking"]["id"], bid)
        self.assertEqual(len(self.store.load()["expert_bookings"]), 2)


    def test_rescheduled_original_intent_returns_current_booking_without_mutation(self):
        committed = self.create()
        bid = committed["booking"]["id"]
        public = self.api.get("/api/v1/experts").json()["experts"]
        expert = next(item for item in public if item["id"] == self.payload["expert_id"])
        new_slot = expert["slots"][0]
        self.assertNotEqual(new_slot, self.payload["slot"])
        confirmation = self.api.post(f"/api/v1/experts/bookings/{bid}/decision", headers=self.owner_headers,
            json=dict(expert_user_id=self.owner_id, decision="confirmed", confirmed_slot=new_slot))
        self.assertEqual(confirmation.status_code, 200, confirmation.text)
        self.assertNotIn("_create_intent", confirmation.json()["booking"])
        snapshot = self.store.load()
        with patch.object(self.store, "save", wraps=self.store.save) as save, \
                patch.object(main, "build_expert_briefing", wraps=main.build_expert_briefing) as briefing:
            retry = self.post()
            self.assertEqual(retry.status_code, 200, retry.text)
            self.assertEqual(retry.json()["booking"]["id"], bid)
            self.assertEqual(retry.json()["booking"]["slot"], new_slot)
            self.assertEqual(retry.json()["booking"]["status_code"], "confirmed")
            listed = self.api.get("/api/v1/bookings", params={"user_id":self.uid}, headers=self.headers)
            self.assertEqual(listed.status_code, 200, listed.text)
            self.assertEqual(listed.json()["bookings"][0], retry.json()["booking"])
            changed_slot = self.post({**self.payload, "slot":new_slot})
            self.assertEqual(changed_slot.status_code, 409)
            self.assertIn("我的预约", changed_slot.json()["detail"])
            save.assert_not_called()
            briefing.assert_not_called()
        self.assertEqual(self.store.load(), snapshot)

    def test_price_and_stored_payment_state_changes_disable_free_replay(self):
        self.create()
        initial = self.store.load()
        from copy import deepcopy
        for changes, price in (({}, 99), ({"payment_status":"paid"}, 0), ({"payment_order_id":"fixture-only"}, 0)):
            with self.subTest(changes=changes, price=price):
                state = deepcopy(initial)
                next(x for x in state["experts"] if x["id"] == self.payload["expert_id"])["reference_price"] = price
                state["expert_bookings"][0].update(changes)
                state["users"][self.uid]["bookings"][0].update(changes)
                self.store.save(state)
                retry = self.post()
                self.assertEqual(retry.status_code, 409, retry.text)
                self.assertNotIn("我的预约", retry.json()["detail"])
                self.assertEqual(self.store.load(), state)
