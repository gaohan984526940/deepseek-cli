import type { Message } from './types.js'

export class History {
  private readonly system: Message
  private readonly maxTurns: number
  private turns: Message[][] = []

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
