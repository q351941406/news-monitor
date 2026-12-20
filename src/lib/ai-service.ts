/**
 * AIService — AI 调用接缝模块
 *
 * 接口小，实现深。生产环境调真实 LLM，测试时通过 vi.mock 替换。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, Output, NoObjectGeneratedError, NoOutputGeneratedError } from 'ai'
import { logAIUsage } from './db/ai-usage-repo'
import { getCustomPromptTemplate } from './db/prompt-repo'
import {
  GITHUB_SINGLE_SUMMARY_KEY,
  DEFAULT_GITHUB_SINGLE_SUMMARY_TEMPLATE,
  buildGithubSingleSummaryVars,
  renderTemplate,
  DEFAULT_BATCH_SUMMARY_TEMPLATE,
  buildBatchSummaryVars,
  getBatchTemplateConfig,
  type BatchItemLike,
} from './prompts'
import { z } from 'zod'

// ─── 类型定义 ───────────────────────────────────────────

export interface BatchSummaryResult {
  id: string
  summary: string
  details: string
}

export interface TopicGroup {
  topic: string
  summary: string
  itemIds: string[]
}

// ─── 接口 ───────────────────────────────────────────────

export interface AIService {
  /**
   * 批量生成摘要：对 items 分批，每批调一次 LLM。
   * `source` 决定用哪套提示词模板（见 prompts.ts 的 BATCH_SUMMARY_TEMPLATES_BY_SOURCE）；
   * 未登记/省略时回落到通用默认模板。
   */
  generateBatchSummary(
    items: Array<{ id: string; title: string | null; rawData: unknown }>,
    source?: string,
  ): Promise<BatchSummaryResult[]>
  /**
   * 单条详细摘要：一条内容一个 prompt，rawData 全量喂给 AI（如 readme）。
   * 用于内容体积大的 source（如 github），避免批量塞爆上下文。
   * 返回 null 表示 AI 调用失败（已内部重试）。
   */
  generateSingleSummary(item: {
    id: string
    title: string | null
    rawData: unknown
  }): Promise<BatchSummaryResult | null>
  /** 主题聚合：基于已有摘要 + 已有主题列表（历史上下文），将 items 聚合/归并到主题下 */
  generateTopicAggregation(
    items: Array<{
      id: string
      title: string | null
      summary: string | null
      details: string | null
    }>,
    existingTopics: Array<{ topic: string; summary: string; itemCount: number }>,
  ): Promise<TopicGroup[]>
}

// ─── 生产实现 ───────────────────────────────────────────

const MAX_CONTEXT_TOKENS = 500000

/**
 * 输出 token 上限。
 *
 * 推理模型（DeepSeek 思考模式）的思维链与正文**共享**该预算，设得过小会让 JSON
 * 被中途截断：实测 maxOutputTokens=8192 时 7572 被思考占用、正文仅剩 619，
 * 结果抛 NoOutputGeneratedError 整批失败。DeepSeek 上限为 384K，故给足额度；
 * 若某 provider 对 max_tokens 有更小限制，可用 AI_MAX_OUTPUT_TOKENS 覆盖。
 */
const MAX_OUTPUT_TOKENS = Number(process.env.AI_MAX_OUTPUT_TOKENS || 384_000)

/**
 * provider 附加参数。
 *
 * DeepSeek 等推理模型的思考模式**默认开启**（reasoning_effort 默认 high），会大量
 * 消耗输出预算。本项目的摘要/聚类任务不需要思维链，故默认关闭。
 * 若切换到不认识 thinking 参数的 provider，可设 AI_THINKING=enabled 停发该参数。
 */
function aiProviderOptions() {
  if (process.env.AI_THINKING === 'enabled') return undefined
  return { 'ai-provider': { thinking: { type: 'disabled' } } }
}

const batchSchema = z.object({
  results: z.array(
    z.object({
      id: z.string().describe('原始数据的 ID'),
      summary: z.string().describe('一句话概括核心内容'),
      details: z.string().describe('补充重要信息，可以自由发挥'),
    }),
  ),
})

const singleSchema = z.object({
  summary: z.string().describe('一句话概括核心内容'),
  details: z.string().describe('补充重要信息，可以自由发挥'),
})
const topicSchema = z.object({
  groups: z.array(
    z.object({
      topic: z
        .string()
        .describe(
          '主题名称：简洁核心名（≤12字），禁止括号、禁止包含平台/工具/家族等细节，如「游戏作弊与外挂工具」；细节一律放 summary',
        ),
      summary: z
        .string()
        .describe(
          '该主题的完整概括：把平台、工具、具体细节（如 Roblox/Minecraft/Aimbot 等）全部写在这里',
        ),
      itemIds: z
        .array(z.string())
        .describe(
          '该主题包含的新闻 ID，必须使用完整 ID（如 github:owner/repo），禁止使用序号 [1] 或缩写',
        ),
    }),
  ),
})

function createClient() {
  const provider = createOpenAICompatible({
    name: 'ai-provider',
    baseURL: process.env.AI_BASE_URL || 'https://opencode.ai/zen/go/v1',
    apiKey: process.env.AI_API_KEY || '',
  })
  return provider(process.env.AI_MODEL || 'deepseek-v4-flash')
}

/** 估算 token 数量（中文约 2 字符/token，英文约 4 字符/token） */
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[一-鿿]/g) || []).length
  const otherChars = text.length - chineseChars
  return Math.ceil(chineseChars / 2 + otherChars / 4)
}

/** 动态分批：确保每批不超过 MAX_CONTEXT_TOKENS */
function splitBatches<T>(
  items: T[],
  estimateFn: (item: T) => number,
  maxTokens: number = MAX_CONTEXT_TOKENS,
): T[][] {
  const batches: T[][] = []
  let currentBatch: T[] = []
  let currentTokens = 0

  for (const item of items) {
    const itemTokens = estimateFn(item)
    if (currentTokens + itemTokens > maxTokens && currentBatch.length > 0) {
      batches.push(currentBatch)
      currentBatch = []
      currentTokens = 0
    }
    currentBatch.push(item)
    currentTokens += itemTokens
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch)
  }
  return batches
}

/**
 * GitHub 单条摘要 prompt：模板来自设置页定制（ai_prompts 表），
 * 未定制时用默认模板（与历史硬编码逐字等价，零回归）。
 *
 * 进程内缓存 60s：ai-process 单次运行逐条调用（最多 50 条），
 * 每条都查库是浪费；后台改完设置最多 60s 生效，可接受。
 */
let cachedSingleSummaryTemplate: { template: string; fetchedAt: number } | null = null
const PROMPT_CACHE_TTL_MS = 60_000

async function resolveSingleSummaryTemplate(): Promise<string> {
  const now = Date.now()
  if (
    cachedSingleSummaryTemplate &&
    now - cachedSingleSummaryTemplate.fetchedAt < PROMPT_CACHE_TTL_MS
  ) {
    return cachedSingleSummaryTemplate.template
  }
  // prompt-repo 读失败时返回 null（内部已吞错）；此处再兜一层，
  // 任何异常都回退默认模板继续跑：提示词只是配置，读不到不用阻断 AI
  let custom: string | null = null
  try {
    custom = await getCustomPromptTemplate(GITHUB_SINGLE_SUMMARY_KEY)
  } catch (err) {
    console.warn('[ai-service] 提示词模板读取失败，回退默认模板:', err)
  }
  const template = custom ?? DEFAULT_GITHUB_SINGLE_SUMMARY_TEMPLATE
  cachedSingleSummaryTemplate = { template, fetchedAt: now }
  return template
}

/** 测试用：清空提示词模板缓存（避免用例间互相污染） */
export function __resetPromptCacheForTest(): void {
  cachedSingleSummaryTemplate = null
  batchTemplateCache.clear()
}

async function buildSingleSummaryPrompt(item: {
  id: string
  title: string | null
  rawData: unknown
}): Promise<string> {
  const template = await resolveSingleSummaryTemplate()
  return renderTemplate(
    template,
    buildGithubSingleSummaryVars({
      id: item.id,
      title: item.title,
      rawData: item.rawData as Record<string, unknown>,
    }),
  )
}

/**
 * 批量摘要模板缓存（按 key）。
 *
 * 与单条摘要同样的取舍：一次运行会逐批调用，每批都查库是浪费；
 * 60s 内复用，后台改完设置最多 60s 生效。
 */
const batchTemplateCache = new Map<string, { template: string; fetchedAt: number }>()

async function resolveBatchSummaryTemplate(source: string | undefined): Promise<string> {
  const config = getBatchTemplateConfig(source)
  const key = config?.key
  const fallback = config?.defaultTemplate ?? DEFAULT_BATCH_SUMMARY_TEMPLATE
  if (!key) return fallback

  const now = Date.now()
  const cached = batchTemplateCache.get(key)
  if (cached && now - cached.fetchedAt < PROMPT_CACHE_TTL_MS) return cached.template

  // prompt-repo 读失败时返回 null（内部已吞错）；此处再兜一层，
  // 任何异常都回退默认模板：提示词只是配置，读不到不该阻断 AI
  let custom: string | null = null
  try {
    custom = await getCustomPromptTemplate(key)
  } catch (err) {
    console.warn('[ai-service] 批量提示词模板读取失败，回退默认模板:', err)
  }
  const template = custom ?? fallback
  batchTemplateCache.set(key, { template, fetchedAt: now })
  return template
}

/** 按源渲染出本批的完整 prompt（生产与设置页效果测试共用同一条链路） */
export async function buildBatchPromptForSource(
  items: BatchItemLike[],
  source?: string,
): Promise<string> {
  const template = await resolveBatchSummaryTemplate(source)
  const sourceName = getBatchTemplateConfig(source)?.sourceName ?? '内容'
  return renderTemplate(template, buildBatchSummaryVars(items, sourceName))
}

/** 用给定 prompt 直接跑一次批量摘要（效果测试与生产共用） */
export async function runBatchSummaryPrompt(
  prompt: string,
  opts: { maxRetries?: number; operation?: string; timeoutMs?: number } = {},
): Promise<{ results: BatchSummaryResult[]; raw: string } | null> {
  const { maxRetries = 3, operation = 'batchSummarize', timeoutMs } = opts
  const model = createClient()
  const abortSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  const output = await callAIWithRetry(
    model,
    batchSchema,
    prompt,
    maxRetries,
    MAX_OUTPUT_TOKENS,
    operation,
    abortSignal,
  )
  return output?.data?.results ? { results: output.data.results, raw: output.rawText } : null
}

function buildTopicPrompt(
  items: Array<{
    id: string
    title: string | null
    summary: string | null
    details: string | null
  }>,
  existingTopics: Array<{ topic: string; summary: string; itemCount: number }> = [],
): string {
  const content = items
    .map((item, i) => {
      return `条目 ${i + 1}
ID: "${item.id}"
标题: ${item.title || '无'}
摘要: ${item.summary || '无'}
重点: ${item.details || '无'}`
    })
    .join('\n---\n')
  // 注入全部已有主题作为历史上下文，让 AI 有全局视角、避免碎片化
  // 注入完整主题名 + 概括（summary 是 AI 判断「两个主题是否相同」的关键，
  // 截断会导致同义主题无法合并 → 碎片化。prompt 体积问题由「每轮 30 条」控制）
  const history = existingTopics
    .map((t) => `- ${t.topic}：${t.summary || '无概括'}（当前 ${t.itemCount} 条）`)
    .join('\n')
  const historyBlock =
    existingTopics.length > 0
      ? `\n以下是你之前已经建立的全部主题（历史上下文）：\n${history}\n`
      : ''
  return `请分析以下 ${items.length} 条内容，将相关的内容聚合到一起。${historyBlock}
规则：
- 已有主题是你的「当前知识」：可以把新内容归并进去；也可以**修改已有主题**——
  合并相近主题、重命名成更准确的名称、调整概括，让整个主题体系更整洁
- 已有主题后的「（当前 N 条）」是它的规模：新内容优先归入已有规模的主题；
  只有零散或明显同义的小主题才考虑合并，且合并后名称保持准确、简短
- 只有确实无法归入任何已有主题的新方向，才创建新主题（数量尽量少）
- 同类或相似内容最好合并为一个主题，禁止为同类内容重复建主题
- 输出**全部相关主题**（包括你有把握的已有主题 + 新建主题），不要遗漏任何一条内容
- **条目可能只有 1-2 条**（低频数据源每天就几条新内容）：此时也要为每条内容建立主题，
  绝不允许返回空数组——每条内容都必须有归属，否则它不会出现在任何列表里
${content}
每个主题包含：topic（主题名称，必须简洁：≤12字、无括号、无平台/工具细节）、summary（完整概括：平台/工具/细节全放这里）、itemIds（包含的新闻 ID）。
规则：同类内容的 topic 名称必须完全一致（如「游戏作弊与外挂工具」），禁止用括号加细节区分。
itemIds 必须**原样照抄**条目中 ID: 后面引号内的完整值（如 "github:owner/repo"、"ph:123"、"x:456"），
**绝对不要**省略前缀、**绝对不要**使用「条目 N」序号或自行改写。
严格按以下 JSON 结构输出（顶层 key 必须是 groups，数组里每个对象三个字段）：
{"groups":[{"topic":"主题名","summary":"完整概括","itemIds":["完整ID1","完整ID2"]}]}`
}

/** AI 单次调用的返回值：解析后的结构化数据 + 模型输出的原始文本 */
export interface AICallResult<T> {
  data: T
  rawText: string
}

async function callAIWithRetry<T>(
  model: ReturnType<typeof createClient>,
  schema: z.ZodSchema<T>,
  prompt: string,
  maxRetries: number = 3,
  maxOutputTokens: number = 384000,
  operation: string = 'batchSummarize',
  abortSignal?: AbortSignal,
): Promise<AICallResult<T> | null> {
  const startedAt = Date.now()
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await generateText({
        model,
        output: Output.object({ schema }),
        maxOutputTokens,
        providerOptions: aiProviderOptions(),
        ...(abortSignal ? { abortSignal } : {}),
        // OpenAI 兼容协议：json_object 模式要求 prompt 含 "json" 字样并给出结构样例
        // （DeepSeek JSON Output 的两条硬性要求）；思考模式的开关见 aiProviderOptions()
        prompt: `${prompt}\n\n严格以 JSON 格式输出，不要包含任何 JSON 以外的内容。`,
      })
      // AI 用量埋点（fire-and-forget）：输入/输出 token、耗时、成败
      const usage = (result as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
      void logAIUsage({
        operation,
        inputTokens: usage?.inputTokens ?? estimateTokens(prompt),
        outputTokens: usage?.outputTokens ?? 0,
        durationMs: Date.now() - startedAt,
        status: 'success',
        attempts: attempt,
      })
      // data 给生产消费（落盘/聚合），rawText 给效果测试展示"模型到底回了什么"
      return { data: result.output as T, rawText: result.text }
    } catch (error) {
      // 调用方主动取消（超时熔断）：重试没有意义，直接记失败埋点后回 null。
      // 注意放最前：AbortError 不是"模型没给 JSON"，不能进下面的重试分支。
      if (error instanceof Error && error.name === 'AbortError') {
        console.log(`  🛑 Aborted (attempt ${attempt}/${maxRetries})：调用超时，不再重试`)
        void logAIUsage({
          operation,
          inputTokens: estimateTokens(prompt),
          outputTokens: 0,
          durationMs: Date.now() - startedAt,
          status: 'failure',
          attempts: attempt,
        })
        return null
      }
      // 两类错误都表示"模型没能给出可用 JSON"：
      //   NoObjectGeneratedError —— 有响应但 JSON 解析/schema 校验失败
      //   NoOutputGeneratedError —— 根本没有输出（如被 maxOutputTokens 截断）
      const isNoOutput =
        NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)
      const errObj = error as { cause?: unknown; message?: string; constructor?: { name?: string } }
      // 失败诊断：打印 prompt 规模 + 错误细节，便于定位（如 prompt 过长 / 内容异常）
      console.log(
        `  📊 Attempt ${attempt}/${maxRetries} | prompt=${prompt.length} chars | model=${process.env.AI_MODEL || 'default'}`,
      )
      if (isNoOutput) {
        console.log(`  ⚠️ NoObjectGeneratedError: ${errObj.cause || errObj.message || error}`)
      } else {
        console.log(`  ⚠️ ${errObj.constructor?.name || 'Error'}: ${errObj.message || error}`)
        // 展开 cause（AI SDK 常在 cause 里带原始响应）
        if (errObj.cause) {
          const causeStr =
            typeof errObj.cause === 'string' ? errObj.cause : JSON.stringify(errObj.cause)
          console.log(`  🔍 cause: ${causeStr.slice(0, 500)}`)
        }
      }
      if (attempt === maxRetries) {
        // 记录失败埋点（实际尝试次数）后退出
        void logAIUsage({
          operation,
          inputTokens: estimateTokens(prompt),
          outputTokens: 0,
          durationMs: Date.now() - startedAt,
          status: 'failure',
          attempts: attempt,
        })
        console.log('  ❌ All attempts failed')
        return null
      }
      // NoOutput/瞬时错误：指数退避 + 30% 抖动（对齐 retry.ts），给 DeepSeek 更多恢复时间
      // 普通错误：短退避即可
      const baseMs = isNoOutput ? 5000 : 2000
      const backoff = baseMs * Math.pow(2, attempt - 1)
      const jitter = backoff * 0.3 * Math.random()
      const delay = Math.round(backoff + jitter)
      console.log(`  ⏳ Retrying in ${(delay / 1000).toFixed(1)}s...`)
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return null
}
/**
 * 用给定 prompt 直接跑一次 GitHub 单条摘要。
 *
 * 生产路径（generateSingleSummary）与设置页效果测试共用它，
 * 保证「测到的」就是「跑出来的」同一条调用链。
 * operation 区分用量归属：测试调用记为 singleSummaryTest，
 * 在运维仪表盘的 AI 卡片里可单独看到测试消耗。
 */
export async function runSingleSummaryPrompt(
  prompt: string,
  opts: { maxRetries?: number; operation?: string; timeoutMs?: number } = {},
): Promise<{ result: { summary: string; details: string }; raw: string } | null> {
  const { maxRetries = 3, operation = 'singleSummary', timeoutMs } = opts
  const model = createClient()
  // 超时熔断（给 serverless 用的）：AbortSignal 到时中断 generateText，
  // 中断错误在 callAIWithRetry 里视为 terminal（不再重试），最终回 null。
  // 目的：hang 住也要回 JSON，不能让网关替我们报 502/504。
  const abortSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  const output = await callAIWithRetry(
    model,
    singleSchema,
    prompt,
    maxRetries,
    MAX_OUTPUT_TOKENS,
    operation,
    abortSignal,
  )
  return output ? { result: output.data, raw: output.rawText } : null
}

// ─── Factory ────────────────────────────────────────────
/**
 * 批量摘要的「带状态」版本：除了结果，还告诉调用方每个批次是否成功。
 *
 * 为什么需要状态：X 源把「模型没返回」当作「不收录」并直接丢弃（ADR-0015）。
 * 如果调用失败也只返回空数组，一次 AI 故障就会把一整天的候选全部丢掉。
 * 失败必须与「模型判定全不收录」可区分，由调用方决定「不丢弃、下轮重试」。
 */
export interface BatchSummaryRun {
  results: BatchSummaryResult[]
  totalBatches: number
  failedBatches: number
}

export async function generateBatchSummaryDetailed(
  items: BatchItemLike[],
  source?: string,
): Promise<BatchSummaryRun> {
  if (items.length === 0) return { results: [], totalBatches: 0, failedBatches: 0 }
  const model = createClient()
  const batches = splitBatches(items, (item) => estimateTokens(JSON.stringify(item.rawData)))
  const results: BatchSummaryResult[] = []
  let failedBatches = 0
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i]
    console.log(
      `  Batch ${i + 1}/${batches.length} (${batch.length} items) [${source ?? 'generic'}]`,
    )
    const prompt = await buildBatchPromptForSource(batch, source)
    const output = await callAIWithRetry(
      model,
      batchSchema,
      prompt,
      3,
      MAX_OUTPUT_TOKENS,
      'batchSummarize',
    )
    if (output?.data.results) {
      results.push(...output.data.results)
    } else {
      // 一个批次失败（超时 / 截断 / 非法 JSON）——结果不完整，调用方不得据此丢弃内容
      failedBatches++
    }
  }
  return { results, totalBatches: batches.length, failedBatches }
}

export function createAIService(): AIService {
  const model = createClient()
  return {
    async generateBatchSummary(items, source) {
      const { results } = await generateBatchSummaryDetailed(items, source)
      return results
    },

    async generateSingleSummary(item) {
      const prompt = await buildSingleSummaryPrompt(item)
      const output = await runSingleSummaryPrompt(prompt)
      if (!output) return null
      // 单条摘要：id 由调用方持有，不信任模型回显；summary/details 由模型生成
      return { id: item.id, summary: output.result.summary, details: output.result.details }
    },
    async generateTopicAggregation(items, existingTopics) {
      // 阈值曾为 3：低频数据源（GitHub 每天净增 2-4 条）永远凑不满，
      // 于是永远产不出主题组 —— 线上实测 github 主题组长期为 0，
      // 而条目照样入库、照样被徽标计数，形成"有数字、没内容"。
      // 1 条也要聚类：让 AI 为它建一个主题，条目才有归属。
      if (items.length < 1) return []
      const prompt = buildTopicPrompt(items, existingTopics)
      const output = await callAIWithRetry(
        model,
        topicSchema,
        prompt,
        3,
        MAX_OUTPUT_TOKENS,
        'topicAggregation',
      )
      return output?.data.groups || []
    },
  }
}
