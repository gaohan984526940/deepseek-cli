import * as fs from 'node:fs'
import * as path from 'node:path'

// Find the last @token being typed (for autocomplete)
export function getAtToken(input: string): string | null {
  const match = input.match(/@([\w./\\-]*)$/)
  return match ? match[1] : null
}

// List filesystem completions for a partial path
export function getPathCompletions(partial: string, cwd: string): string[] {
  const isDir = partial === '' || partial.endsWith('/') || partial.endsWith('\\')
  const dir = isDir ? path.resolve(cwd, partial) : path.dirname(path.resolve(cwd, partial))
  const prefix = isDir ? '' : path.basename(partial)

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const ignored = new Set(['node_modules', '.git', 'dist', 'out', '.next'])
  const dirPrefix = isDir ? partial : (path.dirname(partial) === '.' ? '' : path.dirname(partial) + '/')
  return entries
    .filter(e => !ignored.has(e.name) && e.name.startsWith(prefix))
    .slice(0, 10)
    .map(e => dirPrefix + e.name + (e.isDirectory() ? '/' : ''))
}

// Expand all @path references in user input, return expanded text
export function expandAtRefs(input: string, cwd: string): string {
  // Match @path but not trailing slashes (directories are not expandable)
  return input.replace(/@([\w./\\-]+?)(?=[/\\]?\s|[/\\]?$)/g, (match, ref) => {
    // Strip trailing slash if present
    const cleanRef = ref.replace(/[/\\]+$/, '')
    if (!cleanRef) return match
    const filePath = path.resolve(cwd, cleanRef)
    try {
      const stat = fs.statSync(filePath)
      if (!stat.isFile()) return match
      const content = fs.readFileSync(filePath, 'utf8')
      const relPath = path.relative(cwd, filePath).replace(/\\/g, '/')
      return `\n<file path="${relPath}">\n${content}\n</file>\n`
    } catch {
      return match
    }
  })
}
