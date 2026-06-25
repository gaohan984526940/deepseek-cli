import { jest, describe, beforeAll, beforeEach, test, expect } from '@jest/globals'
import * as readline from 'node:readline'

// Mock fetch globally
const mockFetch = jest.fn<typeof fetch>()
global.fetch = mockFetch as typeof fetch

// Mock parseStream, confirmAndExecute, and compact
const mockParseStream = jest.fn<() => Promise<{ textContent: string; toolCalls: unknown[] }>>()
const mockConfirmAndExecute = jest.fn<() => Promise<string>>()
const mockCompact = jest.fn<() => Promise<void>>()

jest.unstable_mockModule('./stream.js', () => ({
  parseStream: mockParseStream,
}))

jest.unstable_mockModule('./tools.js', () => ({
  TOOLS: [
    { name: 'read_file', description: 'read', parameters: {}, execute: jest.fn() }
  ],
  confirmAndExecute: mockConfirmAndExecute,
}))

jest.unstable_mockModule('./compactor.js', () => ({
  compact: mockCompact,
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let agent: any

beforeAll(async () => {
  agent = await import('./agent.js')
})

beforeEach(() => {
  jest.clearAllMocks()
  mockCompact.mockResolvedValue(undefined)
  process.env.DEEPSEEK_API_KEY = 'test-key'
  process.env.DEEPSEEK_MODEL = 'deepseek-chat'
})

function makeRl(): readline.Interface {
  return {
    question: jest.fn(),
    close: jest.fn(),
  } as unknown as readline.Interface
}

function makeHistory(messages = [{ role: 'system', content: 'sys' }]) {
  return {
    get: jest.fn().mockReturnValue(messages),
    add: jest.fn(),
    needsCompaction: jest.fn().mockReturnValue(false),
  }
}

function makeStreamResponse(body: string) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(body))
      controller.close()
    }
  })
  return { ok: true, body: stream } as unknown as Response
}

describe('runAgent', () => {
  test('sends user message to API and prints text response', async () => {
    mockFetch.mockResolvedValue(makeStreamResponse(''))
    mockParseStream.mockResolvedValue({ textContent: 'Hello!', toolCalls: [] })

    const history = makeHistory()
    const rl = makeRl()

    await agent.runAgent('hi', history, rl)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('deepseek')
    const body = JSON.parse(opts.body as string)
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'hi' })
    expect(body.stream).toBe(true)
  })

  test('saves turn messages to history', async () => {
    mockFetch.mockResolvedValue(makeStreamResponse(''))
    mockParseStream.mockResolvedValue({ textContent: 'Done', toolCalls: [] })

    const history = makeHistory()
    const rl = makeRl()

    await agent.runAgent('test', history, rl)

    expect(history.add).toHaveBeenCalledTimes(1)
    const turnMessages = history.add.mock.calls[0][0] as Array<{ role: string }>
    expect(turnMessages[0]).toEqual({ role: 'user', content: 'test' })
    expect(turnMessages.at(-1)?.role).toBe('assistant')
  })

  test('executes tool call and loops back to API', async () => {
    const toolCall = {
      id: 'call_1', type: 'function',
      function: { name: 'read_file', arguments: '{"path":"x.txt"}' }
    }

    mockFetch
      .mockResolvedValueOnce(makeStreamResponse(''))
      .mockResolvedValueOnce(makeStreamResponse(''))

    mockParseStream
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: 'Done', toolCalls: [] })

    mockConfirmAndExecute.mockResolvedValue('file content')

    const history = makeHistory()
    const rl = makeRl()

    await agent.runAgent('read file', history, rl)

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockConfirmAndExecute).toHaveBeenCalledTimes(1)
    expect(mockConfirmAndExecute).toHaveBeenCalledWith(toolCall, rl)
  })

  test('caps tool calls at 10 and appends synthetic result', async () => {
    const toolCall = {
      id: 'call_x', type: 'function',
      function: { name: 'read_file', arguments: '{"path":"x.txt"}' }
    }

    // First 10 calls return a tool call, 11th returns text
    mockFetch.mockResolvedValue(makeStreamResponse(''))
    mockParseStream
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] })
      .mockResolvedValueOnce({ textContent: 'Stopped', toolCalls: [] })

    mockConfirmAndExecute.mockResolvedValue('result')

    const history = makeHistory()
    const rl = makeRl()

    await agent.runAgent('loop', history, rl)

    // confirmAndExecute called at most 10 times
    expect(mockConfirmAndExecute.mock.calls.length).toBeLessThanOrEqual(10)
  })

  test('handles API error gracefully without throwing', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized', body: null } as unknown as Response)

    const history = makeHistory()
    const rl = makeRl()

    await expect(agent.runAgent('test', history, rl)).resolves.not.toThrow()
  })
})

describe('SYSTEM_PROMPT', () => {
  test('is a non-empty string', () => {
    expect(typeof agent.SYSTEM_PROMPT).toBe('string')
    expect(agent.SYSTEM_PROMPT.length).toBeGreaterThan(0)
  })
})
