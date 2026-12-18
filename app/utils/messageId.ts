// Message ids the UI chooses itself (so an admission event can echo them back)
// must sort the way opencode's own do: opencode mints `msg_` + 12 lowercase hex
// digits, `((createdMs << 12) + 1) mod 2^48`, which makes plain string order
// equal creation order. The adapter sorts a session's transcript by id and
// parents each reply to the user message before it, so a timestamp that is not
// in that format (the old `msg_web…`, base36) sorted after every native id and
// pushed the steer below replies it actually preceded.
//
// Ids must stay ascending even when the clock does not: a rollback keeps the
// last encoded millisecond and advances the counter there, so a later steer can
// never sort before an earlier one.

const MAX = (1n << 48n) - 1n
const SEQ_MASK = (1n << 12n) - 1n
let last = -1
let seq = 1n

/** opencode-compatible ascending message id for `nowMs`. */
export function steerMessageId(nowMs: number = Date.now()) {
  if (nowMs > last) {
    last = nowMs
    seq = 1n
  } else {
    seq++
    // the counter ran out at this millisecond: move the timestamp on instead of
    // reusing an id (ids round-trip through admission, duplicates would collide)
    if ((seq & SEQ_MASK) === 0n) {
      last++
      seq = 1n
    }
  }
  return `msg_${(((BigInt(last) << 12n) + seq) & MAX).toString(16).padStart(12, '0')}`
}
