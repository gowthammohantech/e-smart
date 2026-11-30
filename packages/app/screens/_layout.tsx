import React, { useEffect } from 'react';
import { Text, useColorScheme, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { QueryClientProvider } from '@tanstack/react-query';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Stack, useRouter, useSegments } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Illustration } from '@esmart/ui/components/Illustration';
import { PageBackdrop } from '@esmart/ui/components/PageBackdrop';
import { KeyboardInset } from '@esmart/ui/components/KeyboardInset';
import { AppThemeProvider } from '../providers/AppThemeProvider';
import { ToastProvider } from '@esmart/ui/components/Toast';
import { I18nProvider } from '../i18n/I18nProvider';
import { useAppStore } from '../store/appStore';
import { useUiStore } from '../store/uiStore';
import { API_CONFIGURED, installRemote, useRemoteSync } from '../remote';
import { startUp, useStartup } from '../remote/session';
import { Button } from '@esmart/ui/components/Button';
import { queryClient, useQueryStoreWatch } from '../remote/queries';
import { i18nInstance as i18n } from '@esmart/i18n';
import { ErrorFallback, FallbackArt } from '../components/ErrorFallback';
import { SaveToasts } from '../components/SaveToasts';
import { NavigationLock } from '../components/NavigationLock';
import { installGlobalErrorHandlers } from '../lib/reporter';
import { installAnalytics, screen as trackScreen, track } from '../lib/analytics';
import { routePattern } from '@esmart/core/analytics/events';
import { usePushNotifications } from '../features/session/usePushNotifications';
import { MfaGate } from '../features/security/MfaGate';
import { UpdateGate } from '../features/session/UpdateGate';

// The store's actions are wrapped once, before anything renders; then the session (if any) loads.
installRemote();
installGlobalErrorHandlers();
installAnalytics();
if (API_CONFIGURED) void startUp();

/** A crash anywhere below the root shows this instead of a blank screen. */
export { ErrorFallback as ErrorBoundary };

/** Pages opened from an emailed link: they work whether or not someone is signed in. */
const LINK_PAGES = ['accept-invite', 'reset-password'] as const;

function RootNavigator() {
  const t = useTheme();
  useRemoteSync();
  useQueryStoreWatch();
  const router = useRouter();
  const segments = useSegments();

  // Both gate the first paint: the session (loaded from the server) decides which
  // route the person belongs on, the UI store decides the theme and the language.
  const dataHydrated = useAppStore((s) => s.hydrated);
  const uiHydrated = useUiStore((s) => s.hydrated);
  const hydrated = dataHydrated && uiHydrated;
  const startup = useStartup((s) => s.state);
  const authenticated = useAppStore((s) => s.session.authenticated);
  const onboardingComplete = useAppStore((s) => s.session.onboardingComplete);
  usePushNotifications(hydrated && authenticated && onboardingComplete);

  // Which screens are used, by route pattern only (`/documents/[id]`, never the id itself).
  const pattern = routePattern(segments as string[]);
  useEffect(() => {
    if (!hydrated || !authenticated) return;
    trackScreen(pattern);
    const [group, step] = segments as string[];
    if (group === '(onboarding)' && step) track('onboarding_step_viewed', { step });
    // segments changes identity on every render; the pattern is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, authenticated, pattern]);

  useEffect(() => {
    if (!hydrated) return;
    const group = segments[0];
    // An invitation or a password-reset link is for whoever opens it, signed in or not.
    const linkPage = group === '(auth)' && (LINK_PAGES as readonly string[]).includes(String((segments as string[])[1] ?? ''));

    if (!authenticated && group !== '(auth)') {
      router.replace('/(auth)/welcome');
      return;
    }
    if (authenticated && linkPage) return;
    if (authenticated && !onboardingComplete && group !== '(onboarding)') {
      router.replace('/(onboarding)/tax');
      return;
    }
    if (authenticated && onboardingComplete && (group === '(auth)' || group === '(onboarding)')) {
      router.replace('/(app)/(tabs)');
    }
  }, [hydrated, authenticated, onboardingComplete, segments, router]);

  if (!hydrated && (startup === 'offline' || startup === 'busy')) return <StartOffline busy={startup === 'busy'} />;
  if (!hydrated) {
    return (
      <View style={{ flex: 1, backgroundColor: t.c.bg, alignItems: 'center', justifyContent: 'center' }} accessibilityRole="progressbar">
        <PageBackdrop />
        <Illustration name="loading" size="full" />
      </View>
    );
  }

  return (
    <>
      <StatusBar style={t.scheme === 'dark' ? 'light' : 'dark'} />
      {/* On Android every screen ends at the keyboard's top while it is open, so nothing stays hidden under it. */}
      <KeyboardInset>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: t.c.bg },
          // Only the route guard moves between these groups, including at launch;
          // sliding would show the redirect. Each group animates its own screens.
          animation: 'none',
        }}
      >
        <Stack.Screen name="(auth)" />
        <Stack.Screen name="(onboarding)" />
        <Stack.Screen name="(app)" />
      </Stack>
      </KeyboardInset>
      <MfaGate />
      <UpdateGate />
    </>
  );
}

/** Opened with a session but no connection: the books are on the server, so wait for it. */
function StartOffline({ busy }: { busy: boolean }) {
  const t = useTheme();
  // A busy server (rate limit, a deploy) clears by itself: try again on our own rather than wait for a tap.
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => void startUp(), 15_000);
    return () => clearTimeout(timer);
  }, [busy]);
  return (
    <View style={{ flex: 1, backgroundColor: t.c.bg, alignItems: 'center', justifyContent: 'center', padding: t.spacing.xl, gap: t.spacing.lg }}>
      <PageBackdrop />
      <Illustration name="offline" size="full" />
      <Text style={{ fontSize: 18, fontWeight: '700', color: t.c.text, textAlign: 'center' }}>{i18n.t(busy ? 'common:network.busyTitle' : 'common:network.offlineTitle')}</Text>
      <Text style={{ fontSize: 15, color: t.c.muted, textAlign: 'center', maxWidth: 360, lineHeight: 21 }}>{i18n.t(busy ? 'common:network.busyBody' : 'common:network.offlineBody')}</Text>
      <Button title={i18n.t('common:network.retry')} icon="refresh" onPress={() => void startUp()} />
    </View>
  );
}

/** A release build made without its API address: say so, rather than fail every request against localhost. */
function Misconfigured() {
  const dark = useColorScheme() === 'dark';
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 16, backgroundColor: dark ? '#000000' : '#F2F2F7' }}>
      <FallbackArt name="offline" dark={dark} />
      <Text style={{ fontSize: 16, textAlign: 'center', maxWidth: 360, lineHeight: 22, color: dark ? '#F2F2F7' : '#1C1C1E' }}>
        {i18n.t('common:crash.misconfigured', { defaultValue: "This build of the app doesn't know where its server is. Please update the app, or contact support." })}
      </Text>
    </View>
  );
}

export default function RootLayout() {
  useEffect(() => {
    // Preferences only. The book reports its own hydration: flagging it early
    // would save the still-empty store over what's on disk.
    const timer = setTimeout(() => {
      if (!useUiStore.getState().hydrated) useUiStore.getState().setHydrated(true);
    }, 400);
    return () => clearTimeout(timer);
  }, []);

  if (!API_CONFIGURED) return <Misconfigured />;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider>
          {/* Outermost, because the theme derives its script metrics from the
              active language and the toast renders translated text. */}
          <I18nProvider>
            <AppThemeProvider>
              <ToastProvider>
                <RootNavigator />
                <SaveToasts />
                {/* While a save waits on the server, nothing navigates away from it. */}
                <NavigationLock />
              </ToastProvider>
            </AppThemeProvider>
          </I18nProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}
