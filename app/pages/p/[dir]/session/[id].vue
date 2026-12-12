<script setup lang="ts">
import type { Capabilities } from '~/composables/useCapabilities'
import { pickedFromParts } from '~/composables/useMentions'
import { steerMessageId } from '~/utils/messageId'
import { steerFromInbox } from '~/utils/steerPayload'
import type {
  AgentInfo,
  MessageInfo,
  MessageWithParts,
  Part,
  PermissionRequest,
  ProvidersResponse,
  SessionInfo,
  TodoItem
} from '#shared/types/opencode'

const route = useRoute()
const caps = useCapabilities()
const directory = computed(() => decodeDir(route.params.dir as string))
const sessionId = computed(() => route.params.id as string)

const api = useOpencodeApi(directory)
const toast = useToast()

const session = ref<SessionInfo | null>(null)
// the shared list is kept live from SSE `session.updated` (auto-titles,
// renames from other tabs...) - mirror it into this page's own copy
const { sessions: liveSessions } = useSessions(directory)
watch(
  () => liveSessions.value.find((s) => s.id === sessionId.value),
  (live) => {
    if (!live) return
    if (!session.value || session.value.id !== live.id) session.value = live
    else if (live.title !== session.value.title || live.time?.updated !== session.value.time?.updated) {
      session.value = { ...session.value, ...live }
    }
  },
  { deep: true }
)
const messages = ref<MessageWithParts[]>([])
const providers = ref<ProvidersResponse | null>(null)
const serverDefaultModel = ref('')
const agents = ref<AgentInfo[]>([])
const commands = ref<Array<{ name: string; description?: string; source?: string }>>([])
const mcpInfo = ref<Array<{
  name: string
  status: string
  error?: string
  approx?: boolean
  skipped?: boolean
  tools: Array<{ id: string; name: string; description?: string }>
}>>([])
const permissions = ref<PermissionRequest[]>([])
const busy = ref(false)
const loading = ref(true)

const scroller = ref<HTMLElement>()
const pinnedToBottom = ref(true)

const chime = useChime()
const chatWidth = useChatWidth()
// an open chat is read: whatever it does while on screen doesn't make it unread
const { markSeen } = useSeenSessions()
watch(() => [sessionId.value, session.value?.time?.updated, messages.value.length, busy.value] as const, ([id]) => {
  if (import.meta.client && id && document.visibilityState === 'visible') markSeen(id)
})
const onVisible = () => { if (document.visibilityState === 'visible') markSeen(sessionId.value) }
onMounted(() => document.addEventListener('visibilitychange', onVisible))
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisible))
const { reload } = useReload()
const projectMeta = useProjectMeta()
onMounted(projectMeta.load)

// ---- MCP app viewer (URL-addressable: ?app=<id>&view=side|full) ----
const { registry } = useAppRegistry()
const viewer = useAppViewer()
const viewerResource = computed(() =>
  viewer.appId.value ? registry.value[viewer.appId.value] : undefined
)
const isSmallScreen = ref(false)
onMounted(() => {
  // below xl the 42% panel leaves the chat (and the app) too cramped
  const mq = window.matchMedia('(max-width: 1279px)')
  isSmallScreen.value = mq.matches
  mq.addEventListener('change', (e) => { isSmallScreen.value = e.matches })
})
// small screens have no room for a side panel: promote to fullscreen
const effectiveView = computed(() =>
  viewer.view.value === 'side' && isSmallScreen.value ? 'full' : viewer.view.value
)

// ---- agent questions ----
const questions = ref<Array<{ id: string; questions: any[] }>>([])

async function loadQuestions() {
  const all = await api.questions()
  questions.value = all
    .filter((q) => !q.sessionID || q.sessionID === sessionId.value)
    .filter((q) => q.id && Array.isArray(q.questions))
    .map((q) => ({ id: String(q.id), questions: q.questions }))
}

async function replyQuestion(requestID: string, answers: string[][]) {
  if (requestID.startsWith('local-demo')) {
    questions.value = questions.value.filter((q) => q.id !== requestID)
    note(`✅ Demo answer received: **${answers.map((a) => a.join(', ')).join(' | ')}** — with a real agent question this reply goes to opencode and the agent continues.`)
    return
  }
  try {
    await api.replyQuestion(requestID, answers)
    questions.value = questions.value.filter((q) => q.id !== requestID)
  } catch (e) {
    toast.add({ title: 'Failed to send answer', description: String(e), color: 'error' })
  }
}

async function rejectQuestion(requestID: string) {
  if (requestID.startsWith('local-demo')) {
    questions.value = questions.value.filter((q) => q.id !== requestID)
    return
  }
  try {
    await api.rejectQuestion(requestID)
  } finally {
    questions.value = questions.value.filter((q) => q.id !== requestID)
  }
}

// while the agent works, poll for questions too - not every opencode version
// emits question events over SSE
let questionPoll: ReturnType<typeof setInterval> | undefined
watch(busy, (now) => {
  clearInterval(questionPoll)
  if (now) questionPoll = setInterval(loadQuestions, 8000)
}, { immediate: true })
onBeforeUnmount(() => clearInterval(questionPoll))

// ---- local /mcp chat commands (handled by the UI, not sent to the agent) ----
const localNotes = ref<Array<{ id: string; text: string }>>([])
let noteCounter = 0

function note(text: string) {
  localNotes.value.push({ id: `note-${++noteCounter}`, text })
  scrollToBottom(true)
}

async function runMcpCommand(input: string) {
  const [, sub = 'help', ...rest] = input.trim().split(/\s+/)
  const name = rest[0]
  try {
    switch (sub) {
      case 'list': {
        const status = await api.mcpStatus()
        const rows = Object.entries(status)
          .map(([n, s]) => `| ${n} | ${(s as any)?.status || 'unknown'} |`)
          .join('\n')
        note(`**MCP servers**\n\n| server | status |\n| --- | --- |\n${rows || '| _none_ | |'}`)
        break
      }
      case 'add': {
        const target = rest.slice(1).join(' ')
        if (!name || !target) return note('Usage: `/mcp add <name> <url | command…>`')
        const config = /^https?:\/\//.test(target)
          ? { type: 'remote', url: target, enabled: true }
          : { type: 'local', command: target.split(/\s+/), enabled: true }
        await api.mcpAdd(name, config)
        note(`Added MCP server **${name}**.`)
        loadMeta()
        break
      }
      case 'enable':
      case 'disable': {
        if (!name) return note(`Usage: \`/mcp ${sub} <name>\``)
        await api.patchConfig({ mcp: { [name]: { enabled: sub === 'enable' } } })
        // connect / disconnect it in the running opencode right away
        const applied = await $fetch<{ status?: { status: string; error?: string } }>('/api/v1/mcp-apply', {
          method: 'POST', body: { name, directory: directory.value, enabled: sub === 'enable' }, timeout: 90_000
        }).catch(() => null)
        note(`**${name}** ${sub}d${applied?.status ? ` — now **${applied.status.status}**${applied.status.error ? `: ${applied.status.error}` : ''}` : ''}. `
          + `Its tools ${sub === 'enable' ? 'are available' : 'are gone'} from your next message${applied ? '' : ' (if not, run `/reload`)'}.`)
        loadMeta()
        break
      }
      case 'remove': {
        if (!name) return note('Usage: `/mcp remove <name>`')
        try {
          await api.patchConfig({ mcp: { [name]: null } })
          note(`Removed **${name}** from the project config.`)
        } catch {
          await api.patchConfig({ mcp: { [name]: { enabled: false } } })
          note(`Could not delete **${name}** via the API — disabled it instead.`)
        }
        loadMeta()
        break
      }
      case 'test': {
        if (!name) return note('Usage: `/mcp test <name>`')
        const res = await $fetch<Record<string, { tools: Array<{ name: string }>; error?: string }>>(
          '/api/v1/mcp-tools',
          { query: { directory: directory.value }, timeout: 30000 }
        )
        const info = res[name]
        if (!info) note(`**${name}**: not found in the project config.`)
        else if (info.error) note(`**${name}**: ❌ ${info.error}`)
        else note(`**${name}**: ✅ ${info.tools.length} tools\n\n${info.tools.slice(0, 30).map((t) => `- \`${t.name}\``).join('\n')}`)
        break
      }
      default:
        note([
          '**/mcp commands**',
          '',
          '- `/mcp list` — servers and status',
          '- `/mcp add <name> <url|command…>` — register a server',
          '- `/mcp enable|disable <name>` — switch on/off for this project (applied at once)',
          '- `/mcp remove <name>` — delete from the project config',
          '- `/mcp test <name>` — connect and list its tools',
          '',
          '`/reload [all] [now] [stay]` re-reads the config and continues this chat afterwards.'
        ].join('\n'))
    }
  } catch (e) {
    note(`❌ ${e instanceof Error ? e.message : e}`)
  }
}

// ---- title rename (edit lives inside the conversation) ----
const renamingTitle = ref(false)
const titleDraft = ref('')

function focusTitleInput() {
  (document.getElementById('session-title-input') as HTMLInputElement | null)?.focus()
}

function startTitleRename() {
  titleDraft.value = session.value?.title || ''
  renamingTitle.value = true
  nextTick(focusTitleInput)
}

async function commitTitleRename() {
  const title = titleDraft.value.trim()
  renamingTitle.value = false
  if (!title || title === session.value?.title) return
  try {
    await api.renameSession(sessionId.value, title)
    if (session.value) session.value = { ...session.value, title }
  } catch (e) {
    toast.add({ title: 'Rename failed', description: String(e), color: 'error' })
  }
}

// ---- todos ----
const todos = ref<TodoItem[]>([])
const todosOpen = ref(true)
// phones: start collapsed, an open list eats a big slice of the screen
onMounted(() => {
  if (window.matchMedia('(max-width: 767px)').matches) todosOpen.value = false
})

async function loadTodos() {
  todos.value = await api.todos(sessionId.value)
}

function todoIcon(status: string) {
  if (status === 'completed') return 'i-lucide-check-circle-2'
  if (status === 'in_progress') return 'i-lucide-loader-circle'
  if (status === 'cancelled') return 'i-lucide-circle-off'
  return 'i-lucide-circle'
}

// ---- fork ----
async function forkSession(messageID?: string) {
  try {
    const forked = await api.fork(sessionId.value, messageID)
    toast.add({ title: 'Session forked', color: 'success' })
    navigateTo(`/p/${route.params.dir}/session/${forked.id}`)
  } catch (e) {
    toast.add({ title: 'Fork failed', description: String(e), color: 'error' })
  }
}

// ---- diff viewer ----
const diffOpen = ref(false)
const diffLoading = ref(false)
const diffFiles = ref<Array<{ file: string; text: string }>>([])

async function openDiff() {
  diffOpen.value = true
  diffLoading.value = true
  diffFiles.value = []
  try {
    const res = await api.diff(sessionId.value)
    if (typeof res === 'string') {
      diffFiles.value = [{ file: 'changes', text: res }]
    } else if (Array.isArray(res)) {
      diffFiles.value = res.map((f: any) => ({
        file: String(f.file || f.filename || f.path || 'file'),
        text: String(f.patch || f.diff || f.text || JSON.stringify(f, null, 2))
      }))
    } else if (res && typeof res === 'object') {
      diffFiles.value = Object.entries(res as Record<string, unknown>).map(([file, value]) => ({
        file,
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2)
      }))
    }
  } catch (e) {
    toast.add({ title: 'Could not load diff', description: String(e), color: 'error' })
  } finally {
    diffLoading.value = false
  }
}

// phones: the header actions live in an overflow menu
const sessionMenu = computed(() => {
  const fav = projectMeta.isFavorite(directory.value, sessionId.value)
  return [[
    { label: 'Rename', icon: 'i-lucide-pencil', onSelect: startTitleRename },
    ...(caps.value.fork ? [{ label: 'Fork conversation', icon: 'i-lucide-git-branch', onSelect: () => forkSession() }] : []),
    ...(caps.value.diff ? [{ label: 'Show file changes', icon: 'i-lucide-file-diff', onSelect: openDiff }] : []),
    {
      label: fav ? 'Unfavorite' : 'Favorite',
      icon: 'i-lucide-star',
      onSelect: () => projectMeta.toggleFavorite(directory.value, sessionId.value)
    },
    {
      label: chatWidth.wideApps.value ? 'Apps: keep in the column' : 'Apps: use all the width',
      icon: 'i-lucide-app-window',
      onSelect: () => { chatWidth.wideApps.value = !chatWidth.wideApps.value }
    }
  ]]
})

function diffLineClass(line: string) {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'text-success'
  if (line.startsWith('-') && !line.startsWith('---')) return 'text-error'
  if (line.startsWith('@@')) return 'text-info'
  return 'text-muted'
}
// ring only when the agent is REALLY done: busy flickers between steps
// (message completes -> next tool/message starts), so require a quiet period
let chimeTimer: ReturnType<typeof setTimeout> | undefined
watch(busy, (now, before) => {
  clearTimeout(chimeTimer)
  if (before && !now && !loading.value) {
    chimeTimer = setTimeout(() => {
      if (!busy.value && queue.value.length === 0) chime.play()
    }, 1800)
  }
})
onBeforeUnmount(() => clearTimeout(chimeTimer))

function onScroll() {
  const el = scroller.value
  if (!el) return
  pinnedToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 80
}

function scrollToBottom(force = false) {
  if (!force && !pinnedToBottom.value) return
  nextTick(() => {
    const el = scroller.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

const loadError = ref('')

/**
 * Permission prompts are pushed over SSE only: one pending at page load, or
 * asked during an SSE gap, would never show and the agent would wait forever.
 * Ask the server for the open ones (all sessions) and keep this session's.
 */
async function loadPermissions() {
  const sid = sessionId.value
  const res = await ocFetch<unknown>('/api/opencode/permission', {
    query: { directory: directory.value }
  }).catch(() => null)
  // older servers lack the endpoint: keep whatever SSE delivered
  if (!Array.isArray(res) || sid !== sessionId.value) return
  permissions.value = (res as PermissionRequest[]).filter((p) => p?.id && p.sessionID === sid)
}

async function loadAll() {
  loading.value = true
  loadError.value = ''
  permissions.value = []
  try {
    const [s, msgs] = await Promise.all([
      api.session(sessionId.value).catch(() => null),
      api.messages(sessionId.value)
    ])
    session.value = s
    messages.value = msgs
    loadTodos()
    loadQuestions()
    loadPermissions()
    const last = msgs[msgs.length - 1]
    // an incomplete assistant message older than a few hours is a zombie
    // (server restarted mid-run) - never lock the input on it
    const age = Date.now() - (last?.info.time?.created || 0)
    busy.value = Boolean(
      last && last.info.role === 'assistant' && !last.info.time?.completed &&
      !last.info.error && age < 1000 * 60 * 60 * 6
    )
  } catch (e) {
    const err = e as { statusCode?: number; data?: { message?: string } }
    loadError.value = err?.statusCode === 504 || err?.statusCode === 502
      ? 'The opencode server is not responding.'
      : String(err?.data?.message || e)
  } finally {
    loading.value = false
    scrollToBottom(true)
  }
}

watch(sessionId, loadAll, { immediate: true })

const metaLoading = ref(true)
const mcpLoading = ref(true)
const providersCacheKey = computed(() => `opencode-web.providers.${directory.value}`)

async function loadMeta() {
  metaLoading.value = true
  // stale-while-revalidate: paint the model list instantly from cache so a
  // slow or flaky connection never leaves the selector empty
  try {
    const cached = JSON.parse(localStorage.getItem(providersCacheKey.value) || 'null')
    if (cached && !providers.value) {
      providers.value = cached
      metaLoading.value = false
    }
  } catch { /* ignore */ }

  // two independent passes: the model/agent selectors must never wait for MCP
  // discovery, which spawns local servers and can take seconds
  const fast = (async () => {
    try {
      const [prov, ag, cmds, cfg] = await Promise.all([
        api.providers().catch(() => null),
        api.agents().catch(() => [] as AgentInfo[]),
        api.commands(),
        api.config().catch(() => null)
      ])
      if (prov) {
        providers.value = prov
        try { localStorage.setItem(providersCacheKey.value, JSON.stringify(prov)) } catch { /* full */ }
      }
      if (typeof cfg?.model === 'string') serverDefaultModel.value = cfg.model
      agents.value = ag
      commands.value = cmds
    } finally {
      metaLoading.value = false
    }
  })()

  await Promise.all([fast, loadMcp()])
}

/** MCP status first (fast), tool lists second (slow) - the list fills in. */
async function loadMcp() {
  mcpLoading.value = true
  try {
    const status = await api.mcpStatus().catch(() => ({} as Record<string, any>))
    mcpInfo.value = Object.entries(status)
      .map(([name, s]) => ({
        name,
        status: String((s as any)?.status || (s as any)?.state || 'unknown'),
        error: typeof (s as any)?.error === 'string' ? (s as any).error : undefined,
        tools: [] as Array<{ id: string; name: string; description?: string; ui?: boolean }>
      }))
      .sort((a, b) => a.name.localeCompare(b.name))

    // opencode exposes no MCP tool ids, so our server asks the MCP servers
    // themselves - remote ones over HTTP, local ones over stdio
    type Discovered = Record<string, {
      tools: Array<{ name: string; description?: string; ui?: boolean }>
      error?: string
      disabled?: boolean
      approx?: boolean
      skipped?: boolean
    }>
    const discovered = await $fetch<Discovered>('/api/v1/mcp-tools', {
      query: { directory: directory.value },
      timeout: 60000
    }).catch(() => ({} as Discovered))
    useMcpUiTools().learn(discovered)

    mcpInfo.value = mcpInfo.value.map((server) => {
      const found = discovered[server.name]
      return {
        ...server,
        error: server.error || found?.error,
        approx: found?.approx,
        skipped: found?.skipped,
        tools: (found?.tools || [])
          .map((t) => ({ id: `${server.name}_${t.name}`, name: t.name, description: t.description, ui: t.ui }))
          .sort((a, b) => a.name.localeCompare(b.name))
      }
    })
  } finally {
    mcpLoading.value = false
  }
}

onMounted(loadMeta)

function upsertMessage(info: MessageInfo) {
  if (info.sessionID !== sessionId.value) return
  const idx = messages.value.findIndex((m) => m.info.id === info.id)
  if (idx >= 0) {
    messages.value[idx] = { info, parts: messages.value[idx]!.parts }
  } else {
    messages.value.push({ info, parts: [] })
  }
  if (info.role === 'assistant') {
    // completed message clears busy even when session.idle got lost in an
    // SSE reconnect gap; a following incomplete message flips it back on
    busy.value = !info.time?.completed && !info.error
  }
  scrollToBottom()
}

function upsertPart(part: Part) {
  if (part.sessionID !== sessionId.value) return
  let msg = messages.value.find((m) => m.info.id === part.messageID)
  if (!msg) {
    msg = {
      info: { id: part.messageID, sessionID: part.sessionID, role: 'assistant' },
      parts: []
    }
    messages.value.push(msg)
  }
  const idx = msg.parts.findIndex((p) => p.id === part.id)
  if (idx >= 0) msg.parts.splice(idx, 1, part)
  else msg.parts.push(part)
  scrollToBottom()
}

/** `{ messageID, partID, field, delta }`: append to that part's text field. */
function applyPartDelta(props: Record<string, any>) {
  const { messageID, partID, delta } = props
  const field = typeof props.field === 'string' ? props.field : 'text'
  if (typeof delta !== 'string' || typeof partID !== 'string') return
  const msg = messages.value.find((m) => m.info.id === messageID)
  const idx = msg ? msg.parts.findIndex((p) => p.id === partID) : -1
  if (!msg || idx < 0) {
    // delta before its part: start one, the final message.part.updated fixes the rest
    upsertPart({ id: partID, messageID, sessionID: props.sessionID, type: 'text', [field]: delta } as unknown as Part)
    return
  }
  const part = msg.parts[idx] as Record<string, any>
  msg.parts.splice(idx, 1, { ...part, [field]: (typeof part[field] === 'string' ? part[field] : '') + delta } as Part)
  scrollToBottom()
}

// Some servers (opencode 1.14.x) stream text deltas but never send
// message.updated / message.part.updated: user messages and tool cards would
// only appear after a reload. While a run is busy without part events, and
// once it goes idle, the REST list is the source of truth.
let lastPartEventAt = 0
let syncTimer: ReturnType<typeof setTimeout> | undefined
let syncing = false
function syncMessages(delay = 0) {
  if (syncTimer) return
  syncTimer = setTimeout(async () => {
    syncTimer = undefined
    if (syncing || loading.value) return
    syncing = true
    try {
      const msgs = await api.messages(sessionId.value)
      if (msgs.length >= messages.value.filter((m) => !m.info.id.startsWith('local-')).length) {
        messages.value = msgs
        scrollToBottom()
      }
    } catch { /* keep the live view */ } finally {
      syncing = false
    }
  }, delay)
}
onBeforeUnmount(() => clearTimeout(syncTimer))

useOpencodeEvents(directory, (event) => {
  const props = (event.properties || {}) as Record<string, any>
  switch (event.type) {
    case 'message.updated':
      if (props.info) upsertMessage(props.info as MessageInfo)
      if (props.info?.sessionID === sessionId.value) {
        lastPartEventAt = Date.now()
        // Servers without an inbox (opencode 1.18/1.19) never emit
        // `prompt.delivered`: the user message appearing in the transcript is
        // the delivery. A row is keyed by the message id it will get, so this
        // also covers a `prompt.delivered` we missed.
        if (props.info.role === 'user') {
          // our own steer: its payload is already bound by id
          dropDeliveredSteer(props.info.id)
          // an idle send has a server-chosen id; bind the payload we sent
          if (!deliveredPayloads.has(props.info.id) && lastIdlePayload.value) {
            deliveredPayloads.set(props.info.id, { ...lastIdlePayload.value, delivery: undefined })
            lastIdlePayload.value = null
          }
        }
      }
      break
    case 'message.part.updated':
      if (props.part) upsertPart(props.part as Part)
      if (props.part?.sessionID === sessionId.value) lastPartEventAt = Date.now()
      break
    case 'message.part.delta':
      // opencode >= 1.2 streams text as deltas; message.part.updated only
      // carries the empty part at start and the full one at the end
      if (props.sessionID === sessionId.value) applyPartDelta(props)
      break
    case 'message.removed':
      if (props.sessionID === sessionId.value) {
        messages.value = messages.value.filter((m) => m.info.id !== props.messageID)
      }
      break
    case 'prompt.queued':
      // admitted, waiting for the running tool call to finish: show it now
      if (props.sessionID === sessionId.value && props.inboxID && props.delivery === 'steer') {
        const inboxID = props.inboxID as string
        // The inbox id is the message id we chose when sending, so the row is
        // identified exactly — no send-order guessing.
        // taken back while the POST was still in flight: the row is already
        // gone, but it is ours, so cancel instead of showing it
        if (recalledSteers.has(inboxID)) {
          const pending = recalledSteers.get(inboxID)!
          recalledSteers.delete(inboxID)
          // the admission is here: the row now has a real inbox id, so a failed
          // cancellation restores a row that can be cancelled again
          pending.inboxID = inboxID
          pending.recalling = true
          cancelInboxQuietly(inboxID).then((cancelled) => {
            if (cancelled) {
              // gone upstream: the recall can finish, so the draft comes back
              deliveredPayloads.delete(pending.key)
              seedFromPayload(pending.payload)
            } else {
              // still deliverable: show the row again so it can be retried
              pending.recalling = false
              if (!pendingSteers.value.some((p) => p.key === pending.key)) {
                pendingSteers.value.push(pending)
              }
            }
          })
          return
        }
        const files = Array.isArray(props.files) ? props.files : []
        const agents = Array.isArray(props.agents) ? props.agents : []
        const row = pendingSteers.value.find((p) => p.key === inboxID)
        // no local row (another tab sent it, or we reloaded): the inbox payload
        // is all we know, so rebuild the send from it — the `@path` files come
        // back as mention picks, inline files as attachments, and agents as
        // agent mentions — or a recall from here would restore only the text
        const rebuilt = row ? undefined : steerFromInbox({ text: props.text, files, agents }, directory.value)
        // count actual attachments: an `@path` mention is a file in the inbox
        // payload too, but it is not an attachment the row should advertise
        const attachments = rebuilt ? rebuilt.files.length : files.length
        const patch = { inboxID, text: String(props.text || ''), files: attachments }
        if (row) Object.assign(row, patch)
        else {
          pendingSteers.value.push({
            key: inboxID,
            ...patch,
            payload: {
              text: rebuilt!.text,
              files: rebuilt!.files.length ? rebuilt!.files : undefined,
              parts: rebuilt!.parts.length ? rebuilt!.parts : undefined
            }
          })
        }
      }
      break
    case 'prompt.delivered':
      // it is part of the transcript now: the real bubble takes over, and the
      // send behind it becomes what Retry replays
      if (props.sessionID === sessionId.value) {
        if (props.inboxID) recalledSteers.delete(props.inboxID)
        dropDeliveredSteer(props.inboxID)
      }
      break
    case 'prompt.dequeued':
      // taken back before delivery: nothing lands, so no row and no retry send
      if (props.sessionID === sessionId.value) {
        if (props.inboxID) {
          recalledSteers.delete(props.inboxID)
          deliveredPayloads.delete(props.inboxID)
        }
        dropDeliveredSteer(props.inboxID, { delivered: false })
      }
      break
    case 'session.idle':
      if (props.sessionID === sessionId.value) {
        onSessionIdle()
        syncMessages(300)
      }
      break
    case 'session.status':
      // newer servers: { sessionID, status: { type: 'idle' | 'busy' | 'retry' } }
      if (props.sessionID === sessionId.value && props.status?.type === 'idle') {
        onSessionIdle()
        syncMessages(300)
      } else if (props.sessionID === sessionId.value && Date.now() - lastPartEventAt > 2500) {
        syncMessages(1500)
      }
      break
    case 'session.error': {
      const sid = props.sessionID
      if (!sid || sid === sessionId.value) {
        busy.value = false
        const message = props.error?.data?.message || props.error?.name || 'Session error'
        toast.add({
          title: message,
          color: 'error',
          actions: [
            { label: 'Retry', icon: 'i-lucide-rotate-ccw', color: 'error', variant: 'soft', onClick: retryLast },
            { label: 'Continue', icon: 'i-lucide-play', color: 'neutral', variant: 'soft', onClick: continueRun }
          ]
        })
      }
      break
    }
    case 'permission.updated':
    case 'permission.asked': {
      const perm = props as unknown as PermissionRequest
      if (perm.sessionID === sessionId.value && perm.id) {
        if (!permissions.value.some((p) => p.id === perm.id)) permissions.value.push(perm)
      }
      break
    }
    case 'permission.replied': {
      const id = props.permissionID || props.id
      permissions.value = permissions.value.filter((p) => p.id !== id)
      break
    }
    case 'server.connected':
      // SSE (re)connected: events may have been missed while offline
      if (!loading.value) {
        api.messages(sessionId.value).then((msgs) => {
          messages.value = msgs
          const last = msgs[msgs.length - 1]
          busy.value = Boolean(
            last && last.info.role === 'assistant' && !last.info.time?.completed && !last.info.error
          )
          // the inbox events may be what we missed. A row is identified by the
          // message id it was sent with (`key`, echoed as the inbox id), which
          // *is* the id it lands under: compare identities, never text (a new
          // "Continue." is indistinguishable from an old one by its words).
          // Rows whose message is already in the transcript are delivered — on
          // 1.18/1.19 that is the only delivery signal there is.
          const landed = new Set(
            msgs.filter((m) => m.info.role === 'user').map((m) => m.info.id)
          )
          pendingSteers.value = pendingSteers.value.filter(
            (p) => !landed.has(p.key) && (!p.inboxID || !landed.has(p.inboxID))
          )
          // the idle event itself may have been lost in the gap
          if (!busy.value) drainQueue()
        }).catch(() => {})
        loadQuestions()
        loadPermissions()
      }
      break
    default:
      if (event.type.startsWith('question')) loadQuestions()
  }
})

type PromptPayload = {
  text: string
  model?: { providerID: string; modelID: string }
  agent?: string
  variant?: string
  tools?: Record<string, boolean>
  files?: Array<{ mime: string; filename: string; url: string }>
  /** @ mentions (file / agent parts), sent after the text like opencode does */
  parts?: Array<Record<string, unknown>>
  /**
   * How the message reaches a running agent (pi's steer / follow-up split):
   * - `steer`: admitted now, delivered as soon as the tool call in flight ends,
   *   so it redirects the run instead of waiting for it.
   * - `queue` (default): held by the web UI and sent once the agent is idle.
   */
  delivery?: 'steer' | 'queue'
}

// prompts sent while the agent is busy wait in a queue and fire on idle
const queue = ref<PromptPayload[]>([])
/**
 * Steers already admitted by opencode but not yet handed to the model. The
 * server holds them in the session inbox until the tool call in flight ends,
 * so the chat would otherwise look frozen between the click and the delivery.
 *
 * `key` is the row's stable identity: it starts as the local id we mint on
 * click and stays put, so events can never be matched to the wrong row just
 * because two prompts happen to read the same. `inboxID` is filled in once
 * opencode admits the prompt (= the user message id it will get).
 */
interface PendingSteer {
  key: string
  inboxID?: string
  text: string
  files: number
  /** a recall is waiting for the cancellation to be confirmed upstream */
  recalling?: boolean
  /** the original send, so a recall restores the prompt exactly (attachments and all) */
  payload: PromptPayload
}
const pendingSteers = ref<PendingSteer[]>([])
/**
 * Drop the pending row whose message has reached the conversation.
 *
 * The id is the message id the prompt was sent with (`key`), which opencode
 * echoes back as the inbox id on 2.x *and* uses for the user message itself on
 * every dialect. Matching `key` too is what clears a row on 1.18/1.19, where no
 * inbox (and so no `prompt.delivered`) exists: the transcript landing is the
 * delivery. Undefined (an event without an id) is ignored rather than clearing
 * everything.
 */
function dropDeliveredSteer(messageID: unknown, opts: { delivered?: boolean } = {}) {
  if (typeof messageID !== 'string' || !messageID) return
  pendingSteers.value = pendingSteers.value.filter((p) => {
    if (p.key !== messageID && p.inboxID !== messageID) return true
    // it reached the transcript: Retry must replay this send, not the next one
    if (opts.delivered !== false) deliveredPayloads.set(p.key, { ...p.payload, delivery: undefined })
    return false
  })
}
/**
 * Steers the user took back while their admission request was still in flight.
 * The row cannot be cancelled yet (no inbox id), so the intent is remembered
 * (with the row, so a failed cancellation can put it back) and the steer is
 * cancelled the moment opencode admits it — otherwise it would be delivered
 * and its row would reappear.
 */
const recalledSteers = new Map<string, PendingSteer>()
/**
 * The exact send behind each client-chosen steer id. Retry must replay the
 * prompt the last *delivered* user message came from: a later steer that was
 * refused or recalled never reaches the transcript, so it must not overwrite
 * the attachments/settings Retry replays.
 */
const deliveredPayloads = new Map<string, PromptPayload>()
/** Settings of the most recent send, whatever lane: what Continue reuses. */
const lastSettings = ref<PromptPayload | null>(null)
/** The last idle send; its server-chosen id is unknown until the message lands. */
const lastIdlePayload = ref<PromptPayload | null>(null)
/** What the prompt box should take back for editing (text, attachments, mention picks). */
type PromptSeed = {
  text: string
  ts: number
  files?: PromptPayload['files']
  picked?: Array<{ kind: 'agent' | 'file' | 'folder'; value: string }>
}
const promptSeed = ref<PromptSeed | null>(null)

function retryLast() {
  const lastUser = [...messages.value].reverse().find((m) => m.info.role === 'user')
  const text = (lastUser?.parts || [])
    // synthetic parts are opencode's own (file contents, agent hand-offs)
    .filter((p) => p.type === 'text' && !(p as { synthetic?: boolean }).synthetic)
    .map((p) => (p as { text?: string }).text || '')
    .join('\n')
    .trim()
  if (!text) {
    toast.add({ title: 'Nothing to retry', color: 'warning' })
    return
  }
  // the payload that belongs to that message, not merely the last one sent
  const remembered = lastUser ? deliveredPayloads.get(lastUser.info.id) : undefined
  dispatch({ ...(remembered || lastIdlePayload.value || {} as PromptPayload), text, delivery: undefined })
}

function continueRun() {
  dispatch({ ...(lastSettings.value || {} as PromptPayload), text: 'Continue.', parts: undefined })
}

function dispatch(payload: PromptPayload) {
  // a steer lands mid-run: keep following the live reply instead of pretending
  // a fresh turn started (the stream tells us when the run really ends)
  const steer = payload.delivery === 'steer'
  if (!steer) busy.value = true
  pinnedToBottom.value = true
  // Continue reuses the latest settings, whichever lane sent them; Retry uses
  // the payload bound to the delivered message (see `deliveredPayloads`).
  lastSettings.value = { ...payload, delivery: undefined }
  if (!steer) lastIdlePayload.value = { ...payload, delivery: undefined }
  const parts: Array<Record<string, unknown>> = [
    ...(payload.files || []).map((f) => ({ type: 'file', mime: f.mime, filename: f.filename, url: f.url })),
    ...(payload.text ? [{ type: 'text', text: payload.text }] : []),
    ...(payload.parts || [])
  ]
  // a steer waits in opencode's inbox before the model sees it: show the row
  // straight away. The message id is chosen here and echoed back by every
  // inbox event, so the row and its admission correlate by id instead of by
  // send order (concurrent steers can be admitted out of order, and two
  // prompts may legitimately read the same).
  let key: string | undefined
  if (steer) {
    key = steerMessageId()
    // Retry replays the send that is actually in the transcript: only a row
    // that reaches delivery (or is adopted from another tab) contributes.
    deliveredPayloads.set(key, { ...payload, delivery: undefined })
    pendingSteers.value.push({ key, text: payload.text, files: payload.files?.length || 0, payload })
  }
  api.prompt(sessionId.value, {
    parts: parts as never,
    model: payload.model,
    agent: payload.agent,
    variant: payload.variant,
    tools: payload.tools,
    // opencode names the mid-run lane "steer"; the idle lane is the default
    ...(steer ? { delivery: 'steer' as const, messageID: key } : {})
  }).catch((e) => {
    if (key) {
      const row = pendingSteers.value.find((p) => p.key === key)
      // Admitted before the request failed (the event beat the response): the
      // server owns the steer now, so the row must stay and stay cancelable.
      // Only a row that was never admitted is a false pending row.
      if (row?.inboxID) {
        recalledSteers.delete(key)
      } else {
        // refused before admission: it never reaches the transcript, so it must
        // not become the send Retry replays
        forgetPendingSteer(key)
        recalledSteers.delete(key)
        deliveredPayloads.delete(key)
      }
    }
    // a refused steer leaves the run it failed to join untouched
    if (!steer) busy.value = false
    toast.add({ title: 'Prompt failed', description: String(e?.data?.message || e), color: 'error' })
  })
  scrollToBottom(true)
}

// opencode built-in slash commands handled through their APIs
const BUILTIN_COMMANDS: Array<{ name: string; description: string }> = [
  { name: 'init', description: 'Analyze the project and create/update AGENTS.md' },
  { name: 'share', description: 'Share this conversation (returns a link)' },
  { name: 'compact', description: 'Summarize the conversation to free context' },
  { name: 'summarize', description: 'Alias of /compact' },
  { name: 'undo', description: 'Revert the last change' },
  { name: 'redo', description: 'Restore the reverted change' },
  { name: 'mcp', description: 'Manage MCP servers (list, add, test…)' },
  { name: 'reload', description: 'Reload opencode config (project, all, now), then continue this chat' },
  { name: 'skills', description: 'List the skills the agent can load (manage them on the Skills page)' },
  { name: 'test', description: 'UI demos, e.g. /test question' }
]

// built-ins the connected server can't run are not offered
const UNSUPPORTED_BUILTIN: Record<string, keyof Capabilities> = { share: 'share', mcp: 'mcp', reload: 'config' }
const allCommands = computed(() => [
  ...BUILTIN_COMMANDS.filter((c) => !UNSUPPORTED_BUILTIN[c.name] || caps.value[UNSUPPORTED_BUILTIN[c.name]!]),
  ...commands.value.map((c) => ({
    name: c.name,
    description: c.description || `${c.source || 'custom'} command`
  }))
])

async function runSlashCommand(text: string) {
  const trimmed = text.trim().replace(/^\//, '')
  const [name = '', ...rest] = trimmed.split(/\s+/)
  const args = rest.join(' ')
  try {
    switch (name) {
      case 'init':
        busy.value = true
        note('Running **/init** — analyzing the project…')
        api.runCommand(sessionId.value, 'init', args).catch(() =>
          dispatch({ text: 'Analyze this project and create or update AGENTS.md with build commands, conventions and architecture notes.' })
        )
        return
      case 'share': {
        const res = await api.share(sessionId.value)
        const url = (res as any)?.share?.url || (res as any)?.url
        note(url ? `Shared: ${url}` : 'Share requested.')
        return
      }
      case 'compact':
      case 'summarize':
        busy.value = true
        note('Summarizing the conversation…')
        api.summarize(sessionId.value).catch((e) => note(`❌ ${e?.data?.message || e}`))
        return
      case 'undo':
        await api.revert(sessionId.value)
        note('Reverted the last change.')
        loadAll()
        return
      case 'redo':
        await api.unrevert(sessionId.value)
        note('Restored the reverted change.')
        loadAll()
        return
      case 'skills': {
        const res = await $fetch<{ skills: Array<{ name: string; description?: string; source: string; permission: string }> }>(
          '/api/v1/skills', { query: { directory: directory.value }, timeout: 60_000 })
        const rows = res.skills.map((s) => `| \`${s.name}\` | ${s.source} | ${s.permission === 'allow' ? 'auto' : s.permission === 'deny' ? 'off' : 'ask'} | ${(s.description || '').replace(/\|/g, '/').slice(0, 140)} |`)
        note([
          `**Skills** (${res.skills.length}) — [manage them](/p/${route.params.dir}/skills)`,
          '',
          '| skill | source | mode | when it is used |',
          '| --- | --- | --- | --- |',
          ...(rows.length ? rows : ['| _none_ | | | |']),
          '',
          'Ask for one by name ("use the release-notes skill…") or let the agent pick it from its description.'
        ].join('\n'))
        return
      }
      case 'reload': {
        // /reload [all] [now] [stay]: re-read opencode's config (new MCP
        // servers, agents…) and, unless "stay", continue this chat afterwards
        const words = args.toLowerCase().split(/\s+/)
        const scope = words.includes('all') ? 'all' : 'project'
        const now = words.includes('now')
        const resume = !words.includes('stay')
        note(`Reloading ${scope === 'all' ? 'every project' : 'this project'}${now ? ' now' : ' once its chats are idle'}${resume ? ' — this chat continues afterwards' : ''}…`)
        const state = await reload({ scope, directory: directory.value, when: now ? 'now' : 'idle', resume: resume ? [sessionId.value] : undefined })
        if (state?.state === 'done') {
          note(resume ? '✅ Reloaded. Continuing the chat…' : '✅ Reloaded. New messages use the new config.')
          loadMeta()
        }
        return
      }
      default: {
        if (commands.value.some((c) => c.name === name)) {
          busy.value = true
          api.runCommand(sessionId.value, name, args).catch((e) => {
            busy.value = false
            note(`❌ /${name}: ${e?.data?.message || e}`)
          })
          return
        }
        note([
          `Unknown command: \`/${name}\`. Available:`,
          '',
          ...allCommands.value.map((c) => `- \`/${c.name}\` — ${c.description}`)
        ].join('\n'))
      }
    }
  } catch (e) {
    note(`❌ /${name}: ${(e as any)?.data?.message || e}`)
  }
}

function send(payload: PromptPayload) {
  const trimmed = payload.text.trim()
  // !cmd -> run a shell command inside the session
  if (trimmed.startsWith('!')) {
    const cmd = trimmed.slice(1).trim()
    if (!cmd) return
    if (!caps.value.shell) {
      note('❌ shell commands are not available on this opencode server (v2 protocol)')
      return
    }
    busy.value = true
    note(`$ ${cmd}`)
    api.shell(sessionId.value, cmd).catch((e) => {
      busy.value = false
      note(`❌ shell: ${e?.data?.message || e}`)
    })
    return
  }
  // /mcp … -> handled locally by the UI, never sent to the agent
  if (trimmed.startsWith('/mcp') && caps.value.mcp) {
    runMcpCommand(payload.text)
    return
  }
  // /test question -> inject a demo question card to try the reply flow
  if (payload.text.trim().startsWith('/test')) {
    questions.value.push({
      id: `local-demo-${Date.now()}`,
      questions: [{
        header: 'Demo question',
        question: 'Which JS framework do you want?',
        options: [
          { label: 'Vue', description: 'Nuxt, composition API' },
          { label: 'Svelte', description: 'SvelteKit, runes' },
          { label: 'React', description: 'Next.js, hooks' }
        ]
      }]
    })
    note('Demo question injected — the chat input is replaced by the answer card until you reply or dismiss. Type your own answer in the text field for the "Other" case.')
    return
  }
  // any other /command -> opencode command runner
  if (trimmed.startsWith('/')) {
    runSlashCommand(trimmed)
    return
  }
  if (busy.value) {
    // steer injects into the run in flight; everything else keeps waiting here
    if (payload.delivery === 'steer') {
      dispatch({ ...payload, delivery: 'steer' })
      return
    }
    queue.value.push(payload)
    return
  }
  // nothing is running: a steer is just a normal prompt
  dispatch({ ...payload, delivery: undefined })
}

// `busy` also drops between the steps of one run (an assistant message
// completes, the next one starts), so the queue waits for the server's real
// idle signal instead of any busy -> false flip
function onSessionIdle() {
  busy.value = false
  loadTodos()
  drainQueue()
}

let queueTimer: ReturnType<typeof setTimeout> | undefined
function drainQueue() {
  clearTimeout(queueTimer)
  if (!queue.value.length) return
  // small delay so the finished reply settles before the next prompt; a run
  // that started meanwhile keeps the queue waiting for its own idle
  queueTimer = setTimeout(() => {
    if (busy.value || !queue.value.length) return
    dispatch(queue.value.shift()!)
  }, 400)
}
onBeforeUnmount(() => clearTimeout(queueTimer))

async function abort() {
  try {
    await api.abort(sessionId.value)
    busy.value = false
  } catch {
    toast.add({ title: 'Abort failed', color: 'error' })
  }
}

/** Seed the prompt box with a whole send, so recalling it loses nothing. */
function seedFromPayload(payload: PromptPayload) {
  promptSeed.value = {
    text: payload.text,
    // a follow-up may be files only; a steer may carry `@` mention parts
    files: payload.files,
    picked: pickedFromParts(payload.parts),
    ts: Date.now()
  }
}

/**
 * Take a waiting steer back into the prompt box, or refuse to touch it.
 *
 * The draft is only restored once the steer is really gone upstream: a
 * cancellation that fails leaves it deliverable, so restoring it first would
 * both lie about the run (the text reappears while the steer can still land)
 * and lose the chance to try again.
 */
async function recallSteer(item: PendingSteer) {
  if (item.recalling) return

  // Nothing to cancel: the server hands prompts straight to the run (1.18/1.19)
  // and no inbox exists, so a "recall" would promise something it cannot do.
  if (!caps.value.inbox) {
    toast.add({
      title: 'This server cannot take a steer back',
      description: 'opencode holds steers in a session inbox on 2.x only; here the message is already on its way.',
      color: 'warning'
    })
    return
  }

  // Not admitted yet: the POST is still in flight, so the cancellation must
  // wait for the inbox id. The intent is remembered (with the row) and the
  // recall finishes when `prompt.queued` arrives — or the row returns if the
  // cancel does not go through.
  if (!item.inboxID) {
    recalledSteers.set(item.key, item)
    pendingSteers.value = pendingSteers.value.filter((p) => p.key !== item.key)
    return
  }

  item.recalling = true
  try {
    await api.cancelInbox(sessionId.value, item.inboxID)
  } catch (e) {
    // the run may have picked it up in the meantime: it is in the transcript now
    toast.add({
      title: 'Could not take that steer back',
      description: String((e as { data?: { message?: string } })?.data?.message || e),
      color: 'warning'
    })
    // keep the row (and the text in it): the steer may still be delivered
    item.recalling = false
    syncMessages(300)
    return
  }
  forgetPendingSteer(item.key)
  deliveredPayloads.delete(item.key)
  seedFromPayload(item.payload)
}

/** Drop a row: it no longer describes a steer worth showing. */
function forgetPendingSteer(key: string) {
  pendingSteers.value = pendingSteers.value.filter((p) => p.key !== key)
}

/** Cancel an admitted steer we no longer want; resolves to whether it is gone. */
function cancelInboxQuietly(inboxID: string) {
  return api.cancelInbox(sessionId.value, inboxID)
    .then(() => true)
    .catch(() => { syncMessages(300); return false })
}

/** Move a queued follow-up back into the prompt box to edit and resend it. */
function recallFollowUp(index: number) {
  const [item] = queue.value.splice(index, 1)
  if (!item) return
  // the whole send comes back, not just its text: a follow-up may be files only
  seedFromPayload(item)
}

// current activity while busy: last running tool, else reasoning/thinking
const activity = computed(() => {
  if (!busy.value) return ''
  const last = messages.value[messages.value.length - 1]
  if (!last || last.info.role !== 'assistant') return 'thinking…'
  for (let i = last.parts.length - 1; i >= 0; i--) {
    const part = last.parts[i] as Record<string, any>
    if (part.type === 'tool' && part.state?.status === 'running') {
      return `${part.tool}${part.state?.title ? ` · ${part.state.title}` : ''}`
    }
    if (part.type === 'reasoning' && !part.time?.end) return 'thinking…'
    if (part.type === 'text' && !part.time?.end) return 'writing…'
  }
  return 'working…'
})

/**
 * Server-side start of the current run: the user prompt that triggered it
 * (the assistant reply may not exist yet). Used by the working indicator so
 * its timer survives navigating away and back.
 */
const workingSince = computed(() => {
  if (!busy.value) return 0
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const m = messages.value[i]
    if (m?.info.role === 'user') return m.info.time?.created || 0
  }
  return 0
})

async function respondPermission(perm: PermissionRequest, response: 'once' | 'always' | 'reject') {
  try {
    await api.respondPermission(perm.sessionID, perm.id, response)
    permissions.value = permissions.value.filter((p) => p.id !== perm.id)
  } catch (e) {
    toast.add({ title: 'Failed to respond', description: String(e), color: 'error' })
  }
}

// ---- drop files anywhere on the chat to attach them ----
const promptBox = ref<{ addFiles: (files: Iterable<File>) => void } | null>(null)
const dragDepth = ref(0)
const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files')
function onDragEnter(e: DragEvent) {
  if (!hasFiles(e)) return
  e.preventDefault()
  dragDepth.value++
}
function onDragOver(e: DragEvent) {
  if (!hasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
}
function onDragLeave(e: DragEvent) {
  if (!hasFiles(e)) return
  dragDepth.value = Math.max(0, dragDepth.value - 1)
}
function onDrop(e: DragEvent) {
  if (!hasFiles(e)) return
  e.preventDefault()
  dragDepth.value = 0
  const files = Array.from(e.dataTransfer?.files || [])
  if (!files.length) return
  if (!promptBox.value) {
    toast.add({ title: 'Answer the question first', description: 'Files can be attached once the chat input is back.', color: 'warning' })
    return
  }
  promptBox.value.addFiles(files)
}

useHead(() => ({ title: `${session.value?.title || 'Chat'} · opencode web` }))
</script>

<template>
  <div
    class="flex-1 flex min-h-0 transition-[margin] duration-300"
    :class="chatWidth.wideApps.value ? 'oc-wide-apps' : ''"
    :style="{
      '--oc-chat-max': chatWidth.maxWidth.value,
      ...(effectiveView === 'side' && !isSmallScreen ? { marginRight: 'min(42vw, 42rem)' } : {})
    }"
  >
  <div
    class="relative flex-1 flex flex-col min-h-0 min-w-0"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <!-- drop target overlay while files are dragged over the chat -->
    <Transition name="oc-fade">
      <div
        v-if="dragDepth > 0"
        class="absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed border-(--ui-border-inverted)/50 bg-default/85 backdrop-blur-sm pointer-events-none"
      >
        <UIcon name="i-lucide-image-up" class="size-10 text-highlighted" />
        <p class="text-sm text-highlighted">Drop to attach</p>
        <p class="text-xs text-dimmed">Images, PDFs and text files up to 10 MB</p>
      </div>
    </Transition>
    <!-- session header: title + actions; phones get a compact row with the
         actions in an overflow menu (sound toggle is in the mobile app bar) -->
    <div class="flex items-center gap-2 h-10 md:h-12 pl-3 pr-1 md:px-4 bg-muted/50 shrink-0">
      <!-- subagent session: way back to the conversation that started it -->
      <UTooltip v-if="session?.parentID" text="Back to the parent conversation">
        <UButton
          :to="`/p/${route.params.dir}/session/${session.parentID}`"
          icon="i-lucide-corner-left-up"
          color="neutral"
          variant="soft"
          size="xs"
          class="oc-tap shrink-0 oc-appear"
          label="Parent"
          :ui="{ label: 'hidden sm:inline' }"
          aria-label="Back to the parent conversation"
        />
      </UTooltip>
      <UBadge v-if="session?.parentID" color="primary" variant="subtle" size="sm" icon="i-lucide-bot" class="shrink-0">
        {{ session.agent || 'subagent' }}
      </UBadge>
      <UInput
        v-if="renamingTitle"
        id="session-title-input"
        v-model="titleDraft"
        size="xs"
        class="flex-1 min-w-0 md:flex-none md:w-72"
        @keydown.enter.prevent="commitTitleRename"
        @keydown.esc="renamingTitle = false"
        @blur="commitTitleRename"
      />
      <UTooltip v-else text="Click to rename">
        <button
          class="oc-tap min-w-0 text-left text-sm font-medium truncate cursor-pointer hover:underline decoration-dotted underline-offset-2"
          @click="startTitleRename"
        >{{ session?.title || 'Untitled session' }}</button>
      </UTooltip>
      <UBadge v-if="busy" color="warning" variant="subtle" size="sm" class="animate-pulse shrink-0">working</UBadge>
      <span class="flex-1" :class="renamingTitle ? 'max-md:hidden' : ''" />
      <div class="hidden md:flex items-center gap-2 min-w-0">
        <UTooltip v-if="caps.fork" text="Fork this conversation">
          <UButton
            icon="i-lucide-git-branch"
            color="neutral"
            variant="ghost"
            size="xs"
            class="oc-tap"
            aria-label="Fork this conversation"
            @click="forkSession()"
          />
        </UTooltip>
        <UTooltip v-if="caps.diff" text="Show file changes">
          <UButton
            icon="i-lucide-file-diff"
            color="neutral"
            variant="ghost"
            size="xs"
            class="oc-tap"
            aria-label="Show file changes"
            @click="openDiff"
          />
        </UTooltip>
        <UTooltip :text="projectMeta.isFavorite(directory, sessionId) ? 'Unfavorite' : 'Favorite'">
          <UButton
            icon="i-lucide-star"
            color="neutral"
            variant="ghost"
            size="xs"
            class="oc-tap"
            :class="projectMeta.isFavorite(directory, sessionId) ? 'text-amber-400 hover:text-amber-300' : ''"
            :ui="{ leadingIcon: projectMeta.isFavorite(directory, sessionId) ? 'oc-filled' : '' }"
            :aria-label="projectMeta.isFavorite(directory, sessionId) ? 'Unfavorite conversation' : 'Favorite conversation'"
            @click="projectMeta.toggleFavorite(directory, sessionId)"
          />
        </UTooltip>
        <UDropdownMenu :items="chatWidth.menu.value" :content="{ align: 'end' }">
          <UTooltip text="Chat width">
            <UButton
              icon="i-lucide-move-horizontal"
              color="neutral"
              variant="ghost"
              size="xs"
              class="oc-tap"
              aria-label="Chat width"
            />
          </UTooltip>
        </UDropdownMenu>
        <UTooltip :text="chime.enabled.value ? 'Disable reply sound' : 'Enable reply sound'">
          <UButton
            :icon="chime.enabled.value ? 'i-lucide-bell-ring' : 'i-lucide-bell-off'"
            color="neutral"
            variant="ghost"
            size="xs"
            class="oc-tap"
            :aria-label="chime.enabled.value ? 'Disable reply sound' : 'Enable reply sound'"
            @click="chime.toggle()"
          />
        </UTooltip>
        <span class="text-xs text-dimmed font-mono truncate max-w-64">{{ directory }}</span>
      </div>
      <!-- non-modal, and no focus return to the trigger: "Rename" must leave
           the focus (and the phone keyboard) in the title input -->
      <UDropdownMenu
        :items="sessionMenu"
        :modal="false"
        :content="{
          align: 'end',
          onCloseAutoFocus: (e: Event) => {
            e.preventDefault()
            if (renamingTitle) focusTitleInput()
          }
        }"
      >
        <UButton
          icon="i-lucide-ellipsis-vertical"
          color="neutral"
          variant="ghost"
          size="xs"
          class="oc-tap md:hidden"
          aria-label="Session actions"
        />
      </UDropdownMenu>
    </div>

    <!-- live todo list from the agent -->
    <CollapseTransition>
      <div v-if="todos.length" class="bg-muted/40 px-3 sm:px-4 py-1.5 shrink-0">
        <div class="max-w-(--oc-chat-max) mx-auto">
          <button
            class="flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-dimmed cursor-pointer"
            @click="todosOpen = !todosOpen"
          >
            Todos ({{ todos.filter(t => t.status === 'completed').length }}/{{ todos.length }})
            <UIcon
              name="i-lucide-chevron-down"
              class="size-3 transition-transform duration-200"
              :class="todosOpen ? 'rotate-180' : ''"
            />
          </button>
          <CollapseTransition>
            <div v-if="todosOpen" class="pt-1 space-y-0.5">
              <div
                v-for="(todo, i) in todos"
                :key="i"
                class="flex items-center gap-1.5 text-xs"
                :class="todo.status === 'completed' ? 'text-dimmed line-through' : 'text-muted'"
              >
                <UIcon
                  :name="todoIcon(todo.status)"
                  class="size-3.5 shrink-0"
                  :class="todo.status === 'in_progress' ? 'animate-spin text-highlighted' : ''"
                />
                {{ todo.content }}
              </div>
            </div>
          </CollapseTransition>
        </div>
      </div>
    </CollapseTransition>

    <!-- @container: apps and tables measure the scroller to break out of a
         narrower column (.oc-breakout) -->
    <div
      ref="scroller"
      class="@container flex-1 overflow-y-auto min-h-0 py-2"
      @scroll.passive="onScroll"
    >
      <div class="max-w-(--oc-chat-max) mx-auto">
        <div v-if="loading" class="px-3 sm:px-4 py-4 space-y-4">
          <div class="space-y-2">
            <USkeleton class="h-9 w-2/3" />
          </div>
          <div class="space-y-2">
            <USkeleton class="h-4 w-full" />
            <USkeleton class="h-4 w-5/6" />
            <USkeleton class="h-4 w-3/4" />
          </div>
          <div class="space-y-2">
            <USkeleton class="h-8 w-1/2" />
            <USkeleton class="h-4 w-4/6" />
          </div>
        </div>
        <div v-else-if="loadError" class="px-3 sm:px-4 py-10">
          <UAlert
            color="error"
            variant="subtle"
            icon="i-lucide-plug-zap"
            title="Cannot load this session"
            :description="loadError"
          >
            <template #actions>
              <UButton size="xs" color="error" variant="soft" icon="i-lucide-refresh-cw" label="Retry" @click="loadAll" />
            </template>
          </UAlert>
        </div>
        <template v-else>
          <div v-if="!messages.length" class="text-center py-16 text-sm text-dimmed">
            Send the first message to start working.
          </div>
          <ChatMessageItem
            v-for="message in messages"
            :key="message.info.id"
            :message="message"
            :can-fork="caps.fork"
            @fork="forkSession(message.info.id)"
            @retry="retryLast"
            @continue="continueRun"
            @edit="(text) => { promptSeed = { text, ts: Date.now() } }"
          />
          <ChatPermissionPrompt
            v-for="perm in permissions"
            :key="perm.id"
            :permission="perm"
            @respond="(r) => respondPermission(perm, r)"
          />
          <!-- local command output (/mcp …) -->
          <div
            v-for="n in localNotes"
            :key="n.id"
            class="oc-appear mx-3 sm:mx-4 my-2 rounded-sm bg-muted px-3 py-2"
          >
            <div class="flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-dimmed mb-1">
              <UIcon name="i-lucide-terminal" class="size-3" /> local
            </div>
            <Markdown :text="n.text" />
          </div>
          <!-- steers admitted by opencode but not handed to the model yet -->
          <CollapseTransition>
          <div v-if="pendingSteers.length" class="px-3 sm:px-4 py-1 space-y-1">
            <div
              v-for="item in pendingSteers"
              :key="item.key"
              class="oc-appear oc-steer-pending flex items-start gap-2 rounded-sm border border-dashed border-primary/40 bg-primary/5 px-2.5 py-1.5 text-xs"
            >
              <UIcon name="i-lucide-corner-up-right" class="size-3.5 text-primary shrink-0 mt-0.5" />
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-primary/80">
                  <span>steer</span>
                  <UIcon name="i-lucide-loader-circle" class="size-3 animate-spin" />
                  <span class="normal-case tracking-normal text-dimmed">waiting for the current tool call to finish</span>
                </div>
                <div class="truncate font-mono text-muted">{{ item.text }}</div>
                <div v-if="item.files" class="text-[10px] text-dimmed">{{ item.files }} attachment{{ item.files > 1 ? 's' : '' }}</div>
              </div>
              <UButton
                v-if="caps.inbox"
                icon="i-lucide-undo-2"
                size="xs"
                color="neutral"
                variant="ghost"
                class="relative oc-tap-zone shrink-0"
                aria-label="Move back to the input box"
                title="Move back to the input box to edit it"
                @click="recallSteer(item)"
              />
              <UTooltip
                v-else
                text="This server has no session inbox: the steer cannot be taken back"
              >
                <UIcon name="i-lucide-lock" class="size-3.5 text-dimmed shrink-0 mt-0.5" />
              </UTooltip>
            </div>
          </div>
          </CollapseTransition>
          <ChatWorking v-if="busy" :activity="activity" :since="workingSince" />

          <!-- queued follow-ups (steers never wait here: the server holds them) -->
          <CollapseTransition>
          <div v-if="queue.length" class="px-3 sm:px-4 py-1 space-y-1">
            <div
              v-for="(item, i) in queue"
              :key="i"
              class="oc-appear flex items-center gap-2 rounded-sm bg-elevated/70 px-2.5 py-1.5 text-xs"
            >
              <UIcon name="i-lucide-clock" class="size-3.5 text-dimmed shrink-0" />
              <span class="truncate flex-1 font-mono text-muted">{{ item.text }}</span>
              <UButton
                icon="i-lucide-undo-2"
                size="xs"
                color="neutral"
                variant="ghost"
                class="relative oc-tap-zone"
                aria-label="Move back to the input box"
                title="Move back to the input box to edit it"
                @click="recallFollowUp(i)"
              />
              <UButton
                icon="i-lucide-x"
                size="xs"
                color="neutral"
                variant="ghost"
                class="relative oc-tap-zone"
                aria-label="Remove queued follow-up"
                @click="queue.splice(i, 1)"
              />
            </div>
          </div>
          </CollapseTransition>
        </template>
      </div>
    </div>

    <!-- a pending agent question replaces the chat input (TUI-style focus) -->
    <div v-if="questions[0]" class="bg-muted px-3 sm:px-4 py-2 sm:py-3 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      <div class="max-w-(--oc-chat-max) mx-auto">
        <ChatQuestionPrompt
          :key="questions[0].id"
          :request="questions[0]"
          class="!mx-0 !my-0"
          @reply="(answers) => replyQuestion(questions[0]!.id, answers)"
          @reject="rejectQuestion(questions[0]!.id)"
        />
        <p v-if="questions.length > 1" class="text-[10px] text-dimmed mt-1">
          +{{ questions.length - 1 }} more question(s) after this one
        </p>
      </div>
    </div>

    <ChatPromptBox
      v-else
      ref="promptBox"
      :providers="providers"
      :default-model="serverDefaultModel"
      :agents="agents"
      :mcp-info="mcpInfo"
      :mcp-loading="mcpLoading"
      :meta-loading="metaLoading"
      :queue-length="queue.length"
      :commands="allCommands"
      :seed="promptSeed"
      @seed-consumed="promptSeed = null"
      :busy="busy"
      :directory="directory"
      @send="send"
      @abort="abort"
      @refresh-providers="loadMeta"
    />

    </div>

    <!-- MCP app viewer: ONE persistent container so the iframe survives
         side <-> fullscreen moves without reloading -->
    <Teleport to="body">
      <!-- oc-safe-pad: fullscreen on a phone must clear the notch, the home
           indicator and landscape side insets -->
      <div
        v-if="viewer.appId.value && viewer.view.value"
        class="oc-safe-pad fixed z-50 bg-default flex flex-col gap-2 shadow-2xl"
        :class="effectiveView === 'side'
          ? 'right-0 inset-y-0 w-[42%] max-w-2xl border-l border-default'
          : 'inset-0 sm:[--oc-pad:1rem]'"
      >
        <div class="flex items-center gap-1 shrink-0">
          <span class="text-xs text-muted truncate flex-1 px-1">
            {{ viewerResource?.title || 'MCP app' }}
          </span>
          <UTooltip v-if="effectiveView === 'side'" text="Fullscreen">
            <UButton icon="i-lucide-maximize-2" size="xs" color="neutral" variant="ghost" class="oc-tap" aria-label="Fullscreen" @click="viewer.open(viewer.appId.value, 'full')" />
          </UTooltip>
          <UTooltip v-else text="Dock to side panel">
            <UButton icon="i-lucide-panel-right" size="xs" color="neutral" variant="ghost" class="oc-tap hidden xl:inline-flex" aria-label="Dock to side panel" @click="viewer.open(viewer.appId.value, 'side')" />
          </UTooltip>
          <UTooltip text="Move back to the chat">
            <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" class="oc-tap" aria-label="Close app viewer" @click="viewer.close()" />
          </UTooltip>
        </div>

        <!-- staged loading for deep links (?app=…&view=full on a fresh load) -->
        <div
          v-if="!viewerResource"
          class="flex-1 flex flex-col items-center justify-center gap-3 text-muted"
        >
          <UIcon name="i-lucide-loader-circle" class="size-8 animate-spin" />
          <p class="text-sm oc-shimmer-text">
            {{ loading ? 'Loading session…' : 'Loading UI component…' }}
          </p>
          <p class="text-xs text-dimmed max-w-xs text-center">
            The conversation is being restored and the MCP app re-fetched from its server.
          </p>
        </div>
        <ChatMcpHtmlFrame
          v-else
          :html="viewerResource.html"
          :url="viewerResource.url"
          :script="viewerResource.script"
          :app="viewerResource.app"
          :app-data="viewerResource.appData"
          :title="viewerResource.title"
          viewer
          class="flex-1 min-h-0"
        />
      </div>
    </Teleport>

    <!-- diff slideover -->
    <USlideover
      v-model:open="diffOpen"
      title="File changes"
      description="Everything this session edited."
      :ui="{
        header: 'pt-[max(1rem,env(safe-area-inset-top))]',
        close: 'top-[max(1rem,env(safe-area-inset-top))] oc-tap-zone',
        body: 'pb-[max(1rem,env(safe-area-inset-bottom))]'
      }"
    >
      <template #body>
        <div v-if="diffLoading" class="space-y-2">
          <USkeleton v-for="i in 4" :key="i" class="h-5 w-full" />
        </div>
        <div v-else-if="!diffFiles.length" class="text-sm text-dimmed py-6 text-center">
          No changes recorded for this session.
        </div>
        <div v-else class="space-y-4">
          <div v-for="entry in diffFiles" :key="entry.file">
            <div class="flex items-center gap-1.5 text-xs font-mono text-highlighted mb-1">
              <UIcon name="i-lucide-file-diff" class="size-3.5" />
              {{ entry.file }}
            </div>
            <pre class="text-[11px] font-mono bg-muted rounded-sm p-2 overflow-x-auto leading-relaxed"><template v-for="(line, i) in entry.text.split('\n')" :key="i"><span :class="diffLineClass(line)">{{ line }}</span>{{ '\n' }}</template></pre>
          </div>
        </div>
      </template>
    </USlideover>
  </div>
</template>
