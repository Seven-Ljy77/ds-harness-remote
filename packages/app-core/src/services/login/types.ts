import type { RemoteServerApi } from '../api'
import type { DeviceIdentity, LoginMethod } from '../../types'

/** Shared inputs for every login channel invocation. */
export interface LoginChannelContext {
  baseUrl: string
  identity: DeviceIdentity
  publicApi: RemoteServerApi
  recoverIdentity?: () => Promise<DeviceIdentity>
}

/** Result of a completed login; device credentials are persisted separately. */
export interface LoginOutcome {
  account: string
  loginMethod: LoginMethod
}

/**
 * Single-step login: the channel obtains an account token and registers the
 * device before returning.
 */
export interface ImmediateLoginChannel<TInput> {
  readonly method: LoginMethod
  readonly busyAction: string
  signIn(context: LoginChannelContext, input: TInput): Promise<LoginOutcome>
}
