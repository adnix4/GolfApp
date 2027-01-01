import { useEffect, useState, useRef } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, Pressable, Platform, type ColorValue } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Tabs, useRouter, type ErrorBoundaryProps } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { ErrorFallback, useTheme, Heading } from '@gfp/ui';
import { useSession } from '@/lib/session';
import { CheckInCodeButton } from '@/components/CheckInCode';
import { confirmLeaveEvent, unsyncedHoleCount } from '@/lib/confirmLeave';
import { shouldShowTabs } from '@/lib/scoringTabs';
import { fetchEventStatus } from '@/lib/api';
import { isForeground, onForeground } from '@/lib/foregroundPoll';
import { fontSize, minTouchTarget, radius, spacing, status } from '@gfp/theme';
import { useLineClamp } from '@/lib/a11y';
import { statusBarStyleOn } from '@/lib/statusBar';


// Waiting-screen check for "has scoring opened yet". 15 s matches the
// leaderboard/auction fallback cadence; it was 5 s, which made the pre-scoring
// screen the API's busiest caller. "Check Again" still checks on demand.
const POLL_MS = 15_000;

// Scoring-area safety net (problemList A4): a screen crash mid-round shows a
// retry card instead of unmounting the scorer. Pending scores live in SQLite
// and sync in the background, so nothing entered is lost by a render throw.
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <ErrorFallback
      error={error}
      retry={retry}
      title="Scoring hit a problem"
      message="Your entered scores are saved on this device and will still sync. Try again to reload the screen."
    />
  );
}

/**
 * The name a tab is read by. Left to React Navigation, Android gets no label and
 * TalkBack builds one from the tab's children — the icon glyph contributes an
 * empty part, so every tab was read as ", Scorecard". iOS keeps the library's
 * "Scorecard, tab, 1 of 6".
 */
const tabName = (label: string) => (Platform.OS === 'ios' ? undefined : label);

/**
 * A tab's visible label. Six tabs share ~68dp each; at Android's largest text
 * size (2.0) "Scorecard" needs ~110dp and was cut to "Scor…". The label grows
 * with the text-size setting up to 1.5×, then shrinks to fit rather than clip.
 * The icon and the spoken name (tabName) carry the rest.
 */
const tabLabel = (text: string) => function TabLabel({ color }: { color: ColorValue }) {
  return (
    <Text style={[styles.tabLabel, { color }]} numberOfLines={1}
      adjustsFontSizeToFit minimumFontScale={0.6} maxFontSizeMultiplier={1.5}>
      {text}
    </Text>
  );
};

export default function ScoringLayout() {
  const clamp = useLineClamp();
  const theme  = useTheme();
  const router = useRouter();
  const { session, networkTier, updateEventStatus, clearSession, completedHoles, syncedHoles, liveConnected, onEventStatus } = useSession();
  // Read by the poll's interval callback, which must not restart on every flip.
  const liveConnectedRef = useRef(liveConnected);
  useEffect(() => { liveConnectedRef.current = liveConnected; }, [liveConnected]);

  const [liveStatus, setLiveStatus] = useState(session?.event.status ?? '');
  const [liveTheme,  setLiveTheme]  = useState<string | null>(session?.event.themeJson ?? null);
  const [checking,   setChecking]   = useState(false);
  const [dismissed,  setDismissed]  = useState(false);

  // session loads from SQLite asynchronously — seed liveStatus/liveTheme once
  // it's available so isTestMode / scoringOpen / branding are correct before
  // any poll runs.
  useEffect(() => {
    if (session?.event.status) setLiveStatus(session.event.status);
    if (session) setLiveTheme(session.event.themeJson ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- seeds from the session; a new event id is the only time it must re-seed
  }, [session?.event.id]);

  // The session applies status pushes and polls in every phase. This screen's
  // own listener below switches off once scoring opens, so follow the session
  // from there: the round closing (Completed) or a cancellation still lands.
  useEffect(() => {
    if (session?.event.status) setLiveStatus(session.event.status);
  }, [session?.event.status]);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const isTestMode  = liveStatus === 'Draft';
  const scoringOpen = liveStatus === 'Scoring' || isTestMode;
  const isCancelled = liveStatus === 'Cancelled';
  // The round ending is not the event ending. The auction routinely runs on into
  // the banquet — and the auction API has no event-status coupling at all — so
  // Completed closes the scorecard, not the app. Only Cancelled is a dead end.
  const isEnded     = liveStatus === 'Completed' || isCancelled;

  // A guest never scores, so the "scoring not open yet" wall is meaningless to
  // them — they go straight to the auction.
  const isGuest = !!session?.isGuest;

  // Tabs while scoring is live, in test mode, for guests, once dismissed, and
  // after the round (Completed) so the auction stays one tap away.
  const showTabs = shouldShowTabs({ status: liveStatus, dismissed, isGuest });

  // Sync status/theme change back to session so preflight, branding, and other
  // screens stay accurate. updateEventStatus no-ops when nothing actually changed.
  useEffect(() => {
    if (liveStatus && session &&
        (liveStatus !== session.event.status || liveTheme !== session.event.themeJson)) {
      updateEventStatus(liveStatus, liveTheme);
    }
  // Safe to omit session: updateEventStatus is useCallback(..., []), and the only
  // other writer of event.status is setSession on a fresh join — which changes
  // event.id and so re-seeds liveStatus above, re-running this with a live closure.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- see the note above — a stale session here has nothing left to push
  }, [liveStatus, liveTheme]);

  // Follow status changes regardless of dismissed state — so opening scoring
  // removes the pre-scoring banner automatically without any player action.
  // The event hub pushes them (PF1); the 15 s poll only runs while it is down.
  useEffect(() => {
    if (!session || scoringOpen) return;

    const stopPush = onEventStatus(({ status, themeJson }) => {
      setLiveStatus(status);
      setLiveTheme(themeJson);
    });

    async function poll(force = false) {
      // Nobody is looking at a backgrounded app or hidden tab; catch up on return.
      if (!session || !isForeground()) return;
      if (!force && liveConnectedRef.current) return;
      try {
        const { status, themeJson } = await fetchEventStatus(session.event.eventCode);
        setLiveStatus(status);
        setLiveTheme(themeJson);
      } catch { /* silent — will retry next interval */ }
    }

    void poll(true);
    pollRef.current = setInterval(() => { void poll(); }, POLL_MS);
    const stopForeground = onForeground(() => { void poll(true); });
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      stopForeground();
      stopPush();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the closure reads only session.event.eventCode (the dep) and liveConnectedRef; onEventStatus is a stable useCallback
  }, [session?.event.eventCode, scoringOpen]);

  async function handleManualCheck() {
    if (!session || checking) return;
    setChecking(true);
    try {
      const { status, themeJson } = await fetchEventStatus(session.event.eventCode);
      setLiveStatus(status);
      setLiveTheme(themeJson);
    } catch { /* ignore */ } finally {
      setChecking(false);
    }
  }

  // Every way out of the event asks first (a stray tap mid-round would drop
  // the golfer's event and any unsynced scores).
  function handleLeave() {
    confirmLeaveEvent(async () => {
      await clearSession();
      router.replace('/join');
    }, unsyncedHoleCount(completedHoles, syncedHoles));
  }

  // ── Waiting screen (shown until dismissed or scoring opens) ──────────────────

  if (!showTabs) {
    const statusLabel =
      liveStatus === 'Registration' ? 'Registration Open'   :
      liveStatus === 'Active'       ? 'Event Starting Soon' :
      liveStatus === 'Completed'    ? 'Event Ended'         :
      liveStatus === 'Cancelled'    ? 'Event Cancelled'     :
      'Waiting…';

    return (
      <SafeAreaView style={[styles.waitPage, { backgroundColor: theme.pageBackground }]}>
        <View style={[styles.waitHeader, { backgroundColor: theme.colors.primary }]}>
          <Heading level={1} style={[styles.waitHeaderTitle, { color: theme.buttonLabel }]} numberOfLines={clamp(1)}>
            {session?.event.name ?? 'Tournament'}
          </Heading>
        </View>

        <View style={styles.waitBody}>
          <View style={[styles.waitCard, { backgroundColor: theme.colors.surface }]}>
            {isEnded ? (
              <Text style={styles.waitIconEnded} aria-hidden>🏁</Text>
            ) : (
              <ActivityIndicator
                size="large"
                color={theme.colors.primary}
                style={styles.waitSpinner}
              />
            )}

            <Heading level={2} style={[styles.waitTitle, { color: theme.colors.primary }]}>
              {isCancelled ? statusLabel : isEnded ? 'Round Complete' : 'Scoring Not Open Yet'}
            </Heading>

            <Text style={[styles.waitSub, { color: theme.mutedText }]}>
              {isCancelled
                ? 'This event has been cancelled.'
                : isEnded
                  ? 'Scoring is closed for the round. You can still view the final leaderboard and bid in the auction.'
                  : 'The organizer hasn\'t opened scoring yet. You can browse the event now and the scorecard will unlock automatically when the round begins.'}
            </Text>

            <View style={[styles.statusPill, { backgroundColor: theme.colors.primary + '18' }]}>
              <Text style={[styles.statusPillText, { color: theme.colors.primary }]}>
                {statusLabel}
              </Text>
            </View>

            {/* Golfers arrive at the desk while this screen is up. */}
            <CheckInCodeButton style={styles.checkInCode} />

            {/* Offered after the round too — this is the only way through to the
                auction and final leaderboard once scoring closes. Withholding it
                trapped golfers on this screen mid-auction. */}
            {!isCancelled && (
              <Pressable
                style={({ pressed }) => [
                  styles.continueBtn,
                  { backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary },
                ]}
                onPress={() => setDismissed(true)}
                accessibilityRole="button"
                accessibilityLabel="Continue to Event"
              >
                <Text style={[styles.continueBtnText, { color: theme.buttonLabel }]}>Continue to Event →</Text>
              </Pressable>
            )}

            {!isEnded && (
              <Pressable
                style={({ pressed }) => [
                  styles.checkBtn,
                  { borderColor: theme.colors.primary, opacity: pressed ? 0.65 : 1 },
                  checking && { opacity: 0.5 },
                ]}
                onPress={handleManualCheck}
                disabled={checking}
                accessibilityRole="button"
              >
                {checking
                  ? <ActivityIndicator size="small" color={theme.colors.primary} />
                  : <Text style={[styles.checkBtnText, { color: theme.colors.primary }]}>Check Again</Text>}
              </Pressable>
            )}

            <Pressable
              style={styles.leaveBtn}
              onPress={handleLeave}
              accessibilityRole="button"
            >
              <Text style={[styles.leaveBtnText, { color: theme.mutedText }]}>
                Leave Event
              </Text>
            </Pressable>
          </View>
        </View>
      </SafeAreaView>
    );
  }

  // ── Tabs (scoring open, test mode, or player dismissed the warning) ───────────

  const preScoringBrowse = dismissed && !scoringOpen && !isTestMode;
  const offline = networkTier === 'offline';

  // This layout owns the status-bar inset for the banners and every tab (the
  // tab screens exclude the top edge), tinted to match the topmost banner.
  const topBannerStyle =
    isTestMode       ? styles.testBanner       :
    preScoringBrowse ? styles.preScoringBanner :
    offline          ? styles.offlineBanner    : null;

  const topColor = topBannerStyle?.backgroundColor ?? theme.pageBackground;

  return (
    <SafeAreaView edges={['top']} style={[styles.root, { backgroundColor: topColor }]}>
      {/* The banner colours are dark, the page usually light: the icons follow
          whichever is under them as banners come and go (AX7). */}
      <StatusBar style={statusBarStyleOn(topColor)} />
      {isTestMode && (
        <View style={styles.testBanner}>
          <Text style={styles.bannerText}>Test Mode — scores will not appear on the live leaderboard</Text>
          <Pressable
            onPress={handleLeave}
            style={styles.testBannerLeave}
            accessibilityLabel="Leave test event"
            accessibilityRole="button"
          >
            <Text style={styles.testBannerLeaveText}>Change Event</Text>
          </Pressable>
        </View>
      )}
      {preScoringBrowse && (
        <View style={styles.preScoringBanner}>
          <Text style={styles.bannerText}>Scoring not open yet — browsing only, scorecard is read-only</Text>
        </View>
      )}
      {offline && (
        <View style={styles.offlineBanner}>
          <Text style={styles.bannerText}>No connection — scores saved locally</Text>
        </View>
      )}
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarActiveTintColor:   theme.colors.primary,
          tabBarInactiveTintColor: theme.mutedText,
          tabBarStyle: {
            backgroundColor: theme.colors.surface,
            borderTopColor:  '#e0e0e0',
            borderTopWidth:  1,
          },
          tabBarIconStyle:     { marginBottom: -2 },
          tabBarIcon: ({ color }) => {
            // Overridden per-screen below; this fallback should never render.
            // Tabs pass a ColorValue (RN 0.88 types); our tint colors are strings.
            return <Ionicons name="ellipse-outline" size={22} color={color as string} />;
          },
        }}
      >
        {/* Guests have no team and never score — href: null removes the tab
            without changing the route tree. */}
        {/* A stack (scorecard/_layout.tsx): the card, and the end-of-round
            summary pushed over it, both with the tab bar showing. */}
        <Tabs.Screen
          name="scorecard"
          options={{
            title: 'Scorecard',
            tabBarLabel: tabLabel('Scorecard'),
            tabBarAccessibilityLabel: tabName('Scorecard'),
            href: isGuest ? null : undefined,
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'golf' : 'golf-outline'} size={22} color={color as string} />
            ),
          }}
        />
        <Tabs.Screen
          name="leaderboard"
          options={{
            title: 'Standings',
            tabBarLabel: tabLabel('Standings'),
            tabBarAccessibilityLabel: tabName('Standings'),
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'trophy' : 'trophy-outline'} size={22} color={color as string} />
            ),
          }}
        />
        <Tabs.Screen
          name="team"
          options={{
            title: 'Team',
            tabBarLabel: tabLabel('Team'),
            tabBarAccessibilityLabel: tabName('Team'),
            href: isGuest ? null : undefined,
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'people' : 'people-outline'} size={22} color={color as string} />
            ),
          }}
        />
        <Tabs.Screen
          name="auction"
          options={{
            title: 'Auction',
            tabBarLabel: tabLabel('Auction'),
            tabBarAccessibilityLabel: tabName('Auction'),
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'pricetag' : 'pricetag-outline'} size={22} color={color as string} />
            ),
          }}
        />
        <Tabs.Screen
          name="league"
          options={{
            title: 'League Preview',
            tabBarLabel: tabLabel('League'),
            tabBarAccessibilityLabel: tabName('League'),
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'ribbon' : 'ribbon-outline'} size={22} color={color as string} />
            ),
          }}
        />
        <Tabs.Screen
          name="help"
          options={{
            title: 'Help',
            tabBarLabel: tabLabel('Help'),
            tabBarAccessibilityLabel: tabName('Help'),
            tabBarIcon: ({ color, focused }) => (
              <Ionicons name={focused ? 'help-circle' : 'help-circle-outline'} size={22} color={color as string} />
            ),
          }}
        />
      </Tabs>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },

  // Banners (stack at top above tabs)
  bannerText:       { color: '#fff', fontSize: fontSize.xs, fontWeight: '600', textAlign: 'center', flex: 1 },
  testBanner:       { backgroundColor: '#6a0dad', paddingVertical: spacing[2], paddingHorizontal: spacing[3], flexDirection: 'row', alignItems: 'center' },
  testBannerLeave:  { marginLeft: spacing[3], paddingHorizontal: spacing[3], paddingVertical: spacing[1], borderRadius: radius.lg, borderWidth: 1, borderColor: 'rgba(255,255,255,0.6)' },
  testBannerLeaveText: { color: '#fff', fontSize: fontSize.xxs, fontWeight: '700' },
  preScoringBanner: { backgroundColor: status.warningText, paddingVertical: spacing[2], paddingHorizontal: spacing[3], flexDirection: 'row' },
  offlineBanner:    { backgroundColor: status.dangerText, paddingVertical: spacing[2], paddingHorizontal: spacing[3], flexDirection: 'row' },

  // Waiting screen
  waitPage: { flex: 1 },

  waitHeader: {
    paddingVertical: spacing[4],
    paddingHorizontal: spacing[5],
    alignItems: 'center',
  },
  waitHeaderTitle: { color: '#fff', fontSize: fontSize.xl, fontWeight: '800' },

  waitBody: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing[6],
  },

  waitCard: {
    width: '100%',
    borderRadius: radius.xxl,
    padding: spacing[8],
    alignItems: 'center',
    boxShadow: '0px 2px 12px rgba(0, 0, 0, 0.08)', elevation: 4,
  },

  waitSpinner:   { marginBottom: spacing[6] },
  waitIconEnded: { fontSize: 48, marginBottom: spacing[4] },

  waitTitle: { fontSize: fontSize.title, fontWeight: '800', textAlign: 'center', marginBottom: spacing[3] },
  waitSub:   { fontSize: fontSize.lg, textAlign: 'center', lineHeight: 22, marginBottom: spacing[5] },

  statusPill: {
    borderRadius: radius.xxl, paddingHorizontal: spacing[4], paddingVertical: spacing[2], marginBottom: spacing[6],
  },
  statusPillText: { fontSize: fontSize.sm, fontWeight: '700' },

  continueBtn: {
    paddingVertical: spacing[4], paddingHorizontal: spacing[8],
    borderRadius: radius.lg, alignItems: 'center',
    width: '100%', marginBottom: spacing[3],
  },
  continueBtnText: { fontSize: fontSize.xl, fontWeight: '700', color: '#fff' },

  checkInCode: { marginBottom: spacing[3] },
  checkBtn: {
    borderWidth: 1.5, borderRadius: radius.lg,
    paddingVertical: spacing[3], paddingHorizontal: spacing[8], minHeight: minTouchTarget,
    alignItems: 'center', justifyContent: 'center', width: '100%', marginBottom: spacing[3],
  },
  checkBtnText: { fontSize: fontSize.lg, fontWeight: '600' },

  tabLabel:     { fontSize: fontSize.xxs, fontWeight: '600', textAlign: 'center' },

  leaveBtn:     { minHeight: minTouchTarget, paddingHorizontal: spacing[4], justifyContent: 'center' },
  leaveBtnText: { fontSize: fontSize.md, fontWeight: '500' },
});
