# DeepSeek CLI Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Node.js + TypeScript terminal CLI that lets users chat with DeepSeek AI, where the AI can read files, write files, and run shell commands — with user confirmation before each tool execution.

**Architecture:** Single-session REPL loop in `index.ts`; `agent.ts` owns the multi-turn tool-calling loop and calls into `stream.ts` for SSE parsing and `tools.ts` for execution; `history.ts` maintains the sliding-window message store. All modules are plain TypeScript with zero AI framework dependencies.

**Tech Stack:** Node.js 20+, TypeScript 5, tsx (dev runner), dotenv, raw `fetch` for HTTP, `readline`/`fs`/`child_process` from Node stdlib.

---

## File Map

| File | Responsibility |
|------|---------------|
| `package.json` | Dependencies, scripts |
| `tsconfig.json` | TypeScript compiler config |
| `.env.example` | Example env vars (no secrets) |
| `src/types.ts` | Shared type definitions (Message, ToolCall, Tool) |
| `src/history.ts` | Sliding window message store |
| `src/stream.ts` | SSE parser + stdout streaming |
| `src/tools.ts` | Tool definitions + confirmAndExecute |
| `src/agent.ts` | Agent loop: sends requests, drives tool calls |
| `src/index.ts` | Entry point: readline REPL |

---

## Chunk 1: Project Scaffold + Types + History

### Task 1: Initialize project

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.env.example`

- [ ] **Step 1: Create package.json**

```json
{
  "name": "deepseek-cli",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "start": "tsx src/index.ts",
    "test": "node --experimental-vm-modules node_modules/.bin/jest"
  },
  "dependencies": {
    "dotenv": "^16.4.5"
  },
  "devDependencies": {
    "@types/node": "^20.14.0",
    "@types/jest": "^29.5.12",
    "jest": "^29.7.0",
    "ts-jest": "^29.1.5",
    "tsx": "^4.15.7",
    "typescript": "^5.5.2"
  }
}
```

- [ ] **Step 2: Create tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "strict": true,
    "esModuleInterop": true,
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src"]
}
```

- [ ] **Step 3: Create .env.example**

```
DEEPSEEK_API_KEY=sk-your-key-here
DEEPSEEK_MODEL=deepseek-chat
HISTORY_MAX_TURNS=20
SHELL_TIMEOUT_MS=30000
```

- [ ] **Step 4: Create jest.config.js**

```javascript
export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1'
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true }]
  }
}
```

Note: `package.json` already sets `"test": "node --experimental-vm-modules node_modules/.bin/jest"` — this flag is required for ESM support in Jest.

- [ ] **Step 5: Install dependencies**

```bash
npm install
```

Expected: `node_modules/` created, no errors.

- [ ] **Step 6: Commit**

```bash
git init
git add package.json tsconfig.json .env.example jest.config.js
git commit -m "chore: initialize project scaffold"
```

---

### Task 2: Shared types

**Files:**
- Create: `src/types.ts`
- Create: `src/types.test.ts`

- [ ] **Step 1: Write the test**

Create `src/types.test.ts`:

```typescript
// Types are structural — test that they compile correctly via type assertions
import type { Message, ToolCall, Tool } from './types.js'

// If this file compiles, types are correct
const msg: Message = { role: 'user', content: 'hello' }
const toolMsg: Message = { role: 'tool', content: 'result', tool_call_id: 'call_1' }
const assistantMsg: Message = {
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
}

// Dummy test so Jest doesn't complain about empty suite
test('types compile', () => {
  expect(msg.role).toBe('user')
  expect(toolMsg.tool_call_id).toBe('call_1')
  expect(assistantMsg.tool_calls?.length).toBe(1)
})
```

- [ ] **Step 2: Run test — expect FAIL (types.ts doesn't exist yet)**

```bash
npm test -- src/types.test.ts 2>&1 | head -20
```

Expected: error about missing module `./types.js` (module not found = RED, as close as pure type definitions get to a failing test)

- [ ] **Step 3: Create src/types.ts**

```typescript
export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface ToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string  // JSON string
  }
}

export interface Message {
  role: Role
  content: string | null
  tool_calls?: ToolCall[]   // assistant messages only
  tool_call_id?: string     // tool messages only
}

export interface Tool {
  name: string
  description: string
  parameters: object        // JSON Schema object
  execute: (params: Record<string, string>) => Promise<string>
}

export interface StreamResult {
  textContent: string
  toolCalls: ToolCall[]
}
```

- [ ] **Step 4: Run test — expect PASS**

```bash
npm test -- src/types.test.ts
```

Expected: `PASS src/types.test.ts`

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/types.test.ts
git commit -m "feat: add shared type definitions"
```

---

### Task 3: History module

**Files:**
- Create: `src/history.ts`
- Create: `src/history.test.ts`

- [ ] **Step 1: Write the tests**

Create `src/history.test.ts`:

```typescript
import { History } from './history.js'
import type { Message } from './types.js'

const systemMsg: Message = { role: 'system', content: 'you are helpful' }
const userMsg = (n: number): Message => ({ role: 'user', content: `msg ${n}` })
const assistantMsg = (n: number): Message => ({ role: 'assistant', content: `reply ${n}` })

describe('History', () => {
  test('get() always prepends system prompt', () => {
    const h = new History(systemMsg, 5)
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages.length).toBe(1)
  })

  test('add() and get() return added turn messages after system prompt', () => {
    const h = new History(systemMsg, 5)
    h.add([userMsg(1), assistantMsg(1)])
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages[1]).toEqual(userMsg(1))
    expect(messages[2]).toEqual(assistantMsg(1))
    expect(messages.length).toBe(3)
  })

  test('evicts oldest turn when MAX_TURNS exceeded', () => {
    const h = new History(systemMsg, 2)
    h.add([userMsg(1), assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])
    h.add([userMsg(3), assistantMsg(3)])  // should evict turn 1
    const messages = h.get()
    // system + turn2 + turn3 = 5 messages
    expect(messages.length).toBe(5)
    expect(messages[1]).toEqual(userMsg(2))
    expect(messages[3]).toEqual(userMsg(3))
  })

  test('system prompt is never evicted', () => {
    const h = new History(systemMsg, 1)
    h.add([userMsg(1), assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])  // evicts turn 1
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages[1]).toEqual(userMsg(2))
  })

  test('turn with tool messages is evicted atomically — never split', () => {
    // Turn 1 has 4 messages (user + tool_call assistant + tool result + final assistant)
    // When MAX_TURNS=1 and turn 2 is added, turn 1 must be dropped in full
    const h = new History(systemMsg, 1)
    const toolCallMsg: Message = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }]
    }
    const toolResultMsg: Message = { role: 'tool', content: 'file content', tool_call_id: 'c1' }
    h.add([userMsg(1), toolCallMsg, toolResultMsg, assistantMsg(1)])  // turn 1: 4 messages
    h.add([userMsg(2), assistantMsg(2)])                               // turn 2: evicts turn 1
    const messages = h.get()
    // system + turn2 only = 3 messages; turn 1 is entirely gone
    expect(messages.length).toBe(3)
    expect(messages[1]).toEqual(userMsg(2))
    expect(messages.find(m => m.role === 'tool')).toBeUndefined()  // tool result from turn 1 gone
  })
})
```

- [ ] **Step 2: Run tests — expect FAIL**

```bash
npm test -- src/history.test.ts
```

Expected: FAIL — `History` not found

- [ ] **Step 3: Implement src/history.ts**

```typescript
import type { Message } from './types.js'

export class History {
  private readonly system: Message
  private readonly maxTurns: number
  private turns: Message[][] = []  // each element is one complete turn

  constructor(system: Message, maxTurns: number) {
    this.system = system
    this.maxTurns = maxTurns
  }

  add(turnMessages: Message[]): void {
    this.turns.push(turnMessages)
    if (this.turns.length > this.maxTurns) {
      this.turns.shift()
    }
  }

  get(): Message[] {
    return [this.system, ...this.turns.flat()]
  }
}
```

- [ ] **Step 4: Run tests — expect PASS**

```bash
npm test -- src/history.test.ts
```

Expected: `PASS src/history.test.ts` — all 5 tests pass

- [ ] **Step 5: Commit**

```bash
git add src/history.ts src/history.test.ts
git commit -m "feat: add sliding window history module"
```

---

## Chunk 2: Stream Parser

### Task 4: SSE stream parser

**Files:**
- Create: `src/stream.ts`
- Create: `src/stream.test.ts`

The SSE parser must handle text deltas (written to stdout immediately) and tool_call deltas (accumulated across fragments). Tests mock `process.stdout.write` to capture output.

Note: Tests use Node.js `Readable` streams (via `stream.Readable.from()`) which are available in all Node 16+ environments — this avoids Web Streams API availability issues in Jest. `parseStream` accepts a `ReadableStream<Uint8Array>` (Web Streams), so tests convert using `Readable.toWeb()`.

- [ ] **Step 1: Write the tests**

Create `src/stream.test.ts`:

```typescript
import { Readable } from 'node:stream'
import { parseStream } from './stream.js'

// Helper: convert SSE lines to a Web ReadableStream<Uint8Array> for parseStream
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
  let writeSpy: jest.SpyInstance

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
    // arguments field is always a JSON string — error is wrapped as JSON string too
    // so confirmAndExecute can safely JSON.parse() it and get a parseable value
    const stream = makeStream([
      toolDelta(0, 'call_3', 'read_file', '{"path": BAD JSON'),
      'data: [DONE]'
    ])
    const result = await parseStream(stream)
    expect(result.toolCalls).toHaveLength(1)
    // arguments must be a valid JSON string (even for error case)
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
    // Simulate a data: line being split across two network chunks
    const part1 = Buffer.from('data: {"choices":[{"delta":{"conte')
    const part2 = Buffer.from('nt":"split"}}]}\ndata: [DONE]\n')
    const nodeStream = Readable.from([part1, part2])
    const stream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
    const result = await parseStream(stream)
    expect(result.textContent).toBe('split')
  })
})
```

- [ ] **Step 2: Run tests — expect FAIL**

```bash
npm test -- src/stream.test.ts
```

Expected: FAIL — `parseStream` not found

- [ ] **Step 3: Implement src/stream.ts**

```typescript
import type { StreamResult, ToolCall } from './types.js'

interface AccumulatedToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export async function parseStream(stream: ReadableStream<Uint8Array>): Promise<StreamResult> {
  const accumulated: Record<number, AccumulatedToolCall> = {}
  let textContent = ''
  let buffer = ''

  const reader = stream.getReader()
  const decoder = new TextDecoder()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''  // keep incomplete last line in buffer

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed === 'data: [DONE]') continue
        if (!trimmed.startsWith('data: ')) continue

        let parsed: { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{
          index: number
          id?: string
          type?: string
          function?: { name?: string; arguments?: string }
        }> } }> }

        try {
          parsed = JSON.parse(trimmed.slice(6))
        } catch {
          continue
        }

        const delta = parsed.choices?.[0]?.delta
        if (!delta) continue

        if (typeof delta.content === 'string' && delta.content) {
          process.stdout.write(delta.content)
          textContent += delta.content
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index
            if (!accumulated[idx]) {
              accumulated[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } }
            }
            if (tc.id) accumulated[idx].id = tc.id
            if (tc.function?.name) accumulated[idx].function.name = tc.function.name
            if (tc.function?.arguments) accumulated[idx].function.arguments += tc.function.arguments
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  // Validate accumulated tool call arguments; arguments field is ALWAYS a valid JSON string
  // (error case is also wrapped as JSON string so confirmAndExecute can safely parse it)
  const toolCalls: ToolCall[] = Object.values(accumulated).map(tc => {
    try {
      JSON.parse(tc.function.arguments)  // validate — if this throws, wrap as error JSON
      return tc as ToolCall
    } catch {
      return {
        ...tc,
        function: {
          ...tc.function,
          arguments: JSON.stringify({ error: '工具参数解析失败', raw: tc.function.arguments })
        }
      }
    }
  })

  return { textContent, toolCalls }
}
```

- [ ] **Step 4: Run tests — expect PASS**

```bash
npm test -- src/stream.test.ts
```

Expected: `PASS src/stream.test.ts` — all 5 tests pass

- [ ] **Step 5: Commit**

```bash
git add src/stream.ts src/stream.test.ts
git commit -m "feat: add SSE stream parser"
```

---

## Chunk 3: Tools Module

### Task 5: Tool definitions and confirmation

**Files:**
- Create: `src/tools.ts`
- Create: `src/tools.test.ts`

- [ ] **Step 1: Write the tests**

Create `src/tools.test.ts`:

```typescript
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'
import readline from 'readline'
import { TOOLS, confirmAndExecute } from './tools.js'
import type { ToolCall } from './types.js'

// Helper: build a ToolCall object
function makeToolCall(name: string, args: Record<string, string>): ToolCall {
  return { id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

// Helper: mock readline that returns a fixed answer
// Shape matches what confirmAndExecute expects: question(prompt, callback)
function mockRl(answer: string): readline.Interface {
  return {
    question: (_prompt: string, cb: (ans: string) => void) => { cb(answer) }
  } as unknown as readline.Interface
}

describe('TOOLS definitions', () => {
  test('all three tools are defined', () => {
    const names = TOOLS.map(t => t.name)
    expect(names).toContain('read_file')
    expect(names).toContain('write_file')
    expect(names).toContain('run_shell')
  })

  test('each tool has required fields', () => {
    for (const tool of TOOLS) {
      expect(typeof tool.name).toBe('string')
      expect(typeof tool.description).toBe('string')
      expect(typeof tool.parameters).toBe('object')
      expect(typeof tool.execute).toBe('function')
    }
  })
})

describe('read_file tool', () => {
  test('reads an existing file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-test-'))
    const filePath = path.join(tmpDir, 'test.txt')
    await fs.writeFile(filePath, 'hello world')

    const tool = TOOLS.find(t => t.name === 'read_file')!
    const result = await tool.execute({ path: filePath })
    expect(result).toBe('hello world')

    await fs.rm(tmpDir, { recursive: true })
  })

  test('returns error string for missing file', async () => {
    const tool = TOOLS.find(t => t.name === 'read_file')!
    const result = await tool.execute({ path: '/nonexistent/path/file.txt' })
    expect(result).toMatch(/ENOENT|no such file/i)
  })
})

describe('write_file tool', () => {
  test('writes content to a file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-test-'))
    const filePath = path.join(tmpDir, 'out.txt')

    const tool = TOOLS.find(t => t.name === 'write_file')!
    const result = await tool.execute({ path: filePath, content: 'written content' })
    expect(result).toContain('成功写入')

    const content = await fs.readFile(filePath, 'utf8')
    expect(content).toBe('written content')

    await fs.rm(tmpDir, { recursive: true })
  })

  test('returns error string when parent dir does not exist', async () => {
    const tool = TOOLS.find(t => t.name === 'write_file')!
    const result = await tool.execute({ path: '/nonexistent/dir/file.txt', content: 'x' })
    expect(result).toMatch(/ENOENT|no such file/i)
  })
})

describe('run_shell tool', () => {
  test('runs a command and returns stdout', async () => {
    const tool = TOOLS.find(t => t.name === 'run_shell')!
    const result = await tool.execute({ command: 'echo hello' })
    expect(result).toContain('hello')
  })

  test('returns stderr in output', async () => {
    const tool = TOOLS.find(t => t.name === 'run_shell')!
    // Write to stderr via shell
    const result = await tool.execute({ command: 'echo errormsg >&2' })
    expect(result).toContain('errormsg')
  })

  test('returns (无输出) for commands with no output', async () => {
    const tool = TOOLS.find(t => t.name === 'run_shell')!
    const result = await tool.execute({ command: 'true' })
    expect(result).toBe('(无输出)')
  })
})

describe('confirmAndExecute', () => {
  test('executes tool when user confirms with y', async () => {
    const rl = mockRl('y')
    const tc = makeToolCall('run_shell', { command: 'echo confirmed' })
    const result = await confirmAndExecute(tc, rl)
    expect(result).toContain('confirmed')
  })

  test('cancels when user inputs n', async () => {
    const rl = mockRl('n')
    const tc = makeToolCall('run_shell', { command: 'echo should-not-run' })
    const result = await confirmAndExecute(tc, rl)
    expect(result).toBe('用户取消执行')
  })

  test('cancels on any input other than y/Y', async () => {
    const rl = mockRl('maybe')
    const tc = makeToolCall('run_shell', { command: 'echo nope' })
    const result = await confirmAndExecute(tc, rl)
    expect(result).toBe('用户取消执行')
  })

  test('returns error string for unknown tool name', async () => {
    const rl = mockRl('y')
    const tc = makeToolCall('unknown_tool', {})
    const result = await confirmAndExecute(tc, rl)
    expect(result).toMatch(/未知工具/)
  })
})
```

- [ ] **Step 2: Run tests — expect FAIL**

```bash
npm test -- src/tools.test.ts
```

Expected: FAIL — `TOOLS` and `confirmAndExecute` not found

- [ ] **Step 3: Implement src/tools.ts**

```typescript
import { promises as fs } from 'fs'
import { exec } from 'child_process'
import { promisify } from 'util'
import readline from 'readline'
import type { Tool, ToolCall } from './types.js'

const execAsync = promisify(exec)
const SHELL_TIMEOUT_MS = parseInt(process.env.SHELL_TIMEOUT_MS ?? '30000', 10)

export const TOOLS: Tool[] = [
  {
    name: 'read_file',
    description: '读取指定路径的文件内容',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对于当前工作目录' }
      },
      required: ['path']
    },
    async execute(params) {
      try {
        return await fs.readFile(params.path, 'utf8')
      } catch (err) {
        return (err as Error).message
      }
    }
  },
  {
    name: 'write_file',
    description: '将内容写入指定路径的文件（覆盖已有内容）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对于当前工作目录' },
        content: { type: 'string', description: '要写入的内容' }
      },
      required: ['path', 'content']
    },
    async execute(params) {
      try {
        await fs.writeFile(params.path, params.content, 'utf8')
        return `成功写入 ${params.path}`
      } catch (err) {
        return (err as Error).message
      }
    }
  },
  {
    name: 'run_shell',
    description: '执行 shell 命令并返回输出',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令' }
      },
      required: ['command']
    },
    async execute(params) {
      try {
        const { stdout, stderr } = await execAsync(params.command, { timeout: SHELL_TIMEOUT_MS })
        const output = [stdout, stderr].filter(Boolean).join('\n')
        return output.slice(0, 8000) || '(无输出)'
      } catch (err) {
        const error = err as NodeJS.ErrnoException & { killed?: boolean; stdout?: string; stderr?: string }
        if (error.killed) {
          return `命令超时 (${SHELL_TIMEOUT_MS / 1000}s)`
        }
        // exec throws on non-zero exit but still captures output
        const output = [error.stdout ?? '', error.stderr ?? ''].filter(Boolean).join('\n')
        return output.slice(0, 8000) || error.message
      }
    }
  }
]

export async function confirmAndExecute(toolCall: ToolCall, rl: readline.Interface): Promise<string> {
  const tool = TOOLS.find(t => t.name === toolCall.function.name)
  if (!tool) return `未知工具: ${toolCall.function.name}`

  // arguments is always valid JSON (stream.ts guarantees this, wrapping errors as JSON)
  // but the parsed value may itself be an error object if arguments were malformed
  let params: Record<string, string>
  try {
    const parsed = JSON.parse(toolCall.function.arguments)
    if (parsed?.error === '工具参数解析失败') return '工具参数解析失败'
    params = parsed
  } catch {
    return '工具参数解析失败'
  }

  const preview = JSON.stringify(params)
  process.stdout.write(`\n[工具调用] ${toolCall.function.name}(${preview})\n`)

  const answer = await new Promise<string>(resolve => {
    rl.question('确认执行? (y/n): ', resolve)
  })

  if (answer.trim().toLowerCase() !== 'y') {
    return '用户取消执行'
  }

  return tool.execute(params)
}
```

- [ ] **Step 4: Run tests — expect PASS**

```bash
npm test -- src/tools.test.ts
```

Expected: `PASS src/tools.test.ts` — all tests pass

- [ ] **Step 5: Commit**

```bash
git add src/tools.ts src/tools.test.ts
git commit -m "feat: add tool definitions and confirmation flow"
```

---

## Chunk 4: Agent + Entry Point

### Task 6: Agent loop

**Files:**
- Create: `src/agent.ts`
- Create: `src/agent.test.ts`

The agent loop is tested by mocking `fetch` and the stream parser. No real HTTP calls in tests.

Note: In ESM mode, `jest.spyOn` cannot mock named exports from other modules (live bindings are read-only). The correct pattern is `jest.mock()` with a factory (hoisted by ts-jest) that creates a `jest.fn()` internally, then get a reference to it via `import` after the mock is registered.

- [ ] **Step 1: Write the tests**

Create `src/agent.test.ts`:

```typescript
import readline from 'readline'
import { History } from './history.js'
import type { Message, StreamResult } from './types.js'

// 1. Register mock FIRST (jest.mock is hoisted, but we declare it here for readability)
//    Factory creates the jest.fn() — avoids TDZ issues with const/let declarations
jest.mock('./stream.js', () => ({ parseStream: jest.fn() }))

// 2. Import modules AFTER jest.mock() — agent.js will receive the mocked stream
let runAgent: (input: string, history: History, rl: readline.Interface) => Promise<void>
let mockParseStream: jest.Mock

beforeAll(async () => {
  // Import after jest.mock is registered to ensure the mock is applied
  const agentMod = await import('./agent.js')
  runAgent = agentMod.runAgent
  const streamMod = await import('./stream.js')
  mockParseStream = streamMod.parseStream as jest.Mock
})

const systemMsg: Message = { role: 'system', content: 'assistant' }

function mockRl(answer = 'y'): readline.Interface {
  return {
    question: (_prompt: string, cb: (ans: string) => void) => { cb(answer) }
  } as unknown as readline.Interface
}

function setupFetch(ok = true, status = 200): void {
  global.fetch = jest.fn().mockResolvedValue({
    ok,
    status,
    body: new ReadableStream({ start(c) { c.close() } }),
    text: async () => 'Unauthorized'
  } as unknown as Response)
}

describe('runAgent', () => {
  beforeEach(() => {
    setupFetch()
    mockParseStream.mockReset()
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('adds user message and final assistant message to history turn', async () => {
    mockParseStream.mockResolvedValue({ textContent: 'Hello!', toolCalls: [] } as StreamResult)
    const history = new History(systemMsg, 5)

    await runAgent('hi', history, mockRl())

    const messages = history.get()
    expect(messages[1]).toEqual({ role: 'user', content: 'hi' })
    expect(messages[2]).toEqual({ role: 'assistant', content: 'Hello!' })
  })

  test('executes tool call when user confirms and stores messages', async () => {
    mockParseStream
      .mockResolvedValueOnce({
        textContent: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'run_shell', arguments: '{"command":"echo hi"}' } }]
      } as StreamResult)
      .mockResolvedValueOnce({ textContent: 'Done!', toolCalls: [] } as StreamResult)

    const history = new History(systemMsg, 5)

    await runAgent('run something', history, mockRl('y'))

    const messages = history.get()
    const roles = messages.map(m => m.role)
    expect(roles).toContain('tool')
    expect(roles.filter(r => r === 'assistant').length).toBeGreaterThanOrEqual(1)
  })

  test('records user-cancelled tool call in history', async () => {
    mockParseStream
      .mockResolvedValueOnce({
        textContent: '',
        toolCalls: [{ id: 'c2', type: 'function', function: { name: 'run_shell', arguments: '{"command":"rm -rf /"}' } }]
      } as StreamResult)
      .mockResolvedValueOnce({ textContent: 'OK, skipped.', toolCalls: [] } as StreamResult)

    const history = new History(systemMsg, 5)

    await runAgent('do dangerous thing', history, mockRl('n'))

    const messages = history.get()
    const toolMsg = messages.find(m => m.role === 'tool')
    expect(toolMsg?.content).toBe('用户取消执行')
  })

  test('throws on API error', async () => {
    setupFetch(false, 401)
    const history = new History(systemMsg, 5)
    await expect(runAgent('hi', history, mockRl())).rejects.toThrow('API 错误 401')
  })

  test('injects synthetic tool result when tool call cap is hit', async () => {
    // MAX_TOOL_CALLS = 10; 11th call hits the cap (toolCallCount >= 10)
    const toolCall = { id: 'cx', type: 'function' as const, function: { name: 'run_shell', arguments: '{"command":"true"}' } }
    for (let i = 0; i < 11; i++) {
      mockParseStream.mockResolvedValueOnce({ textContent: '', toolCalls: [toolCall] } as StreamResult)
    }
    mockParseStream.mockResolvedValueOnce({ textContent: 'Done.', toolCalls: [] } as StreamResult)

    const history = new History(systemMsg, 5)
    await runAgent('loop', history, mockRl('y'))

    const messages = history.get()
    const capMsgs = messages.filter(m => m.role === 'tool' && m.content === '工具调用上限已达到，停止执行')
    expect(capMsgs.length).toBeGreaterThanOrEqual(1)
  })
})
```

- [ ] **Step 2: Run tests — expect FAIL**

```bash
npm test -- src/agent.test.ts
```

Expected: FAIL — `runAgent` not found

- [ ] **Step 3: Implement src/agent.ts**

```typescript
import readline from 'readline'
import type { Message, ToolCall } from './types.js'
import type { History } from './history.js'
import { parseStream } from './stream.js'
import { TOOLS, confirmAndExecute } from './tools.js'

const MAX_TOOL_CALLS = 10

const SYSTEM_PROMPT = `你是一个智能终端助手，可以通过工具帮助用户完成任务。
你有以下工具：
- read_file: 读取文件内容
- write_file: 写入文件内容（覆盖）
- run_shell: 执行 shell 命令

规则：
- 每次工具调用前都需要用户确认，不要一次性发起大量工具调用
- 路径相对于用户当前工作目录
- 遇到错误时如实告知用户`

export { SYSTEM_PROMPT }

const toolDefinitions = TOOLS.map(t => ({
  type: 'function' as const,
  function: {
    name: t.name,
    description: t.description,
    parameters: t.parameters
  }
}))

export async function runAgent(
  userInput: string,
  history: History,
  rl: readline.Interface
): Promise<void> {
  const userMessage: Message = { role: 'user', content: userInput }

  // Build the full messages array for this turn (history + user message)
  // Track where this turn starts so we can slice just the new messages for history.add()
  const historyMessages = history.get()  // [system, ...prior turns]
  const turnStartIndex = historyMessages.length  // index where current turn messages begin
  const messages: Message[] = [...historyMessages, userMessage]

  let toolCallCount = 0

  while (true) {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify({
        model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
        messages,
        tools: toolDefinitions,
        stream: true
      })
    })

    if (!response.ok) {
      const text = await response.text()
      throw new Error(`API 错误 ${response.status}: ${text}`)
    }

    const { textContent, toolCalls } = await parseStream(response.body!)

    if (toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: textContent })
      process.stdout.write('\n')
      break
    }

    messages.push({
      role: 'assistant',
      content: textContent || null,
      tool_calls: toolCalls
    })

    for (const toolCall of toolCalls) {
      let result: string
      if (toolCallCount >= MAX_TOOL_CALLS) {
        process.stdout.write('\n[已达到工具调用上限]\n')
        result = '工具调用上限已达到，停止执行'
      } else {
        toolCallCount++
        result = await confirmAndExecute(toolCall, rl)
      }

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: result
      })
    }
  }

  // Persist only messages from this turn (excludes system prompt and prior turns)
  // messages[turnStartIndex] is the user message; everything after is assistant/tool responses
  history.add(messages.slice(turnStartIndex))
}
```

- [ ] **Step 4: Run tests — expect PASS**

```bash
npm test -- src/agent.test.ts
```

Expected: `PASS src/agent.test.ts` — all tests pass

- [ ] **Step 5: Commit**

```bash
git add src/agent.ts src/agent.test.ts
git commit -m "feat: add agent loop with multi-turn tool calling"
```

---

### Task 7: Entry point (index.ts)

**Files:**
- Create: `src/index.ts`

`index.ts` is the REPL shell — not unit tested (it's the thin I/O harness). Instead, verify manually.

- [ ] **Step 1: Create src/index.ts**

```typescript
import 'dotenv/config'  // ESM-compatible dotenv import; must come before any process.env access
import readline from 'readline'
import { History } from './history.js'
import { runAgent, SYSTEM_PROMPT } from './agent.js'

const apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  console.error('错误: 未设置 DEEPSEEK_API_KEY 环境变量')
  console.error('请创建 .env 文件或设置环境变量: DEEPSEEK_API_KEY=sk-xxx')
  process.exit(1)
}

const maxTurns = parseInt(process.env.HISTORY_MAX_TURNS ?? '20', 10)
const systemMessage = { role: 'system' as const, content: SYSTEM_PROMPT }
const history = new History(systemMessage, maxTurns)

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
})

rl.on('SIGINT', () => {
  process.stdout.write('\n再见!\n')
  rl.close()
  process.exit(0)
})

async function loop(): Promise<void> {
  rl.question('\n你: ', async (input) => {
    const trimmed = input.trim()
    if (!trimmed) {
      loop()
      return
    }
    if (trimmed === '/exit' || trimmed === '/quit') {
      process.stdout.write('再见!\n')
      rl.close()
      return
    }

    process.stdout.write('\nAI: ')
    try {
      await runAgent(trimmed, history, rl)
    } catch (err) {
      process.stdout.write(`\n[错误] ${(err as Error).message}\n`)
    }
    loop()
  })
}

loop()
```

- [ ] **Step 2: Run all tests to confirm nothing regressed**

```bash
npm test
```

Expected: all test suites pass

- [ ] **Step 3: Smoke test — verify startup error on missing API key**

```bash
DEEPSEEK_API_KEY= npx tsx src/index.ts
```

Expected: prints error message about missing key and exits

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat: add REPL entry point"
```

---

### Task 8: Final verification — run full test suite

- [ ] **Step 1: Run all tests with coverage**

```bash
npm test -- --coverage
```

Expected: all suites pass, coverage report shown

---

## Verification

After all tasks complete:

- [ ] `npm test` passes with no failures
- [ ] `DEEPSEEK_API_KEY= npx tsx src/index.ts` exits with a clear error
- [ ] `npx tsx src/index.ts` (with valid key in `.env`) starts the REPL and responds to "你好"
- [ ] AI can call `read_file` on a real file when asked, with confirmation prompt
- [ ] AI can call `run_shell` with `echo test`, confirm with `y`, see output
- [ ] Declining with `n` returns control to AI which acknowledges the cancellation
