# Pinco 1.12.18 后续迭代 · 职业探索、岗位匹配与岗位辅导

以 1.12.18 的主线提交 `866b92e` 为基础。以下描述代码行为和验收方法。生产部署、每日采集覆盖率和微信真机体验需要独立验收。

## 会话与进展

- 保留会话、学社、专家、我的四个底部入口。会话空白页展示「探索方向」「岗位匹配」「岗位辅导」。会话中从「更多」切换，旧的简历、方向、目标岗位、情绪场景及分享入口保留。独立筛选在「更多」内。
- 场景建议按首次使用、应届、在职成长、已有简历、已有目标、收藏、投递、面试、未通过、Offer 排列。履历为空时可先讲一件校园小事，不强制填目标。情绪场景、回答尚未完成和等待补充信息时收起后续操作。
- 在「我的求职进展」查看经历、收藏、真实 JD、辅导任务、投递阶段及提醒。收藏或生成材料不计投递，只有明确记录的结果进入统计。按岗位去重，重复提交同一阶段不增加记录，保留最近 50 次阶段变化。
- 返回会话时按已保存的方向、城市和年限查索引，显示最多三条提醒，已到期的个人事项优先。可忽略候选、继续辅导或关闭主动推荐。主动推荐开关不取消自己设置的到期提醒。没有配置微信站外推送。
- 个人记录与共享市场分开。未经确认的偏好只进入待确认区，明确要求记住的原话按既有记忆规则处理。跨会话前可确认、修改、忽略或忘记，用户间以会话鉴权隔离。

## 四类材料及使用边界

| 材料 | 位置 | 用法 |
| --- | --- | --- |
| 岗位详情 | `backend/market_seed.json`、MySQL 独立状态行 pinco_market | 2026 年 12 月 13–21 日的 641 次观察归并为 426 条来源直链。原采集时间保留。只对 48 小时内未过期的可读详情统计样本，实时检索另标来源。|
| 职业知识 | `backend/ai_careers.json` | 产品、运营、算法、研发共 12 个岗位原型。比较工作内容、取舍、尝试任务和参考来源。历史案例不作在招证明。|
| 求职与面试 | `backend/career_cases.json`、个人岗位 outcomes | 8 道模拟题和反馈要点用于练习。真实投递、面试结果只取用户主动记录，未收集真实面经库。|
| 在职成长 | `backend/career_cases.json` | 12 个教学情境按方向、经验提供项目练习。尚无真实晋升样本，不能据此预测录用或晋升。|

`career_service.py` 在会话、JD 解读、岗位材料和面试中检索材料。匹配区分确定冲突、待核实条件与已有经历。样本提及次数不代表市场占比。来源摘要不充作完整 JD。通过自己补充的原文再做针对性材料。未填写经验和明确填 0 年分开处理。1–5 年默认排除实习和学生限定岗位，保留“带教实习生”等正式岗位。没有合格岗位时不放宽年限凑数。

## 更新与部署

在 backend 目录操作。整理后的输入是数组，每条字段参考 market_seed.json。保留 company、title、location、summary、url、platform、checked_at、status 和有来源的 jd_description、requirements、salary_range。不得加入个人档案、联系方式或登录信息。

```sh
python3 daily_market.py --reviewed --check < market_seed.json
python3 daily_market.py --check
python3 refresh_jobs.py < reviewed-listings.json
python3 refresh_jobs.py --check-urls < allowed-detail-urls.json
```

前两条只检查。第一条读取现有数据，第二条会联网发现并核验。后两条写本地 data 目录，直链数组只需 platform、url。该目录不随容器发布。本地索引和历史分别原子写入。服务端通过持久化状态保留首次观察、最近观察、状态和最后可读字段。索引以平台和详情路径去重，不重置旧记录时间。

每日任务位于 `.github/workflows/refresh-career-market.yml`。仅在 main 运行，计划北京时间 08:17。在上海、北京、深圳、杭州、南京轮换四类关键词，检索猎聘、脉脉、BOSS 直聘、智联和小红书招聘，最多处理 40 个允许的详情链接。遵守 robots.txt，遇登录验证、重定向或限制即停。搜索无直链时轮换复查已有详情地址。访问受限和未核实记录仅供后台复核，不延长有效期。零有效详情会报告失败，不能保证每天有新增。

1. 先在测试环境核对后端版本与数据持久化、用户隔离、原生输入验收。仓库 main 推送可能直接触发生产部署。
2. 每日任务通过 GitHub Actions OIDC 短期凭证导入，云托管需能访问 GitHub 签名公钥。限制为该仓库 main 分支的 refresh-career-market.yml 定时或手动任务。若已配置 `PINCO_MARKET_IMPORT_TOKEN` 则优先使用，服务端必须配置相同值。不要给采集任务管理员凭据。上线前核对 daily_market.py 的导入目标。生产接口为 `POST /api/v1/admin/market/import`，专用请求头为 `X-Pinco-Market-Token`。
3. 获得生产写入授权并部署后，手动运行工作流，检查 received、eligible、history 和采集日期。授权环境也可运行 `python3 daily_market.py --reviewed --publish < reviewed-listings.json`。不把任务成功等同于在招确认。需要暂停时禁用工作流并撤销专用密钥。

## 岗位运营

登录 /admin 后切换到「岗位管理」。支持按岗位、公司、地点、来源或链接搜索，按状态筛选。使用「导入 JSON」上传原始日文件数组，每批最多 1000 条。无效行将阻止整批写入并返回行号。历史暂存文件中的推测拆分字段不用于回填。

- 查看来源时在招聘网站自行登录或完成验证，勿将验证码或 Cookie 交给采集脚本。只有核对过可投和详情才能点「已核验原页并更新」。普通编辑不改变核验时间。人工修订优先于自动字段。
- 下架和删除对当前索引、远程搜索补充、岗位推荐生效。回收站恢复后仍需手动上架。已保存的个人求职记录保持原样。重复导入不会清除运营状态。不同运营同时操作时以版本校验防止覆盖。
- 部署后 /ready 首次检查会将初始数据与原有 market_index、market_history 合并到 MySQL 的 pinco_market 独立状态行。确认 state.market_version 为 2026-12-21.v1 且 state.market_records 至少为 426。事务失败回滚，不修改旧用户状态行。后续读取复用已迁移数据。更新快照时同步更新 SEED_VERSION。数据库需按生产环境备份策略备份。
- 采集脚本可在 backend 目录或使用脚本完整路径执行。旧记录保留原始检查时间。只把 48 小时内的有效详情列入近期可读。任务日志按来源报告跳过原因，不输出管理员凭据。

## 验收

后端测试另需 httpx。仓库根目录执行以下命令。

```sh
python3 -m unittest discover -s backend -p 'test_*.py'
cd pinco-miniapp
npm run test:chat
node --test career-entry.test.mjs
node critical-flows.test.mjs
npx tsc --noEmit --skipLibCheck
npm run build:weapp -- --no-check
```

微信开发者工具打开 pinco-miniapp 目录。验收中文联想、光标中插、撤回编辑、草稿跨会话、录音打断、弱网重试和切后台回执，详见 CHAT_RELEASE_CHECKLIST.md。分别用未定方向应届生、在职成长者和 5 年经验求职者，从会话验证探索、收藏、补 JD、辅导、阶段变化、提醒关闭。核对真机时需记录前后端版本。离线回放只验证交互与筛选逻辑，模型质量和对求职决策的实际帮助有待真人试用。
