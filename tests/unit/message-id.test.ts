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
    const ui = steerMessageId(1797066817679)
    const later = `msg_${((((BigInt(1797066818383) << 12n) + 1n) % (1n << 48n))).toString(16).padStart(12, '0')}`
    expect(ui < later).toBe(true)
    // and after an earlier one
    const earlier = steerMessageId(1797066800000)
    expect(earlier < ui).toBe(true)
  })

  it('keeps ids minted in the same millisecond apart', () => {
    const a = steerMessageId(1797066817679)
    const b = steerMessageId(1797066817679)
    const c = steerMessageId(1797066817679)
    expect(new Set([a, b, c]).size).toBe(3)
    expect(a < b && b < c).toBe(true)
  })
})
