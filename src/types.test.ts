// Types are structural — test that they compile correctly via type assertions
import type { Message, ToolCall, Tool } from './types.js'

// If this file compiles, types are correct
const msg: Message = { role: 'user', content: 'hello' }
const toolMsg: Message = { role: 'tool', content: 'result', tool_call_id: 'call_1' }
const assistantMsg: Message = {
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
}

// Dummy test so Jest doesn't complain about empty suite
test('types compile', () => {
  expect(msg.role).toBe('user')
  expect(toolMsg.tool_call_id).toBe('call_1')
  expect(assistantMsg.tool_calls?.length).toBe(1)
})
