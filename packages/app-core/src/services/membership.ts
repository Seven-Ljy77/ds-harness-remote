import { Linking } from 'react-native'
import { Alert } from '../ui/alert'
import { strings as zhCN } from '../locales/i18n'

/** Default DSH Remote Server; a build can override it via EXPO_PUBLIC_DSH_REMOTE_SERVER. */
export const DEFAULT_SERVER_URL = 'https://dsh.r2049.cn'

export async function openSettingsUrl(url: string) {
  try {
    await Linking.openURL(url)
  } catch {
    Alert.alert(zhCN.settings.linkFailedTitle, zhCN.settings.linkFailedBody)
  }
}
