/**
 * 数据新鲜度巡检 —— 由 GitHub Actions 定时调用
 *
 * 为什么需要（真实事故）：
 * /api/admin/metrics 是 admin-only 的**被动拉取**接口。管道断了不会有人知道，
 * 除非碰巧登进去看。X 断流 57 天、PH 断流 47 天，全程无人察觉。
 *
 * 本脚本把「新鲜度」变成**主动推送**的指标：
 * 任一源超出容忍窗口 → Bark 推送 + run 页面注解。
 * **不再以非 0 退出**：GitHub 的 Actions 失败邮件是账号级设置，
 * 无法按仓库关闭，每天 3 次的巡检会把告警变成邮件轰炸（ADR-0013）。
 *
 * 用法: npx tsx scripts/check-freshness.ts
 */
import { logger } from '@/lib/logger'
import dotenv from 'dotenv'
import path from 'path'
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') })
import { getLastIngestedBySource } from '@/lib/db'
import { detectStaleSources } from '@/lib/freshness'
import { annotateErrors, notifyBark, runUrl, writeStepSummary } from './lib/notify'
const log = logger.child({ script: 'check-freshness' })

async function main() {
  const lastIngested = await getLastIngestedBySource()
  const alerts = detectStaleSources(lastIngested)
  const now = Date.now()
  console.log(`[${new Date().toISOString()}] 数据新鲜度巡检`)
  for (const { source, lastIngestedAt } of lastIngested) {
    const age = lastIngestedAt ? `${Math.floor((now - lastIngestedAt) / 3600000)}h 前` : '从未'
    console.log(`  ${source}: 最后入库 ${age}`)
  }
  if (alerts.length === 0) {
    console.log('  ✅ 所有数据源新鲜')
    return
  }
  // 输出结构化告警，便于在 run 日志里机器可读地追溯
  console.log(
    JSON.stringify({ stale: alerts.map((a) => ({ source: a.source, message: a.message })) }),
  )
  for (const a of alerts) {
    log.error(`  ⚠️ ${a.source}: ${a.message}`)
  }

  annotateErrors(alerts.map((a) => ({ title: `freshness:${a.source}`, message: a.message })))
  writeStepSummary(
    [
      '## 🚨 数据新鲜度巡检发现问题',
      '',
      '> 本次 run 保持绿色：告警走 Bark 推送，不触发 GitHub 失败邮件（ADR-0013）。',
      '',
      '| 来源 | 明细 |',
      '| --- | --- |',
      ...alerts.map((a) => `| ${a.source} | ${a.message} |`),
    ].join('\n'),
  )
  const url = runUrl()
  const delivered = await notifyBark({
    title: '🚨 news-monitor 数据新鲜度巡检',
    text: [
      ...alerts.map((a) => `• ${a.source}: ${a.message}`),
      ...(url ? ['', `详情: ${url}`] : []),
    ].join('\n'),
  })
  log.warn(
    delivered
      ? '  告警已推送 Bark；run 保持绿色（不再触发 GitHub 邮件）'
      : '  告警未能推送 Bark，仅写入 run 页面；run 保持绿色',
  )
}
main().catch(async (err) => {
  const message = err instanceof Error ? err.message : String(err)
  log.error(`巡检脚本自身失败: ${message}`)
  annotateErrors([{ title: 'freshness-check', message: `巡检脚本自身失败: ${message}` }])
  writeStepSummary(
    [
      '## 🚨 数据新鲜度巡检自身失败',
      '',
      '本轮未能检查数据新鲜度。',
      '',
      '```',
      message,
      '```',
    ].join('\n'),
  )
  await notifyBark({
    title: '🚨 数据新鲜度巡检自身失败',
    text: ['巡检脚本抛错，本轮未完成检查。', '', message, runUrl() ?? ''].join('\n'),
  })
  // 不 exit 1：GitHub 失败邮件无法按仓库关闭（ADR-0013）
})
