import * as dotenv from 'dotenv'
import * as url from 'node:url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))
dotenv.config({ path: `${__dirname}/../.env` })
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { History } from './history.js'
import { runAgent, buildSystemPrompt } from './agent.js'
import { undoLastTurn, isYolo, setYolo } from './tools.js'
import { saveSession, loadSession, clearSession, SESSION_FILE } from './session.js'
import { compact } from './compactor.js'
import { loadDsMd } from './dsmd.js'
import { generateDsMd } from './init.js'
import { readInput } from './input.js'
import type { Command } from './input.js'
import { expandAtRefs } from './atfile.js'
import { printBanner } from './banner.js'
import { getModel, setModel, getModelInfo, pickModel, fetchModels } from './models.js'
import { listSkills, loadSkill, initBuiltinSkills, skillsDir } from './skills.js'
import { initMcp, getMcpTools, loadMcpConfig, saveMcpConfig, getMcpConfigPath, closeMcp } from './mcp.js'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { version } = require('../package.json') as { version: string }

const apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  process.stderr.write('错误：缺少环境变量 DEEPSEEK_API_KEY\n请在 .env 文件或环境中设置该变量。\n')
  process.exit(1)
}

const maxTurns = Number(process.env.HISTORY_MAX_TURNS ?? 20)

// rl is only used for tool confirmation prompts inside agent
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
})

const COMMANDS: Command[] = [
  { name: '/exit',    description: '退出程序' },
  { name: '/quit',   description: '退出程序' },
  { name: '/clear',  description: '清除对话历史' },
  { name: '/compact',description: '手动压缩上下文' },
  { name: '/add',    description: '添加文件到上下文 /add <路径>' },
  { name: '/cost',   description: '查看本次会话费用' },
  { name: '/doctor', description: '检查运行环境' },
  { name: '/history',description: '查看会话状态' },
  { name: '/init',   description: '重新生成项目规则 ds.md' },
  { name: '/memory', description: '查看/编辑记忆文件' },
  { name: '/model',  description: '切换模型' },
  { name: '/status', description: '查看当前状态' },
  { name: '/undo',   description: '撤销上一轮 AI 的文件修改' },
  { name: '/yolo',   description: '切换自动批准模式（跳过写操作确认）' },
  { name: '/skill',  description: '列出或使用 skill：/skill [名称]' },
  { name: '/mcp',    description: '管理 MCP 服务：/mcp [list|add|remove]' },
]

const MEMORY_FILE = path.join(process.env.HOME ?? process.env.USERPROFILE ?? '~', '.deepseek-cli', 'memory.md')

// DeepSeek pricing per million tokens (USD)
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'deepseek-chat':     { input: 0.27, output: 1.10 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'deepseek-v4-flash': { input: 0.27, output: 1.10 },
  'deepseek-v4-pro':   { input: 0.55, output: 2.19 },
}

async function autoInitDsMd(): Promise<void> {
  const dsmdPath = path.join(process.cwd(), 'ds.md')
  if (fs.existsSync(dsmdPath)) return
  process.stdout.write('[未找到 ds.md，正在分析项目结构并自动生成...]\n')
  try {
    const content = await generateDsMd(process.cwd())
    fs.writeFileSync(dsmdPath, content, 'utf8')
    process.stdout.write(`[ds.md 已生成并保存到 ${dsmdPath}]\n`)
  } catch (err) {
    process.stderr.write(`[ds.md 生成失败] ${err instanceof Error ? err.message : String(err)}\n`)
  }
}

async function main() {
  initBuiltinSkills()

  // Init MCP servers in background (non-blocking)
  initMcp().then(({ tools, errors }) => {
    if (tools.length > 0) {
      process.stdout.write(`\x1b[2m[MCP: 已加载 ${tools.length} 个工具 from ${new Set(tools.map(t => t.serverName)).size} 个服务]\x1b[0m\n`)
    }
    for (const e of errors) process.stderr.write(`\x1b[31m[MCP 错误] ${e}\x1b[0m\n`)
  }).catch(() => {/* ignore */})

  const continueSession = process.argv.includes('-c')
  if (process.argv.includes('-y') || process.argv.includes('--yes')) setYolo(true)
  const printIndex = process.argv.findIndex(a => a === '-p' || a === '--print')
  const printPrompt = printIndex !== -1 ? process.argv.slice(printIndex + 1).join(' ').trim() : null

  // Non-interactive print mode: ds -p "question" or ds --print "question"
  if (printPrompt) {
    const dsMd = loadDsMd()
    const systemContent = dsMd
      ? `${buildSystemPrompt()}\n\n---\n以下是当前项目的规则（来自 ${dsMd.filePath}）：\n${dsMd.content}`
      : buildSystemPrompt()
    const history = new History({ role: 'system', content: systemContent }, maxTurns)
    await runAgent(printPrompt, history, rl)
    rl.close()
    process.exit(0)
    return
  }

  await autoInitDsMd()

  const dsMd = loadDsMd()
  let systemContent = dsMd
    ? `${buildSystemPrompt()}\n\n---\n以下是当前项目的规则（来自 ${dsMd.filePath}）：\n${dsMd.content}`
    : buildSystemPrompt()
  // Inject memory file if it exists
  if (fs.existsSync(MEMORY_FILE)) {
    const memory = fs.readFileSync(MEMORY_FILE, 'utf8').trim()
    if (memory) systemContent += `\n\n---\n以下是用户的持久化记忆（来自 ${MEMORY_FILE}）：\n${memory}`
  }

  const history = new History({ role: 'system', content: systemContent }, maxTurns)

  if (continueSession) {
    const saved = loadSession()
    if (saved) {
      history.restore(saved.turns, saved.summary)
      process.stdout.write(`\x1b[2m[已恢复上次会话，共 ${saved.turns.length} 轮对话]\x1b[0m\n`)
    } else {
      process.stdout.write(`\x1b[2m[没有历史会话，开启新对话]\x1b[0m\n`)
    }
  }

  function exit(code = 0): void {
    saveSession(history.getTurns(), history.getSummaryText())
    closeMcp()
    process.stdout.write('再见！\n')
    rl.close()
    process.exit(code)
  }

  process.on('SIGINT', () => {
    process.stdout.write('\n')
    exit(0)
  })

  let lastTokens = 0
  let sessionPromptTokens = 0
  let sessionCompletionTokens = 0

  // Model context window sizes (approximate)
  const CTX_WINDOW: Record<string, number> = {
    'deepseek-chat':     64_000,
    'deepseek-reasoner': 64_000,
    'deepseek-v4-flash': 64_000,
    'deepseek-v4-pro':   64_000,
  }

  function tokenProgressBar(used: number, total: number): string {
    const pct = Math.min(used / total, 1)
    const bar = 10
    const filled = Math.round(pct * bar)
    const color = pct > 0.8 ? '\x1b[31m' : pct > 0.5 ? '\x1b[33m' : '\x1b[32m'
    const block = '█'.repeat(filled) + '░'.repeat(bar - filled)
    return `${color}${block}\x1b[0m \x1b[2m${Math.round(pct * 100)}%\x1b[0m`
  }

  async function prompt(): Promise<void> {
    process.stdout.write('\n')
    const model = getModel()
    const modelInfo = (await fetchModels()).find(m => m.id === model) ?? getModelInfo(model)
    const ctxWindow = CTX_WINDOW[model] ?? 64_000
    const usedTokens = history.estimatedTokens()
    const bar = tokenProgressBar(usedTokens, ctxWindow)
    const yoloTag = isYolo() ? ' \x1b[33m⚡yolo\x1b[0m' : ''
    const statusLine = `${modelInfo.name}${yoloTag}  ${bar}  ${process.cwd()}`
    const input = await readInput(COMMANDS, process.cwd(), statusLine)
    const trimmed = input.trim()

    if (!trimmed) {
      return prompt()
    }

    if (trimmed === '/exit' || trimmed === '/quit') {
      exit(0)
      return
    }

    if (trimmed === '/clear') {
      clearSession()
      history.restore([], null)
      process.stdout.write('[会话已清除]\n')
      return prompt()
    }

    if (trimmed === '/compact') {
      const before = history.estimatedTokens()
      await compact(history)
      const after = history.estimatedTokens()
      process.stdout.write(`[已压缩：~${(before / 1000).toFixed(1)}k → ~${(after / 1000).toFixed(1)}k tokens]\n`)
      return prompt()
    }

    if (trimmed.startsWith('/add')) {
      const target = trimmed.slice(4).trim()
      if (!target) {
        process.stdout.write('[用法: /add <文件路径或URL>]\n')
        return prompt()
      }

      if (target.startsWith('http://') || target.startsWith('https://')) {
        process.stdout.write(`\x1b[2m[正在获取 ${target}…]\x1b[0m\n`)
        try {
          const res = await fetch(target, {
            headers: { 'User-Agent': 'Mozilla/5.0 DeepSeek-CLI/1.0' },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const raw = await res.text()
          const contentType = res.headers.get('content-type') ?? ''
          let content: string
          if (contentType.includes('application/json')) {
            content = raw.slice(0, 32000)
          } else {
            content = raw
              .replace(/<script[\s\S]*?<\/script>/gi, '')
              .replace(/<style[\s\S]*?<\/style>/gi, '')
              .replace(/<[^>]+>/g, ' ')
              .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"').replace(/\s{2,}/g, ' ')
              .trim()
              .slice(0, 32000)
          }
          history.addContext(`URL ${target}:\n${content}`)
          process.stdout.write(`[已添加 ${target} 到上下文，${content.length} 字符]\n`)
        } catch (err) {
          process.stderr.write(`[获取失败: ${err instanceof Error ? err.message : String(err)}]\n`)
        }
        return prompt()
      }

      const absPath = path.isAbsolute(target) ? target : path.join(process.cwd(), target)
      try {
        const content = fs.readFileSync(absPath, 'utf8')
        const rel = path.relative(process.cwd(), absPath)
        history.addContext(`文件 ${rel}:\n\`\`\`\n${content}\n\`\`\``)
        process.stdout.write(`[已添加 ${rel} 到上下文，${content.split('\n').length} 行]\n`)
      } catch {
        process.stderr.write(`[无法读取文件: ${target}]\n`)
      }
      return prompt()
    }

    if (trimmed === '/cost') {
      const model = getModel()
      const pricing = MODEL_PRICING[model] ?? { input: 0.27, output: 1.10 }
      const inputCost = (sessionPromptTokens / 1_000_000) * pricing.input
      const outputCost = (sessionCompletionTokens / 1_000_000) * pricing.output
      const totalCost = inputCost + outputCost
      const DIM = '\x1b[2m'; const BOLD = '\x1b[1m'; const CYAN = '\x1b[36m'; const RESET = '\x1b[0m'
      process.stdout.write(`\n`)
      process.stdout.write(`  ${BOLD}本次会话费用${RESET}\n`)
      process.stdout.write(`  输入  ${CYAN}${(sessionPromptTokens / 1000).toFixed(1)}k tokens${RESET}  ${DIM}$${inputCost.toFixed(4)}${RESET}\n`)
      process.stdout.write(`  输出  ${CYAN}${(sessionCompletionTokens / 1000).toFixed(1)}k tokens${RESET}  ${DIM}$${outputCost.toFixed(4)}${RESET}\n`)
      process.stdout.write(`  合计  ${CYAN}$${totalCost.toFixed(4)}${RESET}  ${DIM}(${model}, $${pricing.input}/$${pricing.output} per 1M)${RESET}\n`)
      process.stdout.write(`\n`)
      return prompt()
    }

    if (trimmed === '/doctor') {
      const DIM = '\x1b[2m'; const BOLD = '\x1b[1m'; const GREEN = '\x1b[32m'
      const RED = '\x1b[31m'; const RESET = '\x1b[0m'
      const ok = (s: string) => `${GREEN}✓${RESET} ${s}`
      const fail = (s: string) => `${RED}✗${RESET} ${s}`
      process.stdout.write(`\n`)
      // API key
      const apiKey = process.env.DEEPSEEK_API_KEY
      process.stdout.write(`  ${apiKey ? ok('DEEPSEEK_API_KEY 已设置') : fail('DEEPSEEK_API_KEY 未设置')}\n`)
      // Model
      process.stdout.write(`  ${ok(`当前模型: ${getModel()}`)}\n`)
      // Node version
      const nodeVer = process.version
      const nodeMajor = parseInt(nodeVer.slice(1))
      process.stdout.write(`  ${nodeMajor >= 18 ? ok(`Node.js ${nodeVer}`) : fail(`Node.js ${nodeVer} (需要 18+)`)}\n`)
      // API connectivity
      process.stdout.write(`  ${DIM}正在检查 API 连通性...${RESET}`)
      try {
        const res = await fetch('https://api.deepseek.com/models', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        })
        process.stdout.write(`\r\x1b[2K  ${res.ok ? ok('DeepSeek API 可访问') : fail(`API 响应 ${res.status}`)}\n`)
      } catch {
        process.stdout.write(`\r\x1b[2K  ${fail('DeepSeek API 无法访问')}\n`)
      }
      // ds.md
      const dsmd = loadDsMd()
      process.stdout.write(`  ${dsmd ? ok(`ds.md 已加载: ${dsmd.filePath}`) : `${DIM}○ 未找到 ds.md${RESET}`}\n`)
      // Session file
      process.stdout.write(`  ${ok(`会话文件: ${SESSION_FILE}`)}\n`)
      process.stdout.write(`\n`)
      return prompt()
    }

    if (trimmed === '/memory') {
      const DIM = '\x1b[2m'; const BOLD = '\x1b[1m'; const CYAN = '\x1b[36m'; const RESET = '\x1b[0m'
      const memDir = path.dirname(MEMORY_FILE)
      if (!fs.existsSync(memDir)) fs.mkdirSync(memDir, { recursive: true })
      if (!fs.existsSync(MEMORY_FILE)) {
        fs.writeFileSync(MEMORY_FILE, '# DeepSeek CLI 记忆\n\n在这里记录重要信息，AI 每次会话都会读取此文件。\n', 'utf8')
      }
      const content = fs.readFileSync(MEMORY_FILE, 'utf8')
      process.stdout.write(`\n${BOLD}记忆文件${RESET}  ${DIM}${MEMORY_FILE}${RESET}\n`)
      process.stdout.write(`${DIM}${'─'.repeat(process.stdout.columns ?? 80)}${RESET}\n`)
      process.stdout.write(content)
      process.stdout.write(`${DIM}${'─'.repeat(process.stdout.columns ?? 80)}${RESET}\n`)
      process.stdout.write(`${DIM}用编辑器修改: ${CYAN}code ${MEMORY_FILE}${RESET}\n\n`)
      return prompt()
    }

    if (trimmed === '/history') {
      process.stdout.write(`[当前 ${history.getTurns().length} 轮，约 ${history.estimatedTokens()} tokens，会话保存于 ${SESSION_FILE}]\n`)
      return prompt()
    }

    if (trimmed === '/undo') {
      const restored = undoLastTurn()
      if (!restored || restored.length === 0) {
        process.stdout.write('[没有可撤销的操作]\n')
      } else {
        for (const snap of restored) {
          const action = snap.before === null ? '已删除（恢复前为新建）' : '已还原'
          process.stdout.write(`\x1b[33m↩ ${action}  ${snap.path}\x1b[0m\n`)
        }
      }
      return prompt()
    }

    if (trimmed === '/yolo') {
      setYolo(!isYolo())
      const state = isYolo() ? '\x1b[33m⚡ 已开启 yolo 模式 — 所有写操作自动批准\x1b[0m' : '[已关闭 yolo 模式，恢复手动确认]'
      process.stdout.write(`${state}\n`)
      return prompt()
    }

    if (trimmed.startsWith('/skill')) {
      const skillName = trimmed.slice(6).trim()
      const DIM = '\x1b[2m', BOLD = '\x1b[1m', CYAN = '\x1b[36m', RESET = '\x1b[0m', GREEN = '\x1b[32m'
      const hr = `${DIM}${'─'.repeat(process.stdout.columns ?? 80)}${RESET}`

      if (!skillName) {
        // List all skills
        const skills = listSkills()
        process.stdout.write(`\n${BOLD}Skills${RESET}  ${DIM}${skillsDir()}${RESET}\n${hr}\n`)
        if (skills.length === 0) {
          process.stdout.write(`${DIM}(暂无 skill，在 ${skillsDir()} 目录下新建 .md 文件即可)${RESET}\n`)
        } else {
          for (const s of skills) {
            process.stdout.write(`  ${CYAN}${s.name.padEnd(16)}${RESET}  ${DIM}${s.description}${RESET}\n`)
          }
        }
        process.stdout.write(`${hr}\n${DIM}用法: /skill <名称>  — 将 skill 注入当前对话${RESET}\n\n`)
        return prompt()
      }

      // Load and inject skill
      const skill = loadSkill(skillName)
      if (!skill) {
        process.stdout.write(`\x1b[31m[找不到 skill: ${skillName}]\x1b[0m\n`)
        return prompt()
      }
      history.addContext(`[Skill: ${skill.name}]\n${skill.content}`)
      process.stdout.write(`${GREEN}✓ 已注入 skill: ${skill.name}${RESET}  ${DIM}${skill.description}${RESET}\n`)
      return prompt()
    }

    if (trimmed.startsWith('/mcp')) {
      const DIM = '\x1b[2m', BOLD = '\x1b[1m', CYAN = '\x1b[36m', RESET = '\x1b[0m'
      const GREEN = '\x1b[32m', RED = '\x1b[31m', YELLOW = '\x1b[33m'
      const hr = `${DIM}${'─'.repeat(process.stdout.columns ?? 80)}${RESET}`
      const sub = trimmed.slice(4).trim()

      if (!sub || sub === 'list') {
        const tools = getMcpTools()
        const cfg = loadMcpConfig()
        const servers = cfg?.mcpServers ?? {}
        process.stdout.write(`\n${BOLD}MCP 服务${RESET}  ${DIM}${getMcpConfigPath()}${RESET}\n${hr}\n`)
        if (Object.keys(servers).length === 0) {
          process.stdout.write(`${DIM}(未配置任何 MCP 服务)${RESET}\n`)
          process.stdout.write(`${DIM}用法: /mcp add <名称> <命令> [参数...]${RESET}\n`)
          process.stdout.write(`${DIM}示例: /mcp add filesystem npx -y @modelcontextprotocol/server-filesystem /tmp${RESET}\n`)
        } else {
          for (const [name, scfg] of Object.entries(servers)) {
            const serverTools = tools.filter(t => t.serverName === name)
            const status = serverTools.length > 0 ? `${GREEN}● 已连接${RESET} ${DIM}${serverTools.length} 个工具${RESET}` : `${RED}○ 未连接${RESET}`
            process.stdout.write(`  ${CYAN}${name.padEnd(16)}${RESET}  ${status}\n`)
            process.stdout.write(`  ${DIM}${scfg.command} ${(scfg.args ?? []).join(' ')}${RESET}\n`)
            for (const t of serverTools) {
              process.stdout.write(`    ${DIM}• ${t.originalName}  ${t.description.slice(0, 60)}${RESET}\n`)
            }
          }
        }
        process.stdout.write(`${hr}\n\n`)
        return prompt()
      }

      if (sub.startsWith('add ')) {
        const parts = sub.slice(4).trim().split(/\s+/)
        if (parts.length < 2) {
          process.stdout.write(`${RED}用法: /mcp add <名称> <命令> [参数...]${RESET}\n`)
          return prompt()
        }
        const [name, command, ...args] = parts
        const cfg = loadMcpConfig() ?? { mcpServers: {} }
        cfg.mcpServers[name] = { command, args: args.length ? args : undefined } as { command: string; args?: string[] }
        saveMcpConfig(cfg)
        process.stdout.write(`${GREEN}✓ 已添加 MCP 服务: ${name}${RESET}\n`)
        process.stdout.write(`${DIM}重启后生效。如需立即连接，请重启 ds。${RESET}\n`)
        return prompt()
      }

      if (sub.startsWith('remove ')) {
        const name = sub.slice(7).trim()
        const cfg = loadMcpConfig()
        if (!cfg || !cfg.mcpServers[name]) {
          process.stdout.write(`${RED}找不到 MCP 服务: ${name}${RESET}\n`)
          return prompt()
        }
        delete cfg.mcpServers[name]
        saveMcpConfig(cfg)
        process.stdout.write(`${YELLOW}已删除 MCP 服务: ${name}（重启后生效）${RESET}\n`)
        return prompt()
      }

      process.stdout.write(`${DIM}用法:\n  /mcp list          — 查看所有服务和工具\n  /mcp add <名称> <命令> [参数...]  — 添加服务\n  /mcp remove <名称> — 删除服务${RESET}\n`)
      return prompt()
    }

    if (trimmed === '/model') {
      const selected = await pickModel(getModel())
      if (selected && selected !== getModel()) {
        setModel(selected)
        // Persist to .env
        const envPath = `${__dirname}/../.env`
        try {
          let envContent = fs.readFileSync(envPath, 'utf8')
          if (/^DEEPSEEK_MODEL=.*$/m.test(envContent)) {
            envContent = envContent.replace(/^DEEPSEEK_MODEL=.*$/m, `DEEPSEEK_MODEL=${selected}`)
          } else {
            envContent += `\nDEEPSEEK_MODEL=${selected}`
          }
          fs.writeFileSync(envPath, envContent, 'utf8')
        } catch { /* ignore if .env not writable */ }
        const allModels = await fetchModels()
        const info = allModels.find(m => m.id === selected) ?? getModelInfo(selected)
        process.stdout.write(`\x1b[32m[已切换到 ${info.name}]\x1b[0m\n`)
      }
      return prompt()
    }

    if (trimmed === '/status') {
      const model = getModel()
      const allModels = await fetchModels()
      const info = allModels.find(m => m.id === model) ?? getModelInfo(model)
      const turns = history.getTurns().length
      const tokens = history.estimatedTokens()
      const ctx = Math.round(tokens / 640) // 64000 * 100%
      const dsmd = loadDsMd()
      const DIM = '\x1b[2m'
      const BOLD = '\x1b[1m'
      const CYAN = '\x1b[36m'
      const GREEN = '\x1b[32m'
      const RESET = '\x1b[0m'
      process.stdout.write(`\n`)
      process.stdout.write(`  ${BOLD}模型${RESET}      ${CYAN}${info.name}${RESET} ${DIM}(${model})${RESET}\n`)
      process.stdout.write(`  ${BOLD}对话轮数${RESET}  ${turns} 轮\n`)
      process.stdout.write(`  ${BOLD}上下文${RESET}    ~${(tokens / 1000).toFixed(1)}k tokens  ${DIM}(${ctx}% / 64k)${RESET}\n`)
      process.stdout.write(`  ${BOLD}工作目录${RESET}  ${DIM}${process.cwd()}${RESET}\n`)
      process.stdout.write(`  ${BOLD}项目规则${RESET}  ${dsmd ? `${GREEN}已加载${RESET} ${DIM}${dsmd.filePath}${RESET}` : `${DIM}未找到 ds.md${RESET}`}\n`)
      process.stdout.write(`  ${BOLD}版本${RESET}      ${DIM}v${version}${RESET}\n`)
      process.stdout.write(`\n`)
      return prompt()
    }

    if (trimmed === '/init') {
      const dsmdPath = path.join(process.cwd(), 'ds.md')
      if (fs.existsSync(dsmdPath)) {
        fs.unlinkSync(dsmdPath)
        process.stdout.write('[已删除旧的 ds.md，重新生成...]\n')
      } else {
        process.stdout.write('[正在分析项目结构，生成 ds.md...]\n')
      }
      try {
        const content = await generateDsMd(process.cwd())
        fs.writeFileSync(dsmdPath, content, 'utf8')
        process.stdout.write(`[已保存到 ${dsmdPath}]\n`)
      } catch (err) {
        process.stderr.write(`\n[/init 错误] ${err instanceof Error ? err.message : String(err)}\n`)
      }
      return prompt()
    }

    try {
      const expanded = expandAtRefs(trimmed, process.cwd())
      const result = await runAgent(expanded, history, rl)
      lastTokens = result.totalTokens
      sessionPromptTokens += result.promptTokens
      sessionCompletionTokens += result.completionTokens
      saveSession(history.getTurns(), history.getSummaryText())
    } catch (err) {
      process.stderr.write(`\n[错误] ${err instanceof Error ? err.message : String(err)}\n`)
    }
    process.stdout.write('\n')
    return prompt()
  }

  const models = await fetchModels()
  const currentModelInfo = models.find(m => m.id === getModel()) ?? getModelInfo(getModel())
  printBanner(version, currentModelInfo.name)
  if (dsMd) {
    process.stdout.write(`\x1b[2m[已加载项目规则: ${dsMd.filePath}]\x1b[0m\n\n`)
  }
  prompt()
}

main().catch(err => {
  process.stderr.write(`[启动错误] ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
