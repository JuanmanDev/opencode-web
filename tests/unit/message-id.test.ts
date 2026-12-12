import { describe, expect, it } from 'vitest'
import { steerMessageId } from '../../app/utils/messageId'

describe('client-chosen message ids', () => {
  it('uses opencode\'s ascending 12-hex format', () => {
    const id = steerMessageId(1797066817679)
    expect(id).toMatch(/^msg_[0-9a-f]{12}$/)
    // ((ms << 12) + seq) mod 2^48, the same encoding opencode mints
    expect(id).toBe('msg_26987808f001')
  })

  it('sorts by creation time, before a later native id', () => {
    const base = 1797066817679
    const ui = steerMessageId(base)
    const native = (ms: number) =>
      `msg_${(((BigInt(ms) << 12n) + 1n) % (1n << 48n)).toString(16).padStart(12, '0')}`
    expect(ui < native(base + 1000)).toBe(true)
    expect(native(base - 1000) < ui).toBe(true)
  })

  it('keeps ids minted in the same millisecond apart', () => {
    const a = steerMessageId(1797066817679)
    const b = steerMessageId(1797066817679)
    const c = steerMessageId(1797066817679)
    expect(new Set([a, b, c]).size).toBe(3)
    expect(a < b && b < c).toBe(true)
  })

  it('never moves backwards when the clock does', () => {
    const a = steerMessageId(1797066817679)
    // the clock steps back a millisecond: the id must still sort after `a`
    const b = steerMessageId(1797066817678)
    const c = steerMessageId(1797066817000)
    expect(b > a).toBe(true)
    expect(c > b).toBe(true)
    // and forward again once the clock catches up
    expect(steerMessageId(1797066817680) > c).toBe(true)
  })

  it('rolls the timestamp over instead of reusing an id after 4095 in one ms', () => {
    const base = 1797066817679
    const ids: string[] = []
    for (let i = 0; i < 4100; i++) ids.push(steerMessageId(base))
    expect(new Set(ids).size).toBe(ids.length)
    expect([...ids].sort()).toEqual(ids)
    // the overflow took the next millisecond rather than wrapping the counter
    expect(ids[ids.length - 1]!.slice(4, 16) > ids[0]!.slice(4, 16)).toBe(true)
  })
})
