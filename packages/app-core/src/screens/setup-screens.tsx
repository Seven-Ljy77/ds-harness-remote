import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Linking, Pressable, TextInput, Text, StyleSheet, View } from 'react-native'
import { MoreVertical } from 'lucide-react-native'
import Svg, { Path } from 'react-native-svg'
import { Alert } from '../ui/alert'
import { useAppStore } from '../state/store'
import { DEFAULT_SERVER_URL } from '../services/membership'
import { BlurHeaderFrame, IconButton, Screen, TopBar } from '../ui/components'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '../ui/fish-logo'
import { radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useResponsiveLayout } from '../ui/responsive'
import { useThemedStyles } from '../ui/use-themed-styles'
import { strings as zhCN } from '../locales/i18n'

export { HomeActionsMenu, type HomeActionsMenuAnchor } from './home-actions-menu'
export { openMembershipPlan } from '../services/membership'

/** Server address plus account/password sign-in; the only sign-in path. */
export function ServerSetupScreen({ onComplete, onBack, onMore }: { onComplete: () => void; onBack?: () => void; onMore: () => void }) {
  const config = useAppStore(state => state.config)
  const busy = useAppStore(state => state.busyAction === 'server')
  const selectServer = useAppStore(state => state.selectServer)
  const configure = useAppStore(state => state.configureServer)
  const savedServerUrl = config?.baseUrl ?? process.env.EXPO_PUBLIC_DSH_REMOTE_SERVER ?? DEFAULT_SERVER_URL
  const [serverDraft, setServerDraft] = useState(savedServerUrl)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [challenge, setChallenge] = useState<string>()
  const [code, setCode] = useState('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const { width, height } = useResponsiveLayout()
  const largeScreen = Math.min(width, height) >= 600
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)

  const clearVerification = () => {
    setChallenge(undefined)
    setCode('')
  }

  const submit = async () => {
    if (busy) return
    let serverUrl = savedServerUrl
    // Changing the Server drops the previous Server's credentials first.
    if (serverDraft.trim() !== savedServerUrl) {
      const saved = await selectServer(serverDraft)
      if (!mounted.current) return
      if (saved === undefined) return
      serverUrl = saved
      setServerDraft(saved)
      clearVerification()
    }
    const result = await configure(serverUrl, email, password, challenge === undefined ? undefined : { challenge, code })
    if (!mounted.current) return
    if (typeof result === 'object' && 'challenge' in result) {
      setChallenge(result.challenge)
      setPassword('')
    } else if (result === true) {
      clearVerification()
      onComplete()
    } else if (result !== false) {
      clearVerification()
    }
  }

  const canSubmit = serverDraft.trim().length > 0 && (challenge === undefined
    ? email.trim().length > 0 && password.length > 0
    : code.trim().length > 0)

  const whaleWidth = largeScreen ? 168 : 128

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame header={<TopBar title="" onBack={onBack} action={<IconButton label={zhCN.settings.more} icon={MoreVertical} onPress={onMore} />} />}>
        <Screen fill>
          <View style={styles.hero}>
            <Svg
              width={whaleWidth}
              height={(whaleWidth * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
              viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
              accessible={false}
            >
              <Path d={FISH_LOGO_PATH} fill={colors.ink} />
            </Svg>
            <View style={styles.wordmarkRow} accessible accessibilityRole="header" accessibilityLabel="DS Harness Remote">
              <Text style={styles.wordmark}>DSH REMOTE</Text>
            </View>
            <Text style={styles.heroLead}>{zhCN.setup.lead}</Text>
          </View>

          <View style={styles.loginCard}>
            <View style={styles.emailForm}>
              <TextInput
                style={styles.loginInput}
                value={serverDraft}
                onChangeText={setServerDraft}
                editable={!busy && challenge === undefined}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://remote.example.com"
                placeholderTextColor={colors.muted}
                accessibilityLabel={zhCN.setup.server}
              />
              {challenge === undefined ? <>
                <TextInput
                  style={styles.loginInput}
                  value={email}
                  onChangeText={setEmail}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  textContentType="username"
                  placeholder={zhCN.setup.emailPlaceholder}
                  placeholderTextColor={colors.muted}
                  accessibilityLabel={zhCN.setup.email}
                />
                <TextInput
                  style={styles.loginInput}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  textContentType="password"
                  returnKeyType="go"
                  onSubmitEditing={() => { if (canSubmit) void submit() }}
                  placeholder={zhCN.setup.passwordPlaceholder}
                  placeholderTextColor={colors.muted}
                  accessibilityLabel={zhCN.setup.password}
                />
              </> : <TextInput
                style={styles.loginInput}
                value={code}
                onChangeText={setCode}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="one-time-code"
                maxLength={64}
                editable={!busy}
                returnKeyType="go"
                onSubmitEditing={() => { if (canSubmit && !busy) void submit() }}
                placeholder={zhCN.setup.twoFactorCode}
                placeholderTextColor={colors.muted}
                accessibilityLabel={zhCN.setup.twoFactorCode}
              />}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={zhCN.setup.title}
                accessibilityState={{ disabled: !canSubmit || busy, busy }}
                disabled={!canSubmit || busy}
                onPress={() => void submit()}
                style={({ pressed }) => [styles.emailSubmit, canSubmit && styles.emailSubmitReady, pressed && styles.pressed]}
              >
                {busy
                  ? <ActivityIndicator color={colors.onPrimary ?? colors.white} />
                  : <Text style={[styles.emailSubmitText, canSubmit && styles.emailSubmitTextReady]}>{zhCN.setup.title}</Text>}
              </Pressable>
              {challenge === undefined ? <Text style={styles.passwordHint}>{zhCN.setup.passwordHint}</Text> :
                <Pressable accessibilityRole="button" disabled={busy} onPress={clearVerification} style={styles.textLink}>
                  <Text style={styles.textLinkLabel}>{zhCN.setup.twoFactorRestart}</Text>
                </Pressable>}
            </View>
          </View>

          <View style={styles.loginFooter}>
            <Pressable accessibilityRole="link" accessibilityLabel={zhCN.app.credit}
              onPress={() => void Linking.openURL('https://github.com/liguobao').catch(() => {
                Alert.alert(zhCN.settings.linkFailedTitle, zhCN.settings.linkFailedBody)
              })} style={styles.loginCreditLink}>
              <Text style={styles.loginCreditName}>{zhCN.app.credit}</Text>
            </Pressable>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    hero: { width: '100%', maxWidth: 400, alignSelf: 'center', alignItems: 'center', paddingTop: spacing.xl, paddingHorizontal: spacing.lg },
    wordmarkRow: { alignItems: 'center', marginTop: spacing.md },
    wordmark: { fontSize: 28, lineHeight: 34, fontWeight: '900', letterSpacing: -0.6, color: colors.ink },
    heroLead: { ...type.small, color: colors.muted, textAlign: 'center', marginTop: spacing.xs, maxWidth: 340 },
    loginCard: { width: '100%', maxWidth: 400, alignSelf: 'center', marginTop: spacing.xxl, gap: spacing.sm, paddingHorizontal: spacing.lg },
    pressed: { opacity: 0.7 },
    passwordHint: { ...type.caption, color: colors.muted, textAlign: 'center', marginTop: spacing.xs },
    emailForm: { gap: spacing.sm },
    loginInput: { minHeight: 50, borderRadius: radius.md, paddingHorizontal: spacing.md, backgroundColor: colors.surfaceStrong, color: colors.ink, fontSize: 16 },
    emailSubmit: { minHeight: 50, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', marginTop: spacing.xxs, backgroundColor: colors.surfaceStrong },
    emailSubmitReady: { backgroundColor: colors.primary },
    emailSubmitText: { ...type.smallStrong, fontSize: 16, color: colors.muted },
    emailSubmitTextReady: { color: colors.onPrimary ?? colors.white },
    textLink: { minHeight: 40, justifyContent: 'center', paddingHorizontal: spacing.sm },
    textLinkLabel: { ...type.smallStrong, color: colors.primary },
    loginFooter: { marginTop: 'auto', paddingTop: spacing.lg, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
    loginCreditLink: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs },
    loginCreditName: { ...type.caption, color: colors.primary, textDecorationLine: 'underline' },
  })
}
