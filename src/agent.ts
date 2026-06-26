import * as fs from 'node:fs'
import * as childProcess from 'node:child_process'
import * as readline from 'node:readline'
import { parseStream } from './stream.js'
import { TOOLS, confirmAndExecute, beginTurn, commitTurn } from './tools.js'
import { compact } from './compactor.js'
import { loadVerifyCommands } from './dsmd.js'
import { Spinner } from './spinner.js'
import { listSkills, loadSkill } from './skills.js'
import { getMcpTools, callMcpTool } from './mcp.js'
import type { History } from './history.js'
import type { Message, ToolCall, Usage } from './types.js'

const TOOL_RESULT_PREVIEW_LINES = 8
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'

function printToolResult(result: string): void {
  const lines = result.split('\n')
  if (lines.length <= TOOL_RESULT_PREVIEW_LINES) {
    process.stdout.write(`${DIM}${result}${RESET}\n`)
  } else {
    const preview = lines.slice(0, TOOL_RESULT_PREVIEW_LINES).join('\n')
    process.stdout.write(`${DIM}${preview}\n… (${lines.length} 行)${RESET}\n`)
  }
}

function printReasoningBlock(reasoning: string): void {
  const lines = reasoning.trim().split('\n').filter(Boolean)
  const preview = lines.slice(0, 2).join(' ').slice(0, 100)
  const ellipsis = lines.length > 2 || reasoning.length > 100 ? '…' : ''
  process.stdout.write(`${DIM}⟨思考 ${lines.length} 行⟩ ${preview}${ellipsis}${RESET}\n`)
}

export const SYSTEM_PROMPT = `你是一个专业的编程助手，运行在用户的终端中，可以直接读写文件、执行命令、搜索代码。

## 工具
- list_directory: 列出目录树结构（先用它了解项目布局）
- read_file: 读取文件内容
- write_file: 写入文件（覆盖整个文件，适合新建或大幅重写）
- str_replace: 精准替换文件中的指定片段（局部修改首选，比 write_file 更安全）
- run_shell: 执行 shell 命令（编译、测试、安装依赖等）
- fetch_url: 获取网页或 API 内容
- glob_files: 按 glob 模式搜索文件（如 **/*.ts）
- grep_files: 在文件中搜索文本，支持正则
- git_status: 查看 git 工作区状态
- git_diff: 查看文件改动 diff
- git_log: 查看提交历史

## 编程工作流（必须遵守）

**修改代码前**：
1. 先用 list_directory 或 glob_files 了解项目结构
2. 用 read_file 读取要修改的文件，理解现有代码再动手
3. 优先用 str_replace 做局部修改，而不是整文件重写

**修改代码后**：
1. 如果项目有构建/类型检查命令（tsc、cargo build、go build 等），立即运行验证
2. 如果项目有测试，运行相关测试确认没有破坏已有功能
3. 如果验证失败，继续修复直到通过，不要把失败状态留给用户

**执行原则**：
- 一次只做一件事，完成后告知结果
- 遇到不确定的地方，先读代码再动手，不要靠猜
- 路径相对于用户当前工作目录
- 每轮最多调用 50 次工具，复杂任务分步规划

## 任务规划（复杂任务必须）

当任务涉及多个步骤时，**先输出任务清单再执行**：

\`\`\`
**计划**
- [ ] 步骤一
- [ ] 步骤二
- [ ] 步骤三
\`\`\`

每完成一步，输出：
\`\`\`
- [x] 步骤一 ✓
\`\`\`

这样用户能清楚看到进度。单步骤任务不需要清单。`

export function buildSystemPrompt(): string {
  const skills = listSkills()
  if (skills.length === 0) return SYSTEM_PROMPT

  const index = skills.map(s => `- **${s.name}**: ${s.description}`).join('\n')
  const skillsSection = `\n\n## Skills（专项能力）

你有以下 skills 可用，每个 skill 包含针对特定任务的详细工作流和准则：

${index}

当用户的任务与某个 skill 高度匹配时，使用 read_file 读取该 skill 的完整内容，路径为：
\`~/.deepseek-cli/skills/<skill名称>.md\`

读取后严格遵循 skill 中的流程执行任务。`

  return SYSTEM_PROMPT + skillsSection
}

const API_URL = 'https://api.deepseek.com/chat/completions'
const MAX_TOOL_CALLS = 50

function getToolsSchema() {
  const builtins = TOOLS.map(t => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
  const mcpTools = getMcpTools().map(t => ({
    type: 'function' as const,
    function: { name: t.name, description: `[MCP:${t.serverName}] ${t.description}`, parameters: t.inputSchema },
  }))
  return [...builtins, ...mcpTools]
}

export async function runAgent(
  userInput: string,
  history: History,
  rl: readline.Interface
): Promise<{ totalTokens: number; promptTokens: number; completionTokens: number }> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'

  if (history.needsCompaction()) {
    await compact(history)
  }

  const historyMessages = history.get()
  const turnStartIndex = historyMessages.length

  const messages: Message[] = [
    ...historyMessages,
    { role: 'user', content: userInput }
  ]

  beginTurn()
  let toolCallCount = 0
  let abortController = new AbortController()
  let interrupted = false
  const spinner = new Spinner()
  let totalUsage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  const workStart = Date.now()
  let churnMs = 0   // total time spent waiting for AI (spinner time)
  let churnStart = 0

  const onSigint = () => {
    interrupted = true
    abortController.abort()
    process.stdout.write('\n[已中断]\n')
  }
  process.once('SIGINT', onSigint)

  try {
    while (!interrupted) {
      abortController = new AbortController()

      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          tools: getToolsSchema(),
          stream: true,
        }),
        signal: abortController.signal,
      })

      if (!response.ok) {
        spinner.stop()
        process.stdout.write(`\n[API 错误] ${response.status} ${response.statusText}\n`)
        break
      }

      churnStart = Date.now()
      spinner.start()
      const { textContent, reasoningContent, toolCalls, usage } = await parseStream(
        response.body!,
        abortController.signal,
        () => {
          // First token received — churn ends here
          churnMs += Date.now() - churnStart
          churnStart = 0
          spinner.stop()
        },
      )
      // No text token ever came (pure tool call) — full stream time is churn
      if (churnStart > 0) {
        churnMs += Date.now() - churnStart
        churnStart = 0
      }
      spinner.stop()
      if (reasoningContent) printReasoningBlock(reasoningContent)
      if (usage) {
        totalUsage.prompt_tokens += usage.prompt_tokens
        totalUsage.completion_tokens += usage.completion_tokens
        totalUsage.total_tokens += usage.total_tokens
      }

      if (interrupted) {
        // Preserve whatever the AI had output before interruption
        if (textContent) messages.push({ role: 'assistant', content: textContent })
        break
      }

      if (toolCalls.length === 0) {
        messages.push({ role: 'assistant', content: textContent })
        break
      }

      messages.push({
        role: 'assistant',
        content: textContent || null,
        tool_calls: toolCalls as ToolCall[],
      })

      let capReached = false
      for (const toolCall of toolCalls as ToolCall[]) {
        if (interrupted) break
        if (toolCallCount >= MAX_TOOL_CALLS) {
          capReached = true
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: '工具调用上限已达到，停止执行',
          })
        } else {
          toolCallCount++
          let result: string
          const isMcp = toolCall.function.name.includes('__') &&
            getMcpTools().some(t => t.name === toolCall.function.name)
          if (isMcp) {
            const args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>
            const sep = toolCall.function.name.indexOf('__')
            const serverName = toolCall.function.name.slice(0, sep)
            const toolName = toolCall.function.name.slice(sep + 2)
            process.stdout.write(`\n${DIM}⬡ MCP:${serverName}  ${toolName}${RESET}\n`)
            try { result = await callMcpTool(toolCall.function.name, args) }
            catch (err) { result = `MCP 错误: ${err instanceof Error ? err.message : String(err)}` }
          } else {
            result = await confirmAndExecute(toolCall, rl)
          }
          // Show truncated output to terminal, send full result to AI
          printToolResult(result)
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          })
        }
      }

      if (capReached) {
        process.stdout.write('\n[已达到工具调用上限，停止]\n')
        break
      }
    }
  } catch (err: unknown) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
    // Re-register the SIGINT handler from index.ts after each turn
    if (interrupted) {
      // Let index.ts SIGINT handler take over on next prompt
      process.once('SIGINT', () => process.exit(0))
    }
  }

  // Only save partial turn if we got something useful
  const turnMessages = messages.slice(turnStartIndex)
  if (turnMessages.length > 1) {
    history.add(turnMessages)
  }

  const snapshots = commitTurn()

  const workMs = Date.now() - workStart
  const fmtTime = (ms: number) => ms >= 60000
    ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`
    : `${(ms / 1000).toFixed(1)}s`

  const DIM2 = '\x1b[90m'
  const RESET2 = '\x1b[0m'
  const CYAN = '\x1b[36m'

  // Multi-file diff summary
  if (snapshots.length > 0) {
    process.stdout.write(`\n`)
    for (const snap of snapshots) {
      const newContent = (() => { try { return fs.readFileSync(snap.path, 'utf8') } catch { return null } })()
      if (newContent === null && snap.before !== null) {
        process.stdout.write(`${DIM2}  deleted  ${snap.path}${RESET2}\n`)
        continue
      }
      const before = snap.before ?? ''
      const after = newContent ?? ''
      const oldLines = before ? before.split('\n') : []
      const newLines = after ? after.split('\n') : []
      const added = newLines.filter(l => !oldLines.includes(l)).length
      const removed = oldLines.filter(l => !newLines.includes(l)).length
      const tag = snap.before === null ? 'created' : 'modified'
      const delta = (added > 0 ? `\x1b[32m+${added}\x1b[0m${DIM2}` : '') +
                    (added > 0 && removed > 0 ? ' ' : '') +
                    (removed > 0 ? `\x1b[31m-${removed}\x1b[0m${DIM2}` : '')
      process.stdout.write(`${DIM2}  ${tag}  ${RESET2}${CYAN}${snap.path}${RESET2}  ${DIM2}${delta}${RESET2}\n`)
    }
  }

  // Auto-verify: run ds.md verify commands if files were changed
  if (snapshots.length > 0 && !interrupted) {
    const verifyCmds = loadVerifyCommands()
    for (const cmd of verifyCmds) {
      process.stdout.write(`\n${DIM2}▶ verify: ${cmd}${RESET2}\n`)
      let verifyOutput = ''
      let verifyFailed = false
      await new Promise<void>(resolve => {
        const proc = childProcess.spawn(cmd, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
        const onData = (chunk: Buffer) => {
          const text = chunk.toString()
          verifyOutput += text
          process.stdout.write(`${DIM2}${text}${RESET2}`)
        }
        proc.stdout?.on('data', onData)
        proc.stderr?.on('data', onData)
        proc.on('close', code => {
          verifyFailed = code !== 0
          resolve()
        })
        proc.on('error', err => { verifyOutput += err.message; verifyFailed = true; resolve() })
      })

      if (verifyFailed) {
        process.stdout.write(`\n${DIM2}验证失败，继续修复…${RESET2}\n`)
        const fixPrompt = `验证命令 \`${cmd}\` 失败，输出如下：\n\`\`\`\n${verifyOutput.slice(0, 4000)}\n\`\`\`\n请修复上述错误。`
        const fixResult = await runAgent(fixPrompt, history, rl)
        totalUsage.prompt_tokens += fixResult.promptTokens
        totalUsage.completion_tokens += fixResult.completionTokens
        totalUsage.total_tokens += fixResult.totalTokens
        break
      } else {
        process.stdout.write(`\n${DIM2}✓ 验证通过${RESET2}\n`)
      }
    }
  }

  process.stdout.write(`\n${DIM2}✻ Worked for ${fmtTime(workMs)}${RESET2}\n`)
  if (churnMs > 3000) {
    process.stdout.write(`${DIM2}✻ Churned for ${fmtTime(churnMs)}${RESET2}\n`)
  }

  return {
    totalTokens: totalUsage.total_tokens,
    promptTokens: totalUsage.prompt_tokens,
    completionTokens: totalUsage.completion_tokens,
  }
}
