from datetime import datetime, timedelta
import io
import json
import os
import sys
import tempfile
import time
import unittest
from unittest.mock import patch, Mock
from urllib.error import HTTPError

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

import daily_market
import main
import market
import market_admin
import market_auth
from state_store import JsonFileStateStore, MySQLStateStore
from test_state_store_mysql import FakePyMySQL


class MarketTests(unittest.TestCase):
    path = "/api/v1/admin/market"

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.store = JsonFileStateStore(os.path.join(root.name, "sandbox.json"), main.default_beta_state)
        self.now = datetime.now(market.TZ)
        self.job = dict(platform="zhaopin", url="https://www.zhaopin.com/jobdetail/CC001.htm", title="AI产品经理",
                        company="示例科技", location="上海", summary="负责产品设计", status="detail",
                        checked_at=(self.now - timedelta(hours=2)).isoformat())
        for stub in (patch.object(main, "_state_store", self.store), patch.object(main, "PINCO_ADMIN_TOKEN", "testing"),
                     patch.object(market, "snapshot", return_value=[self.job])):
            stub.start()
            self.addCleanup(stub.stop)
        self.api = TestClient(main.app, headers={"X-Pinco-Admin-Token": "testing"})

    def get(self, status=""):
        return self.api.get(self.path, params={"status": status}).json()["items"]

    def change(self, item, action, code=200, **fields):
        response = self.api.post(self.path+"/manage", json=dict(key=item["key"], revision=item["revision"],
                                                               action=action, fields=fields))
        self.assertEqual(response.status_code, code, response.text)
        return response.json()

    def test_control_survives_reingest_and_live_search(self):
        initial = self.get()[0]
        edited = self.change(initial, "edit", title="AI产品负责人")
        self.assertEqual(initial["checked_at"], edited["checked_at"])
        self.change(initial, "hide", 409)
        hidden = self.change(edited, "hide")
        new = dict(self.job, checked_at=self.now.isoformat(), company="更新科技")
        self.assertEqual(self.api.post(self.path+"/import", json=[new]).json()["eligible"], 0)
        hidden = self.get("hidden")[0]
        self.assertEqual((hidden["title"], hidden["company"]), ("AI产品负责人", "更新科技"))
        self.assertEqual(self.change(hidden, "show")["state"], "active")
        deleted = self.change(self.get()[0], "delete")
        self.api.post(self.path+"/import", json=[new])
        self.assertFalse(self.get())
        self.assertEqual(len(self.get("deleted")), 1)
        live = dict(title="AI产品经理招聘_示例科技招聘 - 智联招聘", url=self.job["url"]+"?via=feed",
                    snippet="上海 岗位职责 产品设计")
        with patch.object(main, "_baidu_search_jobs", return_value=[live]):
            self.assertEqual(self.api.post("/api/v1/jobs/search", json=dict(query="AI产品经理", platforms="zhaopin",
                                                                          refresh=True)).json()["total"], 0)
        self.assertEqual(self.change(deleted, "restore")["state"], "hidden")

    def test_replay_after_commit_and_503_preserves_job_and_counts(self):
        client = TestClient(main.app)
        job = dict(self.job, url=self.job["url"].replace("001", "003"))
        payloads, receipts = [], []

        def submit(request, timeout):
            payloads.append(request.data)
            response = client.post(self.path + "/import", content=request.data,
                                   headers=dict(request.header_items()))
            self.assertEqual(response.status_code, 200)
            receipts.append(response.json())
            if len(receipts) == 1:
                raise HTTPError(request.full_url, 503, "receipt unavailable", {}, None)
            return io.BytesIO(response.content)

        with patch.dict(os.environ, PINCO_MARKET_IMPORT_TOKEN="collector"), \
                patch.object(daily_market, "build_opener") as opener, \
                patch.object(daily_market, "time"):
            opener.return_value.open.side_effect = submit
            receipt = daily_market.publish([job])

        self.assertEqual(receipt, {"received": 1, "eligible": 2, "history": 2})
        self.assertEqual([entry["added"] for entry in receipts], [1, 0])
        self.assertEqual(payloads, [payloads[0]] * 2)
        self.assertEqual(len(self.get()), 2)
        stored = next(row for row in self.get() if row["url"] == job["url"])
        self.assertEqual(stored["first_seen"], job["checked_at"])
        self.assertEqual(stored["checked_at"], job["checked_at"])
        self.assertEqual(stored["detail_at"], job["checked_at"])

    def test_replay_keeps_hidden_and_closed_jobs_out_of_live_search(self):
        active = self.job
        hidden = dict(active, url=active['url'].replace('001', '002'))
        closed = dict(active, url=active['url'].replace('001', '003'))
        new = dict(active, url=active['url'].replace('001', '004'),
                   checked_at=(self.now - timedelta(minutes=30)).isoformat())
        closure = dict(closed, status='closed', checked_at=(self.now - timedelta(hours=1)).isoformat())
        self.assertEqual(self.api.post(self.path + '/import', json=[hidden, closed]).status_code, 200)
        self.change(next(row for row in self.get() if row['url'] == hidden['url']), 'hide')
        self.assertEqual(self.api.post(self.path + '/import', json=[closure]).status_code, 200)
        initial = next(row for row in self.get('active') if row['url'] == active['url'])
        client = TestClient(main.app)
        payloads, receipts, snapshots = [], [], []
        live = [dict(title='AI产品经理招聘_示例科技招聘 - 智联招聘', url=row['url'] + '?via=feed',
                     snippet='上海 岗位职责 产品设计') for row in (hidden, closed)]

        def submit(request, timeout):
            payloads.append(request.data)
            response = client.post(self.path + '/import', content=request.data, headers=dict(request.header_items()))
            self.assertEqual(response.status_code, 200, response.text)
            receipts.append(response.json())
            search = client.post('/api/v1/jobs/search', json=dict(query='AI产品经理', city='上海',
                                                                 platforms='zhaopin', refresh=True))
            self.assertEqual(search.status_code, 200, search.text)
            result = search.json()
            self.assertEqual(result['total'], 2)
            self.assertEqual({job['url'] for job in result['jobs']}, {active['url'], new['url']})
            self.assertTrue(all(job['source_status'] == 'indexed_detail' for job in result['jobs']))
            snapshots.append({row['url']: row for row in self.get()})
            if len(receipts) == 1:
                raise HTTPError(request.full_url, 503, 'receipt unavailable', {}, None)
            return io.BytesIO(response.content)

        # B is operator-hidden; C is a stale detail older than its confirmed closure.
        # A retry repeats the same evidence rather than creating a fresh observation.
        with patch.dict(os.environ, PINCO_MARKET_IMPORT_TOKEN='collector'), \
                patch.object(daily_market, 'build_opener') as opener, \
                patch.object(daily_market, 'time'), \
                patch.object(main, '_baidu_search_jobs', return_value=live) as discover:
            opener.return_value.open.side_effect = submit
            receipt = daily_market.publish([active, hidden, closed, new])

        self.assertEqual(discover.call_count, 2)
        self.assertEqual(receipt, {'received': 4, 'eligible': 2, 'history': 4})
        self.assertEqual([item['added'] for item in receipts], [1, 0])
        self.assertEqual(payloads, [payloads[0]] * 2)
        for snapshot in snapshots:
            self.assertEqual(snapshot[hidden['url']]['state'], 'hidden')
            self.assertEqual(snapshot[closed['url']]['state'], 'closed')
            self.assertEqual(snapshot[closed['url']]['checked_at'], closure['checked_at'])
            for field in ('first_seen', 'checked_at', 'detail_at'):
                self.assertEqual(snapshot[active['url']][field], initial[field])
                self.assertEqual(snapshot[new['url']][field], new['checked_at'])
        self.assertEqual(snapshots[0], snapshots[1])

    def test_expired_and_blocked_require_explicit_recheck(self):
        with patch.object(market, "snapshot", return_value=[dict(self.job, checked_at=(self.now-timedelta(days=26)).isoformat())]):
            old = self.get("expired")[0]
            old = self.change(old, "edit", summary="核实岗位要求")
            hidden = self.change(old, "hide")
            self.change(hidden, "show", 400)
            checked = self.change(hidden, "verify")
            self.assertEqual(self.change(checked, "show")["state"], "active")
        new = dict(self.job, url=self.job["url"].replace("001", "002"), status="blocked")
        self.api.post(self.path+"/import", json=[new])
        blocked = self.get("blocked")[0]
        self.assertNotIn("title", blocked)
        self.change(blocked, "edit", 400, title="未核实")
        self.change(blocked, "verify", 400)
        self.assertEqual(self.change(blocked, "verify", title="AI产品经理", company="示例科技",
                                     location="杭州", summary="已人工复核职责")["state"], "active")

    def test_reject_invalid_and_unauthorized(self):
        client = TestClient(main.app, headers={"X-Pinco-Market-Token": "collector"})
        with patch.dict(os.environ, PINCO_MARKET_IMPORT_TOKEN="collector"):
            self.assertEqual(client.get(self.path).status_code, 403)
            self.assertEqual(client.post(self.path+"/manage", json=dict(key="x",revision="x",action="delete")).status_code,403)
        self.change(self.get()[0], "edit", 400, checked_at=self.now.isoformat())
        self.change(self.get()[0], "edit", 400, title="<script>alert(1)</script>")
        bad = self.api.post(self.path+"/import", json=[dict(self.job, url=self.job["url"].replace("001","003")),{}])
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(len(self.get()), 1)

    def test_mysql_migration_commits_separately_and_rolls_back(self):
        driver = FakePyMySQL()
        with patch.dict(sys.modules, {"pymysql":driver}):
            db = MySQLStateStore("localhost:3306", "test", "test", "pinco", "pinco_state", main.default_beta_state)
        driver.payload = "{}"
        with patch.object(main, "_state_store", db):
            item = self.get()[0]
            writes = [(q, args) for q, args in driver.queries if q.startswith("UPDATE ")]
            self.assertEqual(writes[0][1][-1], "pinco_market")
            self.assertTrue(any("FOR UPDATE" in q for q, _ in driver.queries))
            driver.payload = writes[0][1][0]
            self.assertEqual(item["key"], self.get()[0]["key"])
            self.change(item, "edit", 400, url="https://example.org")
            self.assertEqual(driver.rollbacks, 1)

    def test_federated_identity_is_bound_to_repo_workflow_branch_and_audience(self):
        private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        now = int(time.time())
        claims = dict(market_auth.TRUST, iss=market_auth.ISSUER, aud=daily_market.ENDPOINT, iat=now, nbf=now,
                      exp=now+180, sub="test", event_name="schedule")
        with patch.object(market_auth, "keys") as keys:
            keys.return_value.get_signing_key_from_jwt.return_value.key = private.public_key()
            for extra in [{}, dict(aud="another"), dict(repository_id="42"), dict(ref="refs/heads/pr"),
                          dict(workflow_ref="other"), dict(event_name="pull_request"), dict(exp=now-5)]:
                token = jwt.encode({**claims, **extra}, private, algorithm="RS256", headers={"kid":"test"})
                response = TestClient(main.app).post(self.path+"/import", headers={"X-Pinco-Market-Oidc":token},json=[self.job])
                self.assertEqual(response.status_code, 403 if extra else 200)

    def test_multi_city_and_known_direct_links(self):
        search = Mock(return_value=[])
        links, failures = daily_market.discover(search, 3, delay=lambda _:None, cities=daily_market.CITIES)
        self.assertEqual({call.args[1] for call in search.call_args_list}, set(daily_market.CITIES))
        self.assertEqual(failures, 0)
        self.assertEqual(daily_market.revisit(links, 3)[0]["url"],self.job["url"])

    def test_replay_preserves_history_and_control(self):
        legacy = dict(self.job, checked_at=(self.now-timedelta(days=45)).isoformat())
        key = market.identity(legacy["url"])
        history = market.history({}, [legacy], self.now)
        history[key]["control"] = "hidden"
        state = {"market_history":history, "market_index":[dict(self.job, status="closed", checked_at=self.now.isoformat())]}
        market_admin.migrate(state,self.now)
        market_admin.migrate(state,self.now)
        record = state["market_history"][key]
        self.assertEqual(record["first_seen"], legacy["checked_at"])
        self.assertEqual(record["detail"]["checked_at"], self.job["checked_at"])
        self.assertEqual(record["status"],"closed")
        self.assertEqual(record["control"],"hidden")

    def test_challenge_is_queued_and_stops_host(self):
        from urllib.error import HTTPError
        import refresh_jobs
        error = HTTPError(self.job["url"], 429, "rate limit", {}, None)
        with patch.object(refresh_jobs, "read_page", side_effect=["User-agent: *\nAllow: /", error]) as fetch, \
                patch.object(refresh_jobs.time, "sleep"):
            rows = list(refresh_jobs.crawl([self.job, self.job]))
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual([r["status"] for r in rows], ["blocked"])

    def test_action_identity_request_no_static_secret(self):
        from io import BytesIO
        env = dict(ACTIONS_ID_TOKEN_REQUEST_URL="https://pipelines.actions.githubusercontent.com/test?api=1",
                   ACTIONS_ID_TOKEN_REQUEST_TOKEN="fixture", PINCO_MARKET_IMPORT_TOKEN="")
        with patch.dict(os.environ, env), patch.object(daily_market, "build_opener") as opener:
            opener.return_value.open.return_value = BytesIO(b'{"value":"workload"}')
            self.assertEqual(daily_market.credentials(), {"X-Pinco-Market-Oidc":"workload"})
            request = opener.return_value.open.call_args.args[0]
            self.assertIn("&audience=",request.full_url)
            self.assertNotIn("fixture",request.full_url)

    def test_public_html_verifies_title_employer_location_and_content(self):
        import refresh_jobs
        html = """<title>AI算法工程师招聘_示例科技招聘 - 智联招聘</title>
        <h1>AI算法工程师</h1><ul><li><a>上海</a> 浦东新区</li><li>3-5年</li></ul>
        <h2>职位描述</h2><div>岗位职责：设计企业问答助手，分析业务数据和评测数据，研发大模型检索模块。
        任职资格：三年软件开发经验，有独立部署经验。</div>
        <h2>工作地点</h2>办公楼<h2>公司信息</h2><a>示例科技</a>
        <h2>相似职位</h2><a href="/jobdetail/CC009.htm?src=search">AI产品经理</a>
        <a href="https://unsafe.invalid/jobdetail/CC008.htm">AI产品经理</a>"""
        raw = {k:self.job[k] for k in ("platform","url","checked_at")}
        links = []
        result = market.validate(refresh_jobs.parse_detail(raw, html, links), self.now)
        self.assertEqual(result["status"], "detail")
        self.assertEqual(result["location"], "上海·浦东新区")
        self.assertIsNone(result["salary_range"])
        self.assertIn("三年软件",result["summary"])
        self.assertNotIn("办公楼",result["summary"])
        self.assertEqual([row["url"] for row in links],["https://www.zhaopin.com/jobdetail/CC009.htm"])
        for bad in [html.replace("<h1>AI","<h1>其他"),html.replace("公司信息","推荐"),
                    html.replace("<a>示例科技", "<a>其他企业"), html+"安全验证", html+"职位已过期"]:
            self.assertNotEqual(refresh_jobs.parse_detail(raw,bad)["status"],"detail")
        with patch.object(refresh_jobs,"read_page",side_effect=["User-agent: *\nAllow: /",html,html]), \
                patch.object(refresh_jobs.time,"sleep"):
            self.assertEqual(len(list(refresh_jobs.crawl([raw],discover_related=True))),2)

    def test_partial_detail_retains_previous_evidence_without_renewing_it(self):
        full = dict(self.job, requirements="三年以上经验", salary_range="面议")
        excerpt = dict(self.job, checked_at=self.now.isoformat(), requirements="原页摘录：需要三年以上经验")
        history = market.history({}, [full,excerpt],self.now)
        record = history[market.identity(self.job["url"])]
        self.assertEqual(record["prior_detail"]["checked_at"],self.job["checked_at"])
        self.assertIsNone(record["detail"]["salary_range"])

    def test_automatic_recheck_does_not_replace_details_on_transient_failure(self):
        blocked = dict(self.job,status="blocked")
        unknown = dict(self.job,status="unverified")
        with patch.object(daily_market, "discover", return_value=([],0)), \
                patch.object(daily_market.refresh_jobs,"crawl",return_value=[self.job,blocked,unknown]), \
                patch.object(daily_market, "publish", return_value={}) as publish, \
                patch.object(sys, "argv", ["daily_market.py","--publish"]):
            daily_market.run()
            self.assertEqual([r["status"] for r in publish.call_args.args[0]],["detail"])
