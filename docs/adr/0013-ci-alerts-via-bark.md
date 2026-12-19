# ADR-0013: 巡检告警改走 Bark，不再用「workflow 红」触发 GitHub 邮件

## 日期

2026-12-19

## 状态

已采纳

## 背景

2026-12-19 实测：`Content Visibility Check` 最近 11 次 run **全部失败**。
它按 `0 7,15,23 * * *` 每天触发 3 次 —— 等于每天 3 封 GitHub Actions 失败邮件。

失败本身是真的（`producthunt: 40 条未读内容超过 24 小时仍未归入主题`），
但把「run 变红」当作通知手段，在这个仓库里行不通：

1. **GitHub Actions 通知是账号级开关**（Settings → Notifications → System → Actions）。
   官方没有「仅对这个仓库关闭」的选项；仓库 Watch 的 Custom 只覆盖
   Issues / Pull Requests / Releases / Security alerts / Discussions，**不含 Actions**。
2. **`ignore` 该仓库同样无效**：Actions 通知独立于 repository watching。
3. 于是只剩二选一：要么全账号关掉 Actions 邮件（连抓取任务真失败也收不到），
   要么每天收 3 封同一问题的邮件 —— 告警疲劳最终会把真故障一起淹掉。

## 决策

巡检类任务（`visibility-check`、`freshness-check`）的异常**不再以非 0 退出**：

- **退出码恒为 0**：run 保持绿色，GitHub 不再发失败邮件
- **告警走 Bark**：`POST https://notify.holomer.space/bark`，字段 `title` / `text` / `status`
  （沿用 Port automation `notify_deploy_result` 已在用的同一条通道）
- **run 页面留痕**：逐条 `::error::` 注解 + Job Summary，保证不依赖外部通道也能追溯
- **通知逻辑收敛**到 `scripts/lib/notify.ts`，两个巡检共用
- **`BARK_URL` 由 GitHub secret 注入**；未配置时降级为「只写 run 页面」，本地照常可跑

## 备选（已拒绝）

- **账号级关闭 Actions 邮件**：会同时屏蔽抓取任务的真失败告警，影响面覆盖所有仓库
- **ignore 该仓库**：对 Actions 通知无效，还会丢掉 Issues / PR 通知
- **只修 producthunt 未归组问题**：能消掉这一轮邮件，但下次巡检发现异常时邮件照发；
  根因仍要单独修，与通知通道是两件事
- **改成开 GitHub Issue 告警**：Issue 本身仍会发通知邮件，还多一套状态管理

## 后果

- 巡检发现问题时 Actions 页面是**绿色**，只剩 `::error::` 注解与 Job Summary；
  必须看 run 页面或 Bark 才能发现 —— 这是关掉邮件的必然代价
- **Bark 成为单点**：它挂了告警就完全静默（用户 2026-12-19 明确接受）
- 抓取类 workflow（`scrape-*` / `enrich` / `reaggregate`）**保持原样**：
  它们是业务执行，失败变红合理，也不在「每天 3 次」的巡检频率上
- `producthunt` 40 条未读超过 24h 未归组是**真实数据问题**，
  本次只换通知通道，不修复内容
