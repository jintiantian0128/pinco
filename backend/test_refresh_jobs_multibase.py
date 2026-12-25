import json
import unittest
from datetime import datetime
from unittest.mock import patch, call

import market
import refresh_jobs


class MultiBase(unittest.TestCase):
    now = datetime(2026, 12, 22, 12, tzinfo=market.TZ)
    sources = {
        "zhaopin": "https://www.zhaopin.com/jobdetail/CC009.htm",
        "xiaohongshu": "https://job.xiaohongshu.com/social/position/12345",
    }

    def parse(self, source, html):
        row = {"url": self.sources[source], "platform": source, "checked_at": self.now.isoformat()}
        return refresh_jobs.parse_detail(row, html)

    def assert_both(self, row, expected):
        index = market.merge([], [row], self.now)
        self.assertEqual(len(index), 1)
        self.assertEqual(index[0]["location"], expected)
        for city in ("北京", "上海", "上海、北京", "深圳"):
            expected_urls = [] if city == "深圳" else [row["url"]]
            with self.subTest(city=city):
                found = market.matching(index, "AI产品", city, market.SITES, self.now)
                self.assertEqual([job["url"] for job in found], expected_urls)

    @staticmethod
    def place(city):
        return {"address": {"addressLocality": city}}

    def structured(self, locations):
        data = {"@type": "JobPosting", "title": "AI产品经理", "hiringOrganization": {"name": "示例科技"},
                "jobLocation": locations, "description": "负责客服产品。任职要求：本科及以上。"}
        html = '<script type="application/ld+json">' + json.dumps(data, ensure_ascii=False) + '</script>'
        return self.parse("xiaohongshu", html)

    def public_html(self, location):
        return self.parse("zhaopin", f"""
            <title>AI产品经理招聘_示例科技招聘 - 智联招聘</title><h1>AI产品经理</h1>
            <ul><li>{location}</li><li>3-5年</li></ul>
            <h2>职位描述</h2><div>岗位职责：设计企业问答助手，分析业务数据和评测数据，规划产品模块与迭代。
            任职资格：三年产品设计经验，有独立交付智能客服产品和协同研发经验。</div>
            <h2>工作地点</h2>办公楼<h2>公司信息</h2><a>示例科技</a>""")

    def test_jsonld_keeps_unique_bases(self):
        row = self.structured([self.place("北京"), self.place(" 上海 "), self.place("北京")])
        self.assert_both(row, "北京、上海")
        self.assertEqual(row["requirements"], "本科及以上。")

    def test_jsonld_can_skip_missing_address(self):
        self.assertEqual(self.structured([{"address": None}, None, self.place("上海")])["location"], "上海")

    def test_jsonld_single_and_unknown(self):
        self.assertEqual(self.structured(self.place("上海"))["location"], "上海")
        self.assertEqual(self.structured([None, {"address": "上海"}])["status"], "unverified")

    def test_public_explicit_bases(self):
        row = self.public_html("<a>北京</a> 、 <a>上海</a> 浦东新区")
        self.assert_both(row, "北京、上海·浦东新区")

    def test_public_single_and_unstructured(self):
        self.assertEqual(self.public_html("<a>上海</a> 浦东新区")["location"], "上海·浦东新区")
        self.assertEqual(self.public_html("上海、3-5年")["status"], "unverified")


    def test_jsonld_first_item_malformed_and_empty_lists(self):
        for locations in ([None, self.place('上海')],
                          ['上海', self.place('北京')],
                          [{'address': []}, self.place('上海')]):
            with self.subTest(locations=locations):
                row = self.structured(locations)
                self.assertEqual(row['status'], 'detail')
                self.assertEqual(row['location'], locations[-1]['address']['addressLocality'])
        for locations in ([], None, [{'address': {'addressLocality': []}}]):
            with self.subTest(locations=locations):
                row = self.structured(locations)
                self.assertEqual(row['status'], 'unverified')
                self.assertNotIn('location', row)

    def test_crawl_invalid_location_does_not_block_following_same_host(self):
        first = self.sources['xiaohongshu']
        second = first.replace('12345', '12346')
        third = first.replace('12345', '12347')

        def page(locations):
            data = {'@type': 'JobPosting', 'title': 'AI产品经理',
                    'hiringOrganization': {'name': '示例科技'},
                    'jobLocation': locations, 'description': '负责客服产品。任职要求：本科及以上。'}
            return '<script type="application/ld+json">' + json.dumps(data, ensure_ascii=False) + '</script>'
        entries = [{'platform': 'xiaohongshu', 'url': url} for url in (first, second, third)]
        with patch.object(refresh_jobs, 'read_page', side_effect=[
                'User-agent: *\nAllow: /', page([self.place('上海'), self.place('北京')]),
                page([None]), page(self.place('上海·浦东新区'))]) as fetch, \
                patch.object(refresh_jobs.time, 'sleep'):
            rows = list(refresh_jobs.crawl(entries))
        self.assertEqual(fetch.call_args_list, [call('https://job.xiaohongshu.com/robots.txt'), call(first), call(second), call(third)])
        self.assertEqual([(row['url'], row['status']) for row in rows],
                         [(first, 'detail'), (second, 'unverified'), (third, 'detail')])
        self.assertEqual(rows[0]['location'], '上海、北京')
        self.assertNotIn('location', rows[1])
        self.assertEqual(rows[2]['location'], '上海·浦东新区')

    def test_jsonld_unsafe_locality_does_not_discard_other_explicit_base(self):
        row = self.structured([self.place('https://invalid.example'), self.place('上海')])
        self.assertEqual(market.validate(row, self.now)['location'], '上海')
        self.assertEqual(self.structured([self.place('https://invalid.example')])['status'], 'unverified')


if __name__ == "__main__":
    unittest.main()
