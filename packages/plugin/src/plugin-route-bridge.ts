import { MAX_SECURE_MESSAGE_BYTES, MAX_HARNESS_API_TRANSFER_BYTES } from '@dsh-remote/protocol'
import type { PluginRouteCallParams, PluginRouteCallResult } from '@dsh-remote/protocol'
import { z } from 'zod'
import type { SafeLogger } from './logging.js'
import { RpcError } from './safe-error.js'
import { validateWorktreeResult } from './worktree-route-guard.js'
import { worktreeBranchSchema, worktreeNameSchema } from './worktree-input.js'

/** Local plugin web routes forwardable over the authenticated channel (POST only). */
export const PLUGIN_ROUTE_ALLOWLIST = ['api/session/uploadFileBinary', 'plugin/git-worktree/worktree'] as const

export function isAllowedPluginRoute(route: string): route is typeof PLUGIN_ROUTE_ALLOWLIST[number] {
  return PLUGIN_ROUTE_ALLOWLIST.some(allowed => allowed === route)
}

export type PluginRouteDispatcher = (
  route: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<{ status: number; json: unknown }>

/** Fixed official attachment intake; caller-selected filesystem paths are forbidden. */
const uploadFields = {
  sessionId: z.string().min(1).max(512),
  name: z.string().max(512).optional(),
  data: z.string().max(256 * 1024 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/).refine(value => value.length % 4 === 0),
}
const imageUploadCallSchema = z.object({
  route: z.literal('api/session/uploadFileBinary'),
  body: z.discriminatedUnion('endpoint', [
    z.object({ endpoint: z.literal('image'), payload: z.object({ ...uploadFields,
      mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    }).strict() }).strict(),
    z.object({ endpoint: z.literal('file'), payload: z.object(uploadFields).strict() }).strict(),
  ]),
}).strict()

const worktreeCallSchema = z.object({
  route: z.literal('plugin/git-worktree/worktree'),
  body: z.object({
    workspaceId: z.string().min(1).max(256),
    repoPath: z.string().min(1).max(4096),
    branch: worktreeBranchSchema,
    name: worktreeNameSchema.optional(),
    cutout: z.boolean().optional(),
  }).strict(),
}).strict()

export type WorktreeRouteBody = z.infer<typeof worktreeCallSchema>['body']
export type WorktreeRouteGuard = (body: WorktreeRouteBody, signal: AbortSignal) => Promise<string>

/** Local plugin route call timeout, mirroring the Harness API bridge budget. */
const PLUGIN_ROUTE_TIMEOUT_MS = 30_000

/**
 * Forwards bounded POST calls to fixed local plugin routes.
 * The route allowlist and both size bounds keep the tunnel fail-closed.
 */
export class PluginRouteBridge {
  constructor(
    private readonly dispatch: PluginRouteDispatcher,
    private readonly logger?: SafeLogger,
    private readonly worktreeGuard?: WorktreeRouteGuard,
  ) {}

  async call(input: unknown, transferred = false): Promise<PluginRouteCallResult> {
    let params: PluginRouteCallParams
    try {
      const route = typeof input === 'object' && input !== null && 'route' in input ? input.route : undefined
      params = (route === 'plugin/git-worktree/worktree'
        ? worktreeCallSchema.parse(input)
        : imageUploadCallSchema.parse(input)) as PluginRouteCallParams
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', 'The plugin route call is invalid for the remote channel.')
      }
      throw error
    }
    if (serializedBytes(params) > (transferred && params.route === 'api/session/uploadFileBinary' ? MAX_HARNESS_API_TRANSFER_BYTES : MAX_SECURE_MESSAGE_BYTES)) {
      throw new RpcError('INVALID_MESSAGE', `The plugin route call exceeds the ${MAX_SECURE_MESSAGE_BYTES}-byte remote limit.`)
    }
    const startedAt = performance.now()
    const signal = AbortSignal.timeout(PLUGIN_ROUTE_TIMEOUT_MS)
    let worktreeRoot: string | undefined
    if (params.route === 'plugin/git-worktree/worktree') {
      if (this.worktreeGuard === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Worktree creation is unavailable.')
      worktreeRoot = await this.worktreeGuard(params.body as unknown as WorktreeRouteBody, signal)
    }
    let result: { status: number; json: unknown }
    try {
      const body = params.route === 'plugin/git-worktree/worktree'
        ? (({ workspaceId: _workspaceId, ...upstream }) => ({ ...upstream, repoPath: worktreeRoot }))(
          params.body as unknown as WorktreeRouteBody)
        : params.body
      result = await this.dispatch(params.route, body, signal)
    } catch (error) {
      this.logger?.warn('plugin route call failed', {
        route: params.route,
        durationMs: Math.round(performance.now() - startedAt),
      })
      throw error
    }
    const sanitizedJson = worktreeRoot !== undefined && result.status === 200
      ? await validateWorktreeResult(worktreeRoot, result.json, signal)
      : result.json
    const output: PluginRouteCallResult = { status: result.status, json: sanitizedJson }
    if (serializedBytes(output) > MAX_SECURE_MESSAGE_BYTES) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The plugin route response exceeds the bounded remote limit.')
    }
    this.logger?.debug('plugin route call ok', {
      route: params.route,
      status: output.status,
      durationMs: Math.round(performance.now() - startedAt),
    })
    return output
  }
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}
