import { NextRequest, NextResponse } from 'next/server'
import * as Sentry from '@sentry/nextjs'
import { isAdminAuthorized, unauthorized } from '@/lib/admin-auth'
import {
  renderTemplate,
  buildBatchSummaryVars,
  getBatchTemplateConfig,
  getSourceForBatchKey,
  validatePromptTemplate,
} from '@/lib/prompts'
import { getRecentRawItems } from '@/lib/db/news-repo'
import { getScrapeSnapshot } from '@/lib/db/snapshot-repo'
import { needsIngestFilter } from '@/lib/ingest'
import { runBatchSummaryPrompt } from '@/lib/ai-service'

/**
 * 批量摘要提示词效果测试 API
 * POST /api/admin/prompts/batch-test { key, template, limit? }
 *
 * 与 GitHub 单条测试的区别：X / PH 一次抓 N 条、没有「单条 URL」的概念，
 * 所以数据直接从库里取该源最近的 N 条（默认 20，对齐 X 抓取上限），
 * 用户点一下按钮即可，不用粘任何链接。
 *
 * 只读：不写库、不改模板。用**草稿模板**（无需先保存）跑一次真实 AI。
 */

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50

export const maxDuration = 60

export async function POST(request: NextRequest) {
  if (!(await isAdminAuthorized(request))) {
    return unauthorized()
  }
  let body: { key?: unknown; template?: unknown; limit?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const key = typeof body.key === 'string' ? body.key : ''
  const source = getSourceForBatchKey(key)
  if (!source) {
    return NextResponse.json(
      { error: '该提示词不支持批量测试（仅 X / Product Hunt 批量模板可用）' },
      { status: 400 },
    )
  }
  const invalid = validatePromptTemplate(body.template)
  if (invalid) {
    return NextResponse.json({ error: invalid }, { status: 400 })
  }
  // 预检：与单条测试一致——生产默认不配 AI_* 变量，没 key 时秒回 503 而不是秃 502
  if (!process.env.AI_API_KEY) {
    return NextResponse.json(
      {
        error:
          '服务器未配置 AI_API_KEY，效果测试暂不可用。请在运行环境变量中配好与 GitHub Actions 相同的 AI_API_KEY / AI_BASE_URL / AI_MODEL 后重试。',
      },
      { status: 503 },
    )
  }
  const rawLimit = typeof body.limit === 'number' ? body.limit : DEFAULT_LIMIT
  const limit = Math.min(Math.max(Math.floor(rawLimit), 1), MAX_LIMIT)

  let items: Awaited<ReturnType<typeof getRecentRawItems>>
  /** 数据来源：X 用「最近一次抓取快照」（含被过滤掉的原文），其余源读 raw_items */
  let dataSource: 'snapshot' | 'db' = 'db'
  let snapshotAt: number | null = null
  try {
    if (needsIngestFilter(source)) {
      const snapshot = await getScrapeSnapshot(source)
      if (!snapshot || snapshot.items.length === 0) {
        return NextResponse.json(
          {
            error: `还没有 ${
              getBatchTemplateConfig(source)?.sourceName ?? source
            } 的抓取快照：先跑一次该源的抓取，再回来测模板（快照包含被过滤掉的原始推文）。`,
          },
          { status: 409 },
        )
      }
      items = snapshot.items.slice(0, limit).map((item) => ({
        id: item.id,
        title: item.title ?? null,
        rawData: item.rawData,
      }))
      dataSource = 'snapshot'
      snapshotAt = snapshot.capturedAt
    } else {
      items = await getRecentRawItems(source, limit)
    }
  } catch (err) {
    console.error('[admin/prompts/batch-test] 读库失败:', err)
    Sentry.captureException(err)
    return NextResponse.json({ error: '读取库内内容时发生内部错误' }, { status: 500 })
  }
  // 空库直接报错：用内置样例跑出来的结果不是你要调的那批数据，
  // 反而会让人误以为模板「有效」。明确告知缺什么、去跑什么。
  if (items.length === 0) {
    return NextResponse.json(
      {
        error: `库里还没有 ${getBatchTemplateConfig(source)?.sourceName ?? source} 的原始数据，先跑一次该源的抓取再回来测模板。`,
      },
      { status: 409 },
    )
  }

  const startedAt = Date.now()
  const prompt = renderTemplate(
    (body.template as string).trim(),
    buildBatchSummaryVars(items, getBatchTemplateConfig(source)?.sourceName ?? source),
  )

  let result: Awaited<ReturnType<typeof runBatchSummaryPrompt>>
  try {
    // 测试求快：2 次重试；55s 熔断。用量记到 batchSummaryTest，与生产分开看
    result = await runBatchSummaryPrompt(prompt, {
      maxRetries: 2,
      operation: 'batchSummaryTest',
      timeoutMs: 55_000,
    })
  } catch (err) {
    console.error('[admin/prompts/batch-test] AI 调用异常:', err)
    Sentry.captureException(err)
    return NextResponse.json({ error: 'AI 调用时发生内部错误，请稍后重试' }, { status: 500 })
  }
  if (!result) {
    return NextResponse.json(
      { error: 'AI 未返回可用结果（可能超时或被截断），可减少条数或简化模板后重试' },
      { status: 502 },
    )
  }

  // 按输入顺序对齐结果：模型可能漏条或打乱顺序，用 id→item 映射还原标题，
  // 同时标出「模型没给结果的条目」——这正是调模板时最需要看见的信息
  const byId = new Map(items.map((i) => [i.id, i]))
  const summarized = result.results.map((r) => ({
    id: r.id,
    title: byId.get(r.id)?.title ?? null,
    summary: r.summary,
    details: r.details,
  }))
  const returned = new Set(result.results.map((r) => r.id))
  const missing = items
    .filter((i) => !returned.has(i.id))
    .map((i) => ({ id: i.id, title: i.title }))

  return NextResponse.json({
    source,
    sourceName: getBatchTemplateConfig(source)?.sourceName ?? source,
    itemCount: items.length,
    dataSource,
    snapshotAt,
    results: summarized,
    missing,
    raw: result.raw,
    renderedPrompt: prompt,
    durationMs: Date.now() - startedAt,
  })
}
