import * as fs from 'node:fs'
import * as childProcess from 'node:child_process'
import * as util from 'node:util'
import * as readline from 'node:readline'
import type { Tool, ToolCall } from './types.js'

const execAsync = util.promisify(childProcess.exec)

const SHELL_TIMEOUT_MS = Number(process.env.SHELL_TIMEOUT_MS ?? 30000)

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
      await fs.promises.writeFile(params.path, params.content, 'utf8')
      return `成功写入 ${params.path}`
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

const run_shell: Tool = {
  name: 'run_shell',
  description: '执行 shell 命令',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的 shell 命令' }
    },
    required: ['command']
  },
  async execute(params) {
    try {
      const { stdout, stderr } = await execAsync(params.command, { timeout: SHELL_TIMEOUT_MS })
      const output = [stdout, stderr].filter(Boolean).join('\n')
      return output.slice(0, 8000) || '(无输出)'
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'killed' in err && (err as NodeJS.ErrnoException & { killed: boolean }).killed) {
        return `命令超时 (${SHELL_TIMEOUT_MS / 1000}s)`
      }
      return String(err instanceof Error ? err.message : err)
    }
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
        return text.slice(0, 8000)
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

      return plain.slice(0, 8000)
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        return `请求超时 (${FETCH_TIMEOUT_MS / 1000}s)`
      }
      return String(err instanceof Error ? err.message : err)
    }
  }
}

export const TOOLS: Tool[] = [read_file, write_file, run_shell, fetch_url]

const toolMap = new Map<string, Tool>(TOOLS.map(t => [t.name, t]))

export async function confirmAndExecute(toolCall: ToolCall, rl: readline.Interface): Promise<string> {
  const parsed = JSON.parse(toolCall.function.arguments) as Record<string, unknown>

  if (parsed.error === '工具参数解析失败') {
    return `工具参数解析失败: ${parsed.raw ?? ''}`
  }

  const preview = JSON.stringify(parsed, null, 2)
  process.stdout.write(`\n[工具调用] ${toolCall.function.name}(${preview})\n`)

  const tool = toolMap.get(toolCall.function.name)
  if (!tool) {
    return `未知工具: ${toolCall.function.name}`
  }

  return tool.execute(parsed as Record<string, string>)
}
