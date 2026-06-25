import type { StreamResult, ToolCall } from './types.js'

interface AccumulatedToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export async function parseStream(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<StreamResult> {
  const accumulated: Record<number, AccumulatedToolCall> = {}
  let textContent = ''
  let buffer = ''

  const reader = stream.getReader()
  const decoder = new TextDecoder()

  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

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

  const toolCalls: ToolCall[] = Object.values(accumulated).map(tc => {
    try {
      JSON.parse(tc.function.arguments)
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
