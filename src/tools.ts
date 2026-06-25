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
      return stdout.trim().slice(0, 8000) || '(无匹配文件)'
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
      return stdout.trim().slice(0, 8000) || '(无匹配结果)'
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
      const updated = content.replace(params.old_str, params.new_str)
      await fs.promises.writeFile(params.path, updated, 'utf8')
      return `成功替换 ${params.path}`
    } catch (err) {
      return String(err instanceof Error ? err.message : err)
    }
  }
}

export const TOOLS: Tool[] = [read_file, write_file, str_replace, run_shell, fetch_url, glob_files, grep_files]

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
