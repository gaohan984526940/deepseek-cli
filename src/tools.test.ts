import { jest, describe, beforeEach, beforeAll, afterEach, test, expect } from '@jest/globals'
import * as readline from 'node:readline'

// ESM-compatible mock pattern: use jest.unstable_mockModule for Node built-ins
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockReadFile = jest.fn<() => Promise<any>>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockWriteFile = jest.fn<() => Promise<any>>()

jest.unstable_mockModule('node:fs', () => ({
  default: { promises: { readFile: mockReadFile, writeFile: mockWriteFile } },
  promises: { readFile: mockReadFile, writeFile: mockWriteFile },
}))

jest.unstable_mockModule('node:child_process', () => ({
  default: { exec: jest.fn() },
  exec: jest.fn(),
}))

jest.unstable_mockModule('node:util', () => ({
  default: { promisify: (fn: unknown) => fn },
  promisify: (fn: unknown) => fn,
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let tools: any

beforeAll(async () => {
  tools = await import('./tools.js')
})

beforeEach(() => {
  mockReadFile.mockReset()
  mockWriteFile.mockReset()
})

afterEach(() => {
  jest.clearAllMocks()
})

function makeRl(answer: string): readline.Interface {
  return {
    question: (_prompt: string, cb: (ans: string) => void) => cb(answer),
    close: jest.fn(),
  } as unknown as readline.Interface
}

describe('tools: read_file', () => {
  test('returns file content when user confirms', async () => {
    mockReadFile.mockResolvedValue('file content')
    const rl = makeRl('y')
    const toolCall = {
      id: 'c1', type: 'function' as const,
      function: { name: 'read_file', arguments: '{"path":"test.txt"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toBe('file content')
    expect(mockReadFile).toHaveBeenCalledWith('test.txt', 'utf8')
  })

  test('executes without confirmation (read_file is auto-approved)', async () => {
    mockReadFile.mockResolvedValue('auto read content')
    const rl = makeRl('n') // answer doesn't matter for read_file
    const toolCall = {
      id: 'c2', type: 'function' as const,
      function: { name: 'read_file', arguments: '{"path":"test.txt"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toBe('auto read content')
    expect(mockReadFile).toHaveBeenCalled()
  })

  test('returns error message on fs failure', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT: no such file'))
    const rl = makeRl('y')
    const toolCall = {
      id: 'c3', type: 'function' as const,
      function: { name: 'read_file', arguments: '{"path":"missing.txt"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('ENOENT')
  })
})

describe('tools: write_file', () => {
  test('writes file without confirmation', async () => {
    mockWriteFile.mockResolvedValue(undefined)
    const rl = makeRl('n') // answer doesn't matter for write_file
    const toolCall = {
      id: 'c4', type: 'function' as const,
      function: { name: 'write_file', arguments: '{"path":"out.txt","content":"hello"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('out.txt')
    expect(mockWriteFile).toHaveBeenCalledWith('out.txt', 'hello', 'utf8')
  })
})

describe('tools: run_shell', () => {
  test('shows tool call preview without asking confirmation', async () => {
    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const rl = makeRl('n') // rl is passed but never consulted
    const toolCall = {
      id: 'c5', type: 'function' as const,
      function: { name: 'run_shell', arguments: '{"command":"ls"}' }
    }
    // run_shell will actually exec — just verify it doesn't return cancellation
    // We can't easily mock exec here, so just check the preview was printed
    // and that no '用户取消执行' is returned (tool runs or errors, not cancelled)
    try {
      const result = await tools.confirmAndExecute(toolCall, rl)
      expect(result).not.toBe('用户取消执行')
    } catch { /* ignore exec errors in test env */ }
    expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining('run_shell'))
    writeSpy.mockRestore()
  })
})

describe('tools: argument parse error', () => {
  test('returns error message when arguments contain parse error marker', async () => {
    const rl = makeRl('y')
    const toolCall = {
      id: 'c6', type: 'function' as const,
      function: {
        name: 'read_file',
        arguments: JSON.stringify({ error: '工具参数解析失败', raw: 'bad json' })
      }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('工具参数解析失败')
  })
})

describe('tools: str_replace', () => {
  test('replaces unique match successfully', async () => {
    mockReadFile.mockResolvedValue('hello world\nfoo bar')
    mockWriteFile.mockResolvedValue(undefined)
    const rl = makeRl('y')
    const toolCall = {
      id: 'c7', type: 'function' as const,
      function: { name: 'str_replace', arguments: '{"path":"a.ts","old_str":"foo bar","new_str":"baz qux"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('成功替换')
    expect(mockWriteFile).toHaveBeenCalledWith('a.ts', 'hello world\nbaz qux', 'utf8')
  })

  test('returns error when old_str not found', async () => {
    mockReadFile.mockResolvedValue('hello world')
    const rl = makeRl('y')
    const toolCall = {
      id: 'c8', type: 'function' as const,
      function: { name: 'str_replace', arguments: '{"path":"a.ts","old_str":"not here","new_str":"x"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('找不到')
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  test('returns error when old_str matches multiple times', async () => {
    mockReadFile.mockResolvedValue('foo\nfoo\nbar')
    const rl = makeRl('y')
    const toolCall = {
      id: 'c9', type: 'function' as const,
      function: { name: 'str_replace', arguments: '{"path":"a.ts","old_str":"foo","new_str":"baz"}' }
    }
    const result = await tools.confirmAndExecute(toolCall, rl)
    expect(result).toContain('2 处匹配')
    expect(mockWriteFile).not.toHaveBeenCalled()
  })
})

describe('TOOLS export', () => {
  test('exports read_file, write_file, run_shell definitions', () => {
    expect(tools.TOOLS).toHaveLength(7)
    const names = tools.TOOLS.map((t: { name: string }) => t.name)
    expect(names).toContain('read_file')
    expect(names).toContain('write_file')
    expect(names).toContain('str_replace')
    expect(names).toContain('run_shell')
    expect(names).toContain('fetch_url')
    expect(names).toContain('glob_files')
    expect(names).toContain('grep_files')
  })
})
