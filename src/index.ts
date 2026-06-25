import 'dotenv/config'
import * as readline from 'node:readline'
import { History } from './history.js'
import { runAgent, SYSTEM_PROMPT } from './agent.js'
import { saveSession, loadSession, clearSession, SESSION_FILE } from './session.js'
import { loadDsMd } from './dsmd.js'

const apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  process.stderr.write('错误：缺少环境变量 DEEPSEEK_API_KEY\n请在 .env 文件或环境中设置该变量。\n')
  process.exit(1)
}

const maxTurns = Number(process.env.HISTORY_MAX_TURNS ?? 20)

const dsMd = loadDsMd()
const systemContent = dsMd
  ? `${SYSTEM_PROMPT}\n\n---\n以下是当前项目的规则（来自 ${dsMd.filePath}）：\n${dsMd.content}`
  : SYSTEM_PROMPT

const history = new History({ role: 'system', content: systemContent }, maxTurns)

// Restore previous session
const saved = loadSession()
if (saved) {
  history.restore(saved.turns, saved.summary)
  process.stdout.write(`[已恢复上次会话，共 ${saved.turns.length} 轮对话]\n`)
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
})

function exit(code = 0): void {
  saveSession(history.getTurns(), history.getSummaryText())
  process.stdout.write('再见！\n')
  rl.close()
  process.exit(code)
}

process.on('SIGINT', () => {
  process.stdout.write('\n')
  exit(0)
})

function prompt(): void {
  rl.question('\n> ', async (input) => {
    const trimmed = input.trim()
    if (!trimmed) {
      prompt()
      return
    }

    if (trimmed === '/exit' || trimmed === '/quit') {
      exit(0)
      return
    }

    if (trimmed === '/clear') {
      clearSession()
      history.restore([], null)
      process.stdout.write('[会话已清除]\n')
      prompt()
      return
    }

    if (trimmed === '/history') {
      process.stdout.write(`[当前 ${history.getTurns().length} 轮，约 ${history.estimatedTokens()} tokens，会话保存于 ${SESSION_FILE}]\n`)
      prompt()
      return
    }

    try {
      await runAgent(trimmed, history, rl)
      saveSession(history.getTurns(), history.getSummaryText())
    } catch (err) {
      process.stderr.write(`\n[错误] ${err instanceof Error ? err.message : String(err)}\n`)
    }
    process.stdout.write('\n')
    prompt()
  })
}

if (dsMd) {
  process.stdout.write(`[已加载项目规则: ${dsMd.filePath}]\n`)
}
process.stdout.write('DeepSeek CLI 已启动。/exit 退出，/clear 清除历史，/history 查看状态。\n')
prompt()
