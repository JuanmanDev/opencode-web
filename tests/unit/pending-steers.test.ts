import { describe, expect, it } from 'vitest'
import { ref } from 'vue'

// The session page's pending-steer bookkeeping, reduced to its data flow.
// A row's `key` is the message id chosen when sending, and every inbox event
// echoes that id back, so correlation never depends on send order or text.
interface PendingSteer {
  key: string
  inboxID?: string
  text: string
  files: number
  payload: { text: string; files?: Array<{ mime: string; filename: string; url: string }> }
}

function makeHarness() {
  const pendingSteers = ref<PendingSteer[]>([])
  const recalledSteers = new Set<string>()
  let seq = 0

  function forget(key: string) {
    pendingSteers.value = pendingSteers.value.filter((p) => p.key !== key)
  }

  return {
    pendingSteers,
    recalledSteers,
    /** Send a steer; returns the client-chosen message id. */
    send(text: string, files?: PendingSteer['payload']['files']) {
      const key = `msg_web${(++seq).toString(36)}`
      pendingSteers.value.push({ key, text, files: files?.length || 0, payload: { text, files } })
      return key
    },
    /** `prompt.queued`: the server echoes the id we sent. */
    queued(inboxID: string, text: string) {
      if (recalledSteers.delete(inboxID)) return 'cancelled'
      const patch = { inboxID, text, files: 0 }
      const row = pendingSteers.value.find((p) => p.key === inboxID)
      if (row) Object.assign(row, patch)
      else pendingSteers.value.push({ key: inboxID, ...patch, payload: { text } })
      return 'shown'
    },
    /** A steer landing in the transcript, or `prompt.delivered`/`dequeued`. */
    delivered(messageID: unknown) {
      if (typeof messageID !== 'string' || !messageID) return
      // the transcript uses the id the prompt was sent with: an unadmitted row
      // (no inbox on 1.18/1.19) is delivered by the message landing too
      pendingSteers.value = pendingSteers.value.filter(
        (p) => p.key !== messageID && p.inboxID !== messageID
      )
    },
    /** The POST failed. */
    failed(key: string) {
      const row = pendingSteers.value.find((p) => p.key === key)
      if (row?.inboxID) recalledSteers.delete(key)
      else { forget(key); recalledSteers.delete(key) }
    },
    async recall(key: string, cancelFails = false) {
      const row = pendingSteers.value.find((p) => p.key === key)!
      if (!row.inboxID) {
        recalledSteers.add(key)
        forget(key)
        return { seeded: row.payload, rowKept: false }
      }
      if (cancelFails) return { seeded: null, rowKept: pendingSteers.value.some((p) => p.key === key) }
      forget(key)
      return { seeded: row.payload, rowKept: false }
    }
  }
}

describe('pending steers', () => {
  it('links an admitted steer to its optimistic row by the id it sent', () => {
    const h = makeHarness()
    const key = h.send('look at the tests first')
    h.queued(key, 'look at the tests first')
    expect(h.pendingSteers.value).toHaveLength(1)
    expect(h.pendingSteers.value[0]).toMatchObject({ key, inboxID: key })
  })

  it('keeps identical prompts apart', () => {
    const h = makeHarness()
    const a = h.send('Continue.')
    const b = h.send('Continue.')
    h.queued(a, 'Continue.')
    h.queued(b, 'Continue.')
    expect(h.pendingSteers.value).toHaveLength(2)
    expect(h.pendingSteers.value.map((p) => p.inboxID)).toEqual([a, b])
  })

  it('correlates admissions even when they arrive out of order', () => {
    const h = makeHarness()
    const a = h.send('first')
    const b = h.send('second')
    // B is admitted before A: FIFO would have given B's id to A's row
    h.queued(b, 'second')
    h.queued(a, 'first')
    expect(h.pendingSteers.value.find((p) => p.key === a)?.inboxID).toBe(a)
    expect(h.pendingSteers.value.find((p) => p.key === b)?.inboxID).toBe(b)
    // B delivering must not take A's row with it
    h.delivered(b)
    expect(h.pendingSteers.value.map((p) => p.key)).toEqual([a])
  })

  it('removes a row when its message lands, matching ids not text', () => {
    const h = makeHarness()
    const a = h.send('Continue.')
    const b = h.send('Continue.')
    h.queued(a, 'Continue.')
    h.queued(b, 'Continue.')
    h.delivered(a)
    expect(h.pendingSteers.value.map((p) => p.inboxID)).toEqual([b])
  })

  it('clears a row whose message lands even when no inbox event ever came', () => {
    const h = makeHarness()
    // 1.18/1.19: no inbox, so `prompt.queued`/`delivered` never arrive. The
    // user message id is the one we sent with, so the transcript clears it.
    const key = h.send('legacy steer')
    expect(h.pendingSteers.value[0]!.inboxID).toBeUndefined()
    h.delivered(key)
    expect(h.pendingSteers.value).toHaveLength(0)
  })

  it('keeps rows that have no inbox id yet when the transcript arrives', () => {
    const h = makeHarness()
    h.send('not admitted yet')
    h.delivered('msg_something_else')
    h.delivered(undefined)
    expect(h.pendingSteers.value).toHaveLength(1)
  })

  it('drops a never-admitted row by key, not by object identity', () => {
    const h = makeHarness()
    const key = h.send('will be refused')
    h.failed(key)
    expect(h.pendingSteers.value).toHaveLength(0)
  })

  it('keeps an admitted row when the request fails afterwards', () => {
    const h = makeHarness()
    const key = h.send('admitted, then the POST failed')
    h.queued(key, 'admitted, then the POST failed')
    h.failed(key)
    // the server owns the steer: dropping the row would hide a deliverable message
    expect(h.pendingSteers.value).toHaveLength(1)
    expect(h.pendingSteers.value[0]!.inboxID).toBe(key)
  })

  it('does not hand a second row to a replayed queued event', () => {
    const h = makeHarness()
    const key = h.send('only one')
    h.queued(key, 'only one')
    h.queued(key, 'only one')
    expect(h.pendingSteers.value).toHaveLength(1)
  })
})

describe('recalling a pending steer', () => {
  it('keeps the row when the cancellation fails, so it can be retried', async () => {
    const h = makeHarness()
    const key = h.send('take me back')
    h.queued(key, 'take me back')
    const out = await h.recall(key, true)
    expect(out.rowKept).toBe(true)
    expect(h.pendingSteers.value).toHaveLength(1)
  })

  it('drops the row only after the cancellation succeeded', async () => {
    const h = makeHarness()
    const key = h.send('take me back')
    h.queued(key, 'take me back')
    const out = await h.recall(key)
    expect(out.rowKept).toBe(false)
    expect(h.pendingSteers.value).toHaveLength(0)
  })

  it('restores the original send, attachments included', async () => {
    const h = makeHarness()
    const files = [{ mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,iVBORw0KGgo=' }]
    const key = h.send('', files)
    h.queued(key, '')
    const out = await h.recall(h.pendingSteers.value[0]!.key)
    // an attachment-only steer must come back with its file, not as an empty input
    expect(out.seeded?.files).toEqual(files)
  })

  it('remembers a recall that raced the admission and cancels on arrival', async () => {
    const h = makeHarness()
    const key = h.send('recalled before admission')
    await h.recall(key)
    expect(h.pendingSteers.value).toHaveLength(0)
    expect(h.recalledSteers.has(key)).toBe(true)
    // the late admission is cancelled, not shown
    expect(h.queued(key, 'recalled before admission')).toBe('cancelled')
    expect(h.pendingSteers.value).toHaveLength(0)
  })
})
