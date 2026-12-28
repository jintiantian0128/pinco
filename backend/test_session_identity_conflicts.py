"""Regression coverage for session claims using only isolated synthetic accounts."""
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import main
from state_store import JsonFileStateStore


class SessionIdentityConflictTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = JsonFileStateStore(os.path.join(directory.name, "state.json"), main.default_beta_state)
        for key, value in (("_state_store", self.store), ("exchange_wechat_code", lambda *_: None),
                           ("PINCO_ADMIN_TOKEN", "unit-admin")):
            stub = patch.object(main, key, value)
            stub.start()
            self.addCleanup(stub.stop)
        state = main.default_beta_state()
        a = main.ensure_user(state, "identity-a", "合成A", "weapp")
        b = main.ensure_user(state, "identity-b", "合成B", "weapp")
        self.a, self.b = a["profile"]["user_id"], b["profile"]["user_id"]
        self.ha = {"X-Pinco-Session": main.issue_user_session(a)}
        self.hb = {"X-Pinco-Session": main.issue_user_session(b)}
        expert = state["experts"][0]
        expert["owner_user_id"] = self.b
        self.store.save(state)
        self.api = TestClient(main.app)
        booked = self.api.post("/api/v1/bookings", headers=self.ha,
                               json=dict(user_id=self.a, expert_id=expert["id"],
                                         expert_name="合成专家", topic="测试", slot=expert["slots"][0], desc="测试预约"))
        self.assertEqual(booked.status_code, 200, booked.text)
        self.bid = booked.json()["booking"]["id"]
        self.read = "/api/v1/experts/bookings"
        self.write = f"/api/v1/experts/bookings/{self.bid}/decision"

    def test_query_identity_consistency_and_normal_read(self):
        baseline = self.store.load()
        legit = self.api.get(self.read, params={"expert_user_id": self.b}, headers=self.hb)
        self.assertEqual(legit.status_code, 200, legit.text)
        self.assertEqual([row["id"] for row in legit.json()["bookings"]], [self.bid])
        for params in ([("user_id", self.a), ("expert_user_id", self.b)],
                       [("expert_user_id", self.a), ("expert_user_id", self.b)],
                       [("expert_user_id", self.b), ("expert_user_id", self.a)]):
            for headers in (self.ha, self.hb):
                with self.subTest(params=params, headers=headers is self.ha):
                    response = self.api.get(self.read, params=params, headers=headers)
                    self.assertEqual(response.status_code, 401, response.text)
                    self.assertNotIn(self.bid, response.text)
        for params in ([("user_id", self.b), ("expert_user_id", self.b)],
                       [("expert_user_id", self.b), ("expert_user_id", self.b)]):
            self.assertEqual(self.api.get(self.read, params=params, headers=self.hb).status_code, 200)
        self.assertEqual(self.api.get(self.read, params={"expert_user_id": self.b}).status_code, 401)
        self.assertEqual(self.store.load(), baseline)

    def test_body_identity_consistency_and_rejected_requests_do_not_write(self):
        baseline = self.store.load()
        mixed = json.dumps(dict(user_id=self.a, expert_user_id=self.b, decision="confirmed"))
        duplicate = '{"expert_user_id":' + json.dumps(self.a) + ',"expert_user_id":' + json.dumps(self.b) + ',"decision":"confirmed"}'
        for raw in (mixed, duplicate):
            for content_type in ("application/json", "application/vnd.pinco+json", ""):
                headers = {**self.ha, **({"Content-Type": content_type} if content_type else {})}
                response = self.api.post(self.write, content=raw, headers=headers)
                self.assertEqual(response.status_code, 401, response.text)
        for value in (17, True, [self.a], {"id": self.a}):
            response = self.api.post(self.write, json=dict(expert_user_id=self.b, user_id=value,
                                                           decision="confirmed"), headers=self.hb)
            self.assertEqual(response.status_code, 401, response.text)
        cross = self.api.post(self.write, params={"user_id": self.a}, headers=self.ha,
                              json=dict(expert_user_id=self.b, decision="confirmed"))
        self.assertEqual(cross.status_code, 401, cross.text)
        self.assertEqual(self.api.post(self.write, json=dict(expert_user_id=self.b, decision="confirmed")).status_code, 401)
        malformed = self.api.post(self.write, params={"expert_user_id": self.b},
                                  headers={"Content-Type": "application/json"}, content="{broken")
        self.assertEqual(malformed.status_code, 401, malformed.text)
        self.assertEqual(self.store.load(), baseline)
        self.assertEqual(self.store.load()["expert_bookings"][0]["status_code"], "intent_submitted")

    def test_same_identity_and_existing_public_admin_paths(self):
        raw = '{"user_id":' + json.dumps(self.b) + ',"expert_user_id":' + json.dumps(self.b) + ',"expert_user_id":' + json.dumps(self.b) + ',"decision":"confirmed"}'
        ok = self.api.post(self.write, params={"expert_user_id": self.b},
                          headers={**self.hb, "Content-Type": "application/json"}, content=raw)
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(self.store.load()["expert_bookings"][0]["status_code"], "confirmed")
        self.assertEqual(self.api.get("/api/v1/experts").status_code, 200)
        self.assertEqual(self.api.get("/api/v1/admin/developer-notifications", headers={"X-Pinco-Admin-Token": "unit-admin"}).status_code, 200)
        self.assertEqual(self.api.get("/api/v1/admin/developer-notifications").status_code, 403)
