import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlRouteUnavailableError } from '../src/client/control-result.js'
import { createRemotePluginOptions } from '../src/client/settings.js'
import { createRemoteWorkspaceAction } from '../src/client/workspaces.js'
import type { ClientReact, PluginSettingsView } from '../src/client/types.js'

function createTestHarness() {
  let stateSlots: any[] = []
  let stateIndex = 0
  let prevDeps: any[][] = []
  let effectCleanups: (((() => void) | void))[] = []
  let effectIndex = 0

  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return { type, props: props || {}, children }
    },
    useEffect(effect: any, deps?: any[]) {
      const slot = effectIndex++
      const oldDeps = prevDeps[slot]
      const hasChanged = !oldDeps || !deps || deps.some((d, i) => !Object.is(d, oldDeps[i]))
      if (hasChanged) {
        if (typeof effectCleanups[slot] === 'function') {
          effectCleanups[slot]!()
        }
        prevDeps[slot] = deps || []
        effectCleanups[slot] = effect()
      }
    },
    useCallback(cb: any) { return cb },
    useMemo(factory: any) { return factory() },
    useRef(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = { current: initial }
      return stateSlots[slot]
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) {
        stateSlots[slot] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (val: any) => {
        stateSlots[slot] = typeof val === 'function' ? val(stateSlots[slot]) : val
      }
      return [stateSlots[slot], setState]
    },
    useSyncExternalStore(subscribe: any, getSnapshot: any) {
      return typeof getSnapshot === 'function' ? getSnapshot() : undefined
    },
  }

  const unmount = () => {
    for (const cleanup of effectCleanups) {
      if (typeof cleanup === 'function') cleanup()
    }
    effectCleanups = []
  }

  const resetRender = () => {
    stateIndex = 0
    effectIndex = 0
  }

  return { React, resetRender, unmount }
}

const findElement = (node: any, predicate: (n: any) => boolean): any => {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  if (node.children || Array.isArray(node)) {
    for (const child of Array.isArray(node) ? node : node.children) {
      const found = findElement(child, predicate)
      if (found) return found
    }
  }
  return null
}

const waitForElement = async (renderFn: () => any, predicate: (n: any) => boolean, timeoutMs = 4000): Promise<{ tree: any; el: any }> => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const tree = renderFn()
    const el = findElement(tree, predicate)
    if (el) return { tree, el }
    await new Promise(r => setTimeout(r, 25))
  }
  const tree = renderFn()
  return { tree, el: findElement(tree, predicate) }
}

describe.each(['settings', 'workspace'] as const)('%s account sign-in', entrance => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    cleanups.splice(0).forEach(cleanup => cleanup())
    vi.unstubAllGlobals()
  })

  async function openLogin() {
    const { React, resetRender, unmount } = createTestHarness()
    cleanups.push(unmount)
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      setInterval: vi.fn(), clearInterval: vi.fn(),
    })
    vi.stubGlobal('document', { documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } } })
    let submitError: Error | undefined = new Error('password rejected by server')
    let signedIn = false
    let settings = { config: { serverUrl: 'https://dsh.r2049.cn' }, writable: true, associations: {} }
    const listeners = new Set<(status: any) => void>()
    const status = () => ({
      mode: 'local', available: true, serverUrl: settings.config.serverUrl,
      hostAuthorizationAvailable: true, clientAuthRequired: !signedIn,
    })
    const control = vi.fn(async (endpoint: string, payload?: any) => {
      if (endpoint === 'settings.get') return settings
      if (endpoint === 'settings.server.set') {
        settings = { ...settings, config: { serverUrl: payload.serverUrl } }
        return { ...settings, applies: 'live' }
      }
      if (endpoint === 'status') return status()
      if (endpoint === 'devices') return []
      if (endpoint === 'settings.configure' || endpoint === 'client.account.login') {
        if (submitError) throw submitError
        signedIn = true
        return { settings: { ...settings, associations: { client: { email: 'user@example.com' } } } }
      }
      return {}
    })
    const props = {
      control, statusFeed: {
        subscribe: (listener: (next: any) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        getSnapshot: () => undefined,
      },
      t: (key: string) => key, view: 'page', wide: true,
      subscribeOpen: () => () => {},
      sidebarEntry: { read: () => 'standard', subscribe: () => () => {}, publish: () => {} },
    }
    const Component = (entrance === 'settings' ? createRemotePluginOptions(React) : createRemoteWorkspaceAction(React)) as any
    const render = () => { resetRender(); return Component(props) }
    const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); return render() }
    render()
    let tree = await settle()
    findElement(tree, (node: any) => entrance === 'settings'
      ? node.props?.['aria-controls'] === 'dsh-remote-inline-signin'
      : node.props?.className === 'dshRemoteModeButton').props.onClick()
    render()
    await settle()
    tree = await settle()
    return {
      render, settle, tree, props, control, allowSubmit: () => { submitError = undefined },
      pushServer: (serverUrl: string) => {
        settings = { ...settings, config: { serverUrl } }
        listeners.forEach(listener => listener(status()))
      },
    }
  }

  it('shows only the password form and preserves real submit failure before success', async () => {
    const login = await openLogin()
    let tree = await login.settle()
    const panel = () => findElement(tree, (node: any) => node.props?.className === 'dshRemoteClientLogin')
    expect(panel()).toBeTruthy()
    expect(findElement(tree, (node: any) => node.type === 'p'
      && node.props?.className === 'dshRemoteError' && node.props.role === 'alert')).toBeNull()
    expect(findElement(tree, (node: any) => node.props?.role === 'tab')).toBeNull()
    findElement(panel(), (node: any) => node.props?.type === 'email').props.onChange({ target: { value: ' user@example.com ' } })
    findElement(panel(), (node: any) => node.props?.type === 'password').props.onChange({ target: { value: 'secret' } })
    tree = login.render()
    const submit = () => findElement(panel(), (node: any) => node.type === 'button' && node.children.includes('startSignIn')).props.onClick()
    submit()
    tree = await login.settle()
    expect(findElement(tree, (node: any) => node.type === 'p' && node.props?.className === 'dshRemoteError'
      && node.props.role === 'alert')?.children).toContain('password rejected by server')
    expect(panel()).toBeTruthy()
    login.allowSubmit()
    submit()
    tree = await login.settle()
    expect(panel()).toBeNull()
    expect(login.control).toHaveBeenCalledWith(entrance === 'settings' ? 'settings.configure' : 'client.account.login',
      expect.objectContaining({ email: 'user@example.com', password: 'secret' }))
  })

})

it('recovers a missing settings route while Host status stays online', async () => {
  const { React, resetRender, unmount } = createTestHarness()
  const status = { mode: 'local', host: { online: true } }
  const statusFeed = {
    getSnapshot: () => status,
    subscribe(listener: (value: typeof status) => void) { listener(status); return () => {} },
  }
  let available = false
  const control = vi.fn(async (endpoint: string) => {
    if (endpoint === 'status') return status
    if (endpoint !== 'settings.get') throw new Error('Unexpected endpoint')
    if (!available) throw new ControlRouteUnavailableError('route unavailable')
    return { config: {}, writable: true, associations: { host: {} } }
  })
  const Component = createRemotePluginOptions(React) as any
  const render = () => {
    resetRender()
    return Component({ control, statusFeed, t: (key: string) => key, view: 'page' })
  }
  vi.useFakeTimers()
  try {
    render()
    await vi.advanceTimersByTimeAsync(0)
    const warning = (node: any) => node.children?.includes('remoteControlUnavailable')
    expect(findElement(render(), warning)).toBeTruthy()
    await vi.advanceTimersByTimeAsync(1000)
    expect(findElement(render(), warning)).toBeTruthy()
    available = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(findElement(render(), warning)).toBeNull()
    expect(findElement(render(), node => node.children?.includes('allowControlCurrentDevice'))).toBeTruthy()
    const reads = control.mock.calls.length
    await vi.advanceTimersByTimeAsync(30000)
    expect(control).toHaveBeenCalledTimes(reads)
  } finally {
    unmount()
    vi.useRealTimers()
  }
})

describe('RemotePluginOptions inline sign-in suite', () => {
  it('toggles inline sign-in with accessible attributes without invoking props.onSignIn', async () => {
    const { React, resetRender, unmount } = createTestHarness()
    const onSignInSpy = vi.fn()
    const controlSpy = vi.fn(async (endpoint: string) => {
      if (endpoint === 'settings.get') {
        return {
          config: { serverUrl: 'https://dsh.r2049.cn' },
          deviceName: 'test-device',
          writable: true,
          applies: 'restart',
          associations: {},
        } as PluginSettingsView
      }
      if (endpoint === 'status') {
        return { mode: 'local', available: false, hostAuthorizationAvailable: true }
      }
      return {}
    })

    const statusFeed = { subscribe: vi.fn(() => () => {}), close: vi.fn(), getSnapshot: () => undefined } as any
    const t = (k: string) => k
    const Component = createRemotePluginOptions(React) as any
    const render = () => {
      resetRender()
      return Component({ control: controlSpy, statusFeed, onSignIn: onSignInSpy, t, view: 'page' })
    }

    render()
    await new Promise(r => setTimeout(r, 10))
    let tree = render()

    const toggleBtn = findElement(tree, (n: any) => n.props?.['aria-controls'] === 'dsh-remote-inline-signin')
    expect(toggleBtn).not.toBeNull()
    expect(toggleBtn.props['aria-expanded']).toBe(false)
    expect(toggleBtn.children[0]).toBe('signInAccount')

    // Click toggle button
    toggleBtn.props.onClick()
    expect(onSignInSpy).not.toHaveBeenCalled()

    tree = render()
    await new Promise(r => setTimeout(r, 10))
    tree = render()

    const openBtn = findElement(tree, (n: any) => n.props?.['aria-controls'] === 'dsh-remote-inline-signin')
    expect(openBtn.props['aria-expanded']).toBe(true)
    expect(openBtn.children[0]).toBe('close')

    const inlineSection = findElement(tree, (n: any) => n.props?.id === 'dsh-remote-inline-signin')
    expect(inlineSection).not.toBeNull()

    // Clicking close button folds it back
    openBtn.props.onClick()
    expect(onSignInSpy).not.toHaveBeenCalled()

    tree = render()
    const closedBtn = findElement(tree, (n: any) => n.props?.['aria-controls'] === 'dsh-remote-inline-signin')
    expect(closedBtn.props['aria-expanded']).toBe(false)
    expect(findElement(tree, (n: any) => n.props?.id === 'dsh-remote-inline-signin')).toBeNull()

    unmount()
  })

  it('completes account & password sign-in flow inline', async () => {
    const { React, resetRender, unmount } = createTestHarness()
    const controlSpy = vi.fn(async (endpoint: string, payload?: any) => {
      if (endpoint === 'settings.get') {
        return {
          config: { serverUrl: 'https://dsh.r2049.cn' },
          deviceName: 'test-device',
          writable: true,
          applies: 'restart',
          associations: {},
        } as PluginSettingsView
      }
      if (endpoint === 'status') {
        return { mode: 'local', available: false, hostAuthorizationAvailable: true }
      }
      if (endpoint === 'settings.configure') {
        return {
          status: 'authorized',
          role: 'client',
          settings: {
            config: { serverUrl: 'https://dsh.r2049.cn' },
            deviceName: 'test-device',
            writable: true,
            applies: 'restart',
            associations: { client: { method: 'account', account: 'tester@example.com' } },
          },
        }
      }
      return {}
    })

    const statusFeed = { subscribe: vi.fn(() => () => {}), close: vi.fn(), getSnapshot: () => undefined } as any
    const Component = createRemotePluginOptions(React) as any
    const render = () => {
      resetRender()
      return Component({ control: controlSpy, statusFeed, t: (k: string) => k, view: 'page' })
    }

    render()
    await new Promise(r => setTimeout(r, 10))
    let tree = render()

    const toggleBtn = findElement(tree, (n: any) => n.props?.['aria-controls'] === 'dsh-remote-inline-signin')
    toggleBtn.props.onClick()

    tree = render()
    await new Promise(r => setTimeout(r, 10))
    tree = render()

    const inline = findElement(tree, (n: any) => n.props?.id === 'dsh-remote-inline-signin')
    const emailInput = findElement(inline, (n: any) => n.props?.type === 'email')
    const passwordInput = findElement(inline, (n: any) => n.props?.type === 'password')

    emailInput.props.onChange({ target: { value: 'tester@example.com' } })
    passwordInput.props.onChange({ target: { value: 'mypassword' } })

    tree = render()
    const activeInline = findElement(tree, (n: any) => n.props?.id === 'dsh-remote-inline-signin')
    const submitBtn = findElement(activeInline, (n: any) => n.type === 'button' && n.children?.[0] === 'startSignIn')

    submitBtn.props.onClick()
    await new Promise(r => setTimeout(r, 10))

    expect(controlSpy).toHaveBeenCalledWith('settings.configure', {
      role: 'client',
      serverUrl: 'https://dsh.r2049.cn',
      email: 'tester@example.com',
      password: 'mypassword',
    })

    tree = render()
    expect(findElement(tree, (n: any) => n.props?.className?.includes('dshRemoteAssociation'))).not.toBeNull()
    expect(findElement(tree, (n: any) => n.props?.id === 'dsh-remote-inline-signin')).toBeNull()

    unmount()
  })

})

describe.each(['settings'] as const)('%s legacy storage recovery', entrance => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    cleanups.splice(0).forEach(cleanup => cleanup())
    vi.unstubAllGlobals()
  })

  if (entrance === 'settings') {
    it('shows skipLegacyStorageMigration only for writable foreign STORAGE_CONFLICT and recovers via settings.legacyStorage.skip', async () => {
      const { React, resetRender, unmount } = createTestHarness()
      cleanups.push(unmount)
      vi.stubGlobal('window', {
        requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })

      const foreignStartupError = {
        code: 'STORAGE_CONFLICT',
        message: 'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and matches another Remote/tunnel plugin layout. Skip legacy migration in Remote settings to start with fresh ds-harness-remote storage. Unexpected entries "access.json", "bin", "machines.json" were found.',
      }
      let recovered = false
      const control = vi.fn(async (endpoint: string) => {
        if (endpoint === 'settings.get') {
          return {
            config: { logLevel: 'info' },
            deviceName: 'test-host',
            writable: true,
            applies: 'restart',
            associations: {},
            ...(recovered ? {} : { startupError: foreignStartupError }),
          } satisfies PluginSettingsView
        }
        if (endpoint === 'settings.legacyStorage.skip') {
          recovered = true
          return {
            config: { logLevel: 'info' },
            deviceName: 'test-host',
            writable: true,
            applies: 'live',
            associations: {},
          } satisfies PluginSettingsView
        }
        if (endpoint === 'status') {
          return {
            mode: 'local',
            available: false,
            hostAuthorizationAvailable: recovered,
            ...(recovered ? {} : { startupError: foreignStartupError }),
          }
        }
        return {}
      })

      const Component = createRemotePluginOptions(React) as any
      const render = () => {
        resetRender()
        return Component({
          control,
          statusFeed: { subscribe: () => () => {}, getSnapshot: () => undefined },
          t: (k: string) => k,
          view: 'page',
          sidebarEntry: { read: () => 'standard', subscribe: () => () => {}, publish: () => {} },
        })
      }

      const { el: skipBtn } = await waitForElement(
        render,
        (n: any) => n.type === 'button' && n.children?.includes('skipLegacyStorageMigration'),
      )
      expect(skipBtn).not.toBeNull()
      skipBtn.props.onClick()
      const { tree: treeAfter, el: noticeEl } = await waitForElement(
        render,
        (n: any) => n.props?.className === 'dshRemoteNotice',
      )
      expect(noticeEl).not.toBeNull()
      expect(control).toHaveBeenCalledWith('settings.legacyStorage.skip', {})
      expect(findElement(treeAfter, (n: any) => n.props?.className === 'dshRemoteError')).toBeNull()
    })
  }
})
