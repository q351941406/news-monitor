import { logger } from '@/lib/logger'
/**
 * 独立抓取脚本 - 由 GitHub Actions 调用
 * 用法: npx tsx scripts/scrape.ts --source=github
 *
 * 普通源：fetch → storeRawItems。
 * X / Twitter：fetch → 一次 AI 调用（筛选 + 摘要）→ 只存收录的条目（ADR-0015）。
 */
import dotenv from 'dotenv'
import path from 'path'
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') })
import { sources, getSource } from '../src/sources'
import { ingestScrapedItems, needsIngestFilter } from '@/lib/ingest'
import { withRunLog } from '@/lib/run-logger'
import { revalidateCacheAfterRun } from './revalidate-cache'
import { assertNonEmptyFetch } from '@/lib/scrape-guard'
const log = logger.child({ script: 'scrape' })
async function main() {
  const args = process.argv.slice(2)
  const sourceArg = args.find((a) => a.startsWith('--source='))
  const sourceSlug = sourceArg?.split('=')[1]
  if (!sourceSlug) {
    log.error('Usage: npx tsx scripts/scrape.ts --source=<slug>')
    log.error(`Available sources: ${sources.map((s) => s.slug).join(', ')}`)
    process.exit(1)
  }
  const source = getSource(sourceSlug)
  if (!source) {
    log.error(`Unknown source: ${sourceSlug}`)
    log.error(`Available sources: ${sources.map((s) => s.slug).join(', ')}`)
    process.exit(1)
  }
  console.log(`[${new Date().toISOString()}] Scraping ${source.name}...`)
  try {
    const result = await withRunLog({ source: source.slug, stage: 'scrape' }, async () => {
      const items = await source.fetch()
      console.log(`  ✅ Fetched ${items.length} items`)
      // 源返回 0 条 = 源不可用，必须让 run 红掉。
      // 校验 fetched 而非 stored：stored 为 0 可能只是「抓到的都已入库」，
      // 也可能只是「AI 判定全部不收录」（合法）；而 fetched 为 0 在实测中恒为故障
      // （X 源曾连续 10 天如此、workflow 全绿）。
      assertNonEmptyFetch(source.slug, source.name, items.length)
      const ingested = await ingestScrapedItems(source, items)
      if (ingested.dropped > 0) {
        console.log(`  🧹 AI 筛选：收录 ${ingested.kept} 条，丢弃 ${ingested.dropped} 条（未入库）`)
      } else if (needsIngestFilter(source.slug) && ingested.fetched >= 10) {
        // 一条都没丢，多半是提示词里的筛选指令被删掉了（模板可被管理员改）
        log.warn(
          `  ⚠️ AI 筛选未丢弃任何条目（${ingested.fetched} 条全部收录），` +
            `请确认设置页「X 过滤+摘要」模板仍包含筛选指令`,
        )
      }
      console.log(`  📦 Stored ${ingested.stored} new items`)
      return {
        itemsCount: ingested.stored,
        fetchedCount: ingested.fetched,
        keptCount: ingested.kept,
        droppedCount: ingested.dropped,
      }
    })
    // 输出 JSON 结果供 GitHub Actions 使用
    console.log(
      JSON.stringify({
        source: source.slug,
        total: result.itemsCount,
        fetched: result.fetchedCount,
        kept: result.keptCount,
        dropped: result.droppedCount,
        timestamp: Date.now(),
      }),
    )
    // 抓取产生新数据 → 失效前端缓存（需配置 REVALIDATE_URL/ADMIN_TOKEN）
    await revalidateCacheAfterRun('scrape')
  } catch (error) {
    log.error(`  ❌ Error: ${error}`)
    process.exit(1)
  }
}
main()
