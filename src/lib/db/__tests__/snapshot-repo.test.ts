/**
 * 抓取快照仓库集成测试（真 PostgreSQL）
 *
 * 契约很小但关键：
 * - 每个源只有一份（upsert 覆盖，不累积历史）
 * - 空批次不覆盖旧快照（跳过抓取的那天不该把上一批调试数据抹掉）
 * - 取不到时返回 null，调用方据此提示「先跑一次抓取」
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createTestTables, dropTestSchema } from './db-test-helper'
import { getPgPool } from '../connection'
import { saveScrapeSnapshot, getScrapeSnapshot } from '../snapshot-repo'
import type { RawItem } from '@/sources/types'

function tweet(id: string, text = `text of ${id}`): RawItem {
  return {
    id,
    source: 'twitter',
    title: '@author',
    url: `https://x.com/author/status/${id.slice(2)}`,
    rawData: { text },
    fetchedAt: 1_700_000_000_000,
  }
}

describe('scrape snapshot repo', () => {
  beforeAll(async () => {
    await createTestTables()
  })
  afterAll(async () => {
    await dropTestSchema()
  })
  beforeEach(async () => {
    await getPgPool().query('TRUNCATE scrape_snapshots')
  })

  it('保存后能取回原始条目与抓取时间', async () => {
    const items = [tweet('x:1'), tweet('x:2')]
    const before = Date.now()
    await saveScrapeSnapshot('twitter', items)
    const snapshot = await getScrapeSnapshot('twitter')

    expect(snapshot).not.toBeNull()
    expect(snapshot!.items).toEqual(items)
    expect(snapshot!.capturedAt).toBeGreaterThanOrEqual(before)
    expect(snapshot!.capturedAt).toBeLessThanOrEqual(Date.now())
  })

  it('同一源再次保存是整行覆盖：只保留最后一份', async () => {
    await saveScrapeSnapshot('twitter', [tweet('x:1'), tweet('x:2')])
    await saveScrapeSnapshot('twitter', [tweet('x:9', 'newer')])

    const snapshot = await getScrapeSnapshot('twitter')
    expect(snapshot!.items.map((i) => i.id)).toEqual(['x:9'])

    const rows = await getPgPool().query<{ count: number }>(
      'SELECT count(*)::int AS count FROM scrape_snapshots',
    )
    expect(rows.rows[0].count).toBe(1)
  })

  it('空批次不覆盖旧快照（显式跳过的那天保留上一批）', async () => {
    await saveScrapeSnapshot('twitter', [tweet('x:1')])
    await saveScrapeSnapshot('twitter', [])

    const snapshot = await getScrapeSnapshot('twitter')
    expect(snapshot!.items.map((i) => i.id)).toEqual(['x:1'])
  })

  it('不同源互不影响', async () => {
    await saveScrapeSnapshot('twitter', [tweet('x:1')])
    await saveScrapeSnapshot('producthunt', [tweet('ph:1')])

    expect((await getScrapeSnapshot('twitter'))!.items.map((i) => i.id)).toEqual(['x:1'])
    expect((await getScrapeSnapshot('producthunt'))!.items.map((i) => i.id)).toEqual(['ph:1'])
  })

  it('没有快照时返回 null', async () => {
    expect(await getScrapeSnapshot('github')).toBeNull()
  })
})
