import { History } from './history.js'
import type { Message } from './types.js'

const systemMsg: Message = { role: 'system', content: 'you are helpful' }
const userMsg = (n: number): Message => ({ role: 'user', content: `msg ${n}` })
const assistantMsg = (n: number): Message => ({ role: 'assistant', content: `reply ${n}` })

describe('History', () => {
  test('get() always prepends system prompt', () => {
    const h = new History(systemMsg, 5)
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages.length).toBe(1)
  })

  test('add() and get() return added turn messages after system prompt', () => {
    const h = new History(systemMsg, 5)
    h.add([userMsg(1), assistantMsg(1)])
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages[1]).toEqual(userMsg(1))
    expect(messages[2]).toEqual(assistantMsg(1))
    expect(messages.length).toBe(3)
  })

  test('evicts oldest turn when MAX_TURNS exceeded', () => {
    const h = new History(systemMsg, 2)
    h.add([userMsg(1), assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])
    h.add([userMsg(3), assistantMsg(3)])
    const messages = h.get()
    expect(messages.length).toBe(5)
    expect(messages[1]).toEqual(userMsg(2))
    expect(messages[3]).toEqual(userMsg(3))
  })

  test('system prompt is never evicted', () => {
    const h = new History(systemMsg, 1)
    h.add([userMsg(1), assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages[1]).toEqual(userMsg(2))
  })

  test('needsCompaction() returns false when tokens are low', () => {
    const h = new History(systemMsg, 20)
    h.add([userMsg(1), assistantMsg(1)])
    expect(h.needsCompaction()).toBe(false)
  })

  test('needsCompaction() returns true when content is large', () => {
    const h = new History(systemMsg, 20)
    const bigMsg: Message = { role: 'user', content: 'x'.repeat(120000) }
    h.add([bigMsg])
    expect(h.needsCompaction()).toBe(true)
  })

  test('extractOldTurns() removes oldest half and returns them', () => {
    const h = new History(systemMsg, 20)
    h.add([userMsg(1), assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])
    h.add([userMsg(3), assistantMsg(3)])
    h.add([userMsg(4), assistantMsg(4)])
    const old = h.extractOldTurns()
    expect(old).toHaveLength(2)
    expect(old[0][0]).toEqual(userMsg(1))
    expect(h.get()).not.toContainEqual(userMsg(1))
    expect(h.get()).toContainEqual(userMsg(3))
  })

  test('setSummary() injects summary message after system prompt', () => {
    const h = new History(systemMsg, 20)
    h.add([userMsg(1), assistantMsg(1)])
    h.setSummary('用户讨论了 X 话题')
    const messages = h.get()
    expect(messages[0]).toEqual(systemMsg)
    expect(messages[1].content).toContain('用户讨论了 X 话题')
    expect(messages[1].role).toBe('user')
  })

  test('turn with tool messages is evicted atomically — never split', () => {
    const h = new History(systemMsg, 1)
    const toolCallMsg: Message = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }]
    }
    const toolResultMsg: Message = { role: 'tool', content: 'file content', tool_call_id: 'c1' }
    h.add([userMsg(1), toolCallMsg, toolResultMsg, assistantMsg(1)])
    h.add([userMsg(2), assistantMsg(2)])
    const messages = h.get()
    expect(messages.length).toBe(3)
    expect(messages[1]).toEqual(userMsg(2))
    expect(messages.find(m => m.role === 'tool')).toBeUndefined()
  })
})
