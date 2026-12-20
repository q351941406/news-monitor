/**
 * 入库编排的集成测试（真 PostgreSQL）
 *
 * 单元测试（src/lib/__tests__/ingest.test.ts）锁的是「决定哪些条目该写」，
 * 这里锁的是「写下去之后库里真的只有收录的那些」——
 * 尤其是 raw_items 与 ai_analysis 的外键、幂等 upsert 和 dropped 计数。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'

// 只替换 AI 调用；DB 走真库（测试 schema）
vi.mock('@/lib/ai-service', () => ({
  generateBatchSummaryDetailed: vi.fn(),
}))

import { generateBatchSummaryDetailed } from '@/lib/ai-service'
import { ingestScrapedItems } from '@/lib/ingest'
import { getPgPool } from '@/lib/db'
import { createTestTables, dropTestSchema } from './db-test-helper'
import type { RawItem } from '@/sources/types'

function tweet(id: string): RawItem {
  return {
    id,
    source: 'twitter',
    title: '@author',
    url: `https://x.com/author/status/${id.slice(2)}`,
    rawData: { text: `text of ${id}` },
    fetchedAt: 1_700_000_000_000,
  }
}

describe('ingestScrapedItems —— 真 DB', () => {
  beforeAll(async () => {
    await createTestTables()
  })
  afterAll(async () => {
    await dropTestSchema()
  })
  beforeEach(async () => {
    await getPgPool().query('TRUNCATE raw_items CASCADE')
    vi.clearAllMocks()
  })

  it('只把 AI 收录的条目与摘要写进库', async () => {
    vi.mocked(generateBatchSummaryDetailed).mockResolvedValue({
      results: [
        { id: 'x:1', summary: '摘要 1', details: '详情 1' },
        { id: 'x:2', summary: '摘要 2', details: '详情 2' },
      ],
      totalBatches: 1,
      failedBatches: 0,
    })

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, [
      tweet('x:1'),
      tweet('x:2'),
      tweet('x:3'),
    ])

    expect(result).toEqual({ fetched: 3, stored: 2, kept: 2, dropped: 1 })

    const pool = getPgPool()
    const raw = await pool.query<{ id: string }>('SELECT id FROM raw_items ORDER BY id')
    expect(raw.rows.map((r) => r.id)).toEqual(['x:1', 'x:2'])

    const analyses = await pool.query<{ item_id: string; summary: string }>(
      'SELECT item_id, summary FROM ai_analysis ORDER BY item_id',
    )
    expect(analyses.rows).toEqual([
      { item_id: 'x:1', summary: '摘要 1' },
      { item_id: 'x:2', summary: '摘要 2' },
    ])
  })

  it('AI 批次失败时一条都不写（不把故障当成「全不收录」）', async () => {
    vi.mocked(generateBatchSummaryDetailed).mockResolvedValue({
      results: [],
      totalBatches: 1,
      failedBatches: 1,
    })

    const pool = getPgPool()
    await expect(
      ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, [tweet('x:9')]),
    ).rejects.toThrow(/AI 筛选\/摘要失败/)

    const raw = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM raw_items')
    expect(raw.rows[0].count).toBe(0)
    const analyses = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM ai_analysis',
    )
    expect(analyses.rows[0].count).toBe(0)
  })

  it('重复抓取同一批推文不会重复计数（主键幂等）', async () => {
    vi.mocked(generateBatchSummaryDetailed).mockResolvedValue({
      results: [{ id: 'x:1', summary: '摘要 1', details: '详情 1' }],
      totalBatches: 1,
      failedBatches: 0,
    })

    const source = { slug: 'twitter', name: 'X / Twitter' }
    const first = await ingestScrapedItems(source, [tweet('x:1')])
    const second = await ingestScrapedItems(source, [tweet('x:1')])

    expect(first.stored).toBe(1)
    expect(second.stored).toBe(0)
    expect(second.kept).toBe(1)

    const pool = getPgPool()
    const raw = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM raw_items')
    expect(raw.rows[0].count).toBe(1)
    const analyses = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM ai_analysis',
    )
    expect(analyses.rows[0].count).toBe(1)
  })
})
