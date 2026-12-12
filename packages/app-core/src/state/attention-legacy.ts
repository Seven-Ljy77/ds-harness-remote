import {
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_SUMMARY_CHARS,
  MAX_ATTENTION_TITLE_CHARS,
  compareAttentionItems,
  type AttentionBackend,
  type AttentionItem,
  type AttentionStatus,
} from '@dsh-remote/protocol'
import type { SessionHandoffOrigin } from '../lib/handoff-preview'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { resolveSessionDisplayTitle } from '../screens/session-title'
import type { ChatItem, RemoteSession, WorkspaceView } from '../types'
import {
  attentionFallbackTitle,
  isBareSessionId,
  trimSnippet,
} from './attention-text'

export interface LegacyAttentionSources {
  sessions?: readonly RemoteSession[]
  sessionLifecycles?: Readonly<Record<string, { seq?: number; running?: boolean; turn?: string; finished?: 'completed' | 'failed' }>>
  messages?: Readonly<Record<string, readonly ChatItem[]>>
  workspaces?: readonly WorkspaceView[]
  ackedIds?: ReadonlySet<string> | readonly string[]
  /** Optional locally observed `completed_unread` session IDs from running -> idle transitions. */
  completedSessionIds?: ReadonlySet<string>
  handoffOrigins?: Readonly<Record<string, SessionHandoffOrigin>>
  now?: number
}

type LegacySessionLifecycle = NonNullable<LegacyAttentionSources['sessionLifecycles']>[string]

interface ResolvedSessionAttentionStatus {
  itemId: string
  status: AttentionStatus
  summary?: string
}

interface AgentDerivationContext {
  lifecycles: NonNullable<LegacyAttentionSources['sessionLifecycles']>
  messagesMap: NonNullable<LegacyAttentionSources['messages']>
  workspaceBySession: ReadonlyMap<string, WorkspaceView>
  handoffOrigins?: LegacyAttentionSources['handoffOrigins']
  acked: ReadonlySet<string>
  completedSessionIds: ReadonlySet<string>
  now: number
}

function mapSessionBackend(backend?: string): { backend: AttentionBackend; acpAdapter?: string } {
  const normalized = (backend ?? 'harness').trim().toLowerCase()
  if (normalized === 'codex') return { backend: 'codex' }
  if (normalized === 'harness' || normalized === '') return { backend: 'harness' }
  if (isAcpManagedBackend(normalized)) {
    return { backend: 'acp', acpAdapter: normalized }
  }
  return { backend: 'acp', acpAdapter: normalized }
}

function isPendingChatApproval(
  session: RemoteSession,
  item: ChatItem,
): item is Extract<ChatItem, { kind: 'approval' }> {
  if (item.kind !== 'approval' || item.outcome !== undefined) return false
  return session.backend === 'codex'
    || isAcpManagedBackend(session.backend)
    || item.frameRpcId !== undefined
}

function isPendingChatQuestion(
  item: ChatItem,
): item is Extract<ChatItem, { kind: 'question' }> {
  return item.kind === 'question' && item.outcome === undefined && item.questionState !== 'continued'
}

function latestAssistantSnippet(items: readonly ChatItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item?.kind === 'message' && item.role === 'assistant') {
      const snippet = trimSnippet(item.text, MAX_ATTENTION_SUMMARY_CHARS)
      if (snippet !== undefined) return snippet
    }
  }
  return undefined
}

function findPendingChatSignals(session: RemoteSession, sessionMessages: readonly ChatItem[]): {
  pendingQuestion?: Extract<ChatItem, { kind: 'question' }>
  pendingApproval?: Extract<ChatItem, { kind: 'approval' }>
} {
  let pendingQuestion: Extract<ChatItem, { kind: 'question' }> | undefined
  let pendingApproval: Extract<ChatItem, { kind: 'approval' }> | undefined
  for (const item of sessionMessages) {
    if (pendingQuestion === undefined && isPendingChatQuestion(item)) pendingQuestion = item
    if (pendingApproval === undefined && isPendingChatApproval(session, item)) pendingApproval = item
    if (pendingQuestion !== undefined && pendingApproval !== undefined) break
  }
  return { pendingQuestion, pendingApproval }
}

function resolveFinishedSessionStatus(
  session: RemoteSession,
  lifecycle: LegacySessionLifecycle | undefined,
  sessionMessages: readonly ChatItem[],
  ctx: AgentDerivationContext,
): ResolvedSessionAttentionStatus | undefined {
  if (lifecycle?.finished === 'failed') {
    const itemId = `legacy:failed:${session.sessionId}`
    if (ctx.acked.has(itemId)) return undefined
    return { itemId, status: 'failed_unread', summary: latestAssistantSnippet(sessionMessages) }
  }
  if (lifecycle?.finished === 'completed' || ctx.completedSessionIds.has(session.sessionId)) {
    const itemId = `legacy:completed:${session.sessionId}`
    if (ctx.acked.has(itemId)) return undefined
    return { itemId, status: 'completed_unread', summary: latestAssistantSnippet(sessionMessages) }
  }
  return undefined
}

function resolveSessionAttentionStatus(
  session: RemoteSession,
  lifecycle: LegacySessionLifecycle | undefined,
  sessionMessages: readonly ChatItem[],
  ctx: AgentDerivationContext,
): ResolvedSessionAttentionStatus | undefined {
  const { pendingQuestion, pendingApproval } = findPendingChatSignals(session, sessionMessages)
  if (pendingQuestion !== undefined) {
    return {
      itemId: `legacy:question:${session.sessionId}:${pendingQuestion.id}`,
      status: 'waiting_question',
      summary: trimSnippet(pendingQuestion.questions?.[0]?.question, MAX_ATTENTION_SUMMARY_CHARS),
    }
  }
  if (pendingApproval !== undefined) {
    return {
      itemId: `legacy:approval:${session.sessionId}:${pendingApproval.id}`,
      status: 'waiting_approval',
      summary: trimSnippet(pendingApproval.reason ?? pendingApproval.toolName, MAX_ATTENTION_SUMMARY_CHARS),
    }
  }
  if (Boolean(lifecycle?.running ?? session.running)) {
    return {
      itemId: `legacy:running:${session.sessionId}`,
      status: 'running',
      summary: latestAssistantSnippet(sessionMessages),
    }
  }
  return resolveFinishedSessionStatus(session, lifecycle, sessionMessages, ctx)
}

function resolveAgentSessionTitle(
  session: RemoteSession,
  sessionMessages: readonly ChatItem[],
  ctx: AgentDerivationContext,
): string {
  const resolvedTitle = resolveSessionDisplayTitle(session, ctx.handoffOrigins?.[session.sessionId], sessionMessages)
  if (resolvedTitle !== undefined && resolvedTitle.trim().length > 0 && !isBareSessionId(resolvedTitle, session.sessionId)) {
    return resolvedTitle.trim().slice(0, MAX_ATTENTION_TITLE_CHARS)
  }
  return attentionFallbackTitle().slice(0, MAX_ATTENTION_TITLE_CHARS)
}

function resolveSessionUpdatedAt(session: RemoteSession, now: number): number {
  return typeof session.updatedAt === 'number' && Number.isSafeInteger(session.updatedAt) && session.updatedAt > 0
    ? session.updatedAt
    : now
}

function deriveAgentSessionItem(session: RemoteSession, ctx: AgentDerivationContext): AttentionItem | undefined {
  const sessionMessages = ctx.messagesMap[session.sessionId] ?? []
  const mapped = mapSessionBackend(session.backend)

  const resolvedStatus = resolveSessionAttentionStatus(
    session,
    ctx.lifecycles[session.sessionId],
    sessionMessages,
    ctx,
  )
  if (resolvedStatus === undefined) return undefined

  const workspace = ctx.workspaceBySession.get(session.sessionId)
  return {
    id: resolvedStatus.itemId,
    backend: mapped.backend,
    ...(mapped.acpAdapter !== undefined ? { acpAdapter: mapped.acpAdapter } : {}),
    mode: 'agent',
    ...(workspace?.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
    ...(workspace?.title ? { workspaceLabel: workspace.title.slice(0, MAX_ATTENTION_TITLE_CHARS) } : {}),
    sessionId: session.sessionId,
    sessionTitle: resolveAgentSessionTitle(session, sessionMessages, ctx),
    status: resolvedStatus.status,
    ...(resolvedStatus.summary !== undefined ? { summary: resolvedStatus.summary } : {}),
    updatedAt: resolveSessionUpdatedAt(session, ctx.now),
  }
}

function buildWorkspaceBySessionMap(workspaces: readonly WorkspaceView[]): Map<string, WorkspaceView> {
  const workspaceBySession = new Map<string, WorkspaceView>()
  for (const ws of workspaces) {
    for (const sid of ws.sessionIds ?? []) workspaceBySession.set(sid, ws)
  }
  return workspaceBySession
}

function appendAgentLegacyItems(
  sessions: readonly RemoteSession[],
  ctx: AgentDerivationContext,
  itemsById: Map<string, AttentionItem>,
): void {
  for (const session of sessions) {
    if (!session || typeof session.sessionId !== 'string' || session.sessionId.length === 0) continue
    const item = deriveAgentSessionItem(session, ctx)
    if (item !== undefined) itemsById.set(item.id, item)
  }
}

/**
 * Graceful legacy Host fallback: derives `AttentionItem[]` locally from `useAppStore`
 * sessions/messages/lifecycles and when
 * connected to an older Host without `attention.inbox.v1`.
 */
export function deriveLegacyAttentionItems(sources: LegacyAttentionSources): AttentionItem[] {
  const now = sources.now ?? Date.now()
  const acked = sources.ackedIds instanceof Set ? sources.ackedIds : new Set<string>(sources.ackedIds ?? [])
  const itemsById = new Map<string, AttentionItem>()

  const ctx: AgentDerivationContext = {
    lifecycles: sources.sessionLifecycles ?? {},
    messagesMap: sources.messages ?? {},
    workspaceBySession: buildWorkspaceBySessionMap(sources.workspaces ?? []),
    handoffOrigins: sources.handoffOrigins,
    acked,
    completedSessionIds: sources.completedSessionIds ?? new Set<string>(),
    now,
  }
  appendAgentLegacyItems(sources.sessions ?? [], ctx, itemsById)

  const items = [...itemsById.values()].sort(compareAttentionItems)
  return items.length > MAX_ATTENTION_ITEMS ? items.slice(0, MAX_ATTENTION_ITEMS) : items
}
