import * as readline from 'node:readline'

export interface ModelInfo {
  id: string
  name: string
  description: string
}

// Friendly display names for known models
const MODEL_NAMES: Record<string, { name: string; description: string }> = {
  'deepseek-chat':      { name: 'DeepSeek V3',       description: '通用对话模型，速度快，适合日常任务' },
  'deepseek-reasoner':  { name: 'DeepSeek R1',       description: '深度推理模型，适合复杂分析和数学问题' },
  'deepseek-v4-flash':  { name: 'DeepSeek V4 Flash', description: '通用对话模型，速度快，适合日常任务' },
  'deepseek-v4-pro':    { name: 'DeepSeek V4 Pro',   description: '旗舰对话模型，能力更强' },
}

let cachedModels: ModelInfo[] | null = null

export async function fetchModels(): Promise<ModelInfo[]> {
  if (cachedModels) return cachedModels
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  try {
    const res = await fetch('https://api.deepseek.com/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (!res.ok) throw new Error(`${res.status}`)
    const data = await res.json() as { data: { id: string }[] }
    cachedModels = data.data.map(m => ({
      id: m.id,
      name: MODEL_NAMES[m.id]?.name ?? m.id,
      description: MODEL_NAMES[m.id]?.description ?? '',
    }))
    return cachedModels
  } catch {
    // Fallback to known models if API fails
    cachedModels = Object.entries(MODEL_NAMES).map(([id, info]) => ({ id, ...info }))
    return cachedModels
  }
}

export function getModel(): string {
  return process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash'
}

export function setModel(id: string): void {
  process.env.DEEPSEEK_MODEL = id
}

export function getModelInfo(id: string): ModelInfo {
  const known = MODEL_NAMES[id]
  return known ? { id, ...known } : { id, name: id, description: '' }
}

const CYAN  = '\x1b[36m'
const BOLD  = '\x1b[1m'
const DIM   = '\x1b[2m'
const GREEN = '\x1b[32m'
const RESET = '\x1b[0m'
const CLEAR = '\x1b[2K\r'
const UP    = '\x1b[1A'

export async function pickModel(current: string): Promise<string | null> {
  const models = await fetchModels()

  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      resolve(null)
      return
    }

    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)

    let idx = models.findIndex(m => m.id === current)
    if (idx < 0) idx = 0

    const LINES_PER_MODEL = 2
    const EXTRA_LINES = 2
    const totalLines = models.length * LINES_PER_MODEL + EXTRA_LINES

    function render() {
      const lines = models.map((m, i) => {
        const selected = i === idx
        const bullet = selected ? `${CYAN}${BOLD}❯${RESET}` : ' '
        const name   = selected ? `${BOLD}${m.name}${RESET}` : m.name
        const badge  = m.id === current ? ` ${GREEN}(当前)${RESET}` : ''
        return `  ${bullet} ${name}${badge}\n    ${DIM}${m.description || m.id}${RESET}`
      })
      process.stdout.write(lines.join('\n') + '\n')
      process.stdout.write(`\n  ${DIM}↑↓ 选择  Enter 确认  Esc 取消${RESET}\n`)
    }

    function clearRender() {
      for (let i = 0; i < totalLines; i++) {
        process.stdout.write(CLEAR + UP)
      }
      process.stdout.write(CLEAR)
    }

    process.stdout.write('\n')
    render()

    function done(result: string | null) {
      clearRender()
      process.stdin.setRawMode(false)
      process.stdin.removeListener('keypress', onKey)
      resolve(result)
    }

    function onKey(_: unknown, key: { name: string; ctrl: boolean }) {
      if (!key) return
      if (key.name === 'up') {
        idx = idx <= 0 ? models.length - 1 : idx - 1
        clearRender(); render()
      } else if (key.name === 'down') {
        idx = idx >= models.length - 1 ? 0 : idx + 1
        clearRender(); render()
      } else if (key.name === 'return') {
        done(models[idx].id)
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        done(null)
      }
    }

    process.stdin.on('keypress', onKey)
  })
}
