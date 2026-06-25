import { Readable } from 'node:stream'
import { jest, describe, beforeEach, afterEach, test, expect } from '@jest/globals'
import { parseStream } from './stream.js'

function makeStream(lines: string[]): ReadableStream<Uint8Array> {
  const body = lines.join('\n') + '\n'
  const nodeStream = Readable.from([Buffer.from(body)])
  return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
}

function sseData(obj: object): string {
  return `data: ${JSON.stringify(obj)}`
}

function textDelta(content: string) {
  return sseData({ choices: [{ delta: { content } }] })
}

function toolDelta(index: number, id: string | null, name: string | null, argsFragment: string) {
  const toolCall: Record<string, unknown> = { index, function: { arguments: argsFragment } }
  if (id) { toolCall.id = id; toolCall.type = 'function' }
  if (name) toolCall.function = { ...(toolCall.function as object), name }
  return sseData({ choices: [{ delta: { tool_calls: [toolCall] } }] })
}

describe('parseStream', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let writeSpy: ReturnType<typeof jest.spyOn>

  beforeEach(() => {
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    writeSpy.mockRestore()
  })

  test('writes text deltas to stdout immediately', async () => {
    const stream = makeStream([
      textDelta('Hello'),
      textDelta(', world'),
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(writeSpy).toHaveBeenCalledWith('Hello')
    expect(writeSpy).toHaveBeenCalledWith(', world')
    expect(result.textContent).toBe('Hello, world')
    expect(result.toolCalls).toEqual([])
  })

  test('accumulates tool_call deltas across fragments', async () => {
    const stream = makeStream([
      toolDelta(0, 'call_1', 'read_file', '{"pa'),
      toolDelta(0, null, null, 'th":"'),
      toolDelta(0, null, null, 'foo.txt"}'),
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].id).toBe('call_1')
    expect(result.toolCalls[0].function.name).toBe('read_file')
    expect(result.toolCalls[0].function.arguments).toBe('{"path":"foo.txt"}')
    expect(writeSpy).not.toHaveBeenCalled()
  })

  test('handles mixed text and tool_calls in same stream', async () => {
    const stream = makeStream([
      textDelta('Thinking...'),
      toolDelta(0, 'call_2', 'run_shell', '{"command":"ls"}'),
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(result.textContent).toBe('Thinking...')
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].function.name).toBe('run_shell')
  })

  test('returns error JSON string on invalid tool_call arguments', async () => {
    const stream = makeStream([
      toolDelta(0, 'call_3', 'read_file', '{"path": BAD JSON'),
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(result.toolCalls).toHaveLength(1)
    const parsed = JSON.parse(result.toolCalls[0].function.arguments)
    expect(parsed.error).toContain('工具参数解析失败')
  })

  test('skips [DONE] line and empty lines', async () => {
    const stream = makeStream([
      '',
      textDelta('hi'),
      '',
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(result.textContent).toBe('hi')
  })

  test('handles SSE lines split across two chunks', async () => {
    const part1 = Buffer.from('data: {"choices":[{"delta":{"conte')
    const part2 = Buffer.from('nt":"split"}}]}\ndata: [DONE]\n')
    const nodeStream = Readable.from([part1, part2])
    const stream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
    const result = await parseStream(stream)
    expect(result.textContent).toBe('split')
  })
})
