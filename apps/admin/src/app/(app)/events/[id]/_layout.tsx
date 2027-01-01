import { useMemo } from 'react';
import { Slot, useLocalSearchParams, usePathname, useRouter } from 'expo-router';
import { View, Text, Pressable, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { ThemeProvider, useTheme, useClasses } from '@gfp/ui';
import { ECO_GREEN_DEFAULT, type GFPTheme, spacing, fontSize, neutral } from '@gfp/theme';
import { EventProvider, useEventLoader, type EventContextValue } from '@/lib/eventContext';
import type { EventDetail } from '@/lib/api';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { DialogHost } from '@/lib/dialog';
import { useAuth } from '@/lib/auth';

function parseTheme(json: string | null | undefined): GFPTheme | null {
  if (!json) return null;
  try { return { ...ECO_GREEN_DEFAULT, ...JSON.parse(json) }; }
  catch { return null; }
}
import { TestingWarningBar } from '@/components/TestingWarningBar';

type SubTab = { label: string; path: string };
type Group  = { label: string; tabs: SubTab[] };

const GROUPS: Group[] = [
  {
    label: 'Overview',
    tabs: [{ label: 'Overview', path: '' }],
  },
  {
    label: 'Players',
    tabs: [
      { label: 'Teams',        path: 'teams'        },
      { label: 'Registration', path: 'registration' },
      { label: 'Free Agents',  path: 'free-agents'  },
    ],
  },
  {
    // On its own: it serves both the check-in desk and score collection.
    label: 'Scan',
    tabs: [{ label: 'Scan', path: 'scan' }],
  },
  {
    label: 'Scoring',
    tabs: [
      { label: 'Scoring',     path: 'scoring'     },
      { label: 'Leaderboard', path: 'leaderboard' },
      { label: 'Awards',      path: 'awards'      },
      { label: 'Shotgun',     path: 'shotgun'     },
    ],
  },
  {
    label: 'Fundraising',
    tabs: [
      { label: 'Fundraising',  path: 'fundraising' },
      { label: 'Sponsors',     path: 'sponsors'    },
      { label: 'Challenges',   path: 'challenges'  },
      { label: 'Auction Items',path: 'auction'     },
      { label: 'Live Auction', path: 'live-auction'},
      { label: 'Checkout',     path: 'checkout'    },
    ],
  },
  {
    label: 'Tools',
    tabs: [
      { label: 'Print Kit',    path: 'print'         },
      { label: 'Email Builder',path: 'email-builder' },
      { label: 'Settings',     path: 'settings'      },
    ],
  },
  {
    label: 'Help',
    tabs: [{ label: 'Help', path: 'help' }],
  },
];

// Event staff (problemList D20) don't get the event Settings tab: the theme
// and branding it edits are organizer-only in the API.
const STAFF_HIDDEN_TABS = new Set(['settings']);

function groupsFor(role: string | undefined): Group[] {
  if (role !== 'EventStaff') return GROUPS;
  return GROUPS
    .map(g => ({ ...g, tabs: g.tabs.filter(t => !STAFF_HIDDEN_TABS.has(t.path)) }))
    .filter(g => g.tabs.length > 0);
}

// Flat path -> label lookup (''-> 'Overview') for the browser tab title.
const TAB_LABELS: Record<string, string> = Object.fromEntries(
  GROUPS.flatMap(g => g.tabs.map(t => [t.path, t.label])),
);

export default function EventLayout() {
  const { id }   = useLocalSearchParams<{ id: string }>();
  const pathname = usePathname();
  // Read outside the event's ThemeProvider: this is the organization's theme.
  const orgTheme = useTheme();

  // One copy of the event for the layout and every tab screen. Screens push
  // their changes back through the provider, so the theme, tab labels and
  // test-mode bar update the moment something is saved.
  const { event, error, refresh, setEvent, retry } = useEventLoader(id, pathname);
  const eventCtx = useMemo(() => (event ? { event, refresh, setEvent } : null), [event, refresh, setEvent]);

  // The tab rows and every screen use the event's colors. An event without
  // its own (Settings → "Clear (use org)") uses the organization's theme.
  return (
    <ThemeProvider theme={parseTheme(event?.themeJson) ?? orgTheme.colors}>
      <EventChrome event={event} error={error} retry={retry} eventCtx={eventCtx} />
    </ThemeProvider>
  );
}

// Everything the layout draws, rendered inside the event's ThemeProvider so
// useTheme() here returns the event colors.
function EventChrome({ event, error, retry, eventCtx }: {
  event:    EventDetail | null;
  error:    string | null;
  retry:    () => void;
  eventCtx: EventContextValue | null;
}) {
  const { id }   = useLocalSearchParams<{ id: string }>();
  const pathname = usePathname();
  const router   = useRouter();
  const theme    = useTheme();
  const c        = useClasses();

  const pathSuffix = pathname.replace(/.*\/events\/[^/]+\/?/, '');
  const { user }   = useAuth();
  const groups     = useMemo(() => groupsFor(user?.role), [user?.role]);

  const activeGroup = groups.find(g => g.tabs.some(t => t.path === pathSuffix)) ?? groups[0];
  const showSubRow  = activeGroup.tabs.length > 1;

  // Browser tab: "<event name> - <page>" once loaded; "GFP <page>" while fetching.
  const pageName = TAB_LABELS[pathSuffix] ?? 'Overview';
  useDocumentTitle(event?.name ? `${event.name} - ${pageName}` : `GFP ${pageName}`);

  function tabHref(path: string) {
    return `/(app)/events/${id}${path ? `/${path}` : ''}` as const;
  }

  const showWarning = event?.isTestMode === true &&
    !['Active', 'Scoring', 'Completed', 'Cancelled'].includes(event?.status ?? '');

  return (
    <View style={styles.container}>

      {/* ── Test mode warning bar ────────────────────────────────────────── */}
      {showWarning && (
        <TestingWarningBar totalTestRecords={event?.testDataSummary?.totalCount ?? 0} />
      )}

      {/* ── Primary group row ───────────────────────────────────────────── */}
      <View style={[
        styles.primaryBar,
        { backgroundColor: '#fff', borderBottomColor: showSubRow ? '#f0f0f0' : '#e0e0e0' },
      ]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.scroll} accessibilityRole="tablist">
          {groups.map(group => {
            const isActive = group === activeGroup;
            return (
              <Pressable
                key={group.label}
                style={[styles.primaryTab, isActive && { borderBottomColor: theme.colors.primary }]}
                onPress={() => router.push(tabHref(group.tabs[0].path) as any)}
                accessibilityRole="tab"
                aria-selected={isActive}
              >
                <Text style={[
                  styles.primaryLabel,
                  { color: isActive ? theme.colors.primary : theme.mutedText },
                  isActive && styles.primaryLabelActive,
                ]}>
                  {group.label === 'Overview' && event?.name ? `${event.name} Overview` : group.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* ── Sub-tab row (hidden for Overview) ───────────────────────────── */}
      {showSubRow && (
        <View style={[styles.subBar, { backgroundColor: '#fafafa', borderBottomColor: '#e0e0e0' }]}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.scroll} accessibilityRole="tablist">
            {activeGroup.tabs.map(tab => {
              const isActive = tab.path === pathSuffix;
              return (
                <Pressable
                  key={tab.path}
                  style={[styles.subTab, isActive && { borderBottomColor: theme.colors.action }]}
                  onPress={() => router.push(tabHref(tab.path) as any)}
                  accessibilityRole="tab"
                  aria-selected={isActive}
                >
                  <Text style={[
                    styles.subLabel,
                    { color: isActive ? theme.actionText : neutral.mutedText },
                    isActive && styles.subLabelActive,
                  ]}>
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      )}

      {/* ── Screen content ───────────────────────────────────────────────── */}
      <View style={styles.content}>
        {eventCtx ? (
          <EventProvider value={eventCtx}>
            <Slot />
          </EventProvider>
        ) : error ? (
          <View style={styles.center}>
            <Text style={[c.errorText, styles.errorText]}>{error}</Text>
            <Pressable onPress={retry} accessibilityRole="button">
              <Text style={{ color: theme.actionText, marginTop: spacing[2] }}>Retry</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.center}><ActivityIndicator size="large" color={theme.colors.primary} /></View>
        )}
      </View>

      {/* Event popups: event colors, event name, and per-event
          "don't show again" memory. */}
      <DialogHost headerTitle={event?.name ?? 'Golf Fundraiser Pro'} eventId={event?.id} />

    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },

  primaryBar: { borderBottomWidth: 1 },
  scroll:     { flexDirection: 'row', paddingHorizontal: spacing[5] },

  primaryTab: {
    paddingVertical: spacing[3],
    paddingHorizontal: spacing[5],
    borderBottomWidth: 3,
    borderBottomColor: 'transparent',
    marginRight: spacing[1],
  },
  primaryLabel:       { fontSize: fontSize.md, fontWeight: '600' },
  primaryLabelActive: { fontWeight: '800' },

  subBar: { borderBottomWidth: 1 },
  subTab: {
    paddingVertical: spacing[2],
    paddingHorizontal: spacing[4],
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
    marginRight: spacing[0.5],
  },
  subLabel:       { fontSize: fontSize.xs, fontWeight: '500' },
  subLabelActive: { fontWeight: '700' },

  content: { flex: 1 },
  center:  { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing[6] },
  errorText: { textAlign: 'center' },   // over c.errorText
});
