const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const INTERVAL = 80

export class Spinner {
  private timer: ReturnType<typeof setInterval> | null = null
  private frame = 0
  private active = false

  start(): void {
    if (this.active) return
    this.active = true
    this.frame = 0
    process.stdout.write(FRAMES[0])
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % FRAMES.length
      // Move cursor back 1 char and overwrite
      process.stdout.write('\x1b[1D' + FRAMES[this.frame])
    }, INTERVAL)
  }

  stop(): void {
    if (!this.active) return
    this.active = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    // Erase the spinner character
    process.stdout.write('\x1b[1D \x1b[1D')
  }
}
