import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRemoteAttentionClient,
  type AttentionRpcTransport,
} from '@dsh-remote/client-core'
import {
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_TITLE_CHARS,
  type AttentionDigest,
  type AttentionFollowEvent,
  type AttentionItem,
} from '@dsh-remote/protocol'
import {
  AttentionDeepLinkBuffer,
  buildAttentionDeepLinkUrl,
  buildConversationDeepLinkUrl,
  parseAttentionDeepLink,
} from '../src/lib/attention-deeplink'
import {
  filterAttentionItemsByBackend,
  resolveAttentionBackendIdentity,
  selectAttentionBackendFilters,
} from '../src/lib/attention-backend'
import { RemoteServerApi } from '../src/services/api'
import { reconcileTrustedDevices, type DeviceDirectoryApi } from '../src/services/device-directory'
import {
  createLiveSurfaceController,
  syncPushTokensIfSupported,
  type LiveSurfaceForegroundBridge,
} from '../src/services/live-surface'
import {
  deriveAttentionDigest,
  deriveLegacyAttentionItems,
  resolveHostAttentionOverview,
  selectAttentionCounts,
  selectAttentionGroups,
  selectCrossHostAttentionCounts,
  totalAttentionDigestCount,
  useAttentionStore,
  type HostAttentionOverview,
} from '../src/state/attention-store'
import { strings } from '../src/locales/i18n'
import {
  buildDigestBreakdownDescriptors,
  buildSortedHostEntries,
  computeNextCountdownDelayMs,
  formatDetachedCountdown,
  resolvePillPriority,
  resolveRemoteHintKind,
} from '../src/screens/attention-inbox/model'
import type { RemoteDevice } from '../src/types'

const VALID_TOKEN = '0123456789abcdef0123456789abcdef'

function makeDigest(overrides: Partial<AttentionDigest> = {}): AttentionDigest {
  return {
    revision: 1,
    pendingApprovals: 0,
    pendingQuestions: 0,
    runningSessions: 0,
    completedUnread: 0,
    urgentKind: null,
    urgency: 'silent',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeItem(overrides: Partial<AttentionItem> & Pick<AttentionItem, 'id' | 'sessionId' | 'status'>): AttentionItem {
  return {
    backend: 'harness',
    mode: 'agent',
    sessionTitle: 'Session',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function createFakeAttentionTransport() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const calls: Array<{ method: string; params: unknown }> = []
  let callHandler: (method: string, params: unknown) => Promise<unknown> = async () => ({})

  const transport: AttentionRpcTransport = {
    call: async (method, params) => {
      calls.push({ method, params })
      return callHandler(method, params)
    },
    onEvent: (event, listener) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
  }

  return {
    transport,
    calls,
    setHandler(fn: (method: string, params: unknown) => Promise<unknown>) {
      callHandler = fn
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) {
        listener(payload)
      }
    },
  }
}

afterEach(() => {
  useAttentionStore.getState().reset()
  vi.restoreAllMocks()
})

describe('attention deep link parser and cold-start buffer', () => {
  it('parses dshremote://attention with and without valid opaque token', () => {
    const withToken = parseAttentionDeepLink(buildAttentionDeepLinkUrl('host-1', VALID_TOKEN))
    expect(withToken).toEqual({
      kind: 'attention',
      hostId: 'host-1',
      token: VALID_TOKEN,
      rawUrl: `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
    })

    const withoutToken = parseAttentionDeepLink('dshremote://attention?host=host-2')
    expect(withoutToken).toEqual({
      kind: 'attention',
      hostId: 'host-2',
      rawUrl: 'dshremote://attention?host=host-2',
    })
  })

  it('rejects invalid attention tokens and untrusted schemes fail-closed', () => {
    expect(parseAttentionDeepLink('dshremote://attention?host=host-1&token=not-hex')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://attention?host=host-1&token=ABCDEF0123456789ABCDEF0123456789')).toBeNull()
    expect(parseAttentionDeepLink('https://example.com/attention?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://unknown?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://attention')).toBeNull()
    expect(parseAttentionDeepLink('not a url')).toBeNull()
  })

  it('parses dshremote://conversation with mode=agent and default mode, rejecting unknown modes', () => {
    expect(parseAttentionDeepLink(buildConversationDeepLinkUrl('host-1', 'agent-sess'))).toEqual({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 'agent-sess',
      mode: 'agent',
      rawUrl: 'dshremote://conversation?host=host-1&session=agent-sess&mode=agent',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1&mode=agent')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1&mode=admin')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1&mode=bot')).toBeNull()
  })

  it('buffers and deduplicates duplicate cold-start links', () => {
    const buffer = new AttentionDeepLinkBuffer()
    const url = buildAttentionDeepLinkUrl('host-1', VALID_TOKEN)
    expect(buffer.enqueueUrl(url)).not.toBeNull()
    expect(buffer.enqueueUrl(url)).toBeNull()
    expect(buffer.peek()?.kind).toBe('attention')
    const taken = buffer.take()
    expect(taken?.kind).toBe('attention')
    expect(buffer.peek()).toBeUndefined()
  })
})

describe('cross-host presence attentionDigest parsing and reconciliation', () => {
  it('parses valid digest for online hosts, ignores invalid digests, and clears offline digests', async () => {
    const validDigest = makeDigest({
      revision: 4,
      pendingApprovals: 1,
      runningSessions: 2,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/devices')) {
        return new Response(JSON.stringify({
          items: [
            {
              deviceId: 'host-online',
              name: 'MacBook',
              platform: 'darwin',
              role: 'host',
              membershipId: 'm1',
              online: true,
              attentionDigest: validDigest,
            },
            {
              deviceId: 'host-bad-digest',
              name: 'Linux',
              platform: 'linux',
              role: 'host',
              membershipId: 'm2',
              online: true,
              attentionDigest: { ...validDigest, leakedPlaintext: 'secret' },
            },
            {
              deviceId: 'host-offline',
              name: 'Windows',
              platform: 'win32',
              role: 'host',
              membershipId: 'm3',
              online: false,
              attentionDigest: validDigest,
            },
          ],
        }), { status: 200 })
      }
      if (url.endsWith('/presence')) {
        return new Response(JSON.stringify({
          deviceId: 'host-online',
          online: true,
          attentionDigest: validDigest,
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const api = new RemoteServerApi('https://remote.example.com', 'access-token', fetchMock as unknown as typeof fetch)
    const listed = await api.listDevices()
    expect(listed.find(d => d.deviceId === 'host-online')?.attentionDigest).toEqual(validDigest)
    expect(listed.find(d => d.deviceId === 'host-bad-digest')?.attentionDigest).toBeUndefined()
    expect(listed.find(d => d.deviceId === 'host-offline')?.attentionDigest).toBeUndefined()

    const presence = await api.getPresence('host-online')
    expect(presence.attentionDigest).toEqual(validDigest)

    const trusted: RemoteDevice[] = [
      {
        deviceId: 'host-1',
        name: 'Desk',
        platform: 'linux',
        identityKey: 'k1',
        membershipId: 'm1',
        online: true,
        trusted: true,
        attentionDigest: validDigest,
      },
    ]
    const dirApi: DeviceDirectoryApi = {
      listDevices: async () => [{
        deviceId: 'host-1',
        name: 'Desk',
        platform: 'linux',
        role: 'host',
        membershipId: 'm1',
        identityKey: '',
        online: false,
        trusted: false,
      }],
      deviceFor: async () => ({
        deviceId: 'host-1',
        name: 'Desk',
        role: 'host',
        platform: 'linux',
        identityKey: 'k1',
        membershipId: 'm1',
        online: false,
      }),
      getPresence: async () => ({ deviceId: 'host-1', online: false }),
    }
    const reconciled = await reconcileTrustedDevices(dirApi, trusted)
    expect(reconciled.devices[0]?.online).toBe(false)
    expect(reconciled.devices[0]?.attentionDigest).toBeUndefined()
  })
})

describe('attentionStore', () => {
  it('follows Noise stream events, rejects stale connection generations, and acks unread items', async () => {
    const fake1 = createFakeAttentionTransport()
    const initialApproval = makeItem({
      id: 'item-approval',
      sessionId: 's-approval',
      status: 'waiting_approval',
      updatedAt: 200,
    })
    const completedItem = makeItem({
      id: 'item-done',
      sessionId: 's-done',
      status: 'completed_unread',
      updatedAt: 100,
    })
    fake1.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1, pendingApprovals: 1, completedUnread: 1 }),
          items: [completedItem, initialApproval],
        }
      }
      if (method === 'attention.ackUnread') {
        return { ok: true, revision: 3 }
      }
      if (method === 'attention.resolveToken') {
        return {
          kind: 'session',
          backend: 'harness',
          mode: 'agent',
          sessionId: 'resolved-s1',
          itemId: 'item-approval',
        }
      }
      return {}
    })

    const client1 = createRemoteAttentionClient(fake1.transport)
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: client1,
    })

    expect(useAttentionStore.getState().supported).toBe(true)
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-approval', 'item-done'])

    // Upsert a waiting_question -> jumps to top priority
    const questionItem = makeItem({
      id: 'item-q',
      sessionId: 's-q',
      status: 'waiting_question',
      updatedAt: 150,
    })
    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 2,
      digest: makeDigest({ revision: 2, pendingApprovals: 1, pendingQuestions: 1, completedUnread: 1 }),
      item: questionItem,
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval', 'item-done'])

    // ackUnread removes completed_unread locally and calls RPC
    await useAttentionStore.getState().ackUnread(['item-done'])
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval'])
    expect(fake1.calls.some(c => c.method === 'attention.ackUnread')).toBe(true)

    // resolveToken resolves valid token
    const resolved = await useAttentionStore.getState().resolveToken(VALID_TOKEN)
    expect(resolved).toMatchObject({ kind: 'session', mode: 'agent', sessionId: 'resolved-s1' })
    expect(await useAttentionStore.getState().resolveToken('bad')).toEqual({ kind: 'inbox' })

    // Attach generation 2 -> stale callbacks from generation 1 MUST be ignored
    const fake2 = createFakeAttentionTransport()
    fake2.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1 }),
          items: [],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-2',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake2.transport),
    })

    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 99,
      digest: makeDigest({ revision: 99, pendingApprovals: 1 }),
      item: makeItem({ id: 'stale-item', sessionId: 's-stale', status: 'waiting_approval', updatedAt: 999 }),
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items).toEqual([])
  })

  it('falls back gracefully on legacy Hosts and derives session approvals and outcomes', async () => {
    const fake = createFakeAttentionTransport()
    fake.setHandler(async () => {
      throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' })
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'legacy-host',
      generation: 1,
      advertisedSupported: false,
      client: createRemoteAttentionClient(fake.transport),
    })

    expect(useAttentionStore.getState().supported).toBe(false)
    expect(await useAttentionStore.getState().resolveToken(VALID_TOKEN)).toEqual({ kind: 'inbox' })

    const derived = deriveLegacyAttentionItems({
      sessions: [
        { sessionId: 's-codex', backend: 'codex', title: 'Fix tests', running: false, blank: false, updatedAt: 400 },
        { sessionId: 's-done', backend: 'harness', title: 'Build report', running: false, blank: false, updatedAt: 300 },
        { sessionId: 's-fail', backend: 'claude', title: 'Deploy', running: false, blank: false, updatedAt: 350 },
      ],
      sessionLifecycles: {
        's-done': { seq: 5, running: false, finished: 'completed' },
        's-fail': { seq: 6, running: false, finished: 'failed' },
      },
      messages: {
        's-codex': [{ id: 'a1', kind: 'approval', sessionId: 's-codex', createdAt: 400, approvalId: 'a1', toolName: 'shell' }],
      },
      now: 1000,
    })

    const groups = selectAttentionGroups(derived)
    expect(groups.attention.map(i => i.status)).toEqual([
      'waiting_approval',
      'failed_unread',
    ])
    expect(groups.attention[0]).toMatchObject({ backend: 'codex', mode: 'agent', sessionTitle: 'Fix tests' })
    expect(groups.finished.map(i => i.sessionId)).toEqual(['s-done'])
    expect(groups.running).toEqual([])

    const counts = selectAttentionCounts(derived)
    expect(counts).toEqual({
      pendingApprovals: 1,
      pendingQuestions: 0,
      runningSessions: 0,
      completedUnread: 1,
      failedUnread: 1,
      totalUrgent: 1,
      totalActive: 3,
    })
  })
})

describe('legacy attention display titles', () => {
  it('never surfaces a bare session id for ACP (<backend>:<nativeId> / acp:<backend>:<nativeId>) or truncated long ids', async () => {
    const longId = `session-${'a'.repeat(200)}`
    const cases: Array<{ sessionId: string; backend: string; title: string; expectedTitle: string }> = [
      { sessionId: 'claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'claude:0195a3', backend: 'claude', title: 'claude:0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'acp:claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'antigravity:session-123', backend: 'antigravity', title: ' session-123 ', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: longId, backend: 'harness', title: longId.slice(0, MAX_ATTENTION_TITLE_CHARS), expectedTitle: strings.comfort.liveTaskDefaultTitle },
    ]
    for (const c of cases) {
      const derived = deriveLegacyAttentionItems({
        sessions: [{ sessionId: c.sessionId, backend: c.backend as never, title: c.title, running: true, blank: false, updatedAt: 100 }],
        now: 1000,
      })
      expect(derived.find(item => item.status === 'running')?.sessionTitle).toBe(c.expectedTitle)
    }

    // Live attention.follow snapshots also normalize ACP bare nativeId titles
    const fake = createFakeAttentionTransport()
    fake.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 1,
          digest: makeDigest({ revision: 1, runningSessions: 1 }),
          items: [makeItem({
            id: 'acp-1',
            backend: 'acp',
            acpAdapter: 'claude',
            sessionId: 'claude:0195a3',
            sessionTitle: '0195a3',
            status: 'running',
          })],
        }
      : {})
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-acp',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })
    expect(useAttentionStore.getState().items[0]?.sessionTitle).toBe(strings.comfort.liveTaskDefaultTitle)
  })

})

describe('live-surface unified bridge', () => {
  it('normalizes bare session ids, ACP native ids, handoff markers, and overlong titles across live tasks and alerts', async () => {
    const overlong = 'T'.repeat(MAX_ATTENTION_TITLE_CHARS + 20)
    const cases: Array<{ item: AttentionItem; expectedTitle: string }> = [
      {
        item: makeItem({ id: 'run-h', sessionId: 'session-bb1328c8', sessionTitle: 'session-bb1328c8', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-acp', backend: 'acp', acpAdapter: 'claude', sessionId: 'claude:0195a3', sessionTitle: '0195a3', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-handoff', sessionId: 's-ho', sessionTitle: '<!-- dsh-handoff:v1 {"sourceBackend":"codex","targetBackend":"claude"} -->', status: 'running' }),
        expectedTitle: 'Codex → Claude',
      },
      {
        item: makeItem({ id: 'run-long', sessionId: 's-long', sessionTitle: overlong, status: 'running' }),
        expectedTitle: overlong.slice(0, MAX_ATTENTION_TITLE_CHARS),
      },
    ]
    for (const c of cases) {
      for (const useV2 of [false, true]) {
        const updates: unknown[][] = []
        const alerts: unknown[][] = []
        const foreground: LiveSurfaceForegroundBridge = {
          notifyTask(...args: unknown[]) { alerts.push(args) },
          ...(useV2 ? { notifyAttention(...args: unknown[]) { alerts.push(args) } } : {}),
          async updateLiveTask(...args: unknown[]) { updates.push(args) },
          ...(useV2 ? { async updateLiveTaskV2(...args: unknown[]) { updates.push(args) } } : {}),
          async clearLiveTask() {},
        }
        const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
        await controller.sync({
          hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
          items: [{ ...c.item, status: 'waiting_approval' }],
          digest: null,
        })
        expect(updates).toHaveLength(1)
        expect(updates[0]?.[3]).toBe(c.expectedTitle)
        expect(alerts).toHaveLength(1)
        expect(alerts[0]?.[useV2 ? 3 : 2]).toBe(c.expectedTitle)
      }
    }
  })

  it('clears a queued Android task when the Host disconnects before the first update settles', async () => {
    const calls: string[] = []
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      async updateLiveTask() { calls.push('update') },
      async clearLiveTask() { calls.push('clear') },
    }
    const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
    const snapshot = { hostId: 'host', connected: true, notificationsEnabled: true, appState: 'active',
      items: [makeItem({ id: 'run', sessionId: 's', status: 'running' })], digest: null }
    await Promise.all([controller.sync(snapshot), controller.sync({ ...snapshot, connected: false })])
    expect(calls).toEqual(['update', 'clear'])
  })

  it('includes a failed unread turn in the local digest and iOS activity with or without that digest', async () => {
    const items = [makeItem({ id: 'fail', sessionId: 's', status: 'failed_unread' })]
    const digest = deriveAttentionDigest(items, 1)
    expect(digest).toMatchObject({ completedUnread: 1, urgentKind: 'turn_failed' })
    for (const snapshotDigest of [null, digest]) {
      const update = vi.fn()
      const controller = createLiveSurfaceController({ getReactNative: () => ({
        Platform: { OS: 'ios' }, NativeModules: { DshRemoteLiveActivity: { update } },
      }) })
      await controller.sync({ hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
        items, digest: snapshotDigest })
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ completedUnread: 1 }), expect.any(String))
    }
  })

  it('updates Android LiveTaskV2 with extraCount & deep link, deduplicates alerts, and clears alerts when approvals resolve', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })

    const approval = makeItem({
      id: 'item-a1',
      sessionId: 's1',
      backend: 'codex',
      mode: 'agent',
      sessionTitle: 'PR Review',
      status: 'waiting_approval',
      summary: 'Run git push',
      updatedAt: 2000,
    })
    const running = makeItem({
      id: 'item-r1',
      sessionId: 's2',
      backend: 'harness',
      mode: 'agent',
      sessionTitle: 'Research Task',
      status: 'running',
      updatedAt: 1500,
    })
    const digest = makeDigest({
      revision: 2,
      pendingApprovals: 1,
      runningSessions: 1,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    // 1. Backgrounded -> fires notifyAttention once and updates LiveTaskV2 with extraCount=1 & token deep link
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })

    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
      'X',
      'PR Review',
      expect.any(String),
      true,
      2000,
      'Run git push',
      1,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
      'attention:host-1:s1',
      'PR Review',
      expect.stringMatching(/^Codex · .*Run git push/),
    )

    // 2. Identical sync -> deduplicated (no duplicate alert or redundant LiveTaskV2 update)
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)

    // 3. Approval resolved on Desktop -> pending approvals drop to 0 -> clearAttentionAlerts(hostId) called!
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running],
      digest: makeDigest({ revision: 3, runningSessions: 1 }),
    })

    expect(foreground.clearAttentionAlerts).toHaveBeenCalledTimes(1)
    expect(foreground.clearAttentionAlerts).toHaveBeenCalledWith('host-1')
    expect(foreground.updateLiveTaskV2).toHaveBeenLastCalledWith(
      'host-1',
      'dshremote://conversation?host=host-1&session=s2&mode=agent',
      'D',
      'Research Task',
      expect.any(String),
      false,
      1500,
      '',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )

    // 4. Foregrounded on exact session -> suppresses new alert
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      activeSessionId: 's2',
      activeMode: 'agent',
      items: [makeItem({
        id: 'item-done-s2',
        sessionId: 's2',
        backend: 'harness',
        mode: 'agent',
        sessionTitle: 'Research Task',
        status: 'completed_unread',
        updatedAt: 3000,
      })],
      digest: makeDigest({ revision: 4, completedUnread: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)

    await controller.dispose()
  })

  it('uses the leading conversation for the iOS activity and the triggering conversation for each alert', async () => {
    const update = vi.fn()
    const controller = createLiveSurfaceController({ getReactNative: () => ({
      Platform: { OS: 'ios' }, NativeModules: { DshRemoteLiveActivity: { update } },
    }) })
    const running = makeItem({ id: 'r', sessionId: 's1', sessionTitle: 's1', status: 'running' })
    const done = makeItem({ id: 'd', sessionId: 's2', sessionTitle: 'Completed review', status: 'completed_unread', workspaceLabel: 'C:\\private\\Beta' })
    const snapshot = {
      hostId: 'host-1', connected: true, appState: 'background', notificationsEnabled: true,
      activeSessionId: 's2', items: [done, running], digest: null,
      workspaces: [{ workspaceId: 'w1', title: '', path: '/private/Alpha', sessionIds: ['s1'], createdAt: '', updatedAt: '' }],
      conversationTitle: (item: AttentionItem) => item.sessionId === 's1' ? 'Running review' : undefined,
    }
    await controller.sync(snapshot)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      workspaceLabel: 'Alpha', conversationTitle: 'Running review', alertTitle: 'Completed review',
    }), expect.stringMatching(/^Beta/))
    await controller.sync({ ...snapshot, items: [done] })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceLabel: 'Beta', conversationTitle: 'Completed review',
    }), null)
    await controller.sync({ ...snapshot, items: [{ ...done, workspaceLabel: undefined }] })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceLabel: undefined }), null)
    expect(update).toHaveBeenCalledTimes(3)
    await controller.dispose()
  })

  it('guards iOS Live Activity safely when native module is absent and invokes it when linked', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    // Native iOS module absent -> zero crash!
    const absentController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'ios' }, NativeModules: {} }),
    })
    await expect(absentController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })).resolves.toBeUndefined()
    await expect(absentController.dispose()).resolves.toBeUndefined()

    // Native iOS module linked -> calls update and end
    const iosUpdate = vi.fn(async () => undefined)
    const iosEnd = vi.fn(async () => undefined)
    const linkedController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({
        Platform: { OS: 'ios' },
        NativeModules: {
          DshRemoteLiveActivity: { update: iosUpdate, end: iosEnd },
        },
      }),
    })
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      taskDetail: () => ({ statusText: 'Thinking', startedAtMs: 42, isWaitingInput: false }),
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })
    expect(iosUpdate).toHaveBeenCalledTimes(1)
    expect(iosUpdate).toHaveBeenCalledWith({
      hostId: 'host-1',
      hostName: 'host-1',
      conversationTitle: 'Session',
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 1,
      completedUnread: 0,
      attentionToken: undefined,
      phase: 'Thinking', startedAtMs: 42, paused: expect.any(String),
    }, null)
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [],
      digest: makeDigest(),
    })
    expect(iosEnd).toHaveBeenCalledWith('host-1')
  })

  it('gates push target sync strictly on push.wake.v1 capability', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204, body: null }))

    const skipped = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: false,
      pushTarget: { platform: 'ios', pushToken: 'apns-token' },
      fetchImpl: fetchMock,
    })
    expect(skipped).toEqual({ skippedUnsupported: true })
    expect(fetchMock).not.toHaveBeenCalled()

    const synced = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: true,
      hostId: 'host-1',
      pushTarget: { platform: 'ios', pushToken: 'apns-token', environment: 'production' },
      liveActivity: { activityPushToken: 'la-token', environment: 'production' },
      fetchImpl: fetchMock,
    })
    expect(synced.skippedUnsupported).toBe(false)
    expect(synced.pushTarget).toEqual({ ok: true })
    expect(synced.liveActivity).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('attention platform differentiation and cross-host switching state', () => {
  it('resolves distinct labels, glyphs, filters, and notification prefixes for every agent backend', async () => {
    const samples: Array<{
      item: AttentionItem
      expectedKey: string
      expectedLabel: string
      expectedBadge: string
    }> = [
      { item: makeItem({ id: '1', sessionId: 's1', backend: 'harness', status: 'running' }), expectedKey: 'harness', expectedLabel: 'DeepSeek Harness', expectedBadge: 'D' },
      { item: makeItem({ id: '2', sessionId: 's2', backend: 'codex', status: 'waiting_approval' }), expectedKey: 'codex', expectedLabel: 'Codex', expectedBadge: 'X' },
      { item: makeItem({ id: '3', sessionId: 's3', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_question' }), expectedKey: 'antigravity', expectedLabel: 'Antigravity', expectedBadge: 'A' },
      { item: makeItem({ id: '4', sessionId: 's4', backend: 'acp', acpAdapter: 'hermes', status: 'running' }), expectedKey: 'hermes', expectedLabel: 'Hermes', expectedBadge: 'H' },
      { item: makeItem({ id: '11', sessionId: 's11', backend: 'acp', acpAdapter: 'kimi', status: 'running' }), expectedKey: 'kimi', expectedLabel: 'Kimi', expectedBadge: 'K' },
      { item: makeItem({ id: '5', sessionId: 's5', backend: 'acp', acpAdapter: 'cursor', status: 'completed_unread' }), expectedKey: 'cursor', expectedLabel: 'Cursor', expectedBadge: 'U' },
      { item: makeItem({ id: '6', sessionId: 's6', backend: 'acp', acpAdapter: 'claude', status: 'running' }), expectedKey: 'claude', expectedLabel: 'Claude', expectedBadge: 'C' },
      { item: makeItem({ id: '7', sessionId: 's7', backend: 'acp', acpAdapter: 'opencode', status: 'running' }), expectedKey: 'opencode', expectedLabel: 'OpenCode', expectedBadge: 'O' },
      { item: makeItem({ id: '8', sessionId: 's8', backend: 'acp', acpAdapter: 'pi', status: 'running' }), expectedKey: 'pi', expectedLabel: 'Pi', expectedBadge: 'P' },
      { item: makeItem({ id: '10', sessionId: 's10', backend: 'acp', acpAdapter: 'my-custom-agent', status: 'running' }), expectedKey: 'acp:my-custom-agent', expectedLabel: 'My Custom Agent', expectedBadge: 'M' },
    ]

    for (const sample of samples) {
      const resolved = resolveAttentionBackendIdentity(sample.item)
      expect(resolved.key).toBe(sample.expectedKey)
      expect(resolved.label).toBe(sample.expectedLabel)
      expect(resolved.shortBadge).toBe(sample.expectedBadge)
    }

    const filters = selectAttentionBackendFilters(samples.map(s => s.item))
    expect(filters.map(f => f.label)).toEqual([
      'DeepSeek Harness',
      'Codex',
      'Antigravity',
      'Hermes',
      'Kimi',
      'Cursor',
      'Claude',
      'OpenCode',
      'Pi',
      'My Custom Agent',
    ])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'hermes').map(i => i.id)).toEqual(['4'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'kimi').map(i => i.id)).toEqual(['11'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'all')).toHaveLength(10)

    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }
    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      items: [makeItem({ id: 'ag1', sessionId: 'agy:1', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_approval', summary: 'Run build' })],
      digest: makeDigest({ pendingApprovals: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.stringMatching(/^Antigravity · .*Run build/),
    )
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      'A',
      expect.any(String),
      expect.stringMatching(/^Antigravity · /),
      true,
      expect.any(Number),
      'Run build',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    await controller.dispose()
  })

  it('retains per-host snapshots across host switches while respecting Server digest freshness and sign-out eviction', async () => {
    const fakeA = createFakeAttentionTransport()
    const itemA = makeItem({
      id: 'hermes-approval',
      backend: 'acp',
      acpAdapter: 'hermes',
      sessionId: 'hermes:s1',
      sessionTitle: 'Hermes task on Host A',
      status: 'waiting_approval',
      updatedAt: 500,
    })
    fakeA.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 4,
          digest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
          items: [itemA],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-a',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeA.transport),
    })

    // Switching away detaches host-a active items synchronously while keeping cachedByHost['host-a']
    const detachPromise = useAttentionStore.getState().detachConnection()
    expect(useAttentionStore.getState().hostId).toBeUndefined()
    expect(useAttentionStore.getState().items).toEqual([])
    await detachPromise
    expect(useAttentionStore.getState().cachedByHost['host-a']?.items.map(i => i.id)).toEqual(['hermes-approval'])

    const fakeB = createFakeAttentionTransport()
    const itemB = makeItem({
      id: 'cursor-run',
      backend: 'acp',
      acpAdapter: 'cursor',
      sessionId: 'cursor:s2',
      sessionTitle: 'Cursor task on Host B',
      status: 'running',
      updatedAt: 600,
    })
    fakeB.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 2,
          digest: makeDigest({ revision: 2, runningSessions: 1 }),
          items: [itemB],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-b',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeB.transport),
    })

    const cachedA = useAttentionStore.getState().cachedByHost['host-a']
    const deviceA: RemoteDevice = {
      deviceId: 'host-a',
      name: 'Workstation-A',
      platform: 'darwin',
      identityKey: 'key-a',
      membershipId: 'm-a',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
    }
    const deviceB: RemoteDevice = {
      deviceId: 'host-b',
      name: 'Lab-Linux',
      platform: 'linux',
      identityKey: 'key-b',
      membershipId: 'm-b',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 99, pendingQuestions: 9, runningSessions: 9 }),
    }
    const deviceC: RemoteDevice = {
      deviceId: 'host-c',
      name: 'Cloud-Worker',
      platform: 'linux',
      identityKey: 'key-c',
      membershipId: 'm-c',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 1, pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
    }
    const deviceUntrusted: RemoteDevice = {
      deviceId: 'host-d',
      name: 'Untrusted',
      platform: 'linux',
      identityKey: 'key-d',
      membershipId: 'm-d',
      online: true,
      trusted: false,
      attentionDigest: makeDigest({ revision: 1, pendingApprovals: 5 }),
    }

    // Connected host B ignores spoofed/stale REST digest and uses live E2EE items
    expect(resolveHostAttentionOverview({
      device: deviceB,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: useAttentionStore.getState().cachedByHost['host-b'],
    })).toMatchObject({ freshness: 'live', totalActive: 1, runningSessions: 1 })

    // Other host A matches digest rev 4 -> digest-match with cached Hermes preview item
    expect(resolveHostAttentionOverview({
      device: deviceA,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-match', pendingApprovals: 1, items: [itemA] })

    // Newer server revision marks cached snapshot stale
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 5, pendingApprovals: 2 }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-stale', pendingApprovals: 2, items: [itemA] })

    // Server cleared (0 active) suppresses stale cached preview cards
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 6, urgentKind: 'clear' }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-cleared', totalActive: 0, items: [] })

    // Cross-host pill counts combine connected host-b + trusted online host-a + host-c (excluding untrusted host-d)
    expect(selectCrossHostAttentionCounts({
      devices: [deviceB, deviceA, deviceC, deviceUntrusted],
      connectedHostId: 'host-b',
      activeItems: [itemB],
    })).toEqual({
      pendingApprovals: 1,
      pendingQuestions: 1,
      runningSessions: 1,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 2,
      totalActive: 3,
      otherHostsUrgent: 2,
      otherHostsActive: 2,
    })

    // evictHost drops only that host; reset drops everything
    useAttentionStore.getState().evictHost('host-a')
    expect(useAttentionStore.getState().cachedByHost['host-a']).toBeUndefined()
    expect(useAttentionStore.getState().cachedByHost['host-b']).toBeDefined()
    useAttentionStore.getState().reset()
    expect(useAttentionStore.getState().cachedByHost).toEqual({})
  })

  it('ignores prototype property names when resolving custom ACP adapter metadata', () => {
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'constructor' })).toMatchObject({
      key: 'acp:constructor',
      label: 'Constructor',
      shortBadge: 'C',
    })
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'toString' })).toMatchObject({
      key: 'acp:tostring',
      label: 'toString',
      shortBadge: 'T',
    })
  })
})

describe('legacy attention derivation pipeline', () => {
  it('enforces agent status precedence, ackedIds suppression, and completedSessionIds', () => {
    const derived = deriveLegacyAttentionItems({
      sessions: [
        { sessionId: 's-q-over-a', backend: 'codex', title: 'Question Wins', running: true, blank: false, updatedAt: 500 },
        { sessionId: 's-a-over-r', backend: 'codex', title: 'Approval Wins', running: true, blank: false, updatedAt: 400 },
        { sessionId: 's-fail-acked', backend: 'harness', title: 'Acked Fail', running: false, blank: false, updatedAt: 300 },
        { sessionId: 's-done-acked', backend: 'harness', title: 'Acked Done', running: false, blank: false, updatedAt: 250 },
        { sessionId: 's-done-local', backend: 'harness', title: 'Local Done', running: false, blank: false, updatedAt: 200 },
      ],
      sessionLifecycles: {
        's-fail-acked': { seq: 1, running: false, finished: 'failed' },
        's-done-acked': { seq: 2, running: false, finished: 'completed' },
      },
      completedSessionIds: new Set(['s-done-local']),
      ackedIds: [
        'legacy:failed:s-fail-acked',
        'legacy:completed:s-done-acked',
        // Acking an active question/approval ID must NOT suppress urgent items
        'legacy:question:s-q-over-a:q1',
      ],
      messages: {
        's-q-over-a': [
          { id: 'a1', kind: 'approval', sessionId: 's-q-over-a', createdAt: 100, approvalId: 'a1', toolName: 'bash' },
          { id: 'q1', kind: 'question', sessionId: 's-q-over-a', createdAt: 200, questions: [{ id: 'qi-1', question: 'Proceed?' }] },
        ],
        's-a-over-r': [
          { id: 'a2', kind: 'approval', sessionId: 's-a-over-r', createdAt: 150, approvalId: 'a2', toolName: 'shell', reason: 'Run migrations' },
        ],
        's-done-local': [
          { id: 'm1', kind: 'message', role: 'assistant', sessionId: 's-done-local', createdAt: 180, text: 'All checks passed' },
          { id: 'm2', kind: 'message', role: 'assistant', sessionId: 's-done-local', createdAt: 190, text: '```ts\nconst x = 1\n```' },
        ],
      },
      now: 1000,
    })

    expect(derived.map(i => ({ id: i.id, status: i.status, summary: i.summary }))).toEqual([
      { id: 'legacy:question:s-q-over-a:q1', status: 'waiting_question', summary: 'Proceed?' },
      { id: 'legacy:approval:s-a-over-r:a2', status: 'waiting_approval', summary: 'Run migrations' },
      { id: 'legacy:completed:s-done-local', status: 'completed_unread', summary: 'All checks passed' },
    ])
  })

  it('caps derived items at MAX_ATTENTION_ITEMS while preserving priority ordering', () => {
    const total = MAX_ATTENTION_ITEMS + 10
    const sessions = Array.from({ length: total }, (_, index) => ({
      sessionId: `s-${index}`,
      backend: 'harness' as const,
      title: `Session ${index}`,
      running: true,
      blank: false,
      updatedAt: 100 + index,
    }))
    const urgentSessionId = `s-0`
    const derived = deriveLegacyAttentionItems({
      sessions,
      messages: {
        [urgentSessionId]: [
          { id: 'q-urgent', kind: 'question', sessionId: urgentSessionId, createdAt: 100, questions: [{ id: 'qi-urgent', question: 'Urgent?' }] },
        ],
      },
      now: 10_000,
    })

    expect(derived).toHaveLength(MAX_ATTENTION_ITEMS)
    expect(derived[0]).toMatchObject({
      id: `legacy:question:${urgentSessionId}:q-urgent`,
      status: 'waiting_question',
    })
  })
})

describe('attention-inbox model', () => {
  function makeDevice(overrides: Partial<RemoteDevice> & Pick<RemoteDevice, 'deviceId' | 'name'>): RemoteDevice {
    return {
      platform: 'darwin',
      identityKey: `key-${overrides.deviceId}`,
      membershipId: `mem-${overrides.deviceId}`,
      role: 'host',
      online: true,
      trusted: true,
      ...overrides,
    }
  }

  function makeOverview(overrides: Partial<HostAttentionOverview> = {}): HostAttentionOverview {
    return {
      deviceId: 'host-1',
      isConnectedHost: false,
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 0,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 0,
      totalActive: 0,
      hasFailedSignal: false,
      freshness: 'none',
      items: [],
      ...overrides,
    }
  }

  describe('buildSortedHostEntries', () => {
    it('enforces the 5-level host sort order and deduplicates by deviceId', () => {
      const devices: RemoteDevice[] = [
        makeDevice({ deviceId: 'offline-idle', name: 'Alpha Offline', online: false }),
        makeDevice({
          deviceId: 'online-active-low',
          name: 'Beta Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 1 }),
        }),
        makeDevice({
          deviceId: 'online-active-high',
          name: 'Gamma Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 3 }),
        }),
        makeDevice({
          deviceId: 'online-tie-b',
          name: 'Zeta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'online-tie-a',
          name: 'Delta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'offline-urgent',
          name: 'Urgent Offline',
          online: false,
        }),
        makeDevice({
          deviceId: 'online-urgent',
          name: 'Urgent Online',
          online: true,
          attentionDigest: makeDigest({ pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
        }),
        makeDevice({ deviceId: 'connected-host', name: 'Zulu Connected', online: true }),
        // Duplicate deviceId with different name must be ignored (first occurrence wins)
        makeDevice({ deviceId: 'connected-host', name: 'Duplicate Connected', online: true }),
      ]

      const entries = buildSortedHostEntries({
        devices,
        connectedHostId: 'connected-host',
        activeItems: [],
        cachedByHost: {
          'offline-urgent': {
            hostId: 'offline-urgent',
            items: [makeItem({ id: 'u1', sessionId: 's-u1', status: 'waiting_approval' })],
            digest: null,
            revision: 1,
            supported: true,
            syncedAt: 1_700_000_000_000,
          },
        },
      })

      expect(entries.map(e => e.device.deviceId)).toEqual([
        'connected-host',
        'online-urgent',
        'offline-urgent',
        'online-active-high',
        'online-tie-a',
        'online-tie-b',
        'online-active-low',
        'offline-idle',
      ])
      expect(entries[0]?.device.name).toBe('Zulu Connected')
    })

    it('falls back to selectedDevice when devices list is empty', () => {
      const selected = makeDevice({ deviceId: 'solo', name: 'Solo Host' })
      const entries = buildSortedHostEntries({
        devices: [],
        selectedDevice: selected,
        connectedHostId: 'solo',
        activeItems: [makeItem({ id: 'i1', sessionId: 's1', status: 'running' })],
        cachedByHost: {},
      })

      expect(entries).toHaveLength(1)
      expect(entries[0]?.device.deviceId).toBe('solo')
      expect(entries[0]?.overview.isConnectedHost).toBe(true)
      expect(entries[0]?.overview.runningSessions).toBe(1)

      expect(buildSortedHostEntries({
        devices: [],
        activeItems: [],
        cachedByHost: {},
      })).toEqual([])
    })
  })

  describe('formatDetachedCountdown', () => {
    it('formats expired, seconds, minutes, exact hours, and hours+minutes boundaries', () => {
      const now = 1_000_000
      expect(formatDetachedCountdown(now - 5_000, now)).toBe('0s')
      expect(formatDetachedCountdown(now, now)).toBe('0s')
      expect(formatDetachedCountdown(now + 1, now)).toBe('1s')
      expect(formatDetachedCountdown(now + 59_000, now)).toBe('59s')
      expect(formatDetachedCountdown(now + 59_001, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 60_000, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 61_000, now)).toBe('2m')
      expect(formatDetachedCountdown(now + 59 * 60_000, now)).toBe('59m')
      expect(formatDetachedCountdown(now + 60 * 60_000, now)).toBe('1h')
      expect(formatDetachedCountdown(now + (2 * 60 + 5) * 60_000, now)).toBe('2h 5m')
    })
  })

  describe('computeNextCountdownDelayMs', () => {
    it('returns undefined when expired and aligns delays at second and minute boundaries', () => {
      const now = 1_000_000
      expect(computeNextCountdownDelayMs(now, now)).toBeUndefined()
      expect(computeNextCountdownDelayMs(now - 100, now)).toBeUndefined()

      // Under or equal to 60s: tick on second boundaries with 250ms minimum floor
      expect(computeNextCountdownDelayMs(now + 100, now)).toBe(250)
      expect(computeNextCountdownDelayMs(now + 450, now)).toBe(450)
      expect(computeNextCountdownDelayMs(now + 1_000, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 60_000, now)).toBe(1_000)

      // Over 60s: tick on minute boundaries with 1000ms minimum floor
      expect(computeNextCountdownDelayMs(now + 60_200, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 65_000, now)).toBe(5_000)
      expect(computeNextCountdownDelayMs(now + 120_000, now)).toBe(60_000)
    })
  })

  describe('buildDigestBreakdownDescriptors', () => {
    it('returns empty for connected host or missing overview', () => {
      expect(buildDigestBreakdownDescriptors(undefined, false)).toEqual([])
      expect(buildDigestBreakdownDescriptors(makeOverview({ pendingApprovals: 2 }), true)).toEqual([])
    })

    it('emits non-zero breakdown descriptors in canonical order and distinguishes failed signal', () => {
      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          pendingApprovals: 2,
          pendingQuestions: 1,
          runningSessions: 3,
          completedUnread: 4,
          hasFailedSignal: false,
        }),
        false,
      )).toEqual([
        { key: 'approval', kind: 'approval', count: 2 },
        { key: 'question', kind: 'question', count: 1 },
        { key: 'running', kind: 'running', count: 3 },
        { key: 'completed', kind: 'completed', count: 4 },
      ])

      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          completedUnread: 2,
          hasFailedSignal: true,
        }),
        false,
      )).toEqual([
        { key: 'completed', kind: 'failed', count: 2 },
      ])
    })
  })

  describe('resolveRemoteHintKind', () => {
    const sampleItem = makeItem({ id: 'i1', sessionId: 's1', status: 'running' })

    it('selects the right hint kind based on trust, online status, freshness, and cached items', () => {
      expect(resolveRemoteHintKind(undefined, { trusted: true, online: true }, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), undefined, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: true }, true)).toBe('none')

      // Untrusted takes precedence over offline
      expect(resolveRemoteHintKind(makeOverview(), { trusted: false, online: false }, false)).toBe('untrusted')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: false }, false)).toBe('offline')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-cleared' }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-cleared')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-recent')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-stale')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-only' }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')
    })
  })

  describe('resolvePillPriority', () => {
    it('resolves severity precedence and displayCount across all states', () => {
      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 0,
        totalUrgent: 0,
        totalActive: 0,
      })).toEqual({ severity: 'idle', displayCount: 0, hasAny: false })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 0,
        totalUrgent: 0,
        totalActive: 4,
      })).toEqual({ severity: 'active', displayCount: 4, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 2,
        totalUrgent: 0,
        totalActive: 5,
      })).toEqual({ severity: 'failed', displayCount: 2, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 3,
        failedUnread: 2,
        totalUrgent: 3,
        totalActive: 7,
      })).toEqual({ severity: 'question', displayCount: 3, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 1,
        pendingQuestions: 3,
        failedUnread: 2,
        totalUrgent: 4,
        totalActive: 8,
      })).toEqual({ severity: 'approval', displayCount: 4, hasAny: true })
    })
  })
})

describe('attention digest count and host cache LRU boundaries', () => {
  it('handles nullish digests and clamps negative counts in totalAttentionDigestCount', () => {
    expect(totalAttentionDigestCount(undefined)).toBe(0)
    expect(totalAttentionDigestCount(null)).toBe(0)
    expect(totalAttentionDigestCount(makeDigest({
      pendingApprovals: 2,
      pendingQuestions: 1,
      runningSessions: 3,
      completedUnread: 4,
    }))).toBe(10)
    expect(totalAttentionDigestCount(makeDigest({
      pendingApprovals: -5,
      pendingQuestions: 2,
      runningSessions: -1,
      completedUnread: 3,
    }))).toBe(5)
  })

  it('evicts the oldest synced hosts once cachedByHost exceeds 16 entries', async () => {
    const store = useAttentionStore.getState()
    for (let i = 1; i <= 18; i += 1) {
      await store.attachConnection({
        hostId: `host-${i}`,
        generation: i,
        advertisedSupported: false,
        probeIfUnadvertised: false,
      })
      store.syncLegacyFallback({
        sessions: [
          {
            sessionId: `sess-${i}`,
            backend: 'harness',
            title: `Session ${i}`,
            running: true,
            blank: false,
            updatedAt: 1_000 + i,
          },
        ],
        now: 10_000 + i,
      })
    }

    const cached = useAttentionStore.getState().cachedByHost
    const cachedIds = Object.keys(cached)
    expect(cachedIds).toHaveLength(16)
    expect(cached['host-1']).toBeUndefined()
    expect(cached['host-2']).toBeUndefined()
    expect(cached['host-3']?.syncedAt).toBe(10_003)
    expect(cached['host-18']?.syncedAt).toBe(10_018)
  })
})
