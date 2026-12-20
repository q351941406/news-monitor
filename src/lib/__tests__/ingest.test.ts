import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { RawItem } from '@/sources/types'

const mocks = vi.hoisted(() => ({
  storeRawItems: vi.fn(),
  storeAIAnalysis: vi.fn(),
  saveScrapeSnapshot: vi.fn(),
  generateBatchSummaryDetailed: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  storeRawItems: mocks.storeRawItems,
  storeAIAnalysis: mocks.storeAIAnalysis,
  saveScrapeSnapshot: mocks.saveScrapeSnapshot,
}))
vi.mock('@/lib/ai-service', () => ({
  generateBatchSummaryDetailed: mocks.generateBatchSummaryDetailed,
}))

import { ingestScrapedItems, needsIngestFilter } from '../ingest'

function tweet(id: string): RawItem {
  return {
    id,
    source: 'twitter',
    title: '@author',
    url: `https://x.com/author/status/${id.slice(2)}`,
    rawData: { text: `text of ${id}` },
    fetchedAt: 1,
  }
}

function tweetResult(id: string) {
  return { id, summary: `摘要 ${id}`, details: `详情 ${id}` }
}

describe('needsIngestFilter', () => {
  it('只有 X / Twitter 在入库前做 AI 筛选', () => {
    expect(needsIngestFilter('twitter')).toBe(true)
    expect(needsIngestFilter('github')).toBe(false)
    expect(needsIngestFilter('producthunt')).toBe(false)
  })
})

describe('ingestScrapedItems —— 普通源', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeRawItems.mockResolvedValue(2)
    mocks.saveScrapeSnapshot.mockResolvedValue(undefined)
  })

  it('整批写库，不调用 AI、不丢弃任何条目', async () => {
    const items = [tweet('x:1'), tweet('x:2')]
    const result = await ingestScrapedItems({ slug: 'github', name: 'GitHub' }, items)

    expect(result).toEqual({ fetched: 2, stored: 2, kept: 2, dropped: 0 })
    expect(mocks.storeRawItems).toHaveBeenCalledWith(items)
    expect(mocks.generateBatchSummaryDetailed).not.toHaveBeenCalled()
    expect(mocks.storeAIAnalysis).not.toHaveBeenCalled()
    expect(mocks.saveScrapeSnapshot).not.toHaveBeenCalled()
  })
})

describe('ingestScrapedItems —— AI 筛选源（X / Twitter）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeRawItems.mockResolvedValue(2)
    mocks.storeAIAnalysis.mockResolvedValue(undefined)
    mocks.saveScrapeSnapshot.mockResolvedValue(undefined)
  })

  it('只把模型收录的条目写库，并同时落摘要；未返回的计入 dropped', async () => {
    const items = [tweet('x:1'), tweet('x:2'), tweet('x:3')]
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [tweetResult('x:1'), tweetResult('x:2')],
      totalBatches: 1,
      failedBatches: 0,
    })

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items)

    expect(result).toEqual({ fetched: 3, stored: 2, kept: 2, dropped: 1 })
    expect(mocks.storeRawItems).toHaveBeenCalledWith([items[0], items[1]])
    expect(mocks.storeAIAnalysis).toHaveBeenCalledTimes(2)
    expect(mocks.storeAIAnalysis).toHaveBeenCalledWith('x:1', '摘要 x:1', '详情 x:1')
    expect(mocks.storeAIAnalysis).toHaveBeenCalledWith('x:2', '摘要 x:2', '详情 x:2')
    // 快照保存的是「原始批次」，必须在 AI 判定之前
    expect(mocks.saveScrapeSnapshot).toHaveBeenCalledWith('twitter', items)
    expect(mocks.saveScrapeSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.generateBatchSummaryDetailed.mock.invocationCallOrder[0],
    )
  })

  it('AI 批次失败时整批不写库并抛错（不能把故障当成「全都不收录」）', async () => {
    const items = [tweet('x:1'), tweet('x:2')]
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [],
      totalBatches: 1,
      failedBatches: 1,
    })

    await expect(
      ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items),
    ).rejects.toThrow(/AI 筛选\/摘要失败/)
    expect(mocks.storeRawItems).not.toHaveBeenCalled()
    expect(mocks.storeAIAnalysis).not.toHaveBeenCalled()
    // AI 失败时快照仍然保留：设置页可以用它复现「这批原文为什么没入库」
    expect(mocks.saveScrapeSnapshot).toHaveBeenCalledWith('twitter', items)
  })

  it('模型返回不存在的 id（幻觉）时忽略，不写库', async () => {
    const items = [tweet('x:1')]
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [tweetResult('x:1'), tweetResult('x:999')],
      totalBatches: 1,
      failedBatches: 0,
    })

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items)

    expect(result.kept).toBe(1)
    expect(result.dropped).toBe(0)
    expect(mocks.storeRawItems).toHaveBeenCalledWith([items[0]])
    expect(mocks.storeAIAnalysis).toHaveBeenCalledTimes(1)
    expect(mocks.storeAIAnalysis).toHaveBeenCalledWith('x:1', '摘要 x:1', '详情 x:1')
  })

  it('模型重复返回同一 id 时只收录一次', async () => {
    const items = [tweet('x:1')]
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [tweetResult('x:1'), tweetResult('x:1')],
      totalBatches: 1,
      failedBatches: 0,
    })

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items)

    expect(result.kept).toBe(1)
    expect(mocks.storeRawItems).toHaveBeenCalledWith([items[0]])
    expect(mocks.storeAIAnalysis).toHaveBeenCalledTimes(1)
  })

  it('模型全部判定不收录是合法结果：不写库、不抛错', async () => {
    const items = [tweet('x:1'), tweet('x:2')]
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [],
      totalBatches: 1,
      failedBatches: 0,
    })
    // 没有条目可写时 storeRawItems 返回 0（真实实现遇空数组直接 return 0）
    mocks.storeRawItems.mockResolvedValue(0)

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items)

    expect(result).toEqual({ fetched: 2, stored: 0, kept: 0, dropped: 2 })
    expect(mocks.storeRawItems).toHaveBeenCalledWith([])
    expect(mocks.storeAIAnalysis).not.toHaveBeenCalled()
  })

  it('源返回 0 条时不调用 AI（空输入不是故障）', async () => {
    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, [])

    expect(result).toEqual({ fetched: 0, stored: 0, kept: 0, dropped: 0 })
    expect(mocks.generateBatchSummaryDetailed).not.toHaveBeenCalled()
    expect(mocks.storeRawItems).not.toHaveBeenCalled()
    expect(mocks.saveScrapeSnapshot).not.toHaveBeenCalled()
  })

  it('快照写入失败不阻断入库（调试数据不该影响主链路）', async () => {
    const items = [tweet('x:1')]
    mocks.storeRawItems.mockResolvedValue(1)
    mocks.saveScrapeSnapshot.mockRejectedValueOnce(new Error('snapshot table down'))
    mocks.generateBatchSummaryDetailed.mockResolvedValue({
      results: [tweetResult('x:1')],
      totalBatches: 1,
      failedBatches: 0,
    })

    const result = await ingestScrapedItems({ slug: 'twitter', name: 'X / Twitter' }, items)

    expect(result).toEqual({ fetched: 1, stored: 1, kept: 1, dropped: 0 })
    expect(mocks.storeRawItems).toHaveBeenCalledWith(items)
  })
})
