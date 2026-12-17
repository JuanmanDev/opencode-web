// Fuzzy matching for the `/` command autocomplete in the prompt box,
// ranked like the `@` agent mentions (useMentions) but loosened from a
// plain prefix test: exact, then prefix, then a contiguous substring
// anywhere in the name, then a subsequence (characters in order, e.g.
// `/db` for `database-backup`). Execution stays exact-match only —
// picking a suggestion inserts the full `/name `, so a loose filter
// here can never run the wrong command.

export interface SlashCommandInfo {
  name: string
  description?: string
}

interface Ranked {
  tier: number
  /** start of the match inside the (lower-cased) name */
  pos: number
  /** characters spanned by the match (the query length, except for subsequences) */
  span: number
}

/** Greedy leftmost subsequence match of `q` in `name`; null if the chars are out of order. */
function subsequenceRank(name: string, q: string): Ranked | null {
  let qi = 0
  let first = -1
  let last = -1
  for (let i = 0; i < name.length && qi < q.length; i++) {
    if (name[i] === q[qi]) {
      if (first < 0) first = i
      last = i
      qi++
    }
  }
  if (qi < q.length) return null
  return { tier: 3, pos: first, span: last - first + 1 }
}

function rankOf(lowerName: string, q: string): Ranked | null {
  if (lowerName === q) return { tier: 0, pos: 0, span: q.length }
  if (lowerName.startsWith(q)) return { tier: 1, pos: 0, span: q.length }
  const idx = lowerName.indexOf(q)
  if (idx >= 0) return { tier: 2, pos: idx, span: q.length }
  return subsequenceRank(lowerName, q)
}

/**
 * Commands matching `query` (the text after the `/`, case-insensitive),
 * best first, truncated to `limit` *after* sorting so prefix hits are
 * never pushed out by substring/subsequence hits. An empty query (`/`
 * alone) keeps the server order, as before.
 */
export function slashCommandMatches<T extends SlashCommandInfo>(
  commands: readonly T[],
  query: string,
  limit = 8
): T[] {
  const max = Math.max(0, limit)
  if (max === 0) return []
  const q = query.toLowerCase()
  if (!q) return commands.slice(0, max)
  return commands
    .map((command) => ({ command, rank: rankOf(command.name.toLowerCase(), q) }))
    .filter((x) => x.rank !== null)
    .sort((a, b) => {
      const ra = a.rank!
      const rb = b.rank!
      return ra.tier - rb.tier
        || ra.pos - rb.pos
        || ra.span - rb.span
        || a.command.name.length - b.command.name.length
        || a.command.name.toLowerCase().localeCompare(b.command.name.toLowerCase())
    })
    .slice(0, max)
    .map((x) => x.command)
}
