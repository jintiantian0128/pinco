"""No network. Exercise the same merge, delivery, retry and receipt paths as production."""
import contextlib
from datetime import datetime, timedelta
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import market
import market_inbox as inbox


class ImportTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.state = self.root / "state"
        self.now = datetime.now(market.TZ) - timedelta(hours=1)
        self.path = self.root / (self.now.date().isoformat() + ".json")
        self.row = dict(platform="zhaopin", url="https://www.zhaopin.com/jobdetail/ABC.htm",
                        status="detail", checked_at=self.now.isoformat(), title="AI 产品经理",
                        company="测试公司", location="上海", summary="负责 AI 助手产品",
                        jd_description="设计对话产品", requirements="本科及以上", salary_range="15-20k")
        inbox.snapshot(self.path, [self.row])

    def run_import(self):
        return inbox.process([self.path], self.state)

    def test_duplicate_and_blocked_cannot_overwrite_detail(self):
        a = self.row
        rows = [a, dict(a, url=a["url"] + "?from=site"), dict(a, status="blocked")]
        data, bad, skip = inbox.prepare(rows, self.now, self.now.date())
        self.assertEqual((len(data), bad, skip), (1, [], 1))
        self.assertEqual(data[0]["requirements"], a["requirements"])
        self.assertEqual(data[0]["salary_range"], a["salary_range"])
        self.assertEqual(data[0]["jd_description"], a["jd_description"])

    def test_closure_wins_tie_without_renewing_old_checks(self):
        close = dict(self.row, status="closed")
        for rows in ([self.row, close], [close, self.row]):
            data, _, _ = inbox.prepare(rows, self.now, self.now.date())
            self.assertEqual(data[0]["status"], "closed")
        self.assertFalse(market.fresh(self.row, self.now + timedelta(days=3)))

    @patch("daily_market.deliver")
    def test_bad_row_visible_but_good_rows_once(self, deliver):
        inbox.snapshot(self.path, [dict(self.row, url="https://example.com"), self.row,
                                   dict(self.row, checked_at=(self.now-timedelta(days=3)).isoformat())])
        deliver.return_value = dict(received=1, history=1, eligible=1)
        self.assertFalse(self.run_import())
        self.assertFalse(self.run_import())
        deliver.assert_called_once()
        self.assertEqual(len(deliver.call_args.args[0]), 1)

    @patch("daily_market.deliver")
    def test_no_false_receipt_on_503_or_mismatch(self, deliver):
        deliver.side_effect = [HTTPError("url", 503, "busy", {}, None),
                               dict(received=0), dict(received=1, history=1, eligible=1)]
        self.assertFalse(self.run_import())
        self.assertFalse(self.run_import())
        self.assertFalse(list(self.state.glob("*.ok")))
        self.assertTrue(self.run_import())
        self.assertTrue(self.run_import())
        self.assertEqual(deliver.call_count, 3)
        self.assertEqual(deliver.call_args_list[0], deliver.call_args_list[2])

    @patch("daily_market.deliver")
    def test_crawl_pending_until_confirmed(self, deliver):
        path = self.state / "crawl-a.json"
        inbox.snapshot(path, [self.row])
        deliver.side_effect = [TimeoutError(), dict(received=1, history=1, eligible=1)]
        self.assertFalse(inbox.process([path], self.state))
        self.assertTrue(path.exists())
        self.assertTrue(inbox.process([path], self.state))
        self.assertFalse(path.exists())

    def test_summary_never_pairs_a_failed_batch_with_another_receipt(self):
        lines = [dict(batch="first", added=4, acknowledged_attempt=1),
                 dict(batch="first", source="a", received=6, eligible=8, history=24),
                 dict(batch="second", source="b", delivery_unconfirmed="TimeoutError")]
        (self.root / "inbox.log").write_text("\n".join(map(json.dumps, lines)))
        with contextlib.redirect_stdout(io.StringIO()) as output:
            inbox.summary(self.root)
        self.assertIn("| a | first | 6 | 4 | 8 | 24 |", output.getvalue())
        self.assertIn("Unconfirmed file: b", output.getvalue())
