// Simple terminal Markdown renderer
// Handles: headings, bold, italic, inline code, code blocks, lists, hr

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const ITALIC = '\x1b[3m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const GREEN = '\x1b[32m'
const BG_DARK = '\x1b[48;5;236m'

export function renderMarkdown(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let inCode = false
  let codeLang = ''
  let codeLines: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // Code block fence
    if (line.trimStart().startsWith('```')) {
      if (!inCode) {
        inCode = true
        codeLang = line.trim().slice(3).trim()
        codeLines = []
      } else {
        // End of code block — render collected lines
        const langLabel = codeLang ? `${DIM}${codeLang}${RESET}\n` : ''
        const width = process.stdout.columns ?? 80
        const bar = `${DIM}${'─'.repeat(width)}${RESET}`
        const body = codeLines.map(l => `${BG_DARK}${CYAN}${l}${RESET}`).join('\n')
        out.push(`${bar}\n${langLabel}${body}\n${bar}`)
        inCode = false
        codeLang = ''
        codeLines = []
      }
      continue
    }

    if (inCode) {
      codeLines.push(line)
      continue
    }

    // Headings
    const h3 = line.match(/^### (.+)/)
    const h2 = line.match(/^## (.+)/)
    const h1 = line.match(/^# (.+)/)
    if (h1) { out.push(`\n${BOLD}${YELLOW}${h1[1]}${RESET}\n`); continue }
    if (h2) { out.push(`\n${BOLD}${h2[1]}${RESET}`); continue }
    if (h3) { out.push(`${BOLD}${DIM}${h3[1]}${RESET}`); continue }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      const width = process.stdout.columns ?? 80
      out.push(`${DIM}${'─'.repeat(width)}${RESET}`)
      continue
    }

    // List items
    const ul = line.match(/^(\s*)([-*+]) (.+)/)
    if (ul) {
      out.push(`${ul[1]}${DIM}•${RESET} ${inlineRender(ul[3])}`)
      continue
    }
    const ol = line.match(/^(\s*)(\d+\.) (.+)/)
    if (ol) {
      out.push(`${ol[1]}${DIM}${ol[2]}${RESET} ${inlineRender(ol[3])}`)
      continue
    }

    // Blockquote
    const bq = line.match(/^> (.+)/)
    if (bq) {
      out.push(`${DIM}│ ${inlineRender(bq[1])}${RESET}`)
      continue
    }

    // Normal line with inline formatting
    out.push(inlineRender(line))
  }

  // Unclosed code block
  if (inCode && codeLines.length > 0) {
    out.push(codeLines.map(l => `${CYAN}${l}${RESET}`).join('\n'))
  }

  return out.join('\n')
}

function inlineRender(text: string): string {
  return text
    // Bold+italic ***text***
    .replace(/\*\*\*(.+?)\*\*\*/g, `${BOLD}${ITALIC}$1${RESET}`)
    // Bold **text**
    .replace(/\*\*(.+?)\*\*/g, `${BOLD}$1${RESET}`)
    // Italic *text*
    .replace(/\*(.+?)\*/g, `${ITALIC}$1${RESET}`)
    // Inline code `code`
    .replace(/`([^`]+)`/g, `${CYAN}$1${RESET}`)
    // Strikethrough ~~text~~
    .replace(/~~(.+?)~~/g, `${DIM}$1${RESET}`)
    // Links [text](url) → just show text dimly with url
    .replace(/\[(.+?)\]\((.+?)\)/g, `$1 ${DIM}($2)${RESET}`)
    // Bold with __text__
    .replace(/__(.+?)__/g, `${BOLD}$1${RESET}`)
}
