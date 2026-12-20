/**
 * 抓取入库编排 —— 把「源返回的 RawItem」变成「库里的内容」
 *
 * 默认路径是纯存储；对登记为「入库前 AI 筛选」的源（目前只有 X / Twitter），
 * 用一次 AI 调用同时完成筛选与摘要，只把收录的条目写进 raw_items。
 *
 * 为什么放在这里而不是 Source 里：Source 必须是纯数据转换（ADR-0004），
 * 且抓取与富化的失败归因要分开（ADR-0009）。本模块是抓取脚本的编排层，
 * 不是数据源实现 —— 换掉源不影响它，换掉策略也不影响源。
 *
 * 为什么「判定不收录」= 不写库：推文是时间线流，垃圾内容没有归档价值；
 * 留在库里就要额外维护可见性谓词（计数 / 待归组 / 归档 / 巡检），
 * 漏一处就会把垃圾重新露给用户。直接不写库是最小机制（ADR-0015）。
 */
import { storeRawItems, storeAIAnalysis, saveScrapeSnapshot } from '@/lib/db'
import { generateBatchSummaryDetailed } from '@/lib/ai-service'
import type { RawItem } from '@/sources/types'

/** 需要「入库前 AI 筛选 + 摘要」的源。新增源时在这里登记一行 */
export const FILTER_ON_INGEST_SOURCES = new Set(['twitter'])

export function needsIngestFilter(slug: string): boolean {
  return FILTER_ON_INGEST_SOURCES.has(slug)
}

export interface IngestResult {
  /** 源本次返回的条数（无论是否收录） */
  fetched: number
  /** 实际新写入 raw_items 的条数（已存在的重复条目不计数） */
  stored: number
  /** AI 判定收录的条数 */
  kept: number
  /** AI 判定不收录、因而没有写库的条数 */
  dropped: number
}

/**
 * 把一次抓取的结果写入数据库。
 *
 * - 普通源：整批 storeRawItems
 * - 筛选源：一次 AI 调用（筛选 + 摘要），只写收录的条目与其 ai_analysis；
 *   AI 调用有批次失败时**整批不写**并抛错，让 run 红掉等重跑 ——
 *   否则「调用失败」会被当成「全都不收录」，静默丢光当天内容。
 */
export async function ingestScrapedItems(
  source: { slug: string; name: string },
  items: RawItem[],
): Promise<IngestResult> {
  if (!needsIngestFilter(source.slug)) {
    const stored = await storeRawItems(items)
    return { fetched: items.length, stored, kept: items.length, dropped: 0 }
  }

  if (items.length === 0) {
    return { fetched: 0, stored: 0, kept: 0, dropped: 0 }
  }

  // 先留一份原始批次（含后来被丢弃的），供设置页的效果测试使用。
  // 只保留最近一份；写入失败不该阻断抓取，只记日志。
  try {
    await saveScrapeSnapshot(source.slug, items)
  } catch (err) {
    console.warn('[ingest] 保存抓取快照失败（不影响入库）:', err)
  }

  const { results, totalBatches, failedBatches } = await generateBatchSummaryDetailed(
    items,
    source.slug,
  )

  if (failedBatches > 0) {
    throw new Error(
      `AI 筛选/摘要失败：${failedBatches}/${totalBatches} 个批次未返回有效结果，` +
        `本批 ${items.length} 条一条未入库（等重跑，避免把故障当成「全都不收录」）`,
    )
  }

  // 模型可能返回不存在的 id、或重复 id：只认本次输入里的条目，且每个 id 只收一次
  const byId = new Map(items.map((item) => [item.id, item]))
  const seen = new Set<string>()
  const accepted: Array<{ item: RawItem; summary: string; details?: string }> = []
  for (const result of results) {
    const item = byId.get(result.id)
    if (!item || seen.has(result.id)) continue
    seen.add(result.id)
    accepted.push({ item, summary: result.summary, details: result.details })
  }

  const stored = await storeRawItems(accepted.map((entry) => entry.item))
  for (const entry of accepted) {
    await storeAIAnalysis(entry.item.id, entry.summary, entry.details)
  }

  return {
    fetched: items.length,
    stored,
    kept: accepted.length,
    dropped: items.length - accepted.length,
  }
}
