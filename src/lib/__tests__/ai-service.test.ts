import { describe, it, expect, vi, beforeEach } from 'vitest'

// 模拟 AI 用量埋点仓库：单元测试不连真实数据库（避免 ECONNREFUSED 噪音）
vi.mock('../db/ai-usage-repo', () => ({
  logAIUsage: vi.fn(),
}))

// 模拟提示词模板仓库：同属 DB 边界；默认未定制（回退默认模板）
vi.mock('../db/prompt-repo', () => ({
  getCustomPromptTemplate: vi.fn(),
}))

// 模拟 generateText 模块
vi.mock('ai', () => {
  const mockGenerateText = vi.fn()
  return {
    generateText: mockGenerateText,
    Output: {
      object: ({ schema }: { schema: unknown }) => ({ schema }),
    },
    NoObjectGeneratedError: class NoObjectGeneratedError extends Error {
      static isInstance(err: unknown): err is NoObjectGeneratedError {
        return err instanceof NoObjectGeneratedError
      }
      cause?: string
    },
    NoOutputGeneratedError: class NoOutputGeneratedError extends Error {
      static isInstance(err: unknown): err is NoOutputGeneratedError {
        return err instanceof NoOutputGeneratedError
      }
    },
  }
})

import { createAIService, estimateTokens, __resetPromptCacheForTest } from '../ai-service'
import { getCustomPromptTemplate } from '../db/prompt-repo'
import { generateText, NoObjectGeneratedError, NoOutputGeneratedError } from 'ai'

function mockGenTextResult(output: unknown, text = '') {
  return {
    output,
    text,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    experimental_providerMetadata: {},
    warnings: [],
    response: {
      id: 'mock',
      modelId: 'mock',
      timestamp: new Date(),
      messages: [],
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetPromptCacheForTest()
  vi.mocked(getCustomPromptTemplate).mockResolvedValue(null)
})

describe('estimateTokens', () => {
  it('估算英文文本 token', () => {
    expect(estimateTokens('hello world')).toBe(3)
  })

  it('估算中文文本 token', () => {
    expect(estimateTokens('你好世界')).toBe(2)
  })

  it('估算混合文本', () => {
    expect(estimateTokens('hello 你好 world 世界')).toBe(6)
  })
})

describe('AIService - generateBatchSummary', () => {
  it('空 items 返回空数组', async () => {
    const service = createAIService()
    const result = await service.generateBatchSummary([])
    expect(result).toEqual([])
    expect(generateText).not.toHaveBeenCalled()
  })

  it('单批处理成功返回结果', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({
        results: [{ id: 'test:1', summary: '测试摘要', details: '测试详情' }],
      }),
    )

    const service = createAIService()
    const items = [{ id: 'test:1', title: 'Test Item', rawData: { description: 'test' } }]
    const result = await service.generateBatchSummary(items)

    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('test:1')
    expect(result[0].summary).toBe('测试摘要')
    expect(generateText).toHaveBeenCalledOnce()
  })

  it('大 items 自动分批', async () => {
    vi.mocked(generateText).mockResolvedValue(mockGenTextResult({ results: [] }))

    // 8 个超大 item，每个 ~125K tokens，应触发分批
    const items = Array.from({ length: 8 }, (_, i) => ({
      id: `test:${i}`,
      title: `Item ${i}`,
      rawData: { text: 'x'.repeat(500000) },
    }))

    const service = createAIService()
    await service.generateBatchSummary(items)

    // 应被分成 3 批
    expect(generateText).toHaveBeenCalledTimes(3)
  })
})

describe('AIService - generateSingleSummary', () => {
  it('单条摘要成功且 prompt 包含完整 readme', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({
        summary: '测试摘要',
        details: '测试详情',
      }),
    )
    const service = createAIService()
    const item = {
      id: 'github:owner/repo',
      title: 'owner/repo',
      rawData: {
        description: 'test desc',
        language: 'TypeScript',
        stars: 100,
        starsToday: 5,
        readme: '# Full README\n\nThis is the complete readme content.',
      },
    }
    const result = await service.generateSingleSummary(item)
    expect(result).toEqual({ id: 'github:owner/repo', summary: '测试摘要', details: '测试详情' })
    // 验证 prompt 把完整 readme 喂给了 AI
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('仓库: owner/repo')
    expect(callArg.prompt).toContain('This is the complete readme content.')
  })
  it('无 readme 时 prompt 不包含 README 段落', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    await service.generateSingleSummary({ id: 'x', title: 'X', rawData: { description: 'd' } })
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).not.toContain('README 全文')
  })
  it('AI 调用失败返回 null', async () => {
    // 内部重试退避 ~6s，给足超时
    vi.mocked(generateText).mockRejectedValue(new Error('boom'))
    const service = createAIService()
    const result = await service.generateSingleSummary({
      id: 'x',
      title: null,
      rawData: { readme: 'big' },
    })
    expect(result).toBeNull()
  }, 20000)
})
describe('AIService - 提示词模板可配置', () => {
  const item = { id: 'github:o/r', title: 'o/r', rawData: { description: 'd' } }

  it('未定制时用默认模板（与历史行为一致）', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    await createAIService().generateSingleSummary(item)
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('请用中文详细分析以下 GitHub 仓库内容。')
    expect(callArg.prompt).toContain('仓库: o/r')
  })

  it('已定制时用库里模板渲染', async () => {
    vi.mocked(getCustomPromptTemplate).mockResolvedValue('定制指令：分析 {{title}}（{{id}}）')
    vi.mocked(generateText).mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    await createAIService().generateSingleSummary(item)
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    // callAIWithRetry 会在模板后追加 JSON 输出约定行，故用包含断言
    expect(callArg.prompt).toContain('定制指令：分析 o/r（github:o/r）')
    expect(callArg.prompt).not.toContain('请用中文详细分析')
  })

  it('模板被缓存：单次进程内只查一次库', async () => {
    vi.mocked(generateText).mockResolvedValue(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    await service.generateSingleSummary(item)
    await service.generateSingleSummary(item)
    expect(vi.mocked(getCustomPromptTemplate)).toHaveBeenCalledTimes(1)
    expect(generateText).toHaveBeenCalledTimes(2)
  })

  it('runSingleSummaryPrompt：成功时透出结果', async () => {
    const { runSingleSummaryPrompt } = await import('../ai-service')
    const rawJson = '{"summary":"s","details":"d"}'
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ summary: 's', details: 'd' }, rawJson),
    )
    const result = await runSingleSummaryPrompt('直接给的 prompt', { maxRetries: 1 })
    // 解析后 + 原始文本同时带出
    expect(result).toEqual({ result: { summary: 's', details: 'd' }, raw: rawJson })
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('直接给的 prompt')
  })

  it('超时中断（AbortError）直接回 null，不再重试', async () => {
    const { runSingleSummaryPrompt } = await import('../ai-service')
    const abortError = new Error('The operation was aborted')
    abortError.name = 'AbortError'
    vi.mocked(generateText).mockRejectedValueOnce(abortError)
    const result = await runSingleSummaryPrompt('prompt', { maxRetries: 3, timeoutMs: 1000 })
    expect(result).toBeNull()
    // terminal：3 次机会只用 1 次
    expect(vi.mocked(generateText)).toHaveBeenCalledTimes(1)
    // 超时信号确实透传给了 AI 调用
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { abortSignal?: AbortSignal }
    expect(callArg.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('runSingleSummaryPrompt：失败返回 null', async () => {
    const { runSingleSummaryPrompt } = await import('../ai-service')
    vi.mocked(generateText).mockRejectedValueOnce(new Error('boom'))
    const result = await runSingleSummaryPrompt('prompt', { maxRetries: 1 })
    expect(result).toBeNull()
  })

  it('读库失败时回退默认模板继续跑（配置读不到不阻断 AI）', async () => {
    vi.mocked(getCustomPromptTemplate).mockRejectedValueOnce(new Error('db down'))
    vi.mocked(generateText).mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const result = await createAIService().generateSingleSummary(item)
    expect(result).not.toBeNull()
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('请用中文详细分析')
  })
})

describe('AIService - generateTopicAggregation', () => {
  it('items 为空时返回空数组且不调用 LLM', async () => {
    const service = createAIService()
    const result = await service.generateTopicAggregation([])
    expect(result).toEqual([])
    expect(generateText).not.toHaveBeenCalled()
  })

  it('回归防线：只有 1 条也必须调用 LLM 聚类（不能被「少于 3 条」阈值饿死）', async () => {
    // 真实事故（2026-10）：阈值曾为 3，而 GitHub 每天净增只有 2-4 条，
    // 于是它永远凑不满 3 条 → 主题组长期为 0 → 条目入库、徽标计数，
    // 列表整页空白（GitHub 365 条全部不在任何主题组）。
    // 现在 1 条也要聚类：每条内容都必须有归属。
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({
        groups: [{ topic: '单一主题', summary: '概括', itemIds: ['1'] }],
      }),
    )
    const service = createAIService()
    const result = await service.generateTopicAggregation([
      { id: '1', title: 'a', summary: 's', details: 'd' },
    ])
    expect(generateText).toHaveBeenCalledTimes(1)
    expect(result).toHaveLength(1)
    expect(result[0].itemIds).toEqual(['1'])
  })

  it('小批量时 prompt 明确要求「不得返回空数组」', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({
        groups: [{ topic: '单一主题', summary: '概括', itemIds: ['1'] }],
      }),
    )
    const service = createAIService()
    await service.generateTopicAggregation([{ id: '1', title: 'a', summary: 's', details: 'd' }])
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('绝不允许返回空数组')
  })

  it('正常返回主题分组', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({
        groups: [
          { topic: 'AI 技术', summary: 'AI 相关新闻', itemIds: ['1', '2'] },
          { topic: '开发工具', summary: '工具类新闻', itemIds: ['3'] },
        ],
      }),
    )

    const service = createAIService()
    const items = [
      { id: '1', title: 'a', summary: 's', details: 'd' },
      { id: '2', title: 'b', summary: 's', details: 'd' },
      { id: '3', title: 'c', summary: 's', details: 'd' },
    ]
    const result = await service.generateTopicAggregation(items)

    expect(result).toHaveLength(2)
    expect(result[0].topic).toBe('AI 技术')
    expect(result[1].itemIds).toEqual(['3'])
  })
})

describe('AIService - 主题聚合补充分支', () => {
  const items3 = [
    { id: '1', title: 'a', summary: 's', details: 'd' },
    { id: '2', title: 'b', summary: 's', details: 'd' },
    { id: '3', title: 'c', summary: 's', details: 'd' },
  ]
  it('existingTopics 非空时注入历史上下文（含 summary 空值回退）', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ groups: [{ topic: '旧主题', summary: 's', itemIds: ['1', '2'] }] }),
    )
    const service = createAIService()
    await service.generateTopicAggregation(items3, [{ topic: '旧主题', summary: '', itemCount: 2 }])
    const callArg = vi.mocked(generateText).mock.calls[0][0] as { prompt: string }
    expect(callArg.prompt).toContain('历史上下文')
    expect(callArg.prompt).toContain('无概括')
  })
  it('NoObjectGeneratedError 触发重试后成功（isNoOutput 退避分支）', async () => {
    vi.useFakeTimers()
    try {
      const noOut1 = new NoObjectGeneratedError('has message')
      const noOut2 = new NoObjectGeneratedError('')
      vi.mocked(generateText)
        .mockRejectedValueOnce(noOut1)
        .mockRejectedValueOnce(noOut2)
        .mockResolvedValueOnce(
          mockGenTextResult({ groups: [{ topic: 'T', summary: 's', itemIds: ['1', '2'] }] }),
        )
      const service = createAIService()
      const promise = service.generateTopicAggregation(items3)
      await vi.runAllTimersAsync()
      const result = await promise
      expect(result).toHaveLength(1)
      expect(generateText).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
  it('全部失败时返回空数组（output 为 null 的回退分支）', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(generateText).mockRejectedValue(new Error('ai down'))
      const service = createAIService()
      const promise = service.generateTopicAggregation(items3)
      await vi.runAllTimersAsync()
      const result = await promise
      expect(result).toEqual([])
      expect(generateText).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('推理模型适配（DeepSeek 思考模式）', () => {
  it('默认关闭思考模式，避免思维链耗尽输出预算', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ summary: 's', details: 'd' }) as never,
    )
    const service = createAIService()
    await service.generateSingleSummary({ id: 'x', title: 't', rawData: {} })

    const callArg = vi.mocked(generateText).mock.calls[0][0] as {
      providerOptions?: Record<string, unknown>
    }
    expect(callArg.providerOptions).toEqual({
      'ai-provider': { thinking: { type: 'disabled' } },
    })
  })

  it('AI_THINKING=enabled 时不发送 thinking 参数（兼容不支持该参数的 provider）', async () => {
    process.env.AI_THINKING = 'enabled'
    try {
      vi.mocked(generateText).mockResolvedValueOnce(
        mockGenTextResult({ summary: 's', details: 'd' }) as never,
      )
      const service = createAIService()
      await service.generateSingleSummary({ id: 'x', title: 't', rawData: {} })

      const callArg = vi.mocked(generateText).mock.calls[0][0] as {
        providerOptions?: unknown
      }
      expect(callArg.providerOptions).toBeUndefined()
    } finally {
      delete process.env.AI_THINKING
    }
  })

  it('输出上限不被人为压低：不再传 8192/16000 之类的小额度', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ summary: 's', details: 'd' }) as never,
    )
    const service = createAIService()
    await service.generateSingleSummary({ id: 'x', title: 't', rawData: {} })

    const callArg = vi.mocked(generateText).mock.calls[0][0] as { maxOutputTokens: number }
    // 思维链与正文共享该预算，额度必须给足（DeepSeek 上限 384K）
    expect(callArg.maxOutputTokens).toBeGreaterThanOrEqual(384_000)
  })

  it('NoOutputGeneratedError（JSON 被截断/无输出）也按可重试错误处理', async () => {
    vi.mocked(generateText)
      .mockRejectedValueOnce(new NoOutputGeneratedError('No output generated.'))
      .mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }) as never)

    const service = createAIService()
    const result = await service.generateSingleSummary({ id: 'x', title: 't', rawData: {} })

    expect(generateText).toHaveBeenCalledTimes(2)
    expect(result).not.toBeNull()
    // 无输出类错误的退避基准为 5s，故放宽该用例超时
  }, 20_000)
})

/**
 * prompt 组装与错误诊断的分支覆盖
 *
 * 这些分支对应「AI 输入的字段可能缺失」与「AI 可能以各种形态报错」——
 * 解析层必须把它们各自落到明确的文案上，而不是拼出半截 prompt 或吞掉原因。
 */
describe('AIService —— prompt 字段缺失的降级', () => {
  it('批量摘要：rawData 各字段缺一不可，缺的不进 prompt', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ results: [{ id: 'ph:1', summary: 's', details: 'd' }] }),
    )
    const service = createAIService()
    await service.generateBatchSummary([
      {
        id: 'ph:1',
        title: '标题',
        rawData: { description: '描述', tagline: '标语', text: '正文', language: 'TS', stars: 42 },
      },
    ])
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('描述: 描述')
    expect(prompt).toContain('标语: 标语')
    expect(prompt).toContain('内容: 正文')
    expect(prompt).toContain('语言: TS')
    expect(prompt).toContain('Stars: 42')
  })

  it('批量摘要：rawData 全空时不产生任何 key_info 行，title 缺失显示「无」', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ results: [{ id: 'ph:2', summary: 's', details: 'd' }] }),
    )
    const service = createAIService()
    await service.generateBatchSummary([{ id: 'ph:2', title: null, rawData: {} }])
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('标题: 无')
    expect(prompt).not.toContain('描述:')
    expect(prompt).not.toContain('内容:')
  })

  it('主题聚类：title / summary / details 缺失时各自降级为「无」', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ groups: [{ topic: 'T', summary: 'S', itemIds: ['x:1'] }] }),
    )
    const service = createAIService()
    await service.generateTopicAggregation([
      { id: 'x:1', title: null, summary: null, details: null },
    ])
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('标题: 无')
    expect(prompt).toContain('摘要: 无')
    expect(prompt).toContain('重点: 无')
  })

  it('主题聚类：已有主题没有概括时显示「无概括」', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ groups: [{ topic: 'T', summary: 'S', itemIds: ['x:1'] }] }),
    )
    const service = createAIService()
    await service.generateTopicAggregation(
      [{ id: 'x:1', title: 't', summary: 's', details: 'd' }],
      [{ topic: '旧主题', summary: '', itemCount: 3 }],
    )
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('旧主题：无概括（当前 3 条）')
  })
})

describe('AIService —— 错误诊断分支', () => {
  /**
   * 每个用例都让**第一次**调用失败（错误诊断分支在这里被走到）、
   * 第二次成功 —— 这样不必等满 3 次重试退避（约 6s/次）。
   */
  const item = { id: 'github:o/r', title: 't', rawData: { readme: 'x' } }
  const okResult = { id: 'github:o/r', summary: 's', details: 'd' }

  it('NoObjectGeneratedError 走 isNoOutput 分支并打印其 cause', async () => {
    const err = new NoObjectGeneratedError('bad json')
    err.cause = '原始响应片段'
    vi.mocked(generateText)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    const result = await service.generateSingleSummary(item)
    expect(result).toEqual(okResult)
  }, 20000)

  it('普通错误带字符串 cause 时原样展开', async () => {
    const err = new Error('boom')
    err.cause = '原始原因'
    vi.mocked(generateText)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    const result = await service.generateSingleSummary(item)
    expect(result).toEqual(okResult)
  }, 20000)

  it('普通错误带对象 cause 时转成 JSON 展开', async () => {
    const err = new Error('boom')
    err.cause = { detail: 'x' }
    vi.mocked(generateText)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    const result = await service.generateSingleSummary(item)
    expect(result).toEqual(okResult)
  }, 20000)

  it('没有 message 的错误也能安全诊断并重试成功', async () => {
    const err = new Error('')
    vi.mocked(generateText)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(mockGenTextResult({ summary: 's', details: 'd' }))
    const service = createAIService()
    const result = await service.generateSingleSummary(item)
    expect(result).toEqual(okResult)
  }, 20000)
})

describe('AIService —— 批量摘要按源选模板', () => {
  it('传 source 时用该源的变量渲染（source_name 进 prompt）', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ results: [{ id: 'x:1', summary: 's', details: 'd' }] }),
    )
    __resetPromptCacheForTest()
    vi.mocked(getCustomPromptTemplate).mockResolvedValueOnce('为 {{source_name}} 分析 {{count}} 条')
    const service = createAIService()
    await service.generateBatchSummary(
      [{ id: 'x:1', title: 'A', rawData: { text: 't' } }],
      'twitter',
    )
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    // callAIWithRetry 会在末尾追加 JSON 格式约束，故用 contains 断言模板本体
    expect(prompt).toContain('为 X / Twitter 分析 1 条')
  })

  it('未登记的源回落到通用默认模板（不静默漏数据）', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ results: [{ id: 'h:1', summary: 's', details: 'd' }] }),
    )
    __resetPromptCacheForTest()
    vi.mocked(getCustomPromptTemplate).mockResolvedValue(null)
    const service = createAIService()
    await service.generateBatchSummary(
      [{ id: 'h:1', title: 'A', rawData: { text: 't' } }],
      'hackernews',
    )
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('请用中文详细分析以下 1 条内容。')
    expect(prompt).toContain('内容: t')
    // 未登记源不查库（没有对应 key）
    expect(getCustomPromptTemplate).not.toHaveBeenCalled()
  })

  it('模板读取抛错时回退默认模板，不阻断 AI 调用', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(
      mockGenTextResult({ results: [{ id: 'ph:1', summary: 's', details: 'd' }] }),
    )
    __resetPromptCacheForTest()
    vi.mocked(getCustomPromptTemplate).mockRejectedValueOnce(new Error('db down'))
    const service = createAIService()
    const result = await service.generateBatchSummary(
      [{ id: 'ph:1', title: 'A', rawData: { tagline: 'tg' } }],
      'producthunt',
    )
    expect(result).toHaveLength(1)
    const prompt = (vi.mocked(generateText).mock.calls[0][0] as { prompt: string }).prompt
    expect(prompt).toContain('标语: tg')
  })
})
