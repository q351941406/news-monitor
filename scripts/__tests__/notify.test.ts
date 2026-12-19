/**
 * 巡检告警通道的回归防线
 *
 * 这一层的失败模式很隐蔽：告警发不出去时，巡检本身看起来一切正常
 * （run 是绿的，因为 ADR-0013 之后巡检不再以非 0 退出）。
 * 所以「Bark 失败必须降级而不是抛错」「注解必须转义」都要锁住。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { annotateErrors, notifyBark, runUrl, writeStepSummary } from '../lib/notify'

describe('notifyBark', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('未配置 BARK_URL → 不推送、返回 false，且不抛错', async () => {
    delete process.env.BARK_URL
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await expect(notifyBark({ title: 't', text: 'b' })).resolves.toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(log.mock.calls.flat().join('\n')).toContain('未配置 BARK_URL')
  })

  it('推送成功 → POST 正确的字段（title/text/status）', async () => {
    process.env.BARK_URL = 'https://bark.example/push'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }))
    await expect(notifyBark({ title: '巡检', text: '有异常' })).resolves.toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://bark.example/push')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      title: '巡检',
      text: '有异常',
      status: 'failure',
    })
  })

  it('HTTP 非 2xx → 返回 false，不抛错', async () => {
    process.env.BARK_URL = 'https://bark.example/push'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 500 }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await expect(notifyBark({ title: 't', text: 'b' })).resolves.toBe(false)
    expect(log.mock.calls.flat().join('\n')).toContain('HTTP 500')
  })

  it('网络异常 → 返回 false，不抛错（告警通道挂掉不能变成新故障）', async () => {
    process.env.BARK_URL = 'https://bark.example/push'
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await expect(notifyBark({ title: 't', text: 'b' })).resolves.toBe(false)
    expect(log.mock.calls.flat().join('\n')).toContain('ECONNREFUSED')
  })
})

describe('annotateErrors', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('输出 ::error:: 注解并转义换行（注解只影响展示，不会让 run 变红）', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    annotateErrors([{ title: 'visibility:producthunt', message: '第一行\n第二行 100%' }])
    expect(log).toHaveBeenLastCalledWith(
      '::error title=visibility%3Aproducthunt::第一行%0A第二行 100%25',
    )
  })
})

describe('writeStepSummary', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('没有 GITHUB_STEP_SUMMARY 时静默 no-op', () => {
    delete process.env.GITHUB_STEP_SUMMARY
    expect(() => writeStepSummary('## x')).not.toThrow()
  })

  it('有 GITHUB_STEP_SUMMARY 时追加内容', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'summary-')), 'summary.md')
    fs.writeFileSync(file, '')
    process.env.GITHUB_STEP_SUMMARY = file
    writeStepSummary('## 巡检告警')
    expect(fs.readFileSync(file, 'utf-8')).toBe('## 巡检告警\n')
    delete process.env.GITHUB_STEP_SUMMARY
  })
})

describe('runUrl', () => {
  afterEach(() => {
    delete process.env.GITHUB_SERVER_URL
    delete process.env.GITHUB_REPOSITORY
    delete process.env.GITHUB_RUN_ID
  })

  it('GitHub Actions 环境变量齐全时拼出 run 链接', () => {
    process.env.GITHUB_SERVER_URL = 'https://github.com'
    process.env.GITHUB_REPOSITORY = 'q351941406/news-monitor'
    process.env.GITHUB_RUN_ID = '123'
    expect(runUrl()).toBe('https://github.com/q351941406/news-monitor/actions/runs/123')
  })

  it('本地运行（缺变量）→ null', () => {
    expect(runUrl()).toBeNull()
  })
})

// MARKER_TEST
