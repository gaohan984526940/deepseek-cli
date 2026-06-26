import * as fs from 'node:fs'
import * as childProcess from 'node:child_process'
import * as util from 'node:util'
import * as readline from 'node:readline'
import { showDiffInBrowser } from './diff-viewer.js'
import type { Tool, ToolCall } from './types.js'

const execAsync = util.promisify(childProcess.exec)

const SHELL_TIMEOUT_MS = Number(process.env.SHELL_TIMEOUT_MS ?? 30000)

// ── Undo snapshot ────────────────────────────────────────────────────────────
// Each "turn" collects file snapshots. /undo restores all files from the last turn.

export interface FileSnapshot {
  path: string
  before: string | null  // null = file didn't exist before
}

// Stack of turns; each turn is a list of file snapshots (one per modified file)
const undoStack: FileSnapshot[][] = []
let currentTurnSnapshots: FileSnapshot[] | null = null

export function beginTurn(): void {
  currentTurnSnapshots = []
}

export function commitTurn(): FileSnapshot[] {
  const snapshots = currentTurnSnapshots ?? []
  if (snapshots.length > 0) undoStack.push(snapshots)
  currentTurnSnapshots = null
  acceptAllMode = false   // reset per-turn accept-all after each turn
  return snapshots
}

export function undoLastTurn(): FileSnapshot[] | null {
  const snapshots = undoStack.pop()
  if (!snapshots) return null
  for (const snap of snapshots) {
    if (snap.before === null) {
      // File was created this turn — delete it
      try { fs.unlinkSync(snap.path) } catch { /* ignore */ }
    } else {
      fs.writeFileSync(snap.path, snap.before, 'utf8')
    }
  }
  return snapshots
}

function snapshotFile(path: string): void {
  if (!currentTurnSnapshots) return
  // Only snapshot each file once per turn (first modification wins)
  if (currentTurnSnapshots.some(s => s.path === path)) return
  let before: string | null
  try { before = fs.readFileSync(path, 'utf8') } catch { before = null }
  currentTurnSnapshots.push({ path, before })
}

// ── Yolo mode ────────────────────────────────────────────────────────────────
let yoloMode = false
export function isYolo(): boolean { return yoloMode }
export function setYolo(v: boolean): void { yoloMode = v }

// ── Accept-all mode (本轮一次性，turn 结束自动重置) ───────────────────────────
let acceptAllMode = false
export function isAcceptAll(): boolean { return acceptAllMode }
export function setAcceptAll(v: boolean): void { acceptAllMode = v }

const read_file: Tool = {
  name: 'read_file',
  description: '读取文件内容',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径（相对于当前工作目录）' }
    },
    required: ['path']
  },
  async execute(params) {
    try {
      return await fs.promises.readFile(params.path, 'utf8')
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const write_file: Tool = {
  name: 'write_file',
  description: '写入文件内容（覆盖）',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径' },
      content: { type: 'string', description: '要写入的内容' }
    },
    required: ['path', 'content']
  },
  async execute(params) {
    try {
      snapshotFile(params.path)
      await fs.promises.writeFile(params.path, params.content, 'utf8')
      return `成功写入 ${params.path}`
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const run_shell: Tool = {
  name: 'run_shell',
  description: '执行 shell 命令（实时流式输出）',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的 shell 命令' }
    },
    required: ['command']
  },
  async execute(params) {
    return new Promise<string>((resolve) => {
      const collected: string[] = []
      const DIM = '\x1b[2m', RESET = '\x1b[0m'

      const proc = childProcess.spawn(params.command, {
        shell: true,
        timeout: SHELL_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const onData = (chunk: Buffer) => {
        const text = chunk.toString()
        collected.push(text)
        // Stream to terminal in dim color so it's visually distinct
        process.stdout.write(`${DIM}${text}${RESET}`)
      }

      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)

      proc.on('close', (code, signal) => {
        const output = collected.join('').slice(0, 32000) || '(无输出)'
        if (signal === 'SIGTERM') {
          resolve(`${output}\n命令超时 (${SHELL_TIMEOUT_MS / 1000}s)`)
        } else if (code !== 0 && code !== null) {
          resolve(`${output}\n退出码: ${code}`)
        } else {
          resolve(output)
        }
      })

      proc.on('error', (err) => {
        resolve(String(err.message))
      })
    })
  }
}

const FETCH_TIMEOUT_MS = 15000

const fetch_url: Tool = {
  name: 'fetch_url',
  description: '发起 HTTP GET 请求，返回页面的纯文本内容（自动去除 HTML 标签）',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要请求的完整 URL（含 http:// 或 https://）' }
    },
    required: ['url']
  },
  async execute(params) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      const response = await fetch(params.url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 DeepSeek-CLI/1.0' },
      })
      clearTimeout(timer)

      if (!response.ok) {
        return `HTTP 错误: ${response.status} ${response.statusText}`
      }

      const contentType = response.headers.get('content-type') ?? ''
      const text = await response.text()

      if (contentType.includes('application/json')) {
        return text.slice(0, 32000)
      }

      // Strip HTML tags and collapse whitespace
      const plain = text
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\s{2,}/g, ' ')
        .trim()

      return plain.slice(0, 32000)
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        return `请求超时 (${FETCH_TIMEOUT_MS / 1000}s)`
      }
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const glob_files: Tool = {
  name: 'glob_files',
  description: '用 glob 模式匹配文件路径，返回匹配的文件列表。例如 **/*.ts 匹配所有 TypeScript 文件',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，如 src/**/*.ts 或 **/*.json' },
      cwd: { type: 'string', description: '搜索根目录，默认为当前工作目录' },
    },
    required: ['pattern']
  },
  async execute(params) {
    try {
      const isWin = process.platform === 'win32'
      const root = params.cwd || '.'
      const pat = params.pattern
      let cmd: string
      if (isWin) {
        // PowerShell: use Get-ChildItem with -Recurse then filter
        cmd = `powershell -NoProfile -Command "Get-ChildItem -Path '${root}' -Recurse -File | Where-Object { $_.FullName -like '*${pat.replace(/\*\*/g, '*')}' } | Select-Object -First 200 -ExpandProperty FullName"`
      } else {
        const name = pat.includes('/') ? pat.split('/').pop()! : pat
        cmd = `find '${root}' -type f -name '${name}' 2>/dev/null | head -200`
      }
      const { stdout } = await execAsync(cmd, { timeout: 15000 })
      return stdout.trim().slice(0, 32000) || '(无匹配文件)'
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const grep_files: Tool = {
  name: 'grep_files',
  description: '在文件中搜索匹配的文本内容，返回文件名和匹配行。支持正则表达式',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '搜索的文本或正则表达式' },
      path: { type: 'string', description: '搜索目录或文件路径，默认为当前目录' },
      glob: { type: 'string', description: '限定搜索的文件类型，如 *.ts 或 *.json' },
    },
    required: ['pattern']
  },
  async execute(params) {
    try {
      const searchPath = params.path || '.'
      const isWin = process.platform === 'win32'
      let cmd: string

      if (isWin) {
        const include = params.glob ? `-Include '${params.glob}'` : ''
        cmd = `powershell -Command "Get-ChildItem -Recurse ${include} '${searchPath}' | Select-String -Pattern '${params.pattern.replace(/'/g, "''")}' | Select-Object -First 100 | ForEach-Object { $_.ToString() }"`
      } else {
        const include = params.glob ? `--include='${params.glob}'` : ''
        cmd = `grep -rn ${include} --color=never -m 3 '${params.pattern.replace(/'/g, "\\'")}' '${searchPath}' 2>/dev/null | head -100`
      }

      const { stdout } = await execAsync(cmd, { timeout: 15000 })
      return stdout.trim().slice(0, 32000) || '(无匹配结果)'
    } catch (err: unknown) {
      // grep exits with code 1 when no matches — not a real error
      const e = err as { code?: number; stdout?: string }
      if (e.code === 1) return '(无匹配结果)'
      return String(err instanceof Error ? (err as Error).message : err)
    }
  }
}

const str_replace: Tool = {
  name: 'str_replace',
  description: '精准替换文件中的指定文本片段。old_str 必须在文件中唯一匹配，否则报错。适合局部修改代码，避免整文件重写',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要修改的文件路径' },
      old_str: { type: 'string', description: '要被替换的原始文本，必须与文件内容完全一致（包括空格和换行）' },
      new_str: { type: 'string', description: '替换后的新文本' },
    },
    required: ['path', 'old_str', 'new_str']
  },
  async execute(params) {
    try {
      const content = await fs.promises.readFile(params.path, 'utf8')
      const occurrences = content.split(params.old_str).length - 1
      if (occurrences === 0) {
        return `错误：在 ${params.path} 中找不到匹配的文本\n请确保 old_str 与文件内容完全一致（包括缩进和换行）`
      }
      if (occurrences > 1) {
        return `错误：在 ${params.path} 中找到 ${occurrences} 处匹配，无法确定替换哪一处\n请提供更多上下文使 old_str 唯一`
      }
      snapshotFile(params.path)
      const updated = content.replace(params.old_str, params.new_str)
      await fs.promises.writeFile(params.path, updated, 'utf8')
      return `成功替换 ${params.path}`
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const list_directory: Tool = {
  name: 'list_directory',
  description: '列出目录内容，返回树形结构。用于快速了解项目结构，比 glob 更直观',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要列出的目录路径，默认为当前工作目录' },
      depth: { type: 'string', description: '最大递归深度，默认 2，最大 5' },
    },
    required: []
  },
  async execute(params) {
    const root = params.path || '.'
    const maxDepth = Math.min(Number(params.depth ?? 2), 5)
    const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '__pycache__', '.cache', 'coverage', '.turbo'])

    function walk(dir: string, depth: number, prefix: string): string {
      if (depth > maxDepth) return ''
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return `${prefix}[无权限]\n`
      }
      entries = entries
        .filter(e => !IGNORE.has(e.name) && !e.name.startsWith('.'))
        .sort((a, b) => {
          // directories first
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return a.name.localeCompare(b.name)
        })

      let out = ''
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]
        const isLast = i === entries.length - 1
        const branch = isLast ? '└── ' : '├── '
        const childPrefix = prefix + (isLast ? '    ' : '│   ')
        out += `${prefix}${branch}${e.name}${e.isDirectory() ? '/' : ''}\n`
        if (e.isDirectory()) {
          out += walk(`${dir}/${e.name}`, depth + 1, childPrefix)
        }
      }
      return out
    }

    const tree = `${root}/\n` + walk(root, 1, '')
    return tree.slice(0, 32000) || '(空目录)'
  }
}

const git_status: Tool = {
  name: 'git_status',
  description: '查看 git 仓库当前状态：已修改、已暂存、未跟踪的文件',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '仓库路径，默认为当前工作目录' },
    },
    required: []
  },
  async execute(params) {
    try {
      const cwd = params.path || '.'
      const { stdout } = await execAsync('git status --short --branch', { cwd, timeout: 10000 })
      return stdout.trim() || '(工作区干净)'
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const git_diff: Tool = {
  name: 'git_diff',
  description: '查看 git diff。可以查看工作区改动、已暂存改动或指定文件的改动',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '仓库路径，默认为当前工作目录' },
      file: { type: 'string', description: '只查看指定文件的 diff，不指定则查看全部' },
      staged: { type: 'string', description: '传 "true" 则查看已暂存的 diff（git diff --cached）' },
    },
    required: []
  },
  async execute(params) {
    try {
      const cwd = params.path || '.'
      const staged = params.staged === 'true' ? '--cached ' : ''
      const file = params.file ? `-- "${params.file}"` : ''
      const cmd = `git diff ${staged}${file}`.trim()
      const { stdout } = await execAsync(cmd, { cwd, timeout: 10000 })
      return stdout.trim().slice(0, 32000) || '(无改动)'
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const git_log: Tool = {
  name: 'git_log',
  description: '查看 git 提交历史',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '仓库路径，默认为当前工作目录' },
      n: { type: 'string', description: '显示最近 N 条，默认 10' },
      file: { type: 'string', description: '只查看指定文件的历史' },
    },
    required: []
  },
  async execute(params) {
    try {
      const cwd = params.path || '.'
      const n = Number(params.n ?? 10)
      const file = params.file ? `-- "${params.file}"` : ''
      const cmd = `git log --oneline --graph --decorate -${n} ${file}`.trim()
      const { stdout } = await execAsync(cmd, { cwd, timeout: 10000 })
      return stdout.trim() || '(无提交历史)'
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

export const TOOLS: Tool[] = [list_directory, read_file, write_file, str_replace, run_shell, fetch_url, glob_files, grep_files, git_status, git_diff, git_log]

const toolMap = new Map<string, Tool>(TOOLS.map(t => [t.name, t]))

// Tools that modify state and require user confirmation
const WRITE_TOOLS = new Set(['write_file', 'str_replace'])

const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const GREEN = '\x1b[32m'
const RED = '\x1b[31m'
const RESET = '\x1b[0m'
const BG_DEL = '\x1b[48;5;52m'   // dark red bg for deleted lines
const BG_ADD = '\x1b[48;5;22m'   // dark green bg for added lines

// Myers diff — returns array of {type, line} objects
type DiffOp = { type: 'eq' | 'del' | 'add'; line: string }

function myersDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  const O = oldLines.length, N = newLines.length
  const max = O + N
  const v: number[] = new Array(2 * max + 1).fill(0)
  const trace: number[][] = []

  for (let d = 0; d <= max; d++) {
    trace.push([...v])
    for (let k = -d; k <= d; k += 2) {
      const ki = k + max
      let x: number
      if (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) {
        x = v[ki + 1]
      } else {
        x = v[ki - 1] + 1
      }
      let y = x - k
      while (x < O && y < N && oldLines[x] === newLines[y]) { x++; y++ }
      v[ki] = x
      if (x >= O && y >= N) {
        // backtrack
        return backtrack(trace, oldLines, newLines, max)
      }
    }
  }
  return backtrack(trace, oldLines, newLines, max)
}

function backtrack(trace: number[][], oldLines: string[], newLines: string[], max: number): DiffOp[] {
  const O = oldLines.length, N = newLines.length
  const ops: DiffOp[] = []
  let x = O, y = N

  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const v = trace[d]
    const k = x - y
    const ki = k + max
    const prevK = (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) ? k + 1 : k - 1
    const prevX = v[prevK + max]
    const prevY = prevX - prevK

    while (x > prevX + 1 && y > prevY + 1) {
      ops.unshift({ type: 'eq', line: oldLines[x - 1] })
      x--; y--
    }
    if (d > 0) {
      if (x === prevX) {
        ops.unshift({ type: 'add', line: newLines[y - 1] })
        y--
      } else {
        ops.unshift({ type: 'del', line: oldLines[x - 1] })
        x--
      }
    }
    while (x > prevX && y > prevY) {
      ops.unshift({ type: 'eq', line: oldLines[x - 1] })
      x--; y--
    }
  }
  return ops
}

// Render a diff with line numbers, bg colors, and stats
function renderDiff(oldLines: string[], newLines: string[], maxLines = 40): { output: string; added: number; removed: number; truncated: number } {
  const ops = myersDiff(oldLines, newLines)
  const width = process.stdout.columns ?? 100
  const numWidth = String(Math.max(oldLines.length, newLines.length)).length

  let added = 0, removed = 0
  let oldN = 0, newN = 0
  const rendered: string[] = []
  let truncated = 0

  for (const op of ops) {
    if (rendered.length >= maxLines) { truncated++; continue }
    const oldNum = op.type !== 'add' ? String(++oldN).padStart(numWidth) : ' '.repeat(numWidth)
    const newNum = op.type !== 'del' ? String(++newN).padStart(numWidth) : ' '.repeat(numWidth)
    const lineNum = `${DIM}${oldNum}${RESET} ${DIM}${newNum}${RESET}`

    if (op.type === 'del') {
      removed++
      const text = op.line.slice(0, width - numWidth * 2 - 6)
      rendered.push(`${BG_DEL}${RED}- ${lineNum} ${text}${' '.repeat(Math.max(0, width - numWidth * 2 - 4 - text.length))}${RESET}`)
    } else if (op.type === 'add') {
      added++
      const text = op.line.slice(0, width - numWidth * 2 - 6)
      rendered.push(`${BG_ADD}${GREEN}+ ${lineNum} ${text}${' '.repeat(Math.max(0, width - numWidth * 2 - 4 - text.length))}${RESET}`)
    } else {
      if (op.type === 'eq') { oldN++; newN++ }
      rendered.push(`${DIM}  ${lineNum} ${op.line.slice(0, width - numWidth * 2 - 4)}${RESET}`)
    }
  }

  return { output: rendered.join('\n'), added, removed, truncated }
}

function ruler(): string {
  const w = process.stdout.columns ?? 100
  return `${DIM}${'─'.repeat(w)}${RESET}`
}

// Format a tool call for display — write_file and str_replace show full diff
function formatToolPreview(name: string, params: Record<string, unknown>): string {
  if (name === 'run_shell') {
    return `${BOLD}${YELLOW}⬡ 执行命令${RESET}  ${params.command}`
  }

  if (name === 'write_file') {
    const filePath = String(params.path ?? '')
    const newContent = String(params.content ?? '')
    let oldContent = ''
    try { oldContent = fs.readFileSync(filePath, 'utf8') } catch { /* new file */ }

    const isNew = !oldContent
    const tag = isNew ? `${GREEN}[新建文件]${RESET}` : `${YELLOW}[覆盖文件]${RESET}`
    const header = `${BOLD}${CYAN}⬡ 写入文件${RESET}  ${tag}  ${CYAN}${filePath}${RESET}`

    const oldLines = oldContent ? oldContent.split('\n') : []
    const newLines = newContent.split('\n')
    const { output, added, removed, truncated } = renderDiff(oldLines, newLines)
    const stats = `${GREEN}+${added} 行${RESET}  ${RED}-${removed} 行${RESET}`
    const trunc = truncated > 0 ? `  ${DIM}(另有 ${truncated} 行未显示)${RESET}` : ''

    return `${ruler()}\n${header}  ${stats}${trunc}\n${ruler()}\n${output}\n${ruler()}`
  }

  if (name === 'str_replace') {
    const filePath = String(params.path ?? '')
    const oldStr = String(params.old_str ?? '')
    const newStr = String(params.new_str ?? '')
    const header = `${BOLD}${CYAN}⬡ 替换内容${RESET}  ${CYAN}${filePath}${RESET}`

    const oldLines = oldStr.split('\n')
    const newLines = newStr.split('\n')
    const { output, added, removed, truncated } = renderDiff(oldLines, newLines)
    const stats = `${GREEN}+${added} 行${RESET}  ${RED}-${removed} 行${RESET}`
    const trunc = truncated > 0 ? `  ${DIM}(另有 ${truncated} 行未显示)${RESET}` : ''

    return `${ruler()}\n${header}  ${stats}${trunc}\n${ruler()}\n${output}\n${ruler()}`
  }

  // 只读工具：单行摘要
  const toolNames: Record<string, string> = {
    read_file: '读取文件', list_directory: '列出目录', glob_files: '搜索文件',
    grep_files: '搜索内容', fetch_url: '获取网页', git_status: 'Git 状态',
    git_diff: 'Git 差异', git_log: 'Git 历史',
  }
  const displayName = toolNames[name] ?? name
  const arg = Object.values(params)[0]
  return `${DIM}⬡ ${displayName}  ${arg}${RESET}`
}

function askConfirm(prompt: string): Promise<boolean> {
  return new Promise(resolve => {
    const onKey = (_: unknown, key: { name: string; sequence: string; ctrl: boolean }) => {
      if (!key) return
      if (key.name === 'return' || key.sequence === 'y' || key.sequence === 'Y') {
        process.stdin.removeListener('keypress', onKey)
        if (process.stdin.isTTY) process.stdin.setRawMode(false)
        process.stdout.write('\n')
        resolve(true)
      } else if (key.name === 'escape' || key.sequence === 'n' || key.sequence === 'N' || (key.ctrl && key.name === 'c')) {
        process.stdin.removeListener('keypress', onKey)
        if (process.stdin.isTTY) process.stdin.setRawMode(false)
        process.stdout.write('\n')
        resolve(false)
      }
    }

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdout.write(prompt)
      process.stdin.on('keypress', onKey)
    } else {
      resolve(true)
    }
  })
}

export async function confirmAndExecute(toolCall: ToolCall, rl: readline.Interface): Promise<string> {
  const parsed = JSON.parse(toolCall.function.arguments) as Record<string, unknown>

  if (parsed.error === '工具参数解析失败') {
    return `工具参数解析失败: ${parsed.raw ?? ''}`
  }

  const tool = toolMap.get(toolCall.function.name)
  if (!tool) {
    return `未知工具: ${toolCall.function.name}`
  }

  const preview = formatToolPreview(toolCall.function.name, parsed)
  process.stdout.write(`\n${preview}\n`)

  if (WRITE_TOOLS.has(toolCall.function.name) && !yoloMode) {
    const name = toolCall.function.name
    const filePath = String(parsed.path ?? '')

    // acceptAllMode: skip popup, write directly
    if (acceptAllMode) {
      process.stdout.write(`${DIM}[全接受] 直接写入${RESET}\n`)
      return tool.execute(parsed as Record<string, string>)
    }

    let oldContent = ''
    let newContent = ''
    let toolLabel = ''

    if (name === 'write_file') {
      newContent = String(parsed.content ?? '')
      try { oldContent = fs.readFileSync(filePath, 'utf8') } catch { /* new file */ }
      toolLabel = '写入文件'
    } else {
      // str_replace — show full file diff so partial hunk accept works correctly
      const oldStr = String(parsed.old_str ?? '')
      const newStr = String(parsed.new_str ?? '')
      try { oldContent = fs.readFileSync(filePath, 'utf8') } catch { oldContent = '' }
      const occurrences = oldContent.split(oldStr).length - 1
      if (occurrences !== 1) {
        return tool.execute(parsed as Record<string, string>)
      }
      newContent = oldContent.replace(oldStr, newStr)
      toolLabel = '替换内容'
    }

    process.stdout.write(`${DIM}正在打开预览窗口…${RESET}\n`)
    const result = await showDiffInBrowser({ tool: toolLabel, filePath, oldContent, newContent })

    if (result === false) {
      process.stdout.write(`${RED}已拒绝${RESET}\n`)
      return '用户拒绝了此修改'
    }

    if (result.acceptAll) {
      setAcceptAll(true)
      process.stdout.write(`${GREEN}已接受，本轮后续文件将自动写入${RESET}\n`)
    } else {
      process.stdout.write(`${GREEN}已接受${RESET}\n`)
    }

    snapshotFile(filePath)
    try {
      await fs.promises.writeFile(filePath, result.content, 'utf8')
      return `成功写入 ${filePath}`
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }

  return tool.execute(parsed as Record<string, string>)
}
