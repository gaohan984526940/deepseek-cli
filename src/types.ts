export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface ToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string  // JSON string
  }
}

export interface Message {
  role: Role
  content: string | null
  tool_calls?: ToolCall[]   // assistant messages only
  tool_call_id?: string     // tool messages only
}

export interface Tool {
  name: string
  description: string
  parameters: object        // JSON Schema object
  execute: (params: Record<string, string>) => Promise<string>
}

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export interface StreamResult {
  textContent: string
  reasoningContent: string
  toolCalls: ToolCall[]
  usage: Usage | null
}
