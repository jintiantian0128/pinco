import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import main
import overview_access as view


class ReadOnlyPilot(unittest.TestCase):
    def setUp(self):
        self.http = TestClient(main.app, base_url="https://testserver")
        self.headers = {"Sec-Fetch-Site": "same-origin", "X-Pinco-Overview": "1"}
        for item in [patch.object(main, "PINCO_ADMIN_TOKEN", "x"*40),
                     patch.object(main, "PINCO_ADMIN_USERNAME", "fixture"),
                     patch.object(main, "PINCO_ADMIN_PASSWORD", "fixture-password-123"),
                     patch.object(main, "load_beta_state", return_value={"users": {
                         "private-person": {"profile":{"wechat_bound": True, "nickname":"private-name"},
                                            "pilot_path":{"entered":"2020-01-01T10:00:00","channel":"xhs"}}}})]:
            item.start()
            self.addCleanup(item.stop)

    def opt_in(self):
        login = self.http.post("/api/v1/admin/login", json={"username":"fixture", "password":"fixture-password-123"})
        self.assertNotIn(view.COOKIE, self.http.cookies)
        auth = {**self.headers, "X-Pinco-Admin-Token":login.json()["access_token"]}
        result = self.http.post(view.PATH, headers=auth)
        self.assertEqual(result.status_code, 200)
        for attr in ["Secure", "HttpOnly", "SameSite=strict", "Max-Age=604800", "Path="+view.PATH]:
            self.assertIn(attr, result.headers["set-cookie"])
        self.assertEqual(set(result.json()), {"expires_at"})

    def test_read_only_and_forget(self):
        self.assertEqual(self.http.get(view.PATH, headers=self.headers).status_code, 401)
        self.assertEqual(self.http.post(view.PATH, headers=self.headers).status_code, 403)
        self.opt_in()
        result = self.http.get(view.PATH, headers=self.headers)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(set(result.json()), {"pilot","expires_at","generated_at","release_sha"})
        self.assertEqual(result.json()["pilot"]["channels"]["xhs"]["entered"], 1)
        self.assertNotIn("private-", result.text)
        self.assertIn("no-store", result.headers["cache-control"])
        self.assertNotIn("set-cookie", result.headers)
        self.assertEqual(self.http.get("/api/v1/admin/operations").status_code, 403)
        self.assertEqual(self.http.get("/api/v1/admin/users/overview").status_code, 403)
        self.assertEqual(self.http.post(view.PATH, headers=self.headers).status_code, 403)
        self.assertEqual(self.http.delete(view.PATH, headers=self.headers).status_code, 200)
        self.assertEqual(self.http.get(view.PATH, headers=self.headers).status_code, 401)

    def test_invalid_session_and_cross_site(self):
        self.opt_in()
        for method in ["GET","POST","DELETE"]:
            self.assertEqual(self.http.request(method, view.PATH, headers={
                **self.headers, "Sec-Fetch-Site":"cross-site"}).status_code, 403)
        with patch.object(main, "PINCO_ADMIN_PASSWORD", "fixture-changed-password"):
            self.assertEqual(self.http.get(view.PATH, headers=self.headers).status_code, 401)
        with patch.object(main, "load_beta_state", side_effect=RuntimeError("private-token")):
            result = self.http.get(view.PATH, headers=self.headers)
            self.assertEqual(result.status_code, 503)
            self.assertNotIn("private-token", result.text)
        with patch.object(view, "LIFETIME", -1):
            self.opt_in_expired()
        self.assertEqual(self.http.get(view.PATH, headers=self.headers).status_code, 401)

    def opt_in_expired(self):
        self.http.post(view.PATH, headers={**self.headers,"X-Pinco-Admin-Token":"x"*40})
