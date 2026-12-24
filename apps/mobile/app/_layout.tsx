import { useEffect, type ReactNode } from 'react';
import { Stack, type ErrorBoundaryProps } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Observe, ObserveRoot } from 'expo-observe';
import { StatusBar } from 'expo-status-bar';
import { ErrorFallback, ThemeProvider, useTheme } from '@gfp/ui';
import { ECO_GREEN_DEFAULT, type GFPTheme } from '@gfp/theme';
import { SessionProvider, useSession } from '@/lib/session';
import { DialogHost } from '@/components/DialogHost';
import { statusBarStyleOn } from '@/lib/statusBar';
import { defineBackgroundSyncTask, registerBackgroundSync } from '@/lib/backgroundSync';
import { appForeground } from '@/lib/foregroundPoll';
import { setHubForegroundSource } from '@gfp/shared-types';

// Must run synchronously at module initialisation — before any component renders
defineBackgroundSyncTask();

// Live-hub retries follow AppState (React Native has no document visibility),
// so a backgrounded phone never retries the hub. Set before any hub starts.
setHubForegroundSource(appForeground);

// EAS Observe: launch + per-route timings, and unhandled JS errors (recorded
// automatically on import). Release builds only; debug builds don't dispatch.
// Integrations can't be toggled after mount, so this stays at module scope.
// `invite` is a team join token from the captain's link — keep it off-device.
Observe.configure({
  integrations: { 'expo-router': { filteredParams: ['invite'] } },
});

// Root safety net (problemList A4): expo-router wraps the whole app with this,
// so an uncaught render throw shows a branded retry card instead of a blank
// screen. Queued offline scores in SQLite are untouched by a render crash.
// Render errors never reach the global handler, so report them here.
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  useEffect(() => { Observe.reportError(error); }, [error]);
  return <ErrorFallback error={error} retry={retry} />;
}

function parseTheme(json: string | null | undefined): GFPTheme | null {
  if (!json) return null;
  try { return { ...ECO_GREEN_DEFAULT, ...JSON.parse(json) }; }
  catch { return null; }
}

function SessionThemeProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const theme = parseTheme(session?.event?.themeJson);
  return <ThemeProvider theme={theme}>{children}</ThemeProvider>;
}

/** Icons for the page colour; screens that paint the top differently mount their own (AX7). */
function PageStatusBar() {
  const theme = useTheme();
  return <StatusBar style={statusBarStyleOn(theme.pageBackground)} />;
}

function RootLayout() {
  useEffect(() => {
    registerBackgroundSync();
  }, []);

  return (
    <SafeAreaProvider>
      <SessionProvider>
        <SessionThemeProvider>
          <PageStatusBar />
          <Stack screenOptions={{ headerShown: false }} />
          {/* Inside the event theme so every notify() dialog wears its colors. */}
          <DialogHost />
        </SessionThemeProvider>
      </SessionProvider>
    </SafeAreaProvider>
  );
}

export default ObserveRoot.wrap(RootLayout);
