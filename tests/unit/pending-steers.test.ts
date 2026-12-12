import { describe, expect, it } from 'vitest'
import { ref } from 'vue'

// The session page's pending-steer bookkeeping, reduced to its data flow: rows
// are identified by `key`, admitted prompts carry their inbox id, and delivery
// is recognised by the user message id (= the inbox id).
interface PendingSteer { key: string; inboxID?: string; text: string; files: number }

function makeHarness() {
  const pendingSteers = ref<PendingSteer[]>([])
  const claimingSteers: string[] = []

  function pendingKey(inboxID: string) {
    if (!claimingSteers.length) return inboxID
    const attached = pendingSteers.value.find((p) => p.inboxID === inboxID)
    if (attached) return attached.key
    return claimingSteers.shift() ?? inboxID
  }

  function dropDeliveredSteer(inboxID: unknown) {
    if (typeof inboxID !== 'string' || !inboxID) return
    pendingSteers.value = pendingSteers.value.filter((p) => p.inboxID !== inboxID)
  }

  return {
    pendingSteers,
    claimingSteers,
    send(text: string) {
      const key = `local-steer-${pendingSteers.value.length + 1}-${Math.random()}`
      pendingSteers.value.push({ key, text, files: 0 })
      claimingSteers.push(key)
      return key
    },
    queued(inboxID: string, text: string) {
      const already = pendingSteers.value.find((p) => p.inboxID === inboxID)
      const local = pendingSteers.value.find((p) => !p.inboxID && p.key === pendingKey(inboxID))
      const patch = { inboxID, text, files: 0 }
      if (already) Object.assign(already, patch)
      else if (local) Object.assign(local, patch)
      else pendingSteers.value.push({ key: inboxID, ...patch })
    },
    delivered: dropDeliveredSteer,
    failed(key: string) {
      pendingSteers.value = pendingSteers.value.filter((p) => p.key !== key)
      const queued = claimingSteers.indexOf(key)
      if (queued >= 0) claimingSteers.splice(queued, 1)
    },
    recall(key: string) {
      pendingSteers.value = pendingSteers.value.filter((p) => p.key !== key)
      const queued = claimingSteers.indexOf(key)
      if (queued >= 0) claimingSteers.splice(queued, 1)
    }
  }
}

describe('pending steers', () => {
  it('links an admitted steer to its optimistic row', () => {
    const h = makeHarness()
    const key = h.send('look at the tests first')
    h.queued('msg_1', 'look at the tests first')
    expect(h.pendingSteers.value).toHaveLength(1)
    expect(h.pendingSteers.value[0]).toMatchObject({ key, inboxID: 'msg_1' })
  })

  it('does not attach to a row whose text merely matches an older message', () => {
    const h = makeHarness()
    h.queued('msg_old', 'Continue.')
    h.queued('msg_old2', 'Continue.')
    const key = h.send('Continue.')
    h.queued('msg_new', 'Continue.')
    const row = h.pendingSteers.value.find((p) => p.key === key)!
    expect(row.inboxID).toBe('msg_new')
    // the two earlier messages stay untouched
    expect(h.pendingSteers.value.filter((p) => p.inboxID === 'msg_old')).toHaveLength(1)
  })

  it('removes a row when its message lands, matching ids not text', () => {
    const h = makeHarness()
    h.queued('msg_a', 'Continue.')
    h.send('Continue.')
    h.queued('msg_b', 'Continue.')
    h.delivered('msg_a')
    expect(h.pendingSteers.value.map((p) => p.inboxID)).toEqual(['msg_b'])
  })

  it('keeps rows that have no inbox id yet when the transcript arrives', () => {
    const h = makeHarness()
    h.send('not admitted yet')
    h.delivered('msg_something_else')
    h.delivered(undefined)
    expect(h.pendingSteers.value).toHaveLength(1)
  })

  it('drops a failed row by key, not by object identity', () => {
    const h = makeHarness()
    const key = h.send('will be refused')
    h.failed(key)
    expect(h.pendingSteers.value).toHaveLength(0)
    expect(h.claimingSteers).toHaveLength(0)
  })

  it('hands concurrent steers their own rows in send order', () => {
    const h = makeHarness()
    const a = h.send('first')
    const b = h.send('second')
    h.queued('msg_1', 'first')
    h.queued('msg_2', 'second')
    expect(h.pendingSteers.value.find((p) => p.key === a)?.inboxID).toBe('msg_1')
    expect(h.pendingSteers.value.find((p) => p.key === b)?.inboxID).toBe('msg_2')
  })

  it('does not hand a second row to a replayed queued event', () => {
    const h = makeHarness()
    h.send('only one')
    h.queued('msg_1', 'only one')
    h.queued('msg_1', 'only one')
    expect(h.pendingSteers.value).toHaveLength(1)
  })
})
