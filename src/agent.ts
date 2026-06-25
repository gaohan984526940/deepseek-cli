import * as readline from 'node:readline'
import { parseStream } from './stream.js'
import { TOOLS, confirmAndExecute } from './tools.js'
import { compact } from './compactor.js'
import type { History } from './history.js'
import type { Message, ToolCall } from './types.js'

export const SYSTEM_PROMPT = `你是一个智能终端助手，可以通过工具帮助用户完成任务。
你有以下工具：
- read_file: 读取文件内容
- write_file: 写入文件内容（覆盖整个文件）
- str_replace: 精准替换文件中的指定片段（推荐用于局部修改代码）
- run_shell: 执行 shell 命令
- fetch_url: 发起 HTTP GET 请求，获取网页或 API 内容
- glob_files: 用 glob 模式搜索文件（如 **/*.ts）
- grep_files: 在文件中搜索文本内容，支持正则

规则：
- 路径相对于用户当前工作目录
- 遇到错误时如实告知用户
- 每轮最多调用 50 次工具，合理规划步骤避免浪费`

const API_URL = 'https://api.deepseek.com/chat/completions'
const MAX_TOOL_CALLS = 50

function getToolsSchema() {
  return TOOLS.map(t => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }
  }))
}

export async function runAgent(
  userInput: string,
  history: History,
  rl: readline.Interface
): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'

  if (history.needsCompaction()) {
    await compact(history)
  }

  const historyMessages = history.get()
  const turnStartIndex = historyMessages.length

  const messages: Message[] = [
    ...historyMessages,
    { role: 'user', content: userInput }
  ]

  let toolCallCount = 0
  let abortController = new AbortController()
  let interrupted = false

  const onSigint = () => {
    interrupted = true
    abortController.abort()
    process.stdout.write('\n[已中断]\n')
  }
  process.once('SIGINT', onSigint)

  try {
    while (!interrupted) {
      abortController = new AbortController()

      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          tools: getToolsSchema(),
          stream: true,
        }),
        signal: abortController.signal,
      })

      if (!response.ok) {
        process.stdout.write(`\n[API 错误] ${response.status} ${response.statusText}\n`)
        break
      }

      const { textContent, toolCalls } = await parseStream(response.body!, abortController.signal)

      if (interrupted) break

      if (toolCalls.length === 0) {
        messages.push({ role: 'assistant', content: textContent })
        break
      }

      messages.push({
        role: 'assistant',
        content: textContent || null,
        tool_calls: toolCalls as ToolCall[],
      })

      let capReached = false
      for (const toolCall of toolCalls as ToolCall[]) {
        if (interrupted) break
        if (toolCallCount >= MAX_TOOL_CALLS) {
          capReached = true
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: '工具调用上限已达到，停止执行',
          })
        } else {
          toolCallCount++
          const result = await confirmAndExecute(toolCall, rl)
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          })
        }
      }

      if (capReached) {
        process.stdout.write('\n[已达到工具调用上限，停止]\n')
        break
      }
    }
  } catch (err: unknown) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
    // Re-register the SIGINT handler from index.ts after each turn
    if (interrupted) {
      // Let index.ts SIGINT handler take over on next prompt
      process.once('SIGINT', () => process.exit(0))
    }
  }

  // Only save partial turn if we got something useful
  const turnMessages = messages.slice(turnStartIndex)
  if (turnMessages.length > 1) {
    history.add(turnMessages)
  }
}
