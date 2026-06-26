import type { StreamResult, ToolCall, Usage } from './types.js'

interface AccumulatedToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

// Disable color when stdout is not a TTY (piped) or NO_COLOR is set
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR

const RESET  = COLOR ? '\x1b[0m'        : ''
const BOLD   = COLOR ? '\x1b[1m'        : ''
const DIM    = COLOR ? '\x1b[2m'        : ''
const ITALIC = COLOR ? '\x1b[3m'        : ''
const CYAN   = COLOR ? '\x1b[36m'       : ''
const YELLOW = COLOR ? '\x1b[33m'       : ''
const BG_DARK = COLOR ? '\x1b[48;5;236m' : ''

// Streaming Markdown renderer — processes text token by token via a line buffer.
// Renders each complete line as it arrives; no post-processing or screen rewrite needed.
class StreamRenderer {
  private lineBuffer = ''
  private inCodeBlock = false
  private codeLang = ''

  // Feed a raw token chunk.
  // Returns completed lines (newline-terminated) only.
  // The caller is responsible for displaying the current partial line via peekPartial().
  feed(chunk: string): string {
    let out = ''
    for (const ch of chunk) {
      if (ch === '\n') {
        out += this.flushLine() + '\n'
      } else {
        this.lineBuffer += ch
      }
    }
    return out
  }

  // Current unfinished line, rendered for display (overwrite with \r each token).
  peekPartial(): string {
    if (!this.lineBuffer) return ''
    if (this.inCodeBlock) return `${BG_DARK}${CYAN}${this.lineBuffer}${RESET}`
    return inlineRender(this.lineBuffer)
  }

  // Called once streaming is fully done — flush any remaining partial line.
  flush(): string {
    if (!this.lineBuffer) return ''
    return this.flushLine()
  }

  private flushLine(): string {
    const line = this.lineBuffer
    this.lineBuffer = ''

    // Code fence
    if (line.trimStart().startsWith('```')) {
      if (!this.inCodeBlock) {
        this.inCodeBlock = true
        this.codeLang = line.trim().slice(3).trim()
        if (!COLOR) return line  // keep raw fence in plain mode
        const width = process.stdout.columns ?? 80
        const bar = `${DIM}${'─'.repeat(width)}${RESET}`
        const label = this.codeLang ? ` ${DIM}${this.codeLang}${RESET}` : ''
        return `${bar}${label}`
      } else {
        this.inCodeBlock = false
        if (!COLOR) return line
        const width = process.stdout.columns ?? 80
        return `${DIM}${'─'.repeat(width)}${RESET}`
      }
    }

    if (this.inCodeBlock) {
      return `${BG_DARK}${CYAN}${line}${RESET}`
    }

    // Headings
    const h1 = line.match(/^# (.+)/)
    const h2 = line.match(/^## (.+)/)
    const h3 = line.match(/^### (.+)/)
    if (h1) return `\n${BOLD}${YELLOW}${h1[1]}${RESET}\n`
    if (h2) return `\n${BOLD}${h2[1]}${RESET}`
    if (h3) return `${BOLD}${DIM}${h3[1]}${RESET}`

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      const width = process.stdout.columns ?? 80
      return `${DIM}${'─'.repeat(width)}${RESET}`
    }

    // Task list: - [ ] and - [x]
    const taskDone = line.match(/^(\s*)- \[x\] (.+)/i)
    if (taskDone) return `${taskDone[1]}\x1b[32m✓\x1b[0m ${DIM}${inlineRender(taskDone[2])}${RESET}`
    const taskTodo = line.match(/^(\s*)- \[ \] (.+)/)
    if (taskTodo) return `${taskTodo[1]}${DIM}○${RESET} ${inlineRender(taskTodo[2])}`

    // Unordered list
    const ul = line.match(/^(\s*)([-*+]) (.+)/)
    if (ul) return `${ul[1]}${DIM}•${RESET} ${inlineRender(ul[3])}`

    // Ordered list
    const ol = line.match(/^(\s*)(\d+\.) (.+)/)
    if (ol) return `${ol[1]}${DIM}${ol[2]}${RESET} ${inlineRender(ol[3])}`

    // Blockquote
    const bq = line.match(/^> (.+)/)
    if (bq) return `${DIM}│ ${inlineRender(bq[1])}${RESET}`

    return inlineRender(line)
  }
}

function printReasoningSummary(reasoning: string): void {
  const lines = reasoning.trim().split('\n').filter(Boolean)
  const preview = lines.slice(0, 3).join(' ').slice(0, 120)
  const more = lines.length > 3 || reasoning.length > 120 ? '…' : ''
  process.stdout.write(`${DIM}⟨思考 ${lines.length} 行⟩ ${preview}${more}${RESET}\n`)
}

function inlineRender(text: string): string {
  return text
    .replace(/\*\*\*(.+?)\*\*\*/g, `${BOLD}${ITALIC}$1${RESET}`)
    .replace(/\*\*(.+?)\*\*/g, `${BOLD}$1${RESET}`)
    .replace(/\*(.+?)\*/g, `${ITALIC}$1${RESET}`)
    .replace(/`([^`]+)`/g, `${CYAN}$1${RESET}`)
    .replace(/~~(.+?)~~/g, `${DIM}$1${RESET}`)
    .replace(/\[(.+?)\]\((.+?)\)/g, `$1 ${DIM}($2)${RESET}`)
    .replace(/__(.+?)__/g, `${BOLD}$1${RESET}`)
}

export async function parseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onFirstToken?: () => void,
): Promise<StreamResult> {
  const accumulated: Record<number, AccumulatedToolCall> = {}
  let textContent = ''
  let reasoningContent = ''
  let buffer = ''
  let firstToken = true
  let usage: Usage | null = null
  const renderer = new StreamRenderer()

  const reader = stream.getReader()
  const decoder = new TextDecoder()

  // Whether the terminal currently has a partial (non-newline-terminated) line from us
  let hasPartial = false
  // Whether we've started streaming reasoning (for spinner handoff)
  let reasoningStarted = false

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

        let parsed: {
          usage?: Usage
          choices?: Array<{ delta?: {
            content?: string
            reasoning_content?: string
            tool_calls?: Array<{
              index: number
              id?: string
              type?: string
              function?: { name?: string; arguments?: string }
            }>
          } }>
        }

        try {
          parsed = JSON.parse(trimmed.slice(6))
        } catch {
          continue
        }

        if (parsed.usage) usage = parsed.usage

        const delta = parsed.choices?.[0]?.delta
        if (!delta) continue

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          if (firstToken) { firstToken = false; onFirstToken?.() }
          if (!reasoningStarted) {
            reasoningStarted = true
            if (COLOR) process.stdout.write(`${DIM}thinking…${RESET}\r`)
          }
          reasoningContent += delta.reasoning_content
        }

        if (typeof delta.content === 'string' && delta.content) {
          if (firstToken) { firstToken = false; onFirstToken?.() }
          // First content token after reasoning — clear "thinking…" spinner line
          if (reasoningStarted && textContent === '') {
            reasoningStarted = false
            if (COLOR) process.stdout.write(`\r\x1b[2K`)
          }

          textContent += delta.content

          // Erase current partial line before writing new output
          if (hasPartial) {
            process.stdout.write(`\r\x1b[2K`)
            hasPartial = false
          }

          // Write any newly completed lines
          const completed = renderer.feed(delta.content)
          if (completed) process.stdout.write(completed)

          // Overwrite partial line in-place (stays on same terminal line)
          const partial = renderer.peekPartial()
          if (partial) {
            process.stdout.write(`\r${partial}`)
            hasPartial = true
          }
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

  // If reasoning spinner is still showing, clear it
  if (reasoningStarted && COLOR) process.stdout.write(`\r\x1b[2K`)

  // Flush any remaining partial line
  if (hasPartial) process.stdout.write(`\r\x1b[2K`)
  const tail = renderer.flush()
  if (tail) process.stdout.write(tail)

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

  return { textContent, reasoningContent, toolCalls, usage }
}
