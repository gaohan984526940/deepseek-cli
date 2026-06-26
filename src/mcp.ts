import * as childProcess from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import * as readline from 'node:readline'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface McpServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface McpConfig {
  mcpServers: Record<string, McpServerConfig>
}

export interface McpTool {
  name: string          // prefixed: "serverName__toolName"
  serverName: string
  originalName: string
  description: string
  inputSchema: Record<string, unknown>
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

// ── MCP Client (one per server process) ──────────────────────────────────────

class McpClient {
  private proc: childProcess.ChildProcess
  private rl: readline.Interface
  private pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  readonly serverName: string
  private ready = false
  tools: McpTool[] = []

  constructor(serverName: string, config: McpServerConfig) {
    this.serverName = serverName

    const env = { ...process.env, ...(config.env ?? {}) }
    this.proc = childProcess.spawn(config.command, config.args ?? [], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.rl = readline.createInterface({ input: this.proc.stdout! })
    this.rl.on('line', (line) => this.onLine(line.trim()))

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      // suppress noisy stderr from MCP servers unless DEBUG
      if (process.env.MCP_DEBUG) process.stderr.write(`[mcp:${serverName}] ${chunk}`)
    })

    this.proc.on('exit', (code) => {
      if (process.env.MCP_DEBUG) process.stderr.write(`[mcp:${serverName}] exited ${code}\n`)
      // reject all pending
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server "${serverName}" exited`))
      }
      this.pending.clear()
    })
  }

  private onLine(line: string): void {
    if (!line) return
    let msg: JsonRpcResponse
    try { msg = JSON.parse(line) } catch { return }
    if (msg.id == null) return  // notification — ignore for now
    const handler = this.pending.get(msg.id)
    if (!handler) return
    this.pending.delete(msg.id)
    if (msg.error) handler.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`))
    else handler.resolve(msg.result)
  }

  private send(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params }
      this.pending.set(id, { resolve, reject })
      const line = JSON.stringify(req) + '\n'
      this.proc.stdin!.write(line, (err) => {
        if (err) { this.pending.delete(id); reject(err) }
      })
      // per-request timeout
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`MCP request timeout: ${method}`))
        }
      }, 30000)
    })
  }

  async initialize(): Promise<void> {
    await this.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { roots: {}, sampling: {} },
      clientInfo: { name: 'deepseek-cli', version: '1.0.0' },
    })
    // send initialized notification (no id, no response)
    const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
    this.proc.stdin!.write(notif)
    this.ready = true
  }

  async listTools(): Promise<void> {
    const result = await this.send('tools/list') as { tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> }
    const rawTools = result?.tools ?? []
    this.tools = rawTools.map(t => ({
      name: `${this.serverName}__${t.name}`,
      serverName: this.serverName,
      originalName: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    }))
  }

  async callTool(originalName: string, args: Record<string, unknown>): Promise<string> {
    if (!this.ready) throw new Error(`MCP server "${this.serverName}" not initialized`)
    const result = await this.send('tools/call', { name: originalName, arguments: args }) as {
      content?: Array<{ type: string; text?: string }>
      isError?: boolean
    }
    const parts = (result?.content ?? [])
      .filter(c => c.type === 'text')
      .map(c => c.text ?? '')
    const text = parts.join('\n') || '(无输出)'
    if (result?.isError) throw new Error(text)
    return text
  }

  close(): void {
    try { this.proc.stdin?.end(); this.proc.kill() } catch { /* ignore */ }
  }
}

// ── Manager — holds all active MCP clients ────────────────────────────────────

const MCP_CONFIG_PATH = path.join(os.homedir(), '.deepseek-cli', 'mcp.json')

const clients = new Map<string, McpClient>()
let allMcpTools: McpTool[] = []
let initialized = false

export function getMcpConfigPath(): string { return MCP_CONFIG_PATH }

export function loadMcpConfig(): McpConfig | null {
  try {
    if (!fs.existsSync(MCP_CONFIG_PATH)) return null
    return JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, 'utf8')) as McpConfig
  } catch {
    return null
  }
}

export function saveMcpConfig(cfg: McpConfig): void {
  const dir = path.dirname(MCP_CONFIG_PATH)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8')
}

// Connect to all configured MCP servers and collect their tools
export async function initMcp(): Promise<{ tools: McpTool[]; errors: string[] }> {
  if (initialized) return { tools: allMcpTools, errors: [] }
  initialized = true

  const config = loadMcpConfig()
  if (!config || Object.keys(config.mcpServers).length === 0) {
    return { tools: [], errors: [] }
  }

  const errors: string[] = []

  await Promise.all(
    Object.entries(config.mcpServers).map(async ([name, cfg]) => {
      try {
        const client = new McpClient(name, cfg)
        await client.initialize()
        await client.listTools()
        clients.set(name, client)
        allMcpTools.push(...client.tools)
      } catch (err) {
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  )

  return { tools: allMcpTools, errors }
}

export function getMcpTools(): McpTool[] { return allMcpTools }

// Call an MCP tool by its prefixed name "serverName__toolName"
export async function callMcpTool(prefixedName: string, args: Record<string, unknown>): Promise<string> {
  const sep = prefixedName.indexOf('__')
  if (sep === -1) throw new Error(`Invalid MCP tool name: ${prefixedName}`)
  const serverName = prefixedName.slice(0, sep)
  const toolName = prefixedName.slice(sep + 2)
  const client = clients.get(serverName)
  if (!client) throw new Error(`MCP server "${serverName}" not connected`)
  return client.callTool(toolName, args)
}

export function closeMcp(): void {
  for (const client of clients.values()) client.close()
  clients.clear()
  allMcpTools = []
  initialized = false
}
