# Pinco 1.0.10

微信开发者工具使用本目录的 dist。上传时填写 1.0.10，版本以微信后台回执为准。

## 用户更新说明

优化消息输入、草稿和发送状态。新增职业探索、岗位匹配和岗位辅导入口，可按城市与工作年限筛选岗位，保存求职进展。支持查看并确认岗位推荐和简历优化计划，继续未完成的任务。

## 发布核对

- 基于主线 4a02ee2，保留原生输入组件、独立职业档案授权、岗位运营及任务核验。
- 运行 node --test chat-turn.test.mjs career-entry.test.mjs career-confirmation.test.mjs 和 node critical-flows.test.mjs。
- 生成微信生产包，按 docs/CHAT_RELEASE_CHECKLIST.md 核对输入、回执和恢复。确认「我的求职进展」能取消计划且不发送消息，确认执行时绑定本次计划。
- 岗位刷新使用原始核验时间重试，不能用历史总量代替在招岗位数。
