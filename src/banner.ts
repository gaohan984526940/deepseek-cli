const CYAN = '\x1b[36m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'

const LOGO = `
  ██████╗ ███████╗███████╗██████╗ ███████╗███████╗███████╗██╗  ██╗
  ██╔══██╗██╔════╝██╔════╝██╔══██╗██╔════╝██╔════╝██╔════╝██║ ██╔╝
  ██║  ██║█████╗  █████╗  ██████╔╝███████╗█████╗  █████╗  █████╔╝
  ██║  ██║██╔══╝  ██╔══╝  ██╔═══╝ ╚════██║██╔══╝  ██╔══╝  ██╔═██╗
  ██████╔╝███████╗███████╗██║     ███████║███████╗███████╗██║  ██╗
  ╚═════╝ ╚══════╝╚══════╝╚═╝     ╚══════╝╚══════╝╚══════╝╚═╝  ╚═╝`

export function printBanner(version: string, model: string): void {
  process.stdout.write('\n')
  process.stdout.write(CYAN + BOLD + LOGO + RESET + '\n')
  process.stdout.write('\n')
  process.stdout.write(`  ${BOLD}DeepSeek CLI${RESET}  ${DIM}v${version}${RESET}  ${CYAN}${model}${RESET}\n`)
  process.stdout.write('\n')
  process.stdout.write(`  ${DIM}/exit${RESET}    退出        `)
  process.stdout.write(`${DIM}/clear${RESET}   清除历史\n`)
  process.stdout.write(`  ${DIM}/model${RESET}   切换模型     `)
  process.stdout.write(`${DIM}/status${RESET}  查看状态\n`)
  process.stdout.write(`  ${DIM}/init${RESET}    重新生成规则 `)
  process.stdout.write(`${DIM}@文件${RESET}   引用文件\n`)
  process.stdout.write(`  ${DIM}Ctrl+C${RESET}  中断输出\n`)
  process.stdout.write('\n')
}
