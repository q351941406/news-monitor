/**
 * 抓取快照仓库 —— 设置页提示词测试用的「原始批次」
 *
 * 每个源只保留最近一份：抓取时整行 upsert，不累积历史。
 * 它不参与任何展示 / 计数 / 聚合，只回答一个问题：
 * 「这一批原文长什么样，AI 当时是怎么筛的？」
 */
import { eq } from 'drizzle-orm'
import { getDb } from './connection'
import { scrapeSnapshots } from '../schema'
import type { RawItem } from '@/sources/types'

export interface ScrapeSnapshotData {
  items: RawItem[]
  capturedAt: number
}

/** 覆盖保存某源的最近一批原始抓取结果（空批次不覆盖旧快照） */
export async function saveScrapeSnapshot(source: string, items: RawItem[]): Promise<void> {
  if (items.length === 0) return
  const capturedAt = Date.now()
  const db = getDb()
  await db
    .insert(scrapeSnapshots)
    .values({ source, capturedAt, itemCount: items.length, items })
    .onConflictDoUpdate({
      target: scrapeSnapshots.source,
      set: { capturedAt, itemCount: items.length, items },
    })
}

/** 取某源最近一份快照；没有则 null */
export async function getScrapeSnapshot(source: string): Promise<ScrapeSnapshotData | null> {
  const db = getDb()
  const rows = await db
    .select()
    .from(scrapeSnapshots)
    .where(eq(scrapeSnapshots.source, source))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  return {
    items: Array.isArray(row.items) ? (row.items as RawItem[]) : [],
    capturedAt: Number(row.capturedAt),
  }
}
