import * as readline from 'node:readline'
import { getAtToken, getPathCompletions } from './atfile.js'

// Display width of a string (CJK and full-width chars count as 2 columns)
function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      (cp >= 0x1100 && cp <= 0x115F) ||
      (cp >= 0x2E80 && cp <= 0x303E) ||
      (cp >= 0x3041 && cp <= 0x33BF) ||
      (cp >= 0x33FF && cp <= 0xA4CF) ||
      (cp >= 0xA960 && cp <= 0xA97F) ||
      (cp >= 0xAC00 && cp <= 0xD7FF) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE10 && cp <= 0xFE1F) ||
      (cp >= 0xFE30 && cp <= 0xFE6F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) ||
      (cp >= 0xFFE0 && cp <= 0xFFE6) ||
      (cp >= 0x1B000 && cp <= 0x1B0FF) ||
      (cp >= 0x1F300 && cp <= 0x1F9FF) ||
      (cp >= 0x20000 && cp <= 0x2FFFD) ||
      (cp >= 0x30000 && cp <= 0x3FFFD)
    ) {
      w += 2
    } else {
      w += 1
    }
  }
  return w
}

export interface Command {
  name: string
  description: string
}

const ESC = '\x1b'
const CLEAR_LINE = '\x1b[2K\r'

type MenuItem = { label: string; description: string; insert: string }

// Input history shared across readInput calls (session-scoped)
const inputHistory: string[] = []

export function readInput(commands: Command[], cwd: string, statusLine?: string): Promise<string> {
  return new Promise((resolve) => {
    const isTTY = process.stdin.isTTY

    if (!isTTY) {
      const rl = readline.createInterface({ input: process.stdin })
      rl.once('line', (line) => { rl.close(); resolve(line) })
      return
    }

    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)

    let input = ''
    let cursor = 0   // JS string index (code unit offset, same unit as String.length)
    let menuIndex = -1
    let menuVisible = false
    let menuItems: MenuItem[] = []

    // History navigation
    let historyIndex = -1
    let savedInput = ''

    // Last paste timestamp for paste detection
    let lastKeyTime = 0

    // IME composition buffer: when we see backspaces followed quickly by chars,
    // it's an IME committing a candidate. Buffer the backspaces and apply atomically.
    let imeBackspaceCount = 0
    let imeBackspaceTimer: ReturnType<typeof setTimeout> | null = null
    const IME_DEBOUNCE_MS = 30  // IME events arrive within ~10ms of each other

    function inputLines(): string[] {
      return input.split('\n')
    }

    // Total rendered lines = top border + input lines + bottom border + status? + menu
    function totalRenderedLines(): number {
      return 1 + inputLines().length + 1 + (statusLine ? 1 : 0) + (menuVisible ? menuItems.length : 0)
    }

    function buildMenu(): MenuItem[] {
      const lastLine = inputLines().at(-1) ?? ''

      // @file completion
      const atToken = getAtToken(lastLine)
      if (atToken !== null) {
        return getPathCompletions(atToken, cwd).map(c => ({
          label: `@${c}`,
          description: '',
          insert: c,
        }))
      }

      // /command completion (only on first line, no newlines)
      if (input.startsWith('/') && !input.includes('\n')) {
        const q = input.toLowerCase()
        return commands
          .filter(c => c.name.startsWith(q))
          .map(c => ({ label: c.name, description: c.description, insert: c.name }))
      }

      // Plain path completion: word before cursor looks like a path
      const beforeCursor = input.slice(0, cursor)
      const pathMatch = beforeCursor.match(/((?:\.{1,2}\/|\/|~\/)?[\w./\\-]*)$/)
      const pathToken = pathMatch?.[1] ?? ''
      if (pathToken.length > 0 && (pathToken.startsWith('.') || pathToken.startsWith('/') || pathToken.includes('/'))) {
        return getPathCompletions(pathToken, cwd).map(c => ({
          label: c,
          description: '',
          insert: c,
        }))
      }

      return []
    }

    // Apply a plain-path completion (replaces the path token before cursor)
    function applyPathCompletion(item: MenuItem): void {
      const beforeCursor = input.slice(0, cursor)
      const pathMatch = beforeCursor.match(/((?:\.{1,2}\/|\/|~\/)?[\w./\\-]*)$/)
      const pathToken = pathMatch?.[1] ?? ''
      const start = cursor - pathToken.length
      input = input.slice(0, start) + item.insert + input.slice(cursor)
      cursor = start + item.insert.length
    }

    function hr(): string {
      const width = process.stdout.columns ?? 80
      return `\x1b[2m${'─'.repeat(width)}\x1b[0m`
    }

    // Which line/col the cursor is on within the input
    function cursorPosition(): { line: number; col: number } {
      const before = input.slice(0, cursor)
      const parts = before.split('\n')
      return { line: parts.length - 1, col: parts.at(-1)!.length }
    }

    // Build display rows: top border, input lines, bottom border, status?, menu items
    function buildRows(): string[] {
      const lines = inputLines()
      const rows: string[] = []
      rows.push(hr())
      for (let i = 0; i < lines.length; i++) {
        rows.push((i === 0 ? '> ' : '  ') + lines[i])
      }
      rows.push(hr())
      if (statusLine) rows.push(`\x1b[2m${statusLine}\x1b[0m`)
      if (menuVisible && menuItems.length > 0) {
        for (let i = 0; i < menuItems.length; i++) {
          const sel = i === menuIndex
          const pfx = sel ? '❯ ' : '  '
          const lbl = sel ? `\x1b[1;36m${menuItems[i].label}\x1b[0m` : `\x1b[36m${menuItems[i].label}\x1b[0m`
          const dsc = menuItems[i].description ? `  \x1b[90m${menuItems[i].description}\x1b[0m` : ''
          rows.push(`${pfx}${lbl}${dsc}`)
        }
      }
      return rows
    }

    // Row index (in buildRows output) of the cursor line
    function cursorRowIndex(): number {
      return 1 + cursorPosition().line  // row 0 = top border
    }

    // Paint rows from current position (top border row), leave cursor at correct position
    function paintRows(rows: string[]): void {
      const { col } = cursorPosition()
      const cursorRow = cursorRowIndex()

      for (let i = 0; i < rows.length; i++) {
        process.stdout.write(CLEAR_LINE + rows[i])
        if (i < rows.length - 1) process.stdout.write('\n')
      }
      // Move cursor back up to cursor line
      const rowsBelow = rows.length - 1 - cursorRow
      if (rowsBelow > 0) process.stdout.write(`${ESC}[${rowsBelow}A`)
      // Position cursor at correct column (prefix '> ' or '  ' = 2 display cols)
      const currentLine = inputLines()[cursorPosition().line] ?? ''
      const colText = currentLine.slice(0, col)
      process.stdout.write(`\r${ESC}[${2 + displayWidth(colText)}C`)
    }

    function renderFromTop(): void {
      paintRows(buildRows())
    }

    function render(): void {
      // Move up from cursor line to top border
      const upToTop = cursorRowIndex()
      if (upToTop > 0) process.stdout.write(`${ESC}[${upToTop}A`)
      paintRows(buildRows())
    }

    function clearAll(): void {
      const rows = buildRows()
      const upToTop = cursorRowIndex()
      if (upToTop > 0) process.stdout.write(`${ESC}[${upToTop}A`)
      for (let i = 0; i < rows.length; i++) {
        process.stdout.write(CLEAR_LINE)
        if (i < rows.length - 1) process.stdout.write('\n')
      }
      if (rows.length > 1) process.stdout.write(`${ESC}[${rows.length - 1}A`)
      process.stdout.write(CLEAR_LINE)
    }

    function applySelection(): void {
      const item = menuItems[menuIndex]
      if (!item) return
      const lines = inputLines()
      const lastLine = lines.at(-1) ?? ''
      const atToken = getAtToken(lastLine)
      if (atToken !== null) {
        // @file completion
        const atPos = lastLine.lastIndexOf('@')
        lines[lines.length - 1] = lastLine.slice(0, atPos + 1) + item.insert
        input = lines.join('\n')
        cursor = input.length
      } else if (item.label === item.insert && item.insert.includes('/')) {
        // Plain path completion
        applyPathCompletion(item)
      } else {
        // /command completion
        input = item.insert
        cursor = input.length
      }
    }

    function updateMenu(newItems: MenuItem[], newIndex: number): void {
      clearAll()
      menuItems = newItems
      menuIndex = newIndex
      menuVisible = menuItems.length > 0
      renderFromTop()
    }

    function finish(value: string): void {
      // Move cursor to end of input before clearing
      cursor = input.length
      clearAll()
      // Print submitted input so it stays visible on screen
      if (value.trim()) {
        process.stdout.write(`\x1b[2m> ${value.replace(/\n/g, '\n  ')}\x1b[0m\n`)
        if (inputHistory[0] !== value) inputHistory.unshift(value)
      }
      process.stdout.write('\n')
      process.stdin.setRawMode(false)
      process.stdin.removeListener('keypress', onKey)
      resolve(value)
    }

    function onKey(_: unknown, key: { name: string; ctrl: boolean; meta: boolean; sequence: string }): void {
      if (!key) return

      if (key.ctrl && key.name === 'c') {
        cursor = input.length
        clearAll()
        process.stdout.write('\n')
        process.stdin.setRawMode(false)
        process.stdin.removeListener('keypress', onKey)
        process.kill(process.pid, 'SIGINT')
        return
      }

      // ── Cursor movement ──────────────────────────────────────────────
      if (key.name === 'left') {
        if (cursor > 0) {
          // Step back one Unicode code point (handle surrogate pairs)
          const before = input.slice(0, cursor)
          const cp = [...before].at(-1) ?? ''
          cursor -= cp.length || 1
          render()
        }
        return
      }
      if (key.name === 'right') {
        if (cursor < input.length) {
          // Step forward one Unicode code point (handle surrogate pairs)
          const cp = [...input.slice(cursor)][0] ?? ''
          cursor += cp.length || 1
          render()
        }
        return
      }
      if (key.ctrl && key.name === 'left') {
        // Jump to start of previous word
        let i = cursor - 1
        while (i > 0 && /\s/.test(input[i]!)) i--
        while (i > 0 && !/\s/.test(input[i - 1]!)) i--
        cursor = i
        render()
        return
      }
      if (key.ctrl && key.name === 'right') {
        // Jump to end of next word
        let i = cursor
        while (i < input.length && /\s/.test(input[i]!)) i++
        while (i < input.length && !/\s/.test(input[i]!)) i++
        cursor = i
        render()
        return
      }

      if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
        // Move to start of current line
        const before = input.slice(0, cursor)
        const lineStart = before.lastIndexOf('\n') + 1
        cursor = lineStart
        render()
        return
      }
      if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
        // Move to end of current line
        const after = input.slice(cursor)
        const lineEnd = after.indexOf('\n')
        cursor = lineEnd === -1 ? input.length : cursor + lineEnd
        render()
        return
      }
      if (key.ctrl && key.name === 'u') {
        // Delete from cursor to start of current line
        const before = input.slice(0, cursor)
        const lineStart = before.lastIndexOf('\n') + 1
        input = input.slice(0, lineStart) + input.slice(cursor)
        cursor = lineStart
        const items = buildMenu()
        updateMenu(items, items.length > 0 ? 0 : -1)
        return
      }
      if (key.ctrl && key.name === 'w') {
        // Delete word before cursor
        if (cursor === 0) return
        let i = cursor - 1
        while (i > 0 && input[i] === ' ') i--
        while (i > 0 && input[i - 1] !== ' ' && input[i - 1] !== '\n') i--
        input = input.slice(0, i) + input.slice(cursor)
        cursor = i
        const items = buildMenu()
        updateMenu(items, items.length > 0 ? 0 : -1)
        return
      }

      // ── Enter ────────────────────────────────────────────────────────
      if (key.name === 'return') {
        if (key.meta) {
          historyIndex = -1
          input = input.slice(0, cursor) + '\n' + input.slice(cursor)
          cursor++
          updateMenu([], -1)
          return
        }

        if (menuVisible && menuIndex >= 0) {
          applySelection()
        }

        const lastLine = inputLines().at(-1) ?? ''
        const atToken = getAtToken(lastLine)
        if (atToken !== null && (atToken === '' || atToken.endsWith('/') || atToken.endsWith('\\'))) {
          const items = buildMenu()
          updateMenu(items, items.length > 0 ? 0 : -1)
          return
        }

        finish(input)
        return
      }

      // ── History / menu navigation ─────────────────────────────────────
      if (key.name === 'up') {
        if (menuVisible && menuItems.length > 0) {
          updateMenu(menuItems, menuIndex <= 0 ? menuItems.length - 1 : menuIndex - 1)
        } else if (input.includes('\n')) {
          // Multi-line: move cursor up one line, preserving column
          const { line: curLine, col } = cursorPosition()
          if (curLine > 0) {
            const lines = inputLines()
            const prevLine = lines[curLine - 1]
            const targetCol = Math.min(col, prevLine.length)
            const before = lines.slice(0, curLine - 1).join('\n')
            cursor = (before ? before.length + 1 : 0) + targetCol
            render()
          }
        } else if (inputHistory.length > 0) {
          if (historyIndex === -1) savedInput = input
          historyIndex = Math.min(historyIndex + 1, inputHistory.length - 1)
          input = inputHistory[historyIndex]
          cursor = input.length
          updateMenu([], -1)
        }
        return
      }

      if (key.name === 'down') {
        if (menuVisible && menuItems.length > 0) {
          updateMenu(menuItems, menuIndex >= menuItems.length - 1 ? 0 : menuIndex + 1)
        } else if (input.includes('\n')) {
          // Multi-line: move cursor down one line, preserving column
          const { line: curLine, col } = cursorPosition()
          const lines = inputLines()
          if (curLine < lines.length - 1) {
            const nextLine = lines[curLine + 1]
            const targetCol = Math.min(col, nextLine.length)
            const before = lines.slice(0, curLine).join('\n')
            cursor = before.length + 1 + targetCol
            render()
          }
        } else if (historyIndex >= 0) {
          historyIndex--
          input = historyIndex >= 0 ? inputHistory[historyIndex] : savedInput
          cursor = input.length
          updateMenu([], -1)
        }
        return
      }

      if (key.name === 'tab') {
        const items = buildMenu()
        const newIndex = items.length > 0 ? (menuIndex + 1) % items.length : -1
        updateMenu(items, newIndex)
        return
      }

      if (key.name === 'escape') {
        updateMenu([], -1)
        return
      }

      // ── Backspace / delete ────────────────────────────────────────────
      if (key.name === 'backspace') {
        historyIndex = -1

        // Buffer backspaces — if more chars arrive within IME_DEBOUNCE_MS,
        // it's an IME committing a word (it deletes the pinyin then inserts hanzi).
        imeBackspaceCount++
        if (imeBackspaceTimer) clearTimeout(imeBackspaceTimer)
        imeBackspaceTimer = setTimeout(() => {
          // No chars followed — apply buffered backspaces as normal deletions
          imeBackspaceTimer = null
          let count = imeBackspaceCount
          imeBackspaceCount = 0
          while (count-- > 0 && cursor > 0) {
            const before = input.slice(0, cursor)
            const lastChar = [...before].at(-1) ?? ''
            const charLen = lastChar.length || 1
            input = input.slice(0, cursor - charLen) + input.slice(cursor)
            cursor -= charLen
          }
          const items = buildMenu()
          updateMenu(items, items.length > 0 ? 0 : -1)
        }, IME_DEBOUNCE_MS)
        return
      }

      // ── Printable / paste ─────────────────────────────────────────────
      if (key.sequence && !key.ctrl && !key.meta) {
        historyIndex = -1
        const now = Date.now()
        const isPaste = key.sequence.length > 1 || (now - lastKeyTime < 20 && key.sequence === '\r')
        lastKeyTime = now

        const text = isPaste
          ? key.sequence.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
          : key.sequence

        // If there are pending IME backspaces, cancel them — this char is the IME output.
        // The backspaces were deleting the pinyin in the IME's own buffer, not our input.
        if (imeBackspaceCount > 0 && imeBackspaceTimer) {
          clearTimeout(imeBackspaceTimer)
          imeBackspaceTimer = null
          imeBackspaceCount = 0
        }

        input = input.slice(0, cursor) + text + input.slice(cursor)
        cursor += text.length

        // Paste: close menu, just redraw. Single char: check menu.
        if (isPaste) {
          menuVisible = false
          menuItems = []
          menuIndex = -1
          render()
        } else {
          const items = buildMenu()
          updateMenu(items, items.length > 0 ? 0 : -1)
        }
      }
    }

    renderFromTop()
    process.stdin.on('keypress', onKey)
  })
}
