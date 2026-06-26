import * as fs from 'node:fs'
import * as http from 'node:http'
import * as childProcess from 'node:child_process'

export interface DiffRequest {
  tool: string
  filePath: string
  oldContent: string
  newContent: string
  ignoreWhitespace?: boolean
  expandAll?: boolean
}

export interface DiffResult {
  content: string
  acceptAll: boolean
}

// ── Public API ────────────────────────────────────────────────────────────────
// Returns false if fully rejected, or DiffResult with merged content.

export function showDiffInBrowser(req: DiffRequest): Promise<DiffResult | false> {
  return new Promise((resolve) => {
    let settled = false

    const server = http.createServer((request, response) => {
      const url = request.url ?? '/'
      const urlObj = new URL(url, 'http://localhost')
      const reqPath = urlObj.pathname

      if (reqPath === '/' || reqPath === '/index.html') {
        const ignoreWs = urlObj.searchParams.get('ws') === '1'
        const expandAll = urlObj.searchParams.get('expand') === '1'
        const html = buildHtml({ ...req, ignoreWhitespace: ignoreWs, expandAll })
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        response.end(html)
        return
      }

      if (reqPath === '/reject') {
        if (settled) { response.writeHead(200); response.end('ok'); return }
        settled = true
        response.writeHead(200, { 'Content-Type': 'text/plain', 'Connection': 'close' })
        response.end('ok', () => { server.close(); resolve(false) })
        return
      }

      // POST /apply { accepted: number[], acceptAll: boolean }
      if (reqPath === '/apply' && request.method === 'POST') {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
          if (settled) { response.writeHead(200); response.end('ok'); return }
          settled = true
          let content: string
          let acceptAll = false
          try {
            const parsed = JSON.parse(body) as { accepted: number[]; acceptAll?: boolean }
            content = mergeHunks(req, new Set(parsed.accepted))
            acceptAll = parsed.acceptAll ?? false
          } catch {
            content = req.newContent
          }
          response.writeHead(200, { 'Content-Type': 'text/plain', 'Connection': 'close' })
          response.end('ok', () => { server.close(); resolve({ content, acceptAll }) })
        })
        return
      }

      response.writeHead(404); response.end()
    })

    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      openBrowser(`http://127.0.0.1:${port}`)
    })

    setTimeout(() => {
      if (!settled) { settled = true; server.close(); resolve(false) }
    }, 5 * 60 * 1000)
  })
}

// ── Hunk merge ────────────────────────────────────────────────────────────────
// Reconstruct file content accepting only the hunks whose indices are in acceptedSet.
// Rejected hunks keep the original (old) lines.

function mergeHunks(req: DiffRequest, acceptedSet: Set<number>): string {
  const oldLines = req.oldContent ? req.oldContent.split('\n') : []
  const newLines = req.newContent.split('\n')
  const ops = patienceDiff(oldLines, newLines)

  const result: string[] = []
  let hunkIdx = -1
  let inHunk = false
  let i = 0

  while (i < ops.length) {
    const op = ops[i]
    if (op.type === 'eq') {
      if (inHunk) inHunk = false
      result.push(op.line)
      i++
    } else {
      if (!inHunk) {
        inHunk = true
        hunkIdx++
      }
      const accept = acceptedSet.has(hunkIdx)
      // Collect full hunk
      const dels: string[] = [], adds: string[] = []
      while (i < ops.length && ops[i].type !== 'eq') {
        if (ops[i].type === 'del') dels.push(ops[i].line)
        else adds.push(ops[i].line)
        i++
      }
      inHunk = false
      if (accept) {
        result.push(...adds)
      } else {
        result.push(...dels)
      }
    }
  }

  return result.join('\n')
}

// ── Browser launcher ──────────────────────────────────────────────────────────

const CHROME_PATHS_WIN = [
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
]
const EDGE_PATHS_WIN = [
  `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
]

function findExe(paths: string[]): string | null {
  for (const p of paths) { if (p && fs.existsSync(p)) return p }
  return null
}

function openBrowser(url: string): void {
  const flags = ['--new-window', '--window-size=1200,760', '--window-position=100,60', url]
  if (process.platform === 'win32') {
    const exe = findExe(CHROME_PATHS_WIN) ?? findExe(EDGE_PATHS_WIN)
    if (exe) childProcess.spawn(exe, flags, { detached: true, stdio: 'ignore' }).unref()
    else childProcess.spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
  } else if (process.platform === 'darwin') {
    const chrome = findExe(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'])
    if (chrome) childProcess.spawn(chrome, flags, { detached: true, stdio: 'ignore' }).unref()
    else childProcess.spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
  } else {
    childProcess.spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  }
}

// ── Binary file detection ─────────────────────────────────────────────────────

function isBinary(content: string): boolean {
  const sample = content.slice(0, 8000)
  if (sample.includes('\0')) return true
  let nonPrint = 0
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i)
    if (c < 9 || (c > 13 && c < 32) || c === 127) nonPrint++
  }
  return sample.length > 0 && nonPrint / sample.length > 0.1
}

// ── Diff algorithms ───────────────────────────────────────────────────────────

type DiffOp = { type: 'eq' | 'del' | 'add'; line: string }

function myersDiff(oldArr: string[], newArr: string[]): DiffOp[] {
  const O = oldArr.length, N = newArr.length
  if (O === 0 && N === 0) return []
  if (O === 0) return newArr.map(line => ({ type: 'add', line }))
  if (N === 0) return oldArr.map(line => ({ type: 'del', line }))

  const max = O + N
  const v: number[] = new Array(2 * max + 1).fill(0)
  const trace: number[][] = []

  for (let d = 0; d <= max; d++) {
    trace.push([...v])
    for (let k = -d; k <= d; k += 2) {
      const ki = k + max
      let x = (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) ? v[ki + 1] : v[ki - 1] + 1
      let y = x - k
      while (x < O && y < N && oldArr[x] === newArr[y]) { x++; y++ }
      v[ki] = x
      if (x >= O && y >= N) return backtrack(trace, oldArr, newArr, max)
    }
  }
  return backtrack(trace, oldArr, newArr, max)
}

function backtrack(trace: number[][], oldArr: string[], newArr: string[], max: number): DiffOp[] {
  const ops: DiffOp[] = []
  let x = oldArr.length, y = newArr.length

  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const v = trace[d]
    const k = x - y
    const ki = k + max
    const prevK = (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) ? k + 1 : k - 1
    const prevX = v[prevK + max]
    const prevY = prevX - prevK

    while (x > prevX + 1 && y > prevY + 1) { ops.unshift({ type: 'eq', line: oldArr[x - 1] }); x--; y-- }
    if (d > 0) {
      if (x === prevX) { ops.unshift({ type: 'add', line: newArr[y - 1] }); y-- }
      else { ops.unshift({ type: 'del', line: oldArr[x - 1] }); x-- }
    }
    while (x > prevX && y > prevY) { ops.unshift({ type: 'eq', line: oldArr[x - 1] }); x--; y-- }
  }
  return ops
}

function patienceDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  function uniqueLines(lines: string[]): Map<string, number> {
    const count = new Map<string, number>()
    const idx = new Map<string, number>()
    for (let i = 0; i < lines.length; i++) {
      count.set(lines[i], (count.get(lines[i]) ?? 0) + 1)
      idx.set(lines[i], i)
    }
    const result = new Map<string, number>()
    for (const [line, cnt] of count) { if (cnt === 1) result.set(line, idx.get(line)!) }
    return result
  }

  function longestCommonSubseq(oldU: Map<string, number>, newU: Map<string, number>): Array<[number, number]> {
    // Collect pairs (oldIdx, newIdx) for lines unique in both sequences
    const pairs: Array<[number, number]> = []
    for (const [line, oi] of oldU) {
      if (newU.has(line)) pairs.push([oi, newU.get(line)!])
    }
    // Sort by old index; we then find LIS on new indices (patience sorting)
    pairs.sort((a, b) => a[0] - b[0])
    if (pairs.length === 0) return []

    // LIS on pairs[i][1] using patience sorting with backpointers
    // tails[k] = index into pairs[] of the smallest tail of an IS of length k+1
    const tails: number[] = []
    const prev: number[] = new Array(pairs.length).fill(-1)

    for (let i = 0; i < pairs.length; i++) {
      const val = pairs[i][1]
      // Binary search for leftmost tail >= val
      let lo = 0, hi = tails.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (pairs[tails[mid]][1] < val) lo = mid + 1; else hi = mid
      }
      tails[lo] = i
      prev[i] = lo > 0 ? tails[lo - 1] : -1
    }

    // Reconstruct LIS
    const result: Array<[number, number]> = []
    let k = tails.length - 1
    let cur = tails[k]
    while (cur !== -1) {
      result.unshift(pairs[cur])
      cur = prev[cur]
    }
    return result
  }

  function diff(oStart: number, oEnd: number, nStart: number, nEnd: number): DiffOp[] {
    if (oStart >= oEnd && nStart >= nEnd) return []
    if (oStart >= oEnd) return newLines.slice(nStart, nEnd).map(line => ({ type: 'add' as const, line }))
    if (nStart >= nEnd) return oldLines.slice(oStart, oEnd).map(line => ({ type: 'del' as const, line }))

    const oSlice = oldLines.slice(oStart, oEnd)
    const nSlice = newLines.slice(nStart, nEnd)
    const oldU = uniqueLines(oSlice)
    const newU = uniqueLines(nSlice)
    const anchors = longestCommonSubseq(oldU, newU)

    if (anchors.length === 0) return myersDiff(oSlice, nSlice)

    const ops: DiffOp[] = []
    let prevO = oStart, prevN = nStart
    for (const [oi, ni] of anchors) {
      const absO = oStart + oi, absN = nStart + ni
      ops.push(...diff(prevO, absO, prevN, absN))
      ops.push({ type: 'eq', line: oldLines[absO] })
      prevO = absO + 1; prevN = absN + 1
    }
    ops.push(...diff(prevO, oEnd, prevN, nEnd))
    return ops
  }

  return diff(0, oldLines.length, 0, newLines.length)
}

// ── Whitespace normalization ──────────────────────────────────────────────────

function normalizeWs(line: string): string {
  return line.replace(/\s+/g, ' ').trim()
}

// ── Character-level inline diff ───────────────────────────────────────────────

function inlineCharDiff(oldLine: string, newLine: string): { oldHtml: string; newHtml: string } {
  const oldToks = oldLine.length < 120 ? [...oldLine] : oldLine.split(/(?<=\W)(?=\w)|(?<=\w)(?=\W)/).filter(Boolean)
  const newToks = newLine.length < 120 ? [...newLine] : newLine.split(/(?<=\W)(?=\w)|(?<=\w)(?=\W)/).filter(Boolean)

  const ops = myersDiff(oldToks, newToks)

  let oldHtml = '', newHtml = ''
  let oldBuf = '', newBuf = ''
  let inOldHL = false, inNewHL = false

  const flushOld = (highlight: boolean) => {
    if (!oldBuf) return
    oldHtml += highlight ? `<mark class="hl-del">${esc(oldBuf)}</mark>` : esc(oldBuf)
    oldBuf = ''
  }
  const flushNew = (highlight: boolean) => {
    if (!newBuf) return
    newHtml += highlight ? `<mark class="hl-add">${esc(newBuf)}</mark>` : esc(newBuf)
    newBuf = ''
  }

  for (const op of ops) {
    if (op.type === 'eq') {
      flushOld(inOldHL); flushNew(inNewHL)
      inOldHL = false; inNewHL = false
      oldHtml += esc(op.line); newHtml += esc(op.line)
    } else if (op.type === 'del') {
      if (!inOldHL) { flushOld(false); inOldHL = true }
      oldBuf += op.line
    } else {
      if (!inNewHL) { flushNew(false); inNewHL = true }
      newBuf += op.line
    }
  }
  flushOld(inOldHL); flushNew(inNewHL)

  return { oldHtml, newHtml }
}

// ── Syntax highlighting ───────────────────────────────────────────────────────

function detectLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'ts', tsx: 'ts', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
    py: 'py', rb: 'rb', go: 'go', rs: 'rs', java: 'java', kt: 'kotlin',
    cs: 'cs', cpp: 'cpp', cc: 'cpp', c: 'c', h: 'c', hpp: 'cpp',
    php: 'php', swift: 'swift', sh: 'sh', bash: 'sh', zsh: 'sh',
    html: 'html', htm: 'html', xml: 'xml', css: 'css', scss: 'css', less: 'css',
    json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', md: 'md',
    sql: 'sql',
  }
  return map[ext] ?? ''
}

// [className, regex] token patterns per language
const TOKEN_PATTERNS: Record<string, Array<[string, RegExp]>> = {
  ts: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g],
    ['hl-comment', /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(const|let|var|function|async|await|return|import|export|from|default|class|extends|interface|type|enum|if|else|for|while|do|switch|case|break|continue|new|this|super|typeof|instanceof|in|of|null|undefined|true|false|void|never|any|string|number|boolean|object|readonly|public|private|protected|static|abstract|implements|namespace|declare|as|is|keyof|infer|satisfies)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g],
    ['hl-fn', /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=\()/g],
    ['hl-type', /\b([A-Z][A-Za-z0-9_$]*)\b/g],
  ],
  js: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g],
    ['hl-comment', /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(const|let|var|function|async|await|return|import|export|from|default|class|extends|if|else|for|while|do|switch|case|break|continue|new|this|super|typeof|instanceof|in|of|null|undefined|true|false|void)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g],
    ['hl-fn', /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=\()/g],
  ],
  py: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|"""[\s\S]*?"""|'''[\s\S]*?''')/g],
    ['hl-comment', /(#[^\n]*)/g],
    ['hl-kw', /\b(def|class|import|from|as|return|if|elif|else|for|while|try|except|finally|with|pass|break|continue|raise|yield|lambda|and|or|not|in|is|None|True|False|async|await|global|nonlocal|del)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g],
    ['hl-fn', /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?=\()/g],
    ['hl-type', /\b([A-Z][A-Za-z0-9_]*)\b/g],
  ],
  go: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|`[^`]*`)/g],
    ['hl-comment', /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(func|var|const|type|struct|interface|return|import|package|if|else|for|range|switch|case|break|continue|go|defer|select|chan|map|nil|true|false|error|string|int|int8|int16|int32|int64|uint|uint8|uint16|uint32|uint64|float32|float64|bool|byte|rune|make|new|len|cap|append|copy|delete|close|panic|recover)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g],
    ['hl-fn', /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?=\()/g],
    ['hl-type', /\b([A-Z][A-Za-z0-9_]*)\b/g],
  ],
  rs: [
    ['hl-str', /("(?:[^"\\]|\\.)*")/g],
    ['hl-comment', /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(fn|let|mut|const|struct|enum|impl|trait|return|use|mod|pub|super|self|if|else|match|for|while|loop|break|continue|in|as|where|type|async|await|move|ref|dyn|box|crate|unsafe|extern|true|false|None|Some|Ok|Err)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g],
    ['hl-fn', /\b([a-z_][a-z0-9_]*)\s*(?=\()/g],
    ['hl-type', /\b([A-Z][A-Za-z0-9_]*)\b/g],
  ],
  java: [
    ['hl-str', /("(?:[^"\\]|\\.)*")/g],
    ['hl-comment', /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(public|private|protected|static|final|abstract|class|interface|extends|implements|new|return|import|package|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|throws|this|super|instanceof|void|null|true|false|int|long|double|float|boolean|char|byte|short|String)\b/g],
    ['hl-num', /\b(\d+(?:\.\d+)?(?:[lLfFdD])?)\b/g],
    ['hl-fn', /\b([a-z_][A-Za-z0-9_]*)\s*(?=\()/g],
    ['hl-type', /\b([A-Z][A-Za-z0-9_]*)\b/g],
  ],
  sh: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|'[^']*')/g],
    ['hl-comment', /(#[^\n]*)/g],
    ['hl-kw', /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|return|export|local|source|echo|exit)\b/g],
    ['hl-num', /\b(\d+)\b/g],
  ],
  json: [
    ['hl-str', /("(?:[^"\\]|\\.)*")/g],
    ['hl-kw', /\b(true|false|null)\b/g],
    ['hl-num', /(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g],
  ],
  css: [
    ['hl-str', /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g],
    ['hl-comment', /(\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /(@[a-zA-Z-]+|!important)/g],
    ['hl-num', /(-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?)/g],
    ['hl-fn', /\b([a-z-]+)\s*(?=\()/g],
    ['hl-type', /(#[0-9a-fA-F]{3,8})/g],
  ],
  html: [
    ['hl-comment', /(<!--[\s\S]*?-->)/g],
    ['hl-str', /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g],
    ['hl-kw', /(<\/?\s*[a-zA-Z][a-zA-Z0-9-]*|>|\/>)/g],
  ],
  sql: [
    ['hl-str', /('(?:[^'\\]|\\.)*')/g],
    ['hl-comment', /(--[^\n]*|\/\*[\s\S]*?\*\/)/g],
    ['hl-kw', /\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|DROP|ALTER|ADD|COLUMN|PRIMARY|KEY|FOREIGN|REFERENCES|NOT|NULL|AND|OR|IN|IS|LIKE|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|DISTINCT|COUNT|SUM|AVG|MIN|MAX|CASE|WHEN|THEN|ELSE|END|WITH|UNION|ALL)\b/gi],
    ['hl-num', /\b(\d+(?:\.\d+)?)\b/g],
  ],
}

function highlightLine(rawLine: string, lang: string): string {
  const patterns = TOKEN_PATTERNS[lang]
  if (!patterns) return esc(rawLine)

  const spans: Array<{ s: number; e: number; cls: string }> = []
  const covered = new Uint8Array(rawLine.length)

  for (const [cls, re] of patterns) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(rawLine)) !== null) {
      const s = m.index, e = m.index + m[0].length
      let overlaps = false
      for (let i = s; i < e; i++) { if (covered[i]) { overlaps = true; break } }
      if (!overlaps) {
        spans.push({ s, e, cls })
        for (let i = s; i < e; i++) covered[i] = 1
      }
    }
  }

  spans.sort((a, b) => a.s - b.s)

  let result = '', pos = 0
  for (const { s, e, cls } of spans) {
    if (s > pos) result += esc(rawLine.slice(pos, s))
    result += `<span class="${cls}">${esc(rawLine.slice(s, e))}</span>`
    pos = e
  }
  if (pos < rawLine.length) result += esc(rawLine.slice(pos))
  return result
}

// ── HTML builder ──────────────────────────────────────────────────────────────

const CONTEXT_LINES = 4
const FOLD_MIN = 8

interface SideRow {
  ln: number | null
  html: string
  type: 'del' | 'add' | 'ctx' | 'empty' | 'fold' | 'hunk-header'
  foldCount?: number
  hunkLabel?: string
}

function buildHtml(req: DiffRequest): string {
  const ignoreWs = req.ignoreWhitespace ?? false
  const expandAll = req.expandAll ?? false
  const lang = detectLang(req.filePath)

  if (isBinary(req.oldContent) || isBinary(req.newContent)) {
    return buildBinaryHtml(req)
  }

  const rawOldLines = req.oldContent ? req.oldContent.split('\n') : []
  const rawNewLines = req.newContent.split('\n')
  const isNew = !req.oldContent

  const diffOld = ignoreWs ? rawOldLines.map(normalizeWs) : rawOldLines
  const diffNew = ignoreWs ? rawNewLines.map(normalizeWs) : rawNewLines

  const ops = patienceDiff(diffOld, diffNew)

  // Large-rewrite detection
  let totalLines = 0, changedLines = 0
  for (const op of ops) {
    totalLines++
    if (op.type !== 'eq') changedLines++
  }
  const isLargeRewrite = changedLines / Math.max(1, totalLines) > 0.6 && totalLines > 20

  // Build rows with correct line numbers
  const left: SideRow[] = []
  const right: SideRow[] = []
  let oldN = 0, newN = 0, added = 0, removed = 0

  // Track where each hunk starts in the row arrays
  interface HunkBoundary { rowIdx: number; oldStart: number; newStart: number }
  const hunkBoundaries: HunkBoundary[] = []
  let inHunk = false

  let i = 0
  while (i < ops.length) {
    const op = ops[i]
    if (op.type === 'eq') {
      if (inHunk) inHunk = false
      oldN++; newN++
      const rawLine = rawOldLines[oldN - 1] ?? ''
      const h = lang ? highlightLine(rawLine, lang) : esc(rawLine)
      left.push({ ln: oldN, html: h, type: 'ctx' })
      right.push({ ln: newN, html: h, type: 'ctx' })
      i++
    } else {
      if (!inHunk) {
        inHunk = true
        hunkBoundaries.push({ rowIdx: left.length, oldStart: oldN + 1, newStart: newN + 1 })
      }

      // Collect this hunk's del/add lines
      const hunkDels: string[] = []
      const hunkAdds: string[] = []
      while (i < ops.length && ops[i].type !== 'eq') {
        if (ops[i].type === 'del') {
          hunkDels.push(rawOldLines[oldN])
          oldN++
        } else {
          hunkAdds.push(rawNewLines[newN])
          newN++
        }
        i++
      }
      removed += hunkDels.length; added += hunkAdds.length

      if (isLargeRewrite) {
        // Show as full block delete + block add
        const baseOld = oldN - hunkDels.length
        const baseNew = newN - hunkAdds.length
        for (let j = 0; j < hunkDels.length; j++) {
          const h = lang ? highlightLine(hunkDels[j], lang) : esc(hunkDels[j])
          left.push({ ln: baseOld + j + 1, html: h, type: 'del' })
          right.push({ ln: null, html: '', type: 'empty' })
        }
        for (let j = 0; j < hunkAdds.length; j++) {
          left.push({ ln: null, html: '', type: 'empty' })
          const h = lang ? highlightLine(hunkAdds[j], lang) : esc(hunkAdds[j])
          right.push({ ln: baseNew + j + 1, html: h, type: 'add' })
        }
      } else {
        const baseOld = oldN - hunkDels.length
        const baseNew = newN - hunkAdds.length
        const pairCount = Math.min(hunkDels.length, hunkAdds.length)
        const maxLen = Math.max(hunkDels.length, hunkAdds.length)

        for (let j = 0; j < pairCount; j++) {
          const { oldHtml, newHtml } = inlineCharDiff(hunkDels[j], hunkAdds[j])
          left.push({ ln: baseOld + j + 1, html: oldHtml, type: 'del' })
          right.push({ ln: baseNew + j + 1, html: newHtml, type: 'add' })
        }
        for (let j = pairCount; j < maxLen; j++) {
          if (j < hunkDels.length) {
            const h = lang ? highlightLine(hunkDels[j], lang) : esc(hunkDels[j])
            left.push({ ln: baseOld + j + 1, html: h, type: 'del' })
            right.push({ ln: null, html: '', type: 'empty' })
          } else {
            left.push({ ln: null, html: '', type: 'empty' })
            const h = lang ? highlightLine(hunkAdds[j], lang) : esc(hunkAdds[j])
            right.push({ ln: baseNew + j + 1, html: h, type: 'add' })
          }
        }
      }
    }
  }

  // Insert hunk-header rows at each hunk boundary (positions shift as we insert)
  let insertOffset = 0
  for (const { rowIdx, oldStart, newStart } of hunkBoundaries) {
    const pos = rowIdx + insertOffset
    const label = `@@ -${oldStart} +${newStart} @@`
    const hunkRow: SideRow = { ln: null, html: '', type: 'hunk-header', hunkLabel: label }
    left.splice(pos, 0, { ...hunkRow })
    right.splice(pos, 0, { ...hunkRow })
    insertOffset++
  }

  // Fold unchanged regions (skip if ?expand=1)
  const foldLeft: SideRow[] = []
  const foldRight: SideRow[] = []

  if (expandAll) {
    foldLeft.push(...left)
    foldRight.push(...right)
  } else {
    // Compute distance of each row to nearest change
    const changedIdx = new Set<number>()
    for (let ri = 0; ri < left.length; ri++) {
      const t = left[ri].type
      if (t === 'del' || t === 'add' || t === 'empty' || t === 'hunk-header') {
        changedIdx.add(ri)
      }
    }

    const dist = new Array(left.length).fill(Infinity)
    let last = -Infinity
    for (let ri = 0; ri < left.length; ri++) {
      if (changedIdx.has(ri)) last = ri
      dist[ri] = Math.min(dist[ri], ri - last)
    }
    last = Infinity
    for (let ri = left.length - 1; ri >= 0; ri--) {
      if (changedIdx.has(ri)) last = ri
      dist[ri] = Math.min(dist[ri], last - ri)
    }

    let ri = 0
    while (ri < left.length) {
      if (left[ri].type === 'ctx' && dist[ri] > CONTEXT_LINES) {
        let foldEnd = ri
        while (foldEnd < left.length && left[foldEnd].type === 'ctx' && dist[foldEnd] > CONTEXT_LINES) {
          foldEnd++
        }
        const foldCount = foldEnd - ri
        if (foldCount >= FOLD_MIN) {
          foldLeft.push({ ln: null, html: '', type: 'fold', foldCount })
          foldRight.push({ ln: null, html: '', type: 'fold', foldCount })
          ri = foldEnd
          continue
        }
      }
      foldLeft.push(left[ri])
      foldRight.push(right[ri])
      ri++
    }
  }

  // Assign sequential hunk indices for tracking acceptance
  let hunkCounter = -1
  const renderRows = (rows: SideRow[], side: 'left' | 'right') =>
    rows.map((r) => {
      if (r.type === 'fold') {
        return `<tr class="fold"><td class="ln" colspan="2">` +
          `<button class="fold-btn" onclick="expandAll()">` +
          `⋯ ${r.foldCount} 行未修改，点击展开全部</button></td></tr>`
      }
      if (r.type === 'hunk-header') {
        if (side === 'left') hunkCounter++
        const hi = hunkCounter
        const arrows = side === 'left'
          ? `<button class="hunk-btn accept-btn" title="接受此改动" onclick="toggleHunk(${hi},true)">›› 接受</button>`
          : `<button class="hunk-btn reject-btn" title="拒绝此改动" onclick="toggleHunk(${hi},false)">‹‹ 拒绝</button>`
        return `<tr class="hunk-header" data-hunk="${hi}">` +
          `<td class="ln"></td>` +
          `<td class="code hunk-label">${esc(r.hunkLabel ?? '')}${arrows}</td></tr>`
      }
      return `<tr class="${r.type}"><td class="ln">${r.ln ?? ''}</td><td class="code">${r.html}</td></tr>`
    }).join('\n')

  const totalHunks = hunkBoundaries.length
  const tagLabel = isNew ? '<span class="badge new">新建文件</span>' : '<span class="badge mod">修改文件</span>'
  const largeTag = isLargeRewrite ? ' <span class="badge rewrite">大幅重写</span>' : ''
  const statsHtml = `<span class="stat-del">−${removed}</span> <span class="stat-add">+${added}</span>`
  const wsChecked = ignoreWs ? 'checked' : ''

  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${esc(req.filePath)} — 修改预览</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body {
    background: #1e1e1e; color: #d4d4d4;
    font-family: 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
    font-size: 12.5px; display: flex; flex-direction: column; height: 100vh; overflow: hidden;
  }
  .header {
    background: #252526; border-bottom: 1px solid #3c3c3c;
    padding: 8px 14px; display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  }
  .tool-name { color: #569cd6; font-weight: 700 }
  .file-path { color: #9cdcfe; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px }
  .badge { font-size: 10px; padding: 2px 7px; border-radius: 3px; font-weight: 600 }
  .badge.new { background: #0d3b1f; color: #4ec994 }
  .badge.mod { background: #3b2500; color: #d7ba7d }
  .badge.rewrite { background: #3b003b; color: #d09bd0 }
  .stat-add { color: #4ec994; font-size: 12px }
  .stat-del { color: #f47067; font-size: 12px }
  .ws-toggle { display: flex; align-items: center; gap: 4px; font-size: 11px; color: #9e9e9e; cursor: pointer; user-select: none; white-space: nowrap }
  .col-labels { display: flex; background: #252526; border-bottom: 1px solid #3c3c3c; flex-shrink: 0 }
  .col-label { flex: 1; padding: 3px 12px; font-size: 11px; color: #6e6e6e; border-right: 1px solid #3c3c3c }
  .col-label:last-child { border-right: none }
  .diff-wrap { flex: 1; overflow: hidden; display: flex }
  .pane { flex: 1; overflow: auto; border-right: 1px solid #3c3c3c }
  .pane:last-child { border-right: none }
  table { width: 100%; border-collapse: collapse; table-layout: fixed }
  tr { line-height: 1.65 }
  td { padding: 0; vertical-align: top }
  .ln { width: 46px; min-width: 46px; text-align: right; padding: 0 10px; color: #4a4a4a; user-select: none; border-right: 1px solid #2d2d2d; font-size: 11px }
  .code { padding: 0 12px; white-space: pre; font-family: inherit }
  tr.del { background: #2d1010 }
  tr.del .ln { background: #2d1010; color: #6e3030 }
  tr.del .code { color: #f47067 }
  tr.add { background: #0d2d14 }
  tr.add .ln { background: #0d2d14; color: #2d6e3a }
  tr.add .code { color: #4ec994 }
  tr.ctx .code { color: #ababab }
  tr.empty { background: #181818 }
  tr.empty .ln { background: #181818 }
  tr.hunk-header { background: #1a2535 }
  tr.hunk-header .ln { background: #1a2535; border-right: 1px solid #2d3d55 }
  .hunk-label { color: #5b8db8; font-size: 11px; font-style: italic; padding: 1px 12px; display: flex; align-items: center; gap: 8px }
  .hunk-btn { border: none; border-radius: 3px; font-size: 11px; font-family: inherit; cursor: pointer; padding: 1px 8px; font-weight: 600; transition: filter .1s }
  .hunk-btn:hover { filter: brightness(1.2) }
  .accept-btn { background: #0e5c2e; color: #7be0a8 }
  .reject-btn { background: #3c3c3c; color: #9e9e9e }
  .accept-btn.active { background: #0e7a3e; color: #fff; box-shadow: 0 0 0 1px #4ec994 }
  .reject-btn.active { background: #5c1a1a; color: #f47067; box-shadow: 0 0 0 1px #f47067 }
  tr.hunk-accepted td { opacity: 1 }
  tr.hunk-rejected { opacity: .4 }
  tr.hunk-rejected td { text-decoration: line-through }
  tr.fold { background: #222 }
  .fold-btn { width: 100%; background: transparent; border: none; border-top: 1px dashed #333; border-bottom: 1px dashed #333; color: #5e5e5e; font-size: 11px; font-family: inherit; cursor: pointer; padding: 3px 12px; text-align: left; transition: color .1s }
  .fold-btn:hover { color: #9e9e9e }
  mark.hl-del { background: #6e2020; color: #ffaaaa; border-radius: 2px; padding: 0 1px; font-style: normal }
  mark.hl-add { background: #1a5c2a; color: #a8ffbe; border-radius: 2px; padding: 0 1px; font-style: normal }
  /* Syntax token colors */
  .hl-kw  { color: #569cd6 }
  .hl-str { color: #ce9178 }
  .hl-comment { color: #6a9955; font-style: italic }
  .hl-num { color: #b5cea8 }
  .hl-fn  { color: #dcdcaa }
  .hl-type { color: #4ec9b0 }
  tr.del .hl-kw  { color: #7ab0e0 }
  tr.del .hl-str { color: #dba898 }
  tr.add .hl-kw  { color: #7ab0e0 }
  tr.add .hl-str { color: #c4d8c0 }
  .footer { background: #252526; border-top: 1px solid #3c3c3c; padding: 8px 14px; display: flex; align-items: center; gap: 10px; flex-shrink: 0 }
  .hint { color: #6e6e6e; font-size: 11px; flex: 1 }
  kbd { background: #3c3c3c; border: 1px solid #555; border-radius: 3px; padding: 1px 5px; font-size: 11px; color: #ccc; font-family: inherit }
  .btn { padding: 5px 18px; border: none; border-radius: 4px; font-size: 13px; font-family: inherit; cursor: pointer; font-weight: 600; transition: filter .15s }
  .btn:hover { filter: brightness(1.15) }
  .btn-accept { background: #1a4a2e; color: #7be0a8; border: 1px solid #2d7a4e }
  .btn-accept-all { background: #0e7a3e; color: #fff }
  .btn-accept-turn { background: #1a5c8a; color: #fff }
  .btn-reject { background: #3c3c3c; color: #ccc; border: 1px solid #555 }
  .done { display: none; position: fixed; inset: 0; background: rgba(20,20,20,.92); align-items: center; justify-content: center; flex-direction: column; gap: 10px }
  .done.show { display: flex }
  .done-icon { font-size: 44px }
  .done-text { color: #9e9e9e; font-size: 14px }
</style>
</head>
<body>
<div class="header">
  <span class="tool-name">${esc(req.tool)}</span>
  ${tagLabel}${largeTag}
  <span class="file-path">${esc(req.filePath)}</span>
  <span>${statsHtml}</span>
  <label class="ws-toggle"><input type="checkbox" ${wsChecked} onchange="toggleWs(this)"> 忽略空白符</label>
</div>
<div class="col-labels">
  <span class="col-label">修改前</span>
  <span class="col-label">修改后</span>
</div>
<div class="diff-wrap">
  <div class="pane" id="pane-left"><table><tbody>${renderRows(foldLeft, 'left')}</tbody></table></div>
  <div class="pane" id="pane-right"><table><tbody>${renderRows(foldRight, 'right')}</tbody></table></div>
</div>
<div class="footer">
  <span class="hint"><kbd>Y</kbd> 全接受 &nbsp; <kbd>A</kbd> 全接受本轮 &nbsp; <kbd>N</kbd>/<kbd>Esc</kbd> 全拒绝</span>
  <span id="hunk-summary" style="font-size:11px;color:#9e9e9e"></span>
  <button class="btn btn-reject" onclick="rejectAll()">全部拒绝</button>
  <button class="btn btn-accept-all" onclick="acceptAll(false)">全部接受</button>
  <button class="btn btn-accept-turn" onclick="acceptAll(true)" title="接受本文件，且本轮后续文件不再弹窗">全接受（本轮）</button>
  <button class="btn btn-accept" onclick="applyChanges(false)">应用选择</button>
</div>
<div class="done" id="done">
  <div class="done-icon" id="done-icon"></div>
  <div class="done-text" id="done-text"></div>
</div>
<script>
  const L = document.getElementById('pane-left')
  const R = document.getElementById('pane-right')
  let lock = false
  L.addEventListener('scroll', () => { if (!lock) { lock = true; R.scrollTop = L.scrollTop; lock = false } })
  R.addEventListener('scroll', () => { if (!lock) { lock = true; L.scrollTop = R.scrollTop; lock = false } })

  // ── Hunk state ──
  const TOTAL_HUNKS = ${totalHunks}
  // Default: all hunks accepted
  const hunkState = new Array(TOTAL_HUNKS).fill(true)

  function getHunkRows(hunkIdx) {
    // All rows (in both panes) that belong to this hunk
    // A hunk owns the header row + all del/add/empty rows until the next hunk-header or end
    const allRows = [...document.querySelectorAll('#pane-left tr, #pane-right tr')]
    const headers = [...document.querySelectorAll('[data-hunk]')]
    const header = headers.find(h => +h.dataset.hunk === hunkIdx)
    if (!header) return []
    const nextHeader = headers.find(h => +h.dataset.hunk === hunkIdx + 1)

    const rows = []
    let el = header
    while (el && el !== nextHeader) {
      if (el.tagName === 'TR') rows.push(el)
      el = el.nextElementSibling
    }
    // Mirror to right pane: find corresponding rows by index within their table
    const leftBody = document.querySelector('#pane-left tbody')
    const rightBody = document.querySelector('#pane-right tbody')
    const leftRows = [...leftBody.querySelectorAll('tr')]
    const rightRows = [...rightBody.querySelectorAll('tr')]
    const result = []
    for (const r of rows) {
      result.push(r)
      const idx = leftRows.indexOf(r)
      if (idx >= 0 && rightRows[idx]) result.push(rightRows[idx])
    }
    return [...new Set(result)]
  }

  function toggleHunk(hunkIdx, accept) {
    hunkState[hunkIdx] = accept
    applyHunkStyle(hunkIdx)
    updateSummary()
  }

  function applyHunkStyle(hunkIdx) {
    const accept = hunkState[hunkIdx]
    // Update both panes' header row buttons
    document.querySelectorAll(\`[data-hunk="\${hunkIdx}"]\`).forEach(header => {
      header.classList.toggle('hunk-accepted', accept)
      header.classList.toggle('hunk-rejected', !accept)
      const ab = header.querySelector('.accept-btn')
      const rb = header.querySelector('.reject-btn')
      if (ab) ab.classList.toggle('active', accept)
      if (rb) rb.classList.toggle('active', !accept)
    })

    // Dim hunk body rows when rejected
    // Find the range of body rows for this hunk in left pane
    const leftBody = document.querySelector('#pane-left tbody')
    const rightBody = document.querySelector('#pane-right tbody')
    const leftRows = [...leftBody.querySelectorAll('tr')]
    const rightRows = [...rightBody.querySelectorAll('tr')]

    const headers = [...document.querySelectorAll('#pane-left [data-hunk]')]
    const header = headers.find(h => +h.dataset.hunk === hunkIdx)
    const nextHeader = headers.find(h => +h.dataset.hunk === hunkIdx + 1)

    let collecting = false
    for (let i = 0; i < leftRows.length; i++) {
      const lr = leftRows[i]
      if (lr === header) { collecting = true }
      if (collecting) {
        if (lr !== header && lr === nextHeader) break
        const isDel = lr.classList.contains('del') || lr.classList.contains('empty')
        const isAdd = lr.classList.contains('add') || lr.classList.contains('empty')
        lr.style.opacity = accept ? '' : (lr.classList.contains('del') ? '1' : '.25')
        if (rightRows[i]) rightRows[i].style.opacity = accept ? '' : (rightRows[i].classList.contains('add') ? '1' : '.25')
        if (lr === nextHeader) break
      }
    }
  }

  function updateSummary() {
    const accepted = hunkState.filter(Boolean).length
    const total = hunkState.length
    const el = document.getElementById('hunk-summary')
    if (el) el.textContent = total > 0 ? \`已选 \${accepted}/\${total} 处改动\` : ''
  }

  // Init all hunks as accepted
  for (let i = 0; i < TOTAL_HUNKS; i++) applyHunkStyle(i)
  updateSummary()

  function toggleWs(cb) {
    const u = new URL(location.href)
    cb.checked ? u.searchParams.set('ws', '1') : u.searchParams.delete('ws')
    u.searchParams.delete('expand')
    location.href = u.toString()
  }

  function expandAll() {
    const u = new URL(location.href)
    u.searchParams.set('expand', '1')
    location.href = u.toString()
  }

  let busy = false

  function showDone(icon, color, text) {
    document.getElementById('done-icon').textContent = icon
    document.getElementById('done-icon').style.color = color
    document.getElementById('done-text').textContent = text
    document.getElementById('done').classList.add('show')
  }

  function applyChanges(andTurn) {
    if (busy) return; busy = true
    const accepted = hunkState.map((v, i) => v ? i : -1).filter(i => i >= 0)
    const cnt = accepted.length
    const turnMsg = andTurn ? '，本轮后续自动写入' : ''
    const text = cnt === TOTAL_HUNKS ? \`已接受全部改动，正在写入…\${turnMsg}\`
      : cnt === 0 ? '已拒绝全部改动'
      : \`已接受 \${cnt}/\${TOTAL_HUNKS} 处改动，正在写入…\${turnMsg}\`
    showDone('✓', '#4ec994', text)
    fetch('/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accepted, acceptAll: !!andTurn })
    }).catch(() => {}).finally(() => setTimeout(() => window.close(), 300))
    setTimeout(() => window.close(), 2000)
  }

  function acceptAll(andTurn) {
    for (let i = 0; i < TOTAL_HUNKS; i++) { hunkState[i] = true; applyHunkStyle(i) }
    updateSummary()
    applyChanges(andTurn)
  }

  function rejectAll() {
    if (busy) return; busy = true
    showDone('✕', '#f47067', '已拒绝全部改动')
    fetch('/reject').catch(() => {}).finally(() => setTimeout(() => window.close(), 300))
    setTimeout(() => window.close(), 2000)
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'y' || e.key === 'Y' || e.key === 'Enter') acceptAll(false)
    if (e.key === 'a' || e.key === 'A') acceptAll(true)
    if (e.key === 'n' || e.key === 'N' || e.key === 'Escape') rejectAll()
  })

  window.addEventListener('load', () => {
    const first = L.querySelector('tr.del, tr.add')
    if (first) {
      const off = first.getBoundingClientRect().top + L.scrollTop - 80
      L.scrollTop = R.scrollTop = Math.max(0, off)
    }
  })
</script>
</body>
</html>`
}

// ── Binary diff page ──────────────────────────────────────────────────────────

function buildBinaryHtml(req: DiffRequest): string {
  const isNew = !req.oldContent
  const oldSize = req.oldContent ? Buffer.byteLength(req.oldContent, 'utf8') : 0
  const newSize = Buffer.byteLength(req.newContent, 'utf8')
  const fmtSize = (n: number) => n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`

  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>${esc(req.filePath)} — 二进制文件</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { background: #1e1e1e; color: #d4d4d4; font-family: 'JetBrains Mono', Consolas, monospace; font-size: 13px; display: flex; flex-direction: column; height: 100vh }
  .header { background: #252526; border-bottom: 1px solid #3c3c3c; padding: 10px 14px; display: flex; align-items: center; gap: 8px }
  .tool-name { color: #569cd6; font-weight: 700 }
  .file-path { color: #9cdcfe; flex: 1 }
  .body { flex: 1; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 16px }
  .icon { font-size: 48px; opacity: .5 }
  .title { color: #9e9e9e; font-size: 16px }
  .info { color: #6e6e6e; font-size: 12px }
  .footer { background: #252526; border-top: 1px solid #3c3c3c; padding: 10px 14px; display: flex; align-items: center; gap: 10px }
  .hint { flex: 1; color: #6e6e6e; font-size: 11px }
  .btn { padding: 6px 20px; border: none; border-radius: 4px; font-size: 13px; font-family: inherit; cursor: pointer; font-weight: 600 }
  .btn-accept { background: #0e7a3e; color: #fff }
  .btn-reject { background: #3c3c3c; color: #ccc; border: 1px solid #555 }
</style>
</head>
<body>
<div class="header">
  <span class="tool-name">${esc(req.tool)}</span>
  <span class="file-path">${esc(req.filePath)}</span>
</div>
<div class="body">
  <div class="icon">📦</div>
  <div class="title">二进制文件${isNew ? '（新建）' : '已修改'}</div>
  <div class="info">${isNew ? '' : `修改前: ${fmtSize(oldSize)} &nbsp;→&nbsp; `}修改后: ${fmtSize(newSize)}</div>
  <div class="info" style="color:#4e4e4e">无法显示内容对比</div>
</div>
<div class="footer">
  <span class="hint">接受后将写入文件</span>
  <button class="btn btn-reject" onclick="choose('reject')">拒绝</button>
  <button class="btn btn-accept" onclick="choose('accept')">接受</button>
</div>
<script>
  let busy = false
  function choose(action) {
    if (busy) return; busy = true
    fetch('/' + action).then(() => setTimeout(() => window.close(), 400))
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'y' || e.key === 'Y' || e.key === 'Enter') choose('accept')
    if (e.key === 'n' || e.key === 'N' || e.key === 'Escape') choose('reject')
  })
</script>
</body>
</html>`
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
