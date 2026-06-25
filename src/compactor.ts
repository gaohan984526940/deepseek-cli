import type { Message } from './types.js'
import type { History } from './history.js'

const API_URL = 'https://api.deepseek.com/chat/completions'

const COMPACT_SYSTEM = `你是一个对话历史压缩助手。
将用户提供的对话历史压缩成简洁的摘要，保留关键信息：重要决策、已完成的操作、重要的文件路径和代码片段、用户的核心需求和偏好。
直接输出摘要文本，不要加任何前缀或解释。`

export async function compact(history: History): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'

  const oldTurns = history.extractOldTurns()
  if (oldTurns.length === 0) return

  const oldMessages = oldTurns.flat()
  const formatted = oldMessages.map(m => {
    const role = m.role === 'assistant' ? 'AI' : m.role === 'tool' ? '工具结果' : '用户'
    const content = m.content ?? (m.tool_calls ? `[调用工具: ${m.tool_calls.map(t => t.function.name).join(', ')}]` : '')
    return `${role}: ${content}`
  }).join('\n')

  const messages: Message[] = [
    { role: 'system', content: COMPACT_SYSTEM },
    { role: 'user', content: `请压缩以下对话历史：\n\n${formatted}` },
  ]

  process.stdout.write('\n[压缩上下文中...]\n')

  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, stream: false }),
  })

  if (!response.ok) {
    // Compaction failed — put old turns back to avoid data loss
    for (const turn of oldTurns) history.add(turn)
    process.stdout.write(`[压缩失败: ${response.status}]\n`)
    return
  }

  const data = await response.json() as {
    choices: Array<{ message: { content: string } }>
  }
  const summary = data.choices[0]?.message?.content ?? ''
  if (summary) {
    history.setSummary(summary)
    process.stdout.write(`[上下文已压缩，释放约 ${oldTurns.flat().length} 条消息]\n`)
  } else {
    for (const turn of oldTurns) history.add(turn)
  }
}
