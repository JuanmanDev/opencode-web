// Rebuilding a pending steer's send from what `prompt.queued` carries.
//
// A row created in another tab (or after a reload) has no local payload: the
// inbox event is the only source. Rebuilding it must keep the *kind* of each
// file, because opencode 2.x stores them without the legacy shape:
//
//   { name, mime, data?: base64, source?: { type: 'uri', uri } | { type: 'inline' } }
//
// - a `uri` file inside the project is a file the user picked with `@`; it
//   comes back as a mention part (the `@path` is still in the text), not as a
//   raw attachment
// - an inline file (or any other `data:` URI) is an attachment; it comes back
//   as the data URL the composer attaches
// - `agents` become agent mention parts, like the ones the picker inserts
//
// Parts use the same shape `mentionParts()` emits, so `pickedFromParts()` reads
// them back without a second code path.
//
// Text attachments are the one thing that cannot round-trip: the adapter inlines
// `data:text/*` into the prompt itself, because the v2 chat protocol rejects
// non-image media. The inbox event therefore has no file for them — the text
// comes back as part of the message, which is what the model received.

export interface InboxFile {
  name?: unknown
  mime?: unknown
  data?: unknown
  source?: { type?: unknown; uri?: unknown } | unknown
}

export interface InboxAgent {
  name?: unknown
}

export interface SteerFromInbox {
  text: string
  files: Array<{ mime: string; filename: string; url: string }>
  parts: Array<Record<string, unknown>>
}

/** the `@path` a `file://` URI names inside `directory`, else undefined */
function mentionPath(uri: string, directory: string): string | undefined {
  if (!uri.startsWith('file://')) return undefined
  let path: string
  try {
    path = decodeURIComponent(uri.slice('file://'.length))
  } catch {
    return undefined
  }
  const dir = directory.replace(/\\/g, '/').replace(/\/+$/, '')
  // windows paths keep the drive: file:///C:/work/app/x.ts
  const normalized = /^\/[a-zA-Z]:\//.test(path) ? path.slice(1) : path
  if (dir) {
    const prefix = `${dir}/`
    if (!normalized.startsWith(prefix)) return undefined
    path = normalized.slice(prefix.length)
  }
  return path.replace(/^\/+/, '') || undefined
}

function dataUrlOf(file: InboxFile, uri: string | undefined): string | undefined {
  if (typeof file.data === 'string' && file.data) {
    const mime = typeof file.mime === 'string' && file.mime ? file.mime : 'application/octet-stream'
    return `data:${mime};base64,${file.data}`
  }
  // a file v2 kept as a plain URI (an image URL, or a data: URL passed through)
  return uri && /^(data:|https?:)/.test(uri) ? uri : undefined
}

/** Rebuild a cross-tab steer's send from its `prompt.queued` payload. */
export function steerFromInbox(
  event: { text?: unknown; files?: unknown; agents?: unknown },
  directory: string
): SteerFromInbox {
  const text = typeof event.text === 'string' ? event.text : ''
  const files: SteerFromInbox['files'] = []
  const parts: SteerFromInbox['parts'] = []
  const seen = new Set<string>()

  for (const raw of Array.isArray(event.files) ? event.files : []) {
    const file = (raw && typeof raw === 'object' ? raw : {}) as InboxFile
    const source = file.source && typeof file.source === 'object' ? file.source as { type?: unknown; uri?: unknown } : {}
    const uri = typeof source.uri === 'string' ? source.uri : undefined
    const mime = typeof file.mime === 'string' && file.mime ? file.mime : 'application/octet-stream'
    const name = typeof file.name === 'string' ? file.name : ''

    // a picked `@path`: restore the mention part, the text still has `@path`
    const path = uri ? mentionPath(uri, directory) : undefined
    if (path && text.includes(`@${path}`) && !seen.has(`file:${path}`)) {
      seen.add(`file:${path}`)
      const token = `@${path}`
      const start = text.indexOf(token)
      parts.push({
        type: 'file',
        mime,
        filename: path.split('/').pop() || path,
        url: uri,
        source: { type: 'file', path, text: { value: token, start, end: start + token.length } }
      })
      continue
    }

    const url = dataUrlOf(file, uri)
    if (!url) continue
    files.push({ mime, filename: name || 'attachment', url })
  }

  for (const raw of Array.isArray(event.agents) ? event.agents : []) {
    const agent = (raw && typeof raw === 'object' ? raw : {}) as InboxAgent
    const name = typeof agent.name === 'string' ? agent.name : ''
    if (!name || seen.has(`agent:${name}`)) continue
    seen.add(`agent:${name}`)
    const token = `@${name}`
    const start = text.indexOf(token)
    parts.push({ type: 'agent', name, source: { value: token, start, end: start + token.length } })
  }

  return { text, files, parts }
}
