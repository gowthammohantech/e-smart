import { Animated, View } from 'react-native';
import { Stack, usePathname } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { PageActionsProvider, PageHeader } from '@esmart/ui/components/PageHeader';
import { usePlanGuard } from '@esmart/app/navigation/usePlanGuard';
import { Sidebar } from '../../src/Sidebar';
import { SIDEBAR_COMPACT_WIDTH, SIDEBAR_WIDTH, sidebarWidth } from '../../src/sidebarState';
import { TopBar } from '../../src/shell/TopBar';
import { LixiPanel } from '../../src/shell/LixiPanel';
import { SettingsNav } from '../../src/shell/SettingsNav';
import { MAIN_ID, SkipLink } from '../../src/shell/SkipLink';
import { CONTENT_MAX_WIDTH, XL_CONTENT_MAX_WIDTH, useBreakpoint, useIsDesktop, useIsXL } from '../../src/layout';
import { PageSurface } from '@esmart/ui/components/Doodles';
import { hubBackOptions } from '@esmart/app/navigation/HubBackButton';
import { SwitchingOverlay } from '@esmart/app/components/SwitchingOverlay';

/** The page's margin either side on a big screen: a little more than a laptop's, for the room it has. */
const XL_MARGIN = 48;

/**
 * The signed-in shell for the browser. On a desktop: the sidebar on the
 * left, the top bar across, and each page under its own page header (title,
 * back link, actions) in a centred column. A narrow window gets the phone
 * layout. Unlike the mobile shell there is no Siri / Shortcuts sync here.
 */
export default function WebAppLayout() {
  const t = useTheme();
  const desktop = useIsDesktop();
  const wide = useBreakpoint() === 'wide';
  const pathname = usePathname();
  // Settings pages get their own list of pages beside them; the page itself takes the rest of the
  // column (the main sidebar folds there, so there is room for each page to lay itself out).
  const inSettings = pathname.startsWith('/settings');
  // A big monitor or a TV: the column opens out to fill the screen, less a wider margin. Settings
  // keep the laptop's column: a page of fields reads no better wider.
  const xl = useIsXL() && !inSettings;
  const contentMax = xl ? XL_CONTENT_MAX_WIDTH : CONTENT_MAX_WIDTH;
  usePlanGuard();

  const stack = (
    <Stack
      screenLayout={({ children, route }) =>
        // The tabs draw a surface per tab themselves.
        route.name === '(tabs)' ? children : <PageSurface>{children}</PageSurface>
      }
      screenOptions={({ route, navigation }) => ({
        headerShown: true,
        headerStyle: { backgroundColor: t.c.bg },
        headerTintColor: t.c.text,
        headerTitleStyle: { color: t.c.text, fontSize: t.fontSize.title, fontWeight: '600' },
        headerShadowVisible: false,
        headerBackButtonDisplayMode: 'minimal',
        contentStyle: { backgroundColor: t.c.bg },
        animation: 'none',
        ...(desktop
          ? {
              header: ({ options, back, navigation }) => (
                <PageHeader
                  title={typeof options.title === 'string' ? options.title : ''}
                  // A route group's name, like "(tabs)", is not a page title.
                  backLabel={back?.title && !/^\(.*\)$/.test(back.title) ? back.title : undefined}
                  onBack={back ? navigation.goBack : undefined}
                  right={options.headerRight?.({ canGoBack: !!back, tintColor: t.c.text })}
                />
              ),
            }
          : // A phone-width page opened by its URL (a refresh, a shared link) has nothing beneath it:
            // back goes to its list or hub. The desktop has the sidebar for that.
            hubBackOptions(route, navigation)),
      })}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="lixi" options={{ headerShown: false, presentation: 'modal' }} />
    </Stack>
  );

  if (!desktop)
    return (
      <View style={{ flex: 1, backgroundColor: t.c.bg, outlineStyle: 'none' } as object} role="main" id={MAIN_ID} tabIndex={-1}>
        {stack}
        <SwitchingOverlay />
      </View>
    );

  return (
    <PageActionsProvider>
      <View style={{ flex: 1, flexDirection: 'row', backgroundColor: t.c.bg }}>
        <SkipLink />
        <Sidebar />
        <View style={{ flex: 1 }}>
          <TopBar />
          <View style={{ flex: 1, alignItems: 'center', paddingHorizontal: xl ? XL_MARGIN : wide ? t.spacing.xxl : t.spacing.lg }}>
            {/* A folded sidebar hands its width to the page: the column's cap
                grows by exactly what the sidebar gave up. */}
            <Animated.View
              style={{
                flex: 1,
                width: '100%',
                maxWidth: sidebarWidth.interpolate({
                  inputRange: [SIDEBAR_COMPACT_WIDTH, SIDEBAR_WIDTH],
                  outputRange: [contentMax + SIDEBAR_WIDTH - SIDEBAR_COMPACT_WIDTH, contentMax],
                  extrapolate: 'clamp',
                }),
                flexDirection: 'row',
                gap: t.spacing.xxl,
              }}
            >
              {/* Kept in place (null when hidden) so the Stack never remounts. */}
              {inSettings ? <SettingsNav /> : null}
              {/* The landmark the skip link lands on: focusable by script, not by Tab. */}
              <View
                role="main"
                id={MAIN_ID}
                tabIndex={-1}
                style={{ flex: 1, outlineStyle: 'none' } as object}
              >
                {stack}
                <SwitchingOverlay />
              </View>
            </Animated.View>
          </View>
        </View>
        <LixiPanel />
      </View>
    </PageActionsProvider>
  );
}

/** A crash inside the signed-in app keeps the way home. */
export { ErrorBoundary } from '@esmart/app/screens/(app)/_layout';
