import asyncio
import contextlib
from datetime import datetime, timedelta
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
import main
import market
import job_search_diagnostics as diag


class JobSearchDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app, raise_server_exceptions=False)
        self.query = "AI产品经理"
        self.uid = "synthetic-user-private-id"
        self.secret = "PRIVATE_SENTINEL_NOT_LOGGED"
        self.link = "https://www.zhaopin.com/jobdetail/CC991122.htm"
        self.row = dict(platform="zhaopin", url=self.link, title="AI产品经理", company="示例科技",
                        location="上海", summary="负责产品规划", status="detail",
                        checked_at=(datetime.now(market.TZ) - timedelta(hours=1)).isoformat())
        self.payload = dict(query=self.query, user_id=self.uid, city="上海", years_experience=2, platforms="zhaopin")
        self.auth = {"X-Pinco-Session": self.secret + "-session"}
        patches = [patch.object(main, "user_session_is_valid", return_value=True),
                   patch.object(main, "current_market", return_value=[self.row]),
                   patch.object(main, "get_agent_user_context", return_value={"career_profile": {"years_experience": 2}, "private_note": self.secret}),
                   patch.object(main, "JSEARCH_API_KEY", ""),
                   patch.object(main, "_baidu_search_jobs", return_value=[])]
        self.mocks = []
        for item in patches:
            self.mocks.append(item.start())
            self.addCleanup(item.stop)

    def request(self, changes=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            r = self.client.post(diag.ROUTE, json={**self.payload, **(changes or {})}, headers=self.auth)
        rows = []
        for line in out.getvalue().splitlines():
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if isinstance(obj, dict) and obj.get("event") in {"job_search_start", "job_search_end"}:
                rows.append(obj)
        self.assertEqual([x["event"] for x in rows], ["job_search_start", "job_search_end"], out.getvalue())
        initial, final = rows
        tid = r.headers.get(diag.TRACE_HEADER, "")
        self.assertRegex(tid, r"^[0-9a-f]{32}$")
        self.assertEqual(initial["trace_id"], tid)
        self.assertEqual(final["trace_id"], tid)
        self.assertEqual(final["route"], diag.ROUTE)
        self.assertEqual(final["http_status"], r.status_code)
        self.assertEqual(set(final["stage_ms"]), set(diag.STAGES))
        self.assertGreaterEqual(final["elapsed_ms"], 0)
        self.assertTrue(all(isinstance(x, (int, float)) and x >= 0 for x in final["stage_ms"].values()))
        logged = json.dumps(rows, ensure_ascii=False)
        for secret in (self.uid, self.secret, self.link, self.query, "上海", "years_experience", "resume_info", "X-Pinco-Session"):
            self.assertNotIn(secret, logged)
            self.assertNotIn(secret, out.getvalue())
        return r, final

    def test_success_index_only_unique_random_trace_and_no_external(self):
        r, d = self.request()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([x["url"] for x in r.json()["jobs"]], [self.link])
        self.assertEqual(d["stage"], "return")
        self.assertEqual(d["source_status"], "source_linked_candidates")
        self.assertEqual(d["sources"], dict(attempted=0, succeeded=0, failed=0))
        self.assertIsNone(d["error_class"])
        self.mocks[-1].assert_not_called()
        _, d2 = self.request()
        self.assertNotEqual(d["trace_id"], d2["trace_id"])

    def test_market_error_and_profile_error_generic500(self):
        with patch.object(main, "current_market", side_effect=RuntimeError(self.secret)):
            r, d = self.request()
            self.assertEqual(r.status_code, 500)
            self.assertEqual(d["stage"], "market_index")
            self.assertEqual(d["error_class"], "RuntimeError")
            self.assertNotIn(self.secret, r.text)
        with patch.object(main, "get_agent_user_context", side_effect=ValueError(self.secret)):
            r, d = self.request()
            self.assertEqual(r.status_code, 500)
            self.assertEqual(d["stage"], "profile")
            self.assertEqual(d["error_class"], "ValueError")
            self.assertNotIn(self.secret, r.text)
        class NonAllowlistedError(Exception):
            pass
        with patch.object(main, "get_agent_user_context", side_effect=NonAllowlistedError(self.secret)):
            r, d = self.request()
            self.assertEqual(r.status_code, 500)
            self.assertEqual(d["error_class"], "OtherError")

    def test_provider_counts_and_existing_partial_all_failure_http200(self):
        def source(query, city, key, limit):
            if key == "zhaopin":
                return []
            raise TimeoutError(self.secret)
        with patch.object(main, "_baidu_search_jobs", side_effect=source):
            r, d = self.request(dict(platforms="zhaopin,boss", refresh=True))
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual([x["url"] for x in r.json()["jobs"]], [self.link])
            self.assertEqual(d["sources"], dict(attempted=2, succeeded=1, failed=1))
            self.assertEqual(d["source_status"], "source_linked_candidates")
            self.assertEqual(d["source_errors"], {"TimeoutError": 1})
        with patch.object(main, "current_market", return_value=[]), patch.object(main, "_baidu_search_jobs", side_effect=TimeoutError(self.secret)):
            r, d = self.request(dict(platforms="zhaopin,boss"))
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["query_analysis"]["status"], "sources_unavailable")
            self.assertEqual(d["source_status"], "sources_unavailable")
            self.assertEqual(d["sources"], dict(attempted=2, succeeded=0, failed=2))
            self.assertIsNone(d["error_class"])
            self.assertEqual(d["source_errors"], {"TimeoutError": 2})

    def test_validation_and_return_error_keep_http_status(self):
        r, d = self.request(dict(query="A"))
        self.assertEqual(r.status_code, 400)
        self.assertEqual(d["stage"], "entry")
        r, d = self.request(dict(query=self.secret * 10))
        self.assertEqual(r.status_code, 422)
        self.assertEqual(d["stage"], "entry")
        with patch.object(main, "user_session_is_valid", return_value=False):
            r, d = self.request()
            self.assertEqual(r.status_code, 401)
            self.assertEqual(d["stage"], "entry")
        with patch.object(main, "JobSearchResponse", return_value={"jobs": None, "query": self.secret}):
            r, d = self.request()
            self.assertEqual(r.status_code, 500)
            self.assertEqual(d["stage"], "return")
            self.assertIn(d["error_class"], {"ResponseValidationError", "ValidationError"})
            self.assertNotIn(self.secret, r.text)

    def test_internal_agent_search_has_no_http_trace_or_side_effect(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = asyncio.run(main.search_jobs(main.JobSearchRequest(**self.payload)))
        self.assertEqual([job.url for job in result.jobs], [self.link])
        self.assertNotIn("job_search_", out.getvalue())

    def test_cancel_not_swallowed_and_other_routes_not_logged(self):
        async def cancelled(_):
            raise asyncio.CancelledError()
        req = SimpleNamespace(method="POST", url=SimpleNamespace(path=diag.ROUTE))
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(asyncio.CancelledError):
            asyncio.run(diag.middleware(req, cancelled))
        final = json.loads(out.getvalue().splitlines()[-1])
        self.assertEqual(final["error_class"], "CancelledError")
        self.assertIsNone(final["http_status"])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            r = self.client.get("/api/v1/nonexistent-diagnostics-test")
        self.assertEqual(r.status_code, 404)
        self.assertNotIn("job_search_", out.getvalue())
        self.assertNotIn(diag.TRACE_HEADER, r.headers)
