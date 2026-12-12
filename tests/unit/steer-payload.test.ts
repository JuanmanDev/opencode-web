import { describe, expect, it } from 'vitest'
import { pickedFromParts } from '../../app/composables/useMentions'
import { steerFromInbox } from '../../app/utils/steerPayload'

const DIR = '/tmp/opencode/compat-2x/work'
// README.md as opencode 2.2.5 stores it in `session.inbox.enqueued`, captured
// with a live server: base64 data, mime, name, and a `source.uri` file URI.
const README_FILE = {
  data: 'IyBjb21wYXQKClByb2plY3QgdXNlZCBieSB0aGUgY29tcGF0IGUyZSBzdWl0ZS4K',
  mime: 'text/plain',
  source: { type: 'uri', uri: `file://${DIR}/README.md` },
  name: 'README.md'
}
const PNG_FILE = {
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  mime: 'image/png',
  source: { type: 'inline' },
  name: 'shot.png'
}

describe('rebuilding a cross-tab steer from prompt.queued', () => {
  it('turns a picked @file into a mention part, not an attachment', () => {
    const out = steerFromInbox(
      { text: 'look at @README.md', files: [README_FILE] },
      DIR
    )
    // a file mention must survive as a mention: no raw attachment
    expect(out.files).toEqual([])
    expect(pickedFromParts(out.parts)).toEqual([{ kind: 'file', value: 'README.md' }])
    // and mentionParts() would rebuild it for the next send
    expect(out.parts[0]).toMatchObject({
      type: 'file',
      mime: 'text/plain',
      filename: 'README.md',
      source: { type: 'file', path: 'README.md' }
    })
  })

  it('restores an inline attachment with its mime and name', () => {
    const out = steerFromInbox(
      { text: 'what is this', files: [PNG_FILE] },
      DIR
    )
    expect(out.files).toEqual([{
      mime: 'image/png',
      filename: 'shot.png',
      url: `data:image/png;base64,${PNG_FILE.data}`
    }])
    // nothing was picked with `@`, so no mention part is invented
    expect(pickedFromParts(out.parts)).toEqual([])
  })

  it('restores agents as agent mentions', () => {
    const out = steerFromInbox(
      { text: 'ask @general about it', agents: [{ name: 'general' }] },
      DIR
    )
    expect(pickedFromParts(out.parts)).toEqual([{ kind: 'agent', value: 'general' }])
    expect(out.parts[0]).toMatchObject({ type: 'agent', name: 'general' })
  })

  it('keeps a mention and an attachment apart in one steer', () => {
    const out = steerFromInbox(
      { text: 'compare @README.md with this shot', files: [README_FILE, PNG_FILE] },
      DIR
    )
    expect(out.files.map((f) => f.filename)).toEqual(['shot.png'])
    expect(pickedFromParts(out.parts)).toEqual([{ kind: 'file', value: 'README.md' }])
  })

  it('keeps a file outside the project as an attachment, not a mention', () => {
    const outside = { ...README_FILE, source: { type: 'uri', uri: 'file:///etc/passwd' } }
    const out = steerFromInbox({ text: 'read @README.md', files: [outside] }, DIR)
    // the `@README.md` in the text does not name this file, so no mention is
    // invented; its content still comes back so nothing is lost on recall
    expect(out.parts).toEqual([])
    expect(out.files.map((f) => f.filename)).toEqual(['README.md'])
  })

  it('tolerates an event with no files or agents', () => {
    expect(steerFromInbox({ text: 'just text' }, DIR)).toEqual({ text: 'just text', files: [], parts: [] })
    expect(steerFromInbox({}, DIR)).toEqual({ text: '', files: [], parts: [] })
  })

  it('handles windows file URIs inside the project', () => {
    const win = { ...README_FILE, source: { type: 'uri', uri: 'file:///C:/work/app/README.md' } }
    const out = steerFromInbox({ text: 'read @README.md', files: [win] }, 'C:\\work\\app')
    expect(pickedFromParts(out.parts)).toEqual([{ kind: 'file', value: 'README.md' }])
  })
})
