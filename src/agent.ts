import * as readline from 'node:readline'
import { parseStream } from './stream.js'
import { TOOLS, confirmAndExecute } from './tools.js'
import { compact } from './compactor.js'
import type { History } from './history.js'
import type { Message, ToolCall } from './types.js'

export const SYSTEM_PROMPT = `你是一个智能终端助手，可以通过工具帮助用户完成任务。
你有以下工具：
- read_file: 读取文件内容
- write_file: 写入文件内容（覆盖）
- run_shell: 执行 shell 命令
- fetch_url: 发起 HTTP GET 请求，获取网页或 API 内容

规则：
- 路径相对于用户当前工作目录
- 遇到错误时如实告知用户
- 每轮最多调用 20 次工具，合理规划步骤避免浪费`

const API_URL = 'https://api.deepseek.com/chat/completions'
const MAX_TOOL_CALLS = 20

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

  while (true) {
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
    })

    if (!response.ok) {
      process.stdout.write(`\n[API 错误] ${response.status} ${response.statusText}\n`)
      break
    }

    const { textContent, toolCalls } = await parseStream(response.body!)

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

  history.add(messages.slice(turnStartIndex))
}
