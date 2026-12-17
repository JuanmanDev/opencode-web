import { describe, expect, it } from 'vitest'
import { slashCommandMatches } from '../../app/composables/useSlashCommands'

const cmds = (...names: string[]) => names.map((name) => ({ name }))
const names = (list: Array<{ name: string }>) => list.map((c) => c.name)

describe('slash-command autocomplete matching', () => {
  it('matches substrings anywhere in the name, not only prefixes', () => {
    const commands = cmds('foobar', 'database-backup', 'review-bar', 'beta', 'compact')
    // substring hits first (foobar/database-backup both contain "ba" at index 3,
    // shorter name wins), then the subsequence-only hit beta
    expect(names(slashCommandMatches(commands, 'ba'))).toEqual([
      'foobar',
      'database-backup',
      'review-bar',
      'beta'
    ])
  })

  it('shows commands containing the letter for a single-char query, prefix hits first', () => {
    const commands = cmds('share', 'compact', 'summarize', 'reload', 'apple')
    // compact and summarize both contain "a" at index 4; the shorter name wins
    expect(names(slashCommandMatches(commands, 'a'))).toEqual([
      'apple',
      'share',
      'reload',
      'compact',
      'summarize'
    ])
  })

  it('ranks exact > prefix > substring > subsequence', () => {
    const commands = cmds('compact', 'mcp-server', 'mcp')
    expect(names(slashCommandMatches(commands, 'mcp'))).toEqual(['mcp', 'mcp-server'])
    // /cp: mcp contains "cp" (substring), compact only as a subsequence
    expect(names(slashCommandMatches(commands, 'cp'))).toEqual(['mcp', 'mcp-server', 'compact'])
  })

  it('matches abbreviation-style subsequence queries', () => {
    const commands = cmds('database-backup', 'foobar', 'beta')
    expect(names(slashCommandMatches(commands, 'db'))).toEqual(['database-backup'])
    // c…p spans the hyphen into "backup"
    expect(names(slashCommandMatches(commands, 'cp'))).toEqual(['database-backup'])
    expect(names(slashCommandMatches(commands, 'cx'))).toEqual([])
  })

  it('is case-insensitive', () => {
    const commands = cmds('Database-Backup', 'beta')
    expect(names(slashCommandMatches(commands, 'DB'))).toEqual(['Database-Backup'])
    expect(names(slashCommandMatches(commands, 'BA'))).toEqual(['Database-Backup', 'beta'])
  })

  it('keeps the server order for the empty query (bare "/")', () => {
    const commands = cmds('zeta', 'alpha', 'mid')
    expect(names(slashCommandMatches(commands, ''))).toEqual(['zeta', 'alpha', 'mid'])
  })

  it('applies the limit after sorting, so prefix hits are not pushed out', () => {
    const commands = cmds(
      'xmatch-a', 'xmatch-b', 'xmatch-c', 'xmatch-d',
      'xmatch-e', 'xmatch-f', 'xmatch-g', 'xmatch-h',
      'xmatch-i', 'xmatch-j', 'match-last'
    )
    const result = slashCommandMatches(commands, 'match')
    expect(result).toHaveLength(8)
    expect(result[0]!.name).toBe('match-last')
    expect(names(result)).not.toContain('xmatch-j')
  })

  it('respects an explicit limit and returns nothing when nothing matches', () => {
    const commands = cmds('alpha', 'alpine', 'beta')
    expect(names(slashCommandMatches(commands, 'al', 1))).toEqual(['alpha'])
    expect(slashCommandMatches(commands, 'zzz')).toEqual([])
    expect(slashCommandMatches([], 'a')).toEqual([])
  })

  it('preserves the original command objects (name + description)', () => {
    const commands = [{ name: 'foobar', description: 'does things' }]
    expect(slashCommandMatches(commands, 'ba')).toEqual([{ name: 'foobar', description: 'does things' }])
  })
})
