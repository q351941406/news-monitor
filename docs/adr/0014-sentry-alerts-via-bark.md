# ADR-0014: Sentry 告警改走 Bark（复用 Internal Integration）

## 日期

2026-12-19

## 状态

已采纳

## 背景

Sentry 为 `news-monitor` 配了两条 issue alert：

| 规则                                         | 触发条件              | 原 action |
| -------------------------------------------- | --------------------- | --------- |
| Notify on all new issues (email)             | 任何新 issue 首次出现 | email     |
| Send a notification for high priority issues | Sentry 判定为高优先级 | email     |

应用运行时报错（`Sentry.captureException`）和抓取任务的
`sentry-cli send-event` 都会创建 issue，从而触发这两条规则发邮件。
用户要求「把 Sentry 告警也换成 Bark」，与 ADR-0013（CI 巡检告警走 Bark）统一通道。

## 决策

复用 org 内**已存在**的 Internal Integration `mas-bark-7041d2`
（`webhookUrl = https://notify.holomer.space/sentry`，`isAlertable = true`），
把 news-monitor 的两条 issue alert 的 action 从 `email` 换成 `webhook`：

| Workflow ID | 名称                                         | Detector                                 |
| ----------- | -------------------------------------------- | ---------------------------------------- |
| `3815531`   | Notify on all new issues (Bark)              | `8014946`（Issue Stream / news-monitor） |
| `3815514`   | Send a notification for high priority issues | `8014946`                                |

action 结构：

```json
{
  "type": "webhook",
  "integrationId": null,
  "config": { "targetIdentifier": "mas-bark-7041d2" },
  "data": {},
  "status": "active"
}
```

**只改 news-monitor 的规则**，MAS 等其他项目的规则保持 email —— 与 ADR-0013
「不牵连其他项目」的约束一致。

## 实施记录（2026-12-19 实测）

Sentry 的旧 REST 端点 `/api/0/projects/{org}/{project}/rules/` 已返回 **404**，
现在必须用 Workflow Engine API：

| 用途               | 端点                                                 |
| ------------------ | ---------------------------------------------------- |
| 列出告警           | `GET /api/0/organizations/{org}/workflows/`          |
| 查看单条           | `GET /api/0/organizations/{org}/workflows/{id}/`     |
| 更新               | `PUT /api/0/organizations/{org}/workflows/{id}/`     |
| 可用 action schema | `GET /api/0/organizations/{org}/available-actions/`  |
| 触发测试           | `POST /api/0/organizations/{org}/test-fire-actions/` |

几个坑：

- `integrationId` 对 `webhook` 类型**必须为 null**，
  填任何值都会得到 `Integration ID is not allowed for action type webhook`
- 目标集成写在 `config.targetIdentifier`，值为集成 slug
- 更新时 `actionFilters[].id` 必须传该 workflow 自己的 filter id，
  传错会得到 `Action filter ID ... does not belong to this workflow`

## 备选（已拒绝）

- **在 GitHub Actions 里直接 POST Bark**：绕过 Sentry 的指纹聚合，
  三个源的失败 + 运行时错误会各推一条；也丢失 issue 历史与「高优先级」判定
- **新建 Bark 专用集成**：org 内已有 `mas-bark` 且 `isAlertable`，复用即可
- **改 Sentry 用户级通知设置关邮件**：账号级，会连带 MAS 等项目一起静音

## 后果

- Sentry 不再给 news-monitor 发 issue 邮件，告警统一进 Bark
- **`mas-bark` 成为单点**：它挂了 Sentry 告警就静默 —— 与 ADR-0013 相同的已知代价
- 抓取任务的 `sentry-cli send-event` **不需要改代码**：
  创建 issue → 触发 webhook → Bark
- 若将来换项目/换 org，需要重新确认 Internal Integration 的 `isAlertable`
  与 `targetIdentifier`
