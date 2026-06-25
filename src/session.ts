import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import type { Message } from './types.js'

const SESSION_DIR = path.join(os.homedir(), '.deepseek-cli')
const SESSION_FILE = path.join(SESSION_DIR, 'session.json')

interface SessionData {
  savedAt: string
  turns: Message[][]
  summary: string | null
}

export function saveSession(turns: Message[][], summary: string | null): void {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true })
    const data: SessionData = { savedAt: new Date().toISOString(), turns, summary }
    fs.writeFileSync(SESSION_FILE, JSON.stringify(data, null, 2), 'utf8')
  } catch {
    // Non-fatal: session save failure should not crash the CLI
  }
}

export function loadSession(): { turns: Message[][], summary: string | null } | null {
  try {
    const raw = fs.readFileSync(SESSION_FILE, 'utf8')
    const data = JSON.parse(raw) as SessionData
    return { turns: data.turns ?? [], summary: data.summary ?? null }
  } catch {
    return null
  }
}

export function clearSession(): void {
  try { fs.unlinkSync(SESSION_FILE) } catch { /* ignore */ }
}

export { SESSION_FILE }
