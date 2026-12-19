/**
 * 可展示性巡检 —— 「有数字、没内容」的唯一兜底
 *
 * 为什么需要（真实事故 2026-10）：
 * 徽标数字统计 raw_items 的未读行数，列表渲染 topic_groups。
 * 两套口径脱钩时（内容已入库、但没挂上任何主题组），
 * 用户看到的是一个无法解释的数字：GitHub 徽标 8、列表整页空白，
 * 而这 8 条在首页、归档页全都无处可寻。
 *
 * 而新鲜度巡检（check-freshness）只看「最后入库时间」——
 * 数据天天有入库，巡检永远绿，永远发现不了这件事。
 *
 * 本脚本把「可展示性」变成主动推送的指标：
 * 某源有未读内容却一个主题组都没有 / 未读内容卡在未归组超过阈值
 * → Bark 推送 + run 页面注解。**不再以非 0 退出**：
 * GitHub 的 Actions 失败邮件是账号级设置，无法按仓库关闭（ADR-0013）。
 *
 * 用法: npx tsx scripts/check-visibility.ts
 */
import { logger } from '@/lib/logger'
import dotenv from 'dotenv'
import path from 'path'
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') })
import { getNewsCounts, getUngroupedSummaryBySource, getTopicGroupCountsBySource } from '@/lib/db'
import { detectVisibilityIssues, type VisibilityAlert } from '@/lib/visibility'
import { annotateErrors, notifyBark, runUrl, writeStepSummary } from './lib/notify'
const log = logger.child({ script: 'check-visibility' })

/** run 页面的 Job Summary（Markdown） */
function renderSummary(alerts: VisibilityAlert[]): string {
  const rows = alerts.map(
    (a) =>
      `| ${a.source} | ${a.type === 'no_groups' ? '整页空白' : '未归组'} | ${a.message} | ${a.count} |`,
  )
  return [
    '## 🚨 可展示性巡检发现问题',
    '',
    '> 本次 run 保持绿色：告警走 Bark 推送，不触发 GitHub 失败邮件（ADR-0013）。',
    '',
    '| 来源 | 类型 | 明细 | 条数 |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n')
}

/** Bark 推送正文 */
function renderBarkText(alerts: VisibilityAlert[]): string {
  const lines = alerts.map((a) => `• ${a.source}: ${a.message}`)
  const url = runUrl()
  if (url) lines.push('', `详情: ${url}`)
  return lines.join('\n')
}

async function main() {
  const [counts, ungrouped, groupCounts] = await Promise.all([
    getNewsCounts(),
    getUngroupedSummaryBySource(),
    getTopicGroupCountsBySource(),
  ])
  const inputs = Object.keys(counts).map((source) => {
    const summary = ungrouped.find((u) => u.source === source)
    return {
      source,
      unread: counts[source]?.unread ?? 0,
      groupCount: groupCounts[source] ?? 0,
      ungroupedCount: summary?.count ?? 0,
      oldestUngroupedAt: summary?.oldestFetchedAt ?? null,
    }
  })
  console.log(`[${new Date().toISOString()}] 可展示性巡检`)
  for (const i of inputs) {
    console.log(
      `  ${i.source}: 未读 ${i.unread} · 主题组 ${i.groupCount} · 未归组 ${i.ungroupedCount}`,
    )
  }
  const alerts = detectVisibilityIssues(inputs)
  if (alerts.length === 0) {
    console.log('  ✅ 所有来源的未读内容都能在页面上找到')
    return
  }
  // 输出结构化告警，便于在 run 日志里机器可读地追溯
  console.log(
    JSON.stringify({
      alerts: alerts.map((a) => ({ source: a.source, type: a.type, message: a.message })),
    }),
  )
  for (const a of alerts) {
    log.error(`  ⚠️ ${a.source}: ${a.message}`)
  }

  annotateErrors(alerts.map((a) => ({ title: `visibility:${a.source}`, message: a.message })))
  writeStepSummary(renderSummary(alerts))
  const delivered = await notifyBark({
    title: '🚨 news-monitor 可展示性巡检',
    text: renderBarkText(alerts),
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
  annotateErrors([{ title: 'visibility-check', message: `巡检脚本自身失败: ${message}` }])
  writeStepSummary(
    [
      '## 🚨 可展示性巡检自身失败',
      '',
      '本轮未能检查内容可展示性。',
      '',
      '```',
      message,
      '```',
    ].join('\n'),
  )
  await notifyBark({
    title: '🚨 可展示性巡检自身失败',
    text: ['巡检脚本抛错，本轮未完成检查。', '', message, runUrl() ?? ''].join('\n'),
  })
  // 不 exit 1：GitHub 失败邮件无法按仓库关闭（ADR-0013）
})
