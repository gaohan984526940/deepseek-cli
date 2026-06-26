import * as fs from 'node:fs'
import * as path from 'node:path'

const API_URL = 'https://api.deepseek.com/chat/completions'

function collectContext(dir: string): string {
  const parts: string[] = []

  // Directory structure (2 levels deep)
  const entries = listDir(dir, 0, 2)
  parts.push(`## 目录结构\n\`\`\`\n${entries.join('\n')}\n\`\`\``)

  // package.json
  const pkgPath = path.join(dir, 'package.json')
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      const summary = {
        name: pkg.name,
        description: pkg.description,
        scripts: pkg.scripts,
        dependencies: pkg.dependencies,
        devDependencies: pkg.devDependencies,
      }
      parts.push(`## package.json\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\``)
    } catch { /* ignore */ }
  }

  // README (first 100 lines)
  for (const name of ['README.md', 'readme.md', 'README.txt']) {
    const readmePath = path.join(dir, name)
    if (fs.existsSync(readmePath)) {
      const lines = fs.readFileSync(readmePath, 'utf8').split('\n').slice(0, 100).join('\n')
      parts.push(`## README\n${lines}`)
      break
    }
  }

  // git remote
  const gitConfigPath = path.join(dir, '.git', 'config')
  if (fs.existsSync(gitConfigPath)) {
    try {
      const gitConfig = fs.readFileSync(gitConfigPath, 'utf8')
      const match = gitConfig.match(/url\s*=\s*(.+)/)
      if (match) parts.push(`## Git 远程地址\n${match[1].trim()}`)
    } catch { /* ignore */ }
  }

  return parts.join('\n\n')
}

function listDir(dir: string, depth: number, maxDepth: number): string[] {
  if (depth > maxDepth) return []
  const indent = '  '.repeat(depth)
  const result: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const ignored = new Set(['node_modules', '.git', 'dist', 'out', '.next', '__pycache__', '.cache'])
  for (const entry of entries) {
    if (ignored.has(entry.name)) continue
    result.push(`${indent}${entry.name}${entry.isDirectory() ? '/' : ''}`)
    if (entry.isDirectory() && depth < maxDepth) {
      result.push(...listDir(path.join(dir, entry.name), depth + 1, maxDepth))
    }
  }
  return result
}

export async function generateDsMd(cwd: string): Promise<string> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'

  const context = collectContext(cwd)

  const prompt = `你是一个技术文档助手。根据以下项目信息，生成一份 ds.md 项目规则文件。

ds.md 的目的是：让 AI 助手快速了解项目，能更准确地帮助开发工作。

内容应包含（根据实际情况取舍）：
1. 项目简介（一两句话）
2. 技术栈
3. 目录结构说明（重要目录的用途）
4. 常用命令（启动/测试/构建）
5. 代码规范（如果能从项目推断）
6. 注意事项（关键约定、禁止事项等）

风格要求：
- 简洁，不要废话
- 使用 Markdown 格式
- 只写对 AI 助手有用的信息，不写废话
- 总长度控制在 200 行以内

---

${context}`

  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }),
  })

  if (!response.ok) {
    throw new Error(`API 错误: ${response.status} ${response.statusText}`)
  }

  const data = await response.json() as { choices: { message: { content: string } }[] }
  return data.choices[0].message.content.trim()
}
