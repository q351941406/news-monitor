/**
 * 巡检告警通道：Bark 推送 + GitHub 注解 + Job Summary
 *
 * 为什么不再用「非 0 退出 → workflow 红」（2026-12，见 ADR-0013）：
 * GitHub Actions 的失败通知是**账号级**开关，无法按仓库关闭。
 * 巡检每天跑 3 次，只要 `exit 1`，维护者每天就收 3 封邮件；
 * 告警疲劳会让人错过真故障，恰好背离巡检的初衷。
 *
 * 现在的分工：
 * - 业务异常 → Bark 推送（主通道，人能第一时间看到）
 * - run 页面 → `::error::` 注解 + Job Summary（可追溯，但不影响 run 状态）
 * - 退出码恒为 0（run 保持绿色，GitHub 不再发邮件）
 *
 * 未配置 `BARK_URL` 时静默降级为「只写注解 + Summary」，方便本地跑。
 */
import fs from 'fs'

const BARK_TIMEOUT_MS = 10_000

export interface BarkMessage {
  title: string
  text: string
  /** Bark 的推送状态标记；告警默认 failure */
  status?: 'success' | 'failure' | 'info'
}

/** 当前 run 的网页地址；本地运行时为 null */
export function runUrl(): string | null {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  if (!GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return null
  return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
}

/**
 * 推送 Bark（iOS）。返回是否送达；任何失败都只降级为 warning，绝不抛错 ——
 * 告警通道挂掉不应该让巡检本身变成故障。
 */
export async function notifyBark(message: BarkMessage): Promise<boolean> {
  const url = process.env.BARK_URL
  if (!url) {
    console.log('::warning::未配置 BARK_URL，本次告警只写入 run 页面')
    return false
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: message.title,
        text: message.text,
        status: message.status ?? 'failure',
      }),
      signal: AbortSignal.timeout(BARK_TIMEOUT_MS),
    })
    if (!res.ok) {
      console.log(`::warning::Bark 推送失败: HTTP ${res.status}`)
      return false
    }
    return true
  } catch (err) {
    console.log(`::warning::Bark 推送异常: ${(err as Error).message}`)
    return false
  }
}

/** 写 GitHub Actions Job Summary；本地运行时 no-op */
export function writeStepSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (!file) return
  try {
    fs.appendFileSync(file, `${markdown}\n`)
  } catch (err) {
    console.log(`::warning::写 Job Summary 失败: ${(err as Error).message}`)
  }
}

/**
 * 逐条输出 `::error::` 注解。
 *
 * 注意：注解只影响 run 页面的展示，**不会**改变 run 的 conclusion ——
 * 这正是我们要的：问题可见，但不触发 GitHub 邮件。
 */
export function annotateErrors(items: { title: string; message: string }[]): void {
  for (const { title, message } of items) {
    // title 是 command 的 property，需要额外转义 `:` 与 `,`，否则会被当成分隔符截断
    console.log(`::error title=${escapeProperty(title)}::${escapeData(message)}`)
  }
}

/** 消息体转义：`%`、回车、换行 */
function escapeData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

/** 属性值转义：在消息体规则之上，再加 `:` 与 `,` */
function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C')
}
