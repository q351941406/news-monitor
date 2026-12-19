# Sentry 监控与告警 — 运维文档

> 本文档记录 news-monitor 的 Sentry 监控配置。**供 AI / 维护者查阅，无需登录平台日常查看**。
> 更新日期：2026-08-06

## 1. 项目信息

| 项目           | 值                                           |
| -------------- | -------------------------------------------- |
| Org slug       | `xxx`                                        |
| Project        | `news-monitor`                               |
| 控制台         | https://xxx.sentry.io/projects/news-monitor/ |
| DSN            | `https://xxx@xxx.ingest.us.sentry.io/xxx`    |
| 账号邮箱（主） | `xxx@xxx.com`                                |
| 账号邮箱（备） | `xxx@xxx.com`                                |

> ⚠️ 主邮箱已切换为 iCloud。所有 Sentry 告警邮件发到主邮箱。

## 2. 环境变量（由各平台注入）

| 变量                     | 值 / 说明                               | 存放位置                               |
| ------------------------ | --------------------------------------- | -------------------------------------- |
| `SENTRY_DSN`             | 上面 DSN                                | Vercel (prod+preview) + GitHub secrets |
| `NEXT_PUBLIC_SENTRY_DSN` | 上面 DSN                                | Vercel (prod+preview)                  |
| `SENTRY_ORG`             | `xxx`                                   | Vercel (prod+preview) + GitHub secrets |
| `SENTRY_PROJECT`         | `news-monitor`                          | Vercel (prod+preview) + GitHub secrets |
| `SENTRY_AUTH_TOKEN`      | 用于 source maps 上传（权限大，勿外泄） | GitHub secrets + Vercel (production)   |

留空 DSN = SDK 自动 noop，不影响本地开发。

## 3. 告警规则（已激活）

| 规则                                         | 触发条件                  | 动作                                                                            |
| -------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| Notify on all new issues (Bark)              | 任何**新 issue** 首次出现 | **Bark 推送**（集成 `mas-bark-7041d2` → `https://notify.holomer.space/sentry`） |
| Send a notification for high priority issues | Sentry 判定为高优先级     | **Bark 推送**（同一集成）                                                       |

> 2026-12-19 起两条规则的 action 已从 `email` 改为 `webhook`，Sentry 不再发邮件（见 ADR-0014）。
> workflow id 分别为 `3815531` / `3815514`，detector 均为 `8014946`（Issue Stream / news-monitor）。

### 抓取任务失败告警

三个 scrape workflow（github/twitter/producthunt）在**重试 2 次后仍失败**时，
用 `sentry-cli send-event` 上报 Sentry → 触发「新 issue」规则 → **Bark 推送**。
指纹带日期，同一天同源重复失败合并为一条，不刷屏。

## 4. 邮件通知链路

| 通知来源                                     | 收件邮箱 / 通道                               |
| -------------------------------------------- | --------------------------------------------- |
| Sentry 错误 / 高优先级 / 抓取失败            | **Bark 推送**（集成 `mas-bark`，见 ADR-0014） |
| GitHub 平台通知（抓取 / 富化 workflow 失败） | `xxx@xxx.com`（GitHub 主邮箱，用户选择保留）  |
| **巡检告警**（可展示性 / 数据新鲜度）        | **Bark 推送**（不进邮箱，见 ADR-0013）        |

> 巡检类 workflow 已改为绿色退出（不再触发 GitHub Actions 邮件），告警走 Bark。
> 原因是 GitHub 的 Actions 通知是**账号级**开关，无法按仓库单独关闭。
> 如需把 GitHub 通知也切到 iCloud：GitHub Settings → Notifications → 通知邮箱选已验证的 iCloud 地址（不改主邮箱）。

## 5. 健康检查相关过滤

SDK 已过滤以下噪音，不上报不告警：

- `/api/health` 探活事务
- `AbortError`（HMR 噪音）
- `ECONNRESET`

## 6. 常用运维操作（API 方式，供 AI 使用）

所有请求带 `Authorization: Bearer $SENTRY_AUTH_TOKEN`（存于 GitHub secrets，AI 需要时从 secrets 读取）。

```bash
# 查看未解决 issue
curl -H "Authorization: Bearer $TOKEN" \
  "https://sentry.io/api/0/projects/xxx/news-monitor/issues/?query=is:unresolved&statsPeriod=24h"

# 查看告警规则
curl -H "Authorization: Bearer $TOKEN" \
  "https://sentry.io/api/0/projects/xxx/news-monitor/rules/"

# 查看组织成员
curl -H "Authorization: Bearer $TOKEN" \
  "https://sentry.io/api/0/organizations/xxx/members/"
```

## 7. 告警通道的 API 维护（Sentry Workflow Engine）

Sentry 旧的 `/projects/{org}/{project}/rules/` 端点已下线（2026-12 实测 404），
现在走 Workflow Engine：

```bash
# 列出全部告警
curl -H "Authorization: Bearer $SENTRY_TOKEN" \
  "https://sentry.io/api/0/organizations/<ORG>/workflows/"

# 查看单条（含 action 详情）
curl -H "Authorization: Bearer $SENTRY_TOKEN" \
  "https://sentry.io/api/0/organizations/<ORG>/workflows/3815531/"

# 可用 action 的 schema（含可选的集成 slug）
curl -H "Authorization: Bearer $SENTRY_TOKEN" \
  "https://sentry.io/api/0/organizations/<ORG>/available-actions/"

# 把 action 换成 Bark webhook
curl -X PUT -H "Authorization: Bearer $SENTRY_TOKEN" -H 'Content-Type: application/json' \
  "https://sentry.io/api/0/organizations/<ORG>/workflows/3815531/" \
  -d '{"name":"Notify on all new issues (Bark)","actionFilters":[{"id":"<FILTER_ID>","logicType":"all","conditions":[],"actions":[{"id":"<ACTION_ID>","type":"webhook","integrationId":null,"config":{"targetIdentifier":"mas-bark-7041d2","targetDisplay":null,"targetType":null},"data":{},"status":"active"}]}]}'

# 不落库地试触发一次（验证 Bark 是否可达）
curl -X POST -H "Authorization: Bearer $SENTRY_TOKEN" -H 'Content-Type: application/json' \
  "https://sentry.io/api/0/organizations/<ORG>/test-fire-actions/" \
  -d '{"actions":[{"type":"webhook","integrationId":null,"config":{"targetIdentifier":"mas-bark-7041d2"},"data":{}}],"projectSlug":"news-monitor"}'
```

坑：`webhook` 类型的 `integrationId` **必须为 null**（填值会报
`Integration ID is not allowed for action type webhook`）；
`actionFilters[].id` 必须是该 workflow 自己的 filter id。
