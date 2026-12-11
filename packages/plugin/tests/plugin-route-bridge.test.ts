import { MAX_SECURE_MESSAGE_BYTES } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { PluginRouteDispatcher } from '../src/plugin-route-bridge.js'
import { PLUGIN_ROUTE_ALLOWLIST, PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { RpcError } from '../src/rpc-router.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

function dispatcher(overrides: Partial<{ status: number; json: unknown }> = {}): PluginRouteDispatcher {
  return vi.fn(async () => ({ status: 200, json: { ok: true, value: [] }, ...overrides }))
}

function fileUpload(data = 'aGk='): unknown {
  return { route: 'api/session/uploadFileBinary', body: { endpoint: 'file', payload: { sessionId: 's-1', name: 'a.txt', data } } }
}

describe('PluginRouteBridge', () => {
  it('keeps the route allowlist to the fixed upload and worktree routes', () => {
    expect([...PLUGIN_ROUTE_ALLOWLIST]).toEqual(['api/session/uploadFileBinary', 'plugin/git-worktree/worktree'])
  })

  it('forwards valid calls to the dispatcher and returns the bounded status/json envelope', async () => {
    const dispatch = dispatcher({ json: { ok: true, value: { id: 'att-1' } } })
    const bridge = new PluginRouteBridge(dispatch)
    await expect(bridge.call(fileUpload())).resolves.toEqual({
      status: 200,
      json: { ok: true, value: { id: 'att-1' } },
    })
    expect(dispatch).toHaveBeenCalledWith(
      'api/session/uploadFileBinary',
      { endpoint: 'file', payload: { sessionId: 's-1', name: 'a.txt', data: 'aGk=' } },
      expect.any(AbortSignal),
    )
  })

  it('rejects routes outside the exact plugin allowlist before dispatch', async () => {
    await runScenarios([
      'api/bot', 'http://evil/api/bot', '../etc/passwd', '', `api/${'x'.repeat(65)}`,
      'api/session/uploadFileBinary?x=1', '/api/session/uploadFileBinary', 'api/unknown',
      'api/session/uploadFileBinary/child', 'api/../ds-harness-remote/host.logout',
      'api/./session/uploadFileBinary', 'api/%62ot', 'api/session/uploadFileBinary\n',
    ].map(route => ({
      name: JSON.stringify(route),
      run: async () => {
        const dispatch = dispatcher()
        const bridge = new PluginRouteBridge(dispatch)
        await expect(bridge.call({ route, body: { endpoint: 'state' } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        expect(dispatch).not.toHaveBeenCalled()
      },
    })))
  })

  it('rejects oversized request bodies with INVALID_MESSAGE', async () => {
    const bridge = new PluginRouteBridge(dispatcher())
    await expect(bridge.call(fileUpload('A'.repeat(MAX_SECURE_MESSAGE_BYTES))))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  })

  it('rejects oversized responses with RESPONSE_TOO_LARGE', async () => {
    const bridge = new PluginRouteBridge(dispatcher({ json: { blob: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES) } }))
    await expect(bridge.call(fileUpload()))
      .rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' })
  })

  it('propagates dispatcher failures after the payload was accepted', async () => {
    const bridge = new PluginRouteBridge(vi.fn(async () => {
      throw new RpcError('TIMEOUT', 'The plugin route call timed out.', undefined, true)
    }))
    await expect(bridge.call(fileUpload()))
      .rejects.toMatchObject({ code: 'TIMEOUT', retryable: true })
  })

  it.each([[[]], ['string'], [42], [null], [{ route: 'api/session/uploadFileBinary', extra: true }]])(
    'rejects invalid payloads (%j) with INVALID_MESSAGE',
    async input => {
      const bridge = new PluginRouteBridge(dispatcher())
      await expect(bridge.call(input)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    },
  )

  it('refuses removed dsBot endpoints on HarnessRemoteBridge before dispatch', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { ok: true } }))
    const bridge = new HarnessRemoteBridge({
      supportsCarrier: true,
      dispatch,
      open: async () => (async function* () {})(),
      invoke: async () => undefined,
      failure: () => ({ code: 'FAILED', message: 'fail', details: {} }),
    } as never, async () => undefined)
    try {
      for (const endpoint of ['dsBot/call', 'dsBot/feed']) {
        await expect(bridge.call({
          endpoint,
          payload: { args: { endpoint: 'state', payload: {} } },
        })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await bridge.closeAll()
    }
  })
})
