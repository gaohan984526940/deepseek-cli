import * as fs from 'node:fs'
import * as path from 'node:path'

const DS_MD = 'ds.md'

// Walk up from cwd looking for ds.md, stop at filesystem root
export function findDsMd(startDir: string = process.cwd()): string | null {
  let dir = startDir
  while (true) {
    const candidate = path.join(dir, DS_MD)
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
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
