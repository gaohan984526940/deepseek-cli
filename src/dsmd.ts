import * as fs from 'node:fs'
import * as path from 'node:path'

const DS_MD = 'ds.md'

// Only look in cwd, not parent directories
export function findDsMd(startDir: string = process.cwd()): string | null {
  const candidate = path.join(startDir, DS_MD)
  return fs.existsSync(candidate) ? candidate : null
}

export function loadDsMd(): { content: string; filePath: string } | null {
  const filePath = findDsMd()
  if (!filePath) return null
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim()
    return content ? { content, filePath } : null
  } catch {
    return null
  }
}

// Parse verify commands from ds.md.
// Looks for lines matching:  verify: <command>
// Example:  verify: npx tsc --noEmit && npm test
export function loadVerifyCommands(): string[] {
  const dsmd = loadDsMd()
  if (!dsmd) return []
  const cmds: string[] = []
  for (const line of dsmd.content.split('\n')) {
    const m = line.match(/^verify:\s*(.+)$/i)
    if (m) cmds.push(m[1].trim())
  }
  return cmds
}
