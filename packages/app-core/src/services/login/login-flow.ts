import { normalizeServerUrl } from '../../lib/server-url'
import type { DeviceIdentity } from '../../types'
import { RemoteServerApi } from '../api'
import type {
  ImmediateLoginChannel,
  LoginChannelContext,
  LoginOutcome,
} from './types'

export class LoginFlow {
  async createContext(
    baseUrl: string,
    identity: DeviceIdentity,
    recoverIdentity?: LoginChannelContext['recoverIdentity'],
  ): Promise<LoginChannelContext> {
    const normalized = normalizeServerUrl(baseUrl)
    const publicApi = new RemoteServerApi(normalized)
    await publicApi.health()
    return { baseUrl: normalized, identity, publicApi, recoverIdentity }
  }

  signInWith<TInput>(
    channel: ImmediateLoginChannel<TInput>,
    context: LoginChannelContext,
    input: TInput,
  ): Promise<LoginOutcome> {
    return channel.signIn(context, input)
  }

}

export const loginFlow = new LoginFlow()
