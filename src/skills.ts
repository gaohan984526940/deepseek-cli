import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

const SKILLS_DIR = path.join(os.homedir(), '.deepseek-cli', 'skills')

export interface Skill {
  name: string       // filename without .md
  description: string  // first line starting with "# " or first non-empty line
  content: string
  filePath: string
}

function parseDescription(content: string): string {
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('# ')) return trimmed.slice(2).trim()
    if (trimmed) return trimmed.slice(0, 80)
  }
  return ''
}

export function listSkills(): Skill[] {
  if (!fs.existsSync(SKILLS_DIR)) return []
  return fs.readdirSync(SKILLS_DIR)
    .filter(f => f.endsWith('.md'))
    .sort()
    .map(f => {
      const filePath = path.join(SKILLS_DIR, f)
      const content = fs.readFileSync(filePath, 'utf8').trim()
      return {
        name: f.slice(0, -3),
        description: parseDescription(content),
        content,
        filePath,
      }
    })
}

export function loadSkill(name: string): Skill | null {
  const filePath = path.join(SKILLS_DIR, `${name}.md`)
  if (!fs.existsSync(filePath)) return null
  const content = fs.readFileSync(filePath, 'utf8').trim()
  return { name, description: parseDescription(content), content, filePath }
}

export function ensureSkillsDir(): void {
  if (!fs.existsSync(SKILLS_DIR)) fs.mkdirSync(SKILLS_DIR, { recursive: true })
}

export function skillsDir(): string { return SKILLS_DIR }

// Built-in starter skills written on first run
const BUILTIN_SKILLS: Record<string, string> = {
  'code-review': `# Code Review
请对以下代码进行全面的代码审查，重点关注：
- 潜在的 bug 和边界情况
- 性能问题
- 安全漏洞
- 代码可读性和可维护性
- 是否符合项目现有风格

请先用 list_directory 和 read_file 了解相关文件，然后给出具体的改进建议。`,

  'tdd': `# TDD 测试驱动开发
按照 TDD 流程实现功能：
1. 先写失败的测试（Red）
2. 写最小实现让测试通过（Green）
3. 重构优化（Refactor）

请先了解项目的测试框架和现有测试风格，然后严格按照 Red-Green-Refactor 循环执行。`,

  'refactor': `# 代码重构
对指定代码进行重构，要求：
- 保持外部行为不变
- 提高可读性和可维护性
- 消除重复代码
- 改善命名

重构前先运行现有测试确认基线，重构后再次运行确认没有破坏任何功能。`,

  'fix-bug': `# Bug 修复
系统性地定位和修复 bug：
1. 用 grep_files 和 read_file 复现问题的代码路径
2. 找到根本原因，不要只修表象
3. 修复前先写一个能复现 bug 的测试
4. 修复后确认测试通过
5. 检查是否有类似问题在其他地方`,

  'explain': `# 代码解释
深入解释指定的代码：
- 整体架构和设计思路
- 关键算法和数据结构
- 非显而易见的实现细节
- 与其他模块的关系

请先读取相关文件，用清晰的语言解释，适当使用例子。`,
}

export function initBuiltinSkills(): void {
  ensureSkillsDir()
  for (const [name, content] of Object.entries(BUILTIN_SKILLS)) {
    const filePath = path.join(SKILLS_DIR, `${name}.md`)
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, content, 'utf8')
    }
  }
}
