# DeepSeek CLI Design Spec

**Date:** 2026-06-25  
**Status:** Approved

## Overview

A Node.js + TypeScript terminal CLI that replicates the core experience of Claude Code using the DeepSeek API. Users interact via an interactive REPL loop; the AI can call tools (read file, write file, run shell command) to accomplish tasks. All tool executions require user confirmation before running.

---

## Goals

- Interactive terminal chat with DeepSeek (streaming output)
- AI can call 3 tools: read file, write file, execute shell command
- Tool calls require explicit user confirmation (y/n) before execution
- Sliding window conversation history (last 20 turns)
- Multi-turn tool calling loop within a single user request

## Non-Goals

- No GUI or web interface
- No plugin system or extensibility framework
- No persistent session storage across restarts
- No directory listing, grep, or other extended tools (out of scope for v1)

---

## Project Structure

```
deepseek-cli/
├── src/
│   ├── index.ts        # Entry point: readline interaction loop
│   ├── agent.ts        # Core: send requests, handle streaming, tool-call loop
│   ├── tools.ts        # Tool definitions + execution logic
│   ├── history.ts      # Sliding window history management
│   └── stream.ts       # Streaming output (SSE parsing + character output)
├── package.json
├── tsconfig.json
└── .env                # DEEPSEEK_API_KEY
```

---

## Data Flow

```
User input
  → history.add({ role: "user", content })
  → agent.chat(history.get())
    → DeepSeek API (streaming SSE)
      → text delta       → process.stdout.write() char by char
      → tool_call delta  → accumulate → show confirmation → user confirms → execute → append tool result
    → (loop up to 10 tool calls per turn)
    → final text reply printed
  → history.add(all messages from this turn: assistant+tool_calls+tool_results+final_assistant)
  → wait for next user input
```

---

## Components

### index.ts — Entry Point

- Loads `.env` (DEEPSEEK_API_KEY); exits with clear error if missing
- Creates a **single shared `readline.Interface`** on stdin/stdout, passed to agent and tools
- Runs the REPL loop: print prompt → `rl.question()` → call `agent.chat()` → repeat
- During streaming text deltas, `rl.pause()` is called once before the first `process.stdout.write()`, and `rl.resume()` is called after the stream ends AND after all tool confirmations for that round are complete — rl is never paused during `confirmAndExecute()` so the confirmation prompt works correctly
- Handles Ctrl+C (`SIGINT`) gracefully: prints newline and exits

### agent.ts — Agent Loop

Accepts current history and the shared readline interface. Algorithm:

```
messages = history.get()  // includes system prompt
toolCallCount = 0

loop:
  response = await streamRequest(messages)
  // streamRequest streams text deltas to stdout via process.stdout.write()
  // and returns { textContent, toolCalls } when stream ends

  if toolCalls.length == 0:
    messages.push({ role: "assistant", content: textContent })
    break  // done

  // Append assistant message with tool_calls (required by API)
  messages.push({
    role: "assistant",
    content: textContent || null,
    tool_calls: toolCalls  // full tool_call objects with id, function.name, function.arguments
  })

  for each toolCall in toolCalls:
    // Check cap BEFORE executing: the 10th call is the last allowed
    if toolCallCount >= MAX_TOOL_CALLS (10):
      print "\n[已达到工具调用上限]"
      // Append a synthetic tool result so the message chain is valid
      messages.push({ role: "tool", tool_call_id: toolCall.id, content: "工具调用上限已达到，停止执行" })
    else:
      toolCallCount++
      result = await tools.confirmAndExecute(toolCall, rl)
    messages.push({
      role: "tool",
      tool_call_id: toolCall.id,   // must match assistant tool_call id
      content: result
    })

  continue loop  // re-request DeepSeek with updated messages

// Extract only current turn messages (exclude system prompt and prior turns)
// agent.ts tracks the starting index: turnStartIndex = messages length before this user turn
// currentTurnMessages = messages.slice(turnStartIndex)
history.add(currentTurnMessages)  // includes user + all assistant/tool messages from this turn
```

### tools.ts — Tool Definitions

```typescript
interface Tool {
  name: string
  description: string
  parameters: JSONSchema
  execute: (params: Record<string, string>) => Promise<string>
}
```

**read_file**
- Parameters: `{ path: string }`
- Execution: `fs.promises.readFile(path, 'utf8')`
- Path resolves relative to `process.cwd()`
- Returns: file content string, or error message string on failure

**write_file**
- Parameters: `{ path: string, content: string }`
- Execution: `fs.promises.writeFile(path, content, 'utf8')`
- Path resolves relative to `process.cwd()`; does NOT create intermediate directories
- Overwrites silently if file exists
- If parent directory does not exist: Node.js throws ENOENT; catch and return the error message string to AI (same as other tool errors)
- Returns: `"成功写入 <path>"` or error message

**run_shell**
- Parameters: `{ command: string }`
- Execution: `child_process.exec(command, { timeout: SHELL_TIMEOUT_MS })` via `util.promisify`
  ```typescript
  const { stdout, stderr } = await execAsync(command, { timeout: SHELL_TIMEOUT_MS })
  // stdout and stderr are separate strings; concatenate sequentially (stderr appended after stdout)
  const output = [stdout, stderr].filter(Boolean).join('\n')
  return output.slice(0, 8000) || "(无输出)"
  ```
- On timeout: exec throws with `killed: true`; catch and return `"命令超时 (${SHELL_TIMEOUT_MS/1000}s)"`
- Output format: stdout first, then stderr on a new line if both present
- Returns: concatenated stdout+stderr, truncated to 8000 chars

**Confirmation flow** (called via `tools.confirmAndExecute(toolCall, rl)`):
```
[工具调用] read_file({ "path": "./src/index.ts" })
确认执行? (y/n): 
```
- Uses the **shared `readline.Interface`** passed in (no new rl created)
- Input other than `y`/`Y` → treat as cancel, return `"用户取消执行"` to AI
- If multiple tool calls arrive in one response, they are confirmed **sequentially** (one at a time)

### history.ts — Sliding Window

```typescript
type Message = {
  role: "system" | "user" | "assistant" | "tool"
  content: string | null
  tool_calls?: ToolCall[]   // only on assistant messages
  tool_call_id?: string     // only on tool messages
  name?: string             // only on tool messages
}
```

- `MAX_TURNS = 20` (overridable via `HISTORY_MAX_TURNS` env var)
- **One "turn"** = the user message + all assistant/tool messages generated in response to it (the entire agent loop for that input)
- System prompt is stored separately, always prepended to every API call, never evicted
- `history.add(messages[])`: appends a full turn's messages as a unit
- `history.get()`: returns `[systemMessage, ...lastNTurnsFlattened]`
- When window exceeds `MAX_TURNS`, the oldest complete turn (user + its assistant/tool chain) is dropped

### stream.ts — SSE Stream Parser

Parses the HTTP response body (Node.js `ReadableStream` / async iterator):

1. Split incoming chunks on `\n`, process `data: ` lines, skip `data: [DONE]`
2. Parse each line as JSON, extract `choices[0].delta`
3. If `delta.content` (string): call `process.stdout.write(delta.content)` immediately
4. If `delta.tool_calls` (array): accumulate by `index`:
   - Each element has `index`, `id` (only on first fragment), `function.name` (only on first), `function.arguments` (fragment string to concatenate)
   - Merge: `accumulated[index].id = delta.tool_calls[index].id ?? accumulated[index].id`
   - Merge: `accumulated[index].function.arguments += delta.tool_calls[index].function.arguments`
5. When stream ends (DONE or connection close):
   - Parse each accumulated tool call's `function.arguments` as JSON (catch parse errors → return error string)
   - Return `{ textContent: string, toolCalls: AccumulatedToolCall[] }`
6. If stream ends mid-fragment (incomplete JSON arguments): treat that tool call as failed, return error content `"工具参数解析失败"` for that call

---

## System Prompt

The system prompt (stored in `agent.ts` as a constant) tells the AI its role and constraints:

```
你是一个智能终端助手，可以通过工具帮助用户完成任务。
你有以下工具：
- read_file: 读取文件内容
- write_file: 写入文件内容（覆盖）
- run_shell: 执行 shell 命令

规则：
- 每次工具调用前都需要用户确认，不要一次性发起大量工具调用
- 路径相对于用户当前工作目录
- 遇到错误时如实告知用户
```

---

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `DEEPSEEK_API_KEY` | required | DeepSeek API key |
| `DEEPSEEK_MODEL` | `deepseek-chat` | Model name |
| `HISTORY_MAX_TURNS` | `20` | Sliding window size |
| `SHELL_TIMEOUT_MS` | `30000` | Shell command timeout |

---

## Error Handling

| Scenario | Behavior |
|----------|----------|
| Missing `DEEPSEEK_API_KEY` | Exit immediately with error message |
| API error (non-2xx) | Print error message, return to REPL (don't crash) |
| Tool execution error | Return error string as tool result; AI decides next step |
| Shell timeout | Return `"命令超时 (30s)"` as tool result |
| Incomplete tool_call arguments (stream cut) | Return `"工具参数解析失败"` as tool result |
| Tool call loop cap hit (>=10) | Print `"[已达到工具调用上限]"`, append synthetic tool result, send final request for closing reply |

---

## Dependencies

```json
{
  "dependencies": {
    "dotenv": "^16.x"
  },
  "devDependencies": {
    "typescript": "^5.x",
    "@types/node": "^20.x",
    "tsx": "^4.x"
  }
}
```

No AI framework (no LangChain, no Vercel AI SDK). Raw `fetch` for HTTP, Node.js built-ins for everything else.

---

## Running

```bash
npm install
DEEPSEEK_API_KEY=sk-xxx npx tsx src/index.ts
# or with .env file:
npx tsx src/index.ts
```
