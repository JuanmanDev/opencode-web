// Message ids the UI chooses itself (so an admission event can echo them back)
// must sort the way opencode's own do: opencode mints `msg_` + 12 lowercase hex
// digits, `((createdMs << 12) + 1) mod 2^48`, which makes plain string order
// equal creation order. The adapter sorts a session's transcript by id and
// parents each reply to the user message before it, so a timestamp that is not
// in that format (the old `msg_web…`, base36) sorted after every native id and
// pushed the steer below replies it actually preceded.
//
// The counter keeps ids minted in the same millisecond apart, and a clock that
// steps backwards still yields ascending ids.

const MAX = (1n << 48n) - 1n
let last = -1
let seq = 1

/** opencode-compatible ascending message id for `nowMs`. */
export function steerMessageId(nowMs: number = Date.now()) {
  if (nowMs > last) {
    last = nowMs
    seq = 1
  } else {
    seq++
  }
  return `msg_${(((BigInt(nowMs) << 12n) + BigInt(seq)) & MAX).toString(16).padStart(12, '0')}`
}
