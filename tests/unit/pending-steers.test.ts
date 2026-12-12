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
  recalling?: boolean
  payload: { text: string; files?: Array<{ mime: string; filename: string; url: string }> }
}

function makeHarness(opts: { inbox?: boolean } = {}) {
  const pendingSteers = ref<PendingSteer[]>([])
  const recalledSteers = new Map<string, PendingSteer>()
  /** the send behind each client-chosen id, bound when the message is delivered */
  const deliveredPayloads = new Map<string, PendingSteer['payload']>()
  const inbox = opts.inbox ?? true
  let seq = 0

  function forget(key: string) {
    pendingSteers.value = pendingSteers.value.filter((p) => p.key !== key)
  }

  return {
    pendingSteers,
    recalledSteers,
    inbox,
    payloadFor(key: string) {
      return deliveredPayloads.get(key)
    },
    /** Send a steer; returns the client-chosen message id. */
    send(text: string, files?: PendingSteer['payload']['files']) {
      const key = `msg_web${(++seq).toString(36)}`
      pendingSteers.value.push({ key, text, files: files?.length || 0, payload: { text, files } })
      return key
    },
    /** `prompt.queued`: the server echoes the id we sent. */
    queued(inboxID: string, text: string, cancelFails = false) {
      const pending = recalledSteers.get(inboxID)
      if (pending) {
        recalledSteers.delete(inboxID)
        // the admission is here: the restored row must carry the inbox id, so a
        // second recall cancels instead of waiting for another event
        pending.inboxID = inboxID
        // no inbox to cancel against, or the cancel request failed: the steer is
        // still deliverable, so the row comes back (now cancelable)
        if (!inbox || cancelFails) {
          pendingSteers.value.push(pending)
          return 'kept'
        }
        return 'cancelled'
      }
      const patch = { inboxID, text, files: 0 }
      const row = pendingSteers.value.find((p) => p.key === inboxID)
      if (row) Object.assign(row, patch)
      else pendingSteers.value.push({ key: inboxID, ...patch, payload: { text } })
      return 'shown'
    },
    /** A steer landing in the transcript, or `prompt.delivered`. */
    delivered(messageID: unknown) {
      if (typeof messageID !== 'string' || !messageID) return
      // the transcript uses the id the prompt was sent with: an unadmitted row
      // (no inbox on 1.18/1.19) is delivered by the message landing too
      pendingSteers.value = pendingSteers.value.filter((p) => {
        if (p.key !== messageID && p.inboxID !== messageID) return true
        deliveredPayloads.set(p.key, p.payload)
        return false
      })
    },
    /** an inbox event with no local row (another tab sent it, or a reload) */
    admitted(inboxID: string, text: string, files: Array<Record<string, unknown>> = [], agents: Array<Record<string, unknown>> = []) {
      const patch = { inboxID, text, files: files.length }
      pendingSteers.value.push({
        key: inboxID,
        ...patch,
        payload: {
          text,
          files: files
            .filter((f) => typeof f.uri === 'string')
            .map((f) => ({ mime: String(f.mime), filename: String(f.name), url: String(f.uri) })),
          parts: agents
            .filter((a) => typeof a.name === 'string')
            .map((a) => ({ type: 'agent', name: a.name, source: a.source }))
        }
      })
      return inboxID
    },
    /** Recall a row built from an inbox event (no local send behind it). */
    recallAdmitted(key: string) {
      const row = pendingSteers.value.find((p) => p.key === key)!
      forget(key)
      return { seeded: row.payload, rowKept: false }
    },
    /** the row a raced recall put back after a failed cancellation */
    queuedRestored(key: string) {
      return pendingSteers.value.find((p) => p.key === key)
    },
    /** The POST failed. */
    failed(key: string) {
      const row = pendingSteers.value.find((p) => p.key === key)
      if (row?.inboxID) recalledSteers.delete(key)
      else { forget(key); recalledSteers.delete(key); deliveredPayloads.delete(key) }
    },
    async recall(key: string, cancelFails = false) {
      if (!inbox) return { seeded: null, rowKept: true, refused: true }
      const row = pendingSteers.value.find((p) => p.key === key)!
      if (!row.inboxID) {
        recalledSteers.set(key, row)
        forget(key)
        return { seeded: null, rowKept: false, refused: false }
      }
      if (cancelFails) return { seeded: null, rowKept: pendingSteers.value.some((p) => p.key === key), refused: false }
      forget(key)
      deliveredPayloads.delete(key)
      return { seeded: row.payload, rowKept: false, refused: false }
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

  it('gives a restored row its inbox id, so a failed cancel can be retried', async () => {
    const h = makeHarness()
    const key = h.send('cancel me')
    // recalled before admission: no inbox id yet
    await h.recall(key)
    expect(h.pendingSteers.value).toHaveLength(0)
    // admission lands, but the cancellation fails: the row must come back with
    // the inbox id already filled in
    expect(h.queued(key, 'cancel me', true)).toBe('kept')
    const restored = h.queuedRestored(key)
    expect(restored?.inboxID).toBe(key)
    // a second recall now sends another cancellation instead of waiting
    const retry = await h.recall(key, true)
    expect(retry.rowKept).toBe(true)
    const retryOk = await h.recall(key)
    expect(retryOk.rowKept).toBe(false)
    expect(h.pendingSteers.value).toHaveLength(0)
  })
})

describe('retry payload', () => {
  it('replays the payload of the delivered message, not the last one sent', () => {
    // A (delivered, image A), then B (delivered, image B), then C (refused).
    // Retry on B must send B's attachment, never C's or A's.
    const h = makeHarness()
    const imageA = [{ mime: 'image/png', filename: 'a.png', url: 'data:image/png;base64,AA==' }]
    const imageB = [{ mime: 'image/png', filename: 'b.png', url: 'data:image/png;base64,BB==' }]
    const imageC = [{ mime: 'image/png', filename: 'c.png', url: 'data:image/png;base64,CC==' }]
    const a = h.send('A', imageA)
    h.queued(a, 'A'); h.delivered(a)
    const b = h.send('B', imageB)
    h.queued(b, 'B'); h.delivered(b)
    const c = h.send('C', imageC)
    h.failed(c)
    expect(h.payloadFor(b)?.files).toEqual(imageB)
    expect(h.payloadFor(a)?.files).toEqual(imageA)
    // a refused send leaves no payload behind
    expect(h.payloadFor(c)).toBeUndefined()
  })

  it('drops the payload of a steer that was taken back', async () => {
    const h = makeHarness()
    const key = h.send('take me back')
    h.queued(key, 'take me back')
    await h.recall(key)
    expect(h.payloadFor(key)).toBeUndefined()
  })
})

describe('recall without a session inbox', () => {
  it('refuses to recall when the server cannot cancel a steer', async () => {
    const h = makeHarness({ inbox: false })
    const key = h.send('no inbox here')
    const out = await h.recall(key)
    expect(out.refused).toBe(true)
    // the row stays: nothing was cancelled upstream, so hiding it would lie
    expect(h.pendingSteers.value).toHaveLength(1)
  })
})

describe('steers admitted from another tab', () => {
  it('rebuilds the send from the inbox payload, attachments and mentions included', () => {
    // no local row exists: the only source is what `prompt.queued` carried, so
    // the recall must restore those fields rather than just the text
    const h = makeHarness()
    const file = { mime: 'image/png', name: 'shot.png', uri: 'data:image/png;base64,AA==' }
    const agent = { name: 'general', source: { value: '@general', start: 4, end: 12 } }
    const key = h.admitted('msg_othertab', 'look @general', [file], [agent])
    expect(h.payloadFor(key)).toBeUndefined()
    // payload comes from the pending row, since no send happened here
    const out = h.recallAdmitted(key)
    expect(out.seeded?.files).toEqual([{ mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AA==' }])
    expect(out.seeded?.parts).toEqual([{ type: 'agent', name: 'general', source: agent.source }])
  })
})
