import 'dotenv/config'
import * as readline from 'node:readline'
import { History } from './history.js'
import { runAgent, SYSTEM_PROMPT } from './agent.js'

const apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  process.stderr.write('错误：缺少环境变量 DEEPSEEK_API_KEY\n请在 .env 文件或环境中设置该变量。\n')
  process.exit(1)
}

const maxTurns = Number(process.env.HISTORY_MAX_TURNS ?? 20)
const history = new History({ role: 'system', content: SYSTEM_PROMPT }, maxTurns)

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
})

process.on('SIGINT', () => {
  process.stdout.write('\n再见！\n')
  rl.close()
  process.exit(0)
})

function prompt(): void {
  rl.question('\n> ', async (input) => {
    const trimmed = input.trim()
    if (!trimmed) {
      prompt()
      return
    }
    if (trimmed === '/exit' || trimmed === '/quit') {
      process.stdout.write('再见！\n')
      rl.close()
      return
    }
    try {
      await runAgent(trimmed, history, rl)
    } catch (err) {
      process.stderr.write(`\n[错误] ${err instanceof Error ? err.message : String(err)}\n`)
    }
    process.stdout.write('\n')
    prompt()
  })
}

process.stdout.write('DeepSeek CLI 已启动。输入 /exit 或 /quit 退出。\n')
prompt()
