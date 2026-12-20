import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// mock 外部边界（DB 取数 + AI 调用 + Sentry）：路由只测编排语义
const mocks = vi.hoisted(() => ({
  getRecentRawItems: vi.fn(),
  getScrapeSnapshot: vi.fn(),
  runBatchSummaryPrompt: vi.fn(),
  captureException: vi.fn(),
}))

vi.mock('@/lib/db/news-repo', () => ({
  getRecentRawItems: mocks.getRecentRawItems,
}))
vi.mock('@/lib/db/snapshot-repo', () => ({
  getScrapeSnapshot: mocks.getScrapeSnapshot,
}))
vi.mock('@/lib/ingest', () => ({
  needsIngestFilter: (source: string) => source === 'twitter',
}))
vi.mock('@/lib/ai-service', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/ai-service')>()
  return { ...mod, runBatchSummaryPrompt: mocks.runBatchSummaryPrompt }
})
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException }))

import { POST } from '../route'

const TOKEN = 'test-admin-token'

function postRequest(body: unknown, token?: string) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (token) headers.set('x-admin-token', token)
  return new NextRequest('http://localhost/api/admin/prompts/batch-test', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const goodBody = {
  key: 'twitter-filter-summary',
  template: '分析 {{count}} 条 {{source_name}}：\n{{items}}',
}

const tweet = (i: number) => ({
  id: `x:${i}`,
  title: `@user${i}`,
  rawData: { username: `user${i}`, text: `tweet ${i}`, likes: i, retweets: 0 },
})

describe('POST /api/admin/prompts/batch-test', () => {
  const originalToken = process.env.ADMIN_TOKEN
  const originalAiKey = process.env.AI_API_KEY
  beforeEach(() => {
    process.env.ADMIN_TOKEN = TOKEN
    process.env.AI_API_KEY = 'sk-test'
    vi.clearAllMocks()
    mocks.getRecentRawItems.mockResolvedValue([tweet(1), tweet(2)])
    mocks.getScrapeSnapshot.mockResolvedValue({
      items: [tweet(1), tweet(2)],
      capturedAt: 1_700_000_000_000,
    })
    mocks.runBatchSummaryPrompt.mockResolvedValue({
      results: [
        { id: 'x:1', summary: 's1', details: 'd1' },
        { id: 'x:2', summary: 's2', details: 'd2' },
      ],
      raw: '{"results":[...]}',
    })
  })
  afterEach(() => {
    if (originalToken === undefined) delete process.env.ADMIN_TOKEN
    else process.env.ADMIN_TOKEN = originalToken
    if (originalAiKey === undefined) delete process.env.AI_API_KEY
    else process.env.AI_API_KEY = originalAiKey
  })

  it('未授权时 403，不碰 DB/AI', async () => {
    const res = await POST(postRequest(goodBody))
    expect(res.status).toBe(403)
    expect(mocks.getRecentRawItems).not.toHaveBeenCalled()
  })

  it('未配 AI_API_KEY 时 503 明示，不碰 DB', async () => {
    delete process.env.AI_API_KEY
    const res = await POST(postRequest(goodBody, TOKEN))
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toContain('AI_API_KEY')
    expect(mocks.getRecentRawItems).not.toHaveBeenCalled()
  })

  it('非批量 key（github 单条）400', async () => {
    const res = await POST(postRequest({ ...goodBody, key: 'github-single-summary' }, TOKEN))
    expect(res.status).toBe(400)
    expect(mocks.getRecentRawItems).not.toHaveBeenCalled()
  })

  it('空模板 400（不消耗 AI）', async () => {
    const res = await POST(postRequest({ ...goodBody, template: '   ' }, TOKEN))
    expect(res.status).toBe(400)
    expect(mocks.runBatchSummaryPrompt).not.toHaveBeenCalled()
  })

  it('X 还没有抓取快照时 409 并点名去跑抓取（不白花 token）', async () => {
    mocks.getScrapeSnapshot.mockResolvedValueOnce(null)
    const res = await POST(postRequest(goodBody, TOKEN))
    expect(res.status).toBe(409)
    const error = ((await res.json()) as { error: string }).error
    expect(error).toContain('X / Twitter')
    expect(error).toContain('抓取快照')
    expect(mocks.runBatchSummaryPrompt).not.toHaveBeenCalled()
  })

  it('正常路径：按源取数、渲染草稿模板、返回逐条摘要 + 漏条清单', async () => {
    const res = await POST(postRequest(goodBody, TOKEN))
    expect(res.status).toBe(200)
    const data = (await res.json()) as {
      source: string
      itemCount: number
      results: Array<{ id: string; title: string | null; summary: string }>
      missing: unknown[]
      renderedPrompt: string
      dataSource: string
      snapshotAt: number | null
    }
    expect(data.source).toBe('twitter')
    expect(data.itemCount).toBe(2)
    // X 的数据来源是最近一次抓取快照（含被过滤掉的原文），不是 raw_items
    expect(data.dataSource).toBe('snapshot')
    expect(data.snapshotAt).toBe(1_700_000_000_000)
    expect(mocks.getScrapeSnapshot).toHaveBeenCalledWith('twitter')
    // 标题从库内条目还原（模型只回 id + 文本）
    expect(data.results[0]).toMatchObject({ id: 'x:1', title: '@user1', summary: 's1' })
    expect(data.missing).toEqual([])
    // 渲染用的是「当前草稿」，且默认取 20 条
    expect(data.renderedPrompt).toContain('分析 2 条 X / Twitter')
    expect(data.renderedPrompt).toContain('内容: tweet 1')
    expect(mocks.getRecentRawItems).not.toHaveBeenCalled()
  })
  it('非筛选源（PH）仍从 raw_items 取数，并标记数据来源为 db', async () => {
    const res = await POST(postRequest({ ...goodBody, key: 'producthunt-batch-summary' }, TOKEN))
    const data = (await res.json()) as { dataSource: string; snapshotAt: number | null }
    expect(data.dataSource).toBe('db')
    expect(data.snapshotAt).toBeNull()
    expect(mocks.getRecentRawItems).toHaveBeenCalledWith('producthunt', 20)
    expect(mocks.getScrapeSnapshot).not.toHaveBeenCalled()
  })

  it('模型漏条时在 missing 里点名（调模板最该看见的信息）', async () => {
    mocks.runBatchSummaryPrompt.mockResolvedValueOnce({
      results: [{ id: 'x:1', summary: 's1', details: 'd1' }],
      raw: '{}',
    })
    const res = await POST(postRequest(goodBody, TOKEN))
    const data = (await res.json()) as { missing: Array<{ id: string; title: string }> }
    expect(data.missing).toEqual([{ id: 'x:2', title: '@user2' }])
  })

  it('limit 可调但被夹在 1..50（快照只有 2 条时按实际条数取）', async () => {
    const high = await POST(postRequest({ ...goodBody, limit: 999 }, TOKEN))
    expect(((await high.json()) as { itemCount: number }).itemCount).toBe(2)
    const low = await POST(postRequest({ ...goodBody, limit: 0 }, TOKEN))
    expect(((await low.json()) as { itemCount: number }).itemCount).toBe(1)
    expect(mocks.getScrapeSnapshot).toHaveBeenCalledTimes(2)
  })

  it('读库失败 500 并上报 Sentry', async () => {
    mocks.getScrapeSnapshot.mockRejectedValueOnce(new Error('db down'))
    const res = await POST(postRequest(goodBody, TOKEN))
    expect(res.status).toBe(500)
    expect(mocks.captureException).toHaveBeenCalled()
  })

  it('AI 抛错 500；返回 null（超时/截断）时 502 给可操作建议', async () => {
    mocks.runBatchSummaryPrompt.mockRejectedValueOnce(new Error('boom'))
    expect((await POST(postRequest(goodBody, TOKEN))).status).toBe(500)

    mocks.runBatchSummaryPrompt.mockResolvedValueOnce(null)
    const res = await POST(postRequest(goodBody, TOKEN))
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('减少条数')
  })

  it('非法 JSON body 400', async () => {
    const res = await POST(postRequest('not json', TOKEN))
    expect(res.status).toBe(400)
  })
})
