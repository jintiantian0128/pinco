"""Exercise lost import receipts without making network requests."""
import io
import json
import socket
from datetime import datetime
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import daily_market
import market


class MarketDeliveryTests(TestCase):
    def setUp(self):
        now = datetime.now(market.TZ)
        self.rows = [dict(platform="zhaopin", url="https://www.zhaopin.com/jobdetail/ABC.htm",
                          status="closed", checked_at=now.isoformat())]
        for name, value in (("credentials", {"X-Pinco-Market-Token": "unit-test"}),
                            ("build_opener", None), ("time", None)):
            stub = patch.object(daily_market, name)
            mock = stub.start()
            self.addCleanup(stub.stop)
            if name == "credentials":
                mock.return_value = value
            if name == "build_opener":
                self.send = mock.return_value.open

    def test_lost_receipt_after_commit_does_not_duplicate_or_renew_jobs(self):
        history = {}
        def accept(request, timeout):
            self.assertGreater(timeout, 25)
            rows = json.loads(request.data)
            history.update(market.history(history, rows, datetime.now(market.TZ)))
            if self.send.call_count == 1:
                raise socket.timeout("lost receipt")
            return io.BytesIO(b'{"received":1,"eligible":0,"history":1}')
        self.send.side_effect = accept
        self.assertEqual(daily_market.publish(self.rows)["history"], 1)
        self.assertEqual(self.send.call_count, 2)
        self.assertEqual(self.send.call_args_list[0].args[0].data, self.send.call_args_list[1].args[0].data)
        self.assertEqual(len(history), 1)
        self.assertEqual(next(iter(history.values()))["last_seen"], self.rows[0]["checked_at"])

    def test_timeout_is_bounded(self):
        self.send.side_effect = URLError(TimeoutError())
        with self.assertRaises(URLError):
            daily_market.publish(self.rows)
        self.assertEqual(self.send.call_count, 2)

    def test_service_unavailable_is_bounded(self):
        self.send.side_effect = [HTTPError(daily_market.ENDPOINT, 503, "unavailable", {}, None)
                                 for _ in range(2)]
        with self.assertRaises(HTTPError) as error:
            daily_market.publish(self.rows)
        self.assertEqual(error.exception.code, 503)
        self.assertEqual(self.send.call_count, 2)

    def test_rejected_or_incomplete_import_is_not_replayed(self):
        self.send.side_effect = HTTPError(daily_market.ENDPOINT, 403, "denied", {}, None)
        with self.assertRaises(HTTPError):
            daily_market.publish(self.rows)
        self.assertEqual(self.send.call_count, 1)
        self.send.side_effect = None
        self.send.return_value = io.BytesIO(b'{"received":0}')
        with self.assertRaises(RuntimeError):
            daily_market.publish(self.rows)
        self.assertEqual(self.send.call_count, 2)

    def test_receipt_requires_all_three_consistent_integer_counts(self):
        valid = {"received": 1, "eligible": 0, "history": 1}
        for receipt in ({"received": 1}, dict(valid, eligible=None), dict(valid, history=-1),
                        dict(valid, received=True), dict(valid, history="1"),
                        dict(valid, eligible=2), []):
            with self.subTest(receipt=receipt):
                self.send.reset_mock()
                self.send.return_value = io.BytesIO(json.dumps(receipt).encode())
                with self.assertRaisesRegex(RuntimeError, "incomplete market import receipt"):
                    daily_market.publish(self.rows)
                self.assertEqual(self.send.call_count, 1)

    def test_each_city_is_searched_for_each_role_family(self):
        calls = []
        def search(query, city, platform, cap):
            calls.append((city, next(i for i, terms in enumerate(daily_market.KEYWORDS) if query in terms)))
            return []
        daily_market.discover(search, 1, delay=lambda _: None, cities=daily_market.CITIES)
        self.assertEqual(set(calls), {(city, i) for city in daily_market.CITIES
                                      for i in range(len(daily_market.KEYWORDS))})

    def test_scheduled_recovery_after_two_503s(self):
        self.send.side_effect = [io.BytesIO(b'{"status":"online"}'),
            HTTPError(daily_market.ENDPOINT, 503, "busy", {}, None),
            HTTPError(daily_market.ENDPOINT, 503, "busy", {}, None),
            io.BytesIO(b'{"received":1,"eligible":0,"history":1}')]
        self.assertEqual(daily_market.deliver(self.rows)["received"], 1)
        calls = [c.args[0] for c in self.send.call_args_list]
        self.assertTrue(calls[0].endswith('/health'))
        self.assertEqual([r.data for r in calls[1:]], [calls[1].data]*3)
        self.assertEqual([c.args[0] for c in daily_market.time.sleep.call_args_list], [8,35])

    def test_scheduled_auth_failure_is_terminal(self):
        self.send.side_effect = [io.BytesIO(b'{"status":"online"}'),
                                 HTTPError(daily_market.ENDPOINT, 403, "denied", {}, None)]
        with self.assertRaises(HTTPError):
            daily_market.deliver(self.rows)
        self.assertEqual(self.send.call_count, 2)
