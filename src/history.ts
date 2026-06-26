import type { Message } from './types.js'

const CONTEXT_WINDOW = 64000
const COMPACT_THRESHOLD = 0.8

function estimateTokens(messages: Message[]): number {
  return messages.reduce((sum, m) => {
    const text = [
      m.content ?? '',
      m.tool_calls ? JSON.stringify(m.tool_calls) : '',
    ].join('')
    // ~1 token per 2 chars (rough estimate covering Chinese + English + JSON)
    return sum + Math.ceil(text.length / 2)
  }, 0)
}

export class History {
  private readonly system: Message
  private readonly maxTurns: number
  private turns: Message[][] = []
  private summary: Message | null = null
  private contextFiles: Message[] = []  // /add injected file contents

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
    const base: Message[] = [this.system]
    if (this.summary) base.push(this.summary)
    if (this.contextFiles.length > 0) base.push(...this.contextFiles)
    return [...base, ...this.turns.flat()]
  }

  // Inject file content into context (persists for the session)
  addContext(content: string): void {
    this.contextFiles.push({ role: 'user', content: `[已添加到上下文]\n${content}` })
  }

  needsCompaction(): boolean {
    const tokens = estimateTokens(this.get())
    return tokens > CONTEXT_WINDOW * COMPACT_THRESHOLD
  }

  // Returns the oldest half of turns for summarization, keeps the rest
  extractOldTurns(): Message[][] {
    const half = Math.ceil(this.turns.length / 2)
    const old = this.turns.slice(0, half)
    this.turns = this.turns.slice(half)
    return old
  }

  setSummary(text: string): void {
    this.summary = { role: 'user', content: `[以下是之前对话的摘要]\n${text}` }
  }

  estimatedTokens(): number {
    return estimateTokens(this.get())
  }

  // For session persistence
  getTurns(): Message[][] {
    return this.turns
  }

  getSummaryText(): string | null {
    if (!this.summary) return null
    return this.summary.content?.replace('[以下是之前对话的摘要]\n', '') ?? null
  }

  restore(turns: Message[][], summaryText: string | null): void {
    this.turns = turns.slice(-this.maxTurns)
    if (summaryText) this.setSummary(summaryText)
  }
}
