import { Slot, useRouter, useSegments, type ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { View, Text, Pressable, ScrollView, StyleSheet } from 'react-native';
import { ErrorFallback, useTheme } from '@gfp/ui';
import { GfpLogo } from '@/components/GfpLogo';
import { useAuth } from '@/lib/auth';
import { useResponsive } from '@/lib/responsive';
import { activeNavSegment } from '@/lib/navActive';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { fontSize, minTouchTarget, radius, spacing } from '@gfp/theme';

// Browser-tab labels for the top-level nav pages -> "GFP <label>".
const PAGE_TITLES: Record<string, string> = {
  events:   'Events',
  leagues:  'Leagues',
  settings: 'Settings',
  help:     'Help',
  admin:    'Organizations',
};

const ORG_ADMIN_NAV = [
  { label: 'Events',   segment: 'events',   href: '/(app)/events'   as const },
  { label: 'Leagues',  segment: 'leagues',  href: '/(app)/leagues'  as const },
  { label: 'Settings', segment: 'settings', href: '/(app)/settings' as const },
  { label: 'Help',     segment: 'help',     href: '/(app)/help'     as const },
];

// Event staff (problemList D20): Leagues and org Settings are organizer-only
// in the API, so a staff login doesn't offer them.
const EVENT_STAFF_NAV = [
  { label: 'Events', segment: 'events', href: '/(app)/events' as const },
  { label: 'Help',   segment: 'help',   href: '/(app)/help'   as const },
];

// A segment may be a path ('admin/settings'): the console's pages live under
// /admin so they never share a route with an org's own pages.
const SUPER_ADMIN_NAV = [
  { label: 'Organizations',  segment: 'admin',                href: '/(app)/admin'                as const },
  { label: 'Setup requests', segment: 'admin/setup-requests', href: '/(app)/admin/setup-requests' as const },
  { label: 'Settings',      segment: 'admin/settings', href: '/(app)/admin/settings' as const },
  { label: 'Help',          segment: 'help',           href: '/(app)/help'           as const },
];

/** The top-level pages the Super Admin console itself has. */
const SUPER_ADMIN_SEGMENTS = new Set(SUPER_ADMIN_NAV.map(item => item.segment.split('/')[0]));


/**
 * Shown above every screen while the Super Admin works inside an org, so it
 * is never mistaken for the organizer's own sign-in. Exit ends the session.
 */
function SupportBanner({ orgName, onExit }: { orgName: string; onExit: () => void }) {
  return (
    <View style={styles.supportBar} accessibilityRole="alert">
      <Text style={styles.supportText} numberOfLines={2}>
        Super Admin — helping <Text style={styles.supportOrg}>{orgName}</Text>. Changes are saved to their account and logged.
      </Text>
      <Pressable
        onPress={onExit}
        style={({ pressed }) => [styles.supportExit, pressed && { opacity: 0.7 }]}
        accessibilityRole="button"
        accessibilityLabel={`Exit ${orgName}`}
      >
        <Text style={styles.supportExitText}>Exit</Text>
      </Pressable>
    </View>
  );
}

// App-area safety net (problemList A4): a screen crash shows a retry card and
// keeps the organizer signed in, instead of unmounting the whole dashboard.
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <ErrorFallback
      error={error}
      retry={retry}
      title="This screen hit a problem"
      message="You're still signed in. Try again to reload the screen."
    />
  );
}

export default function AppLayout() {
  const theme    = useTheme();
  const { user, logout, endSupport } = useAuth();
  const router   = useRouter();
  const segments = useSegments();
  const { isMobile } = useResponsive();

  const isSuperAdmin = user?.role === 'SuperAdmin';
  const support      = user?.support;
  const navItems     = isSuperAdmin ? SUPER_ADMIN_NAV
                     : user?.role === 'EventStaff' ? EVENT_STAFF_NAV : ORG_ADMIN_NAV;
  const identityLabel = isSuperAdmin ? 'Super Admin'
                      : support ? `Super Admin · ${support.orgName}` : (user?.email ?? '');

  // Tab title for the main pages. Inside a specific event/league the nested
  // layout owns the title ("<name> - <page>"), so defer (null) rather than
  // fight it. A list route has one segment (['events']); a detail has more.
  const routeSegments   = segments.filter(s => !String(s).startsWith('('));
  const topSegment      = routeSegments[0] as string | undefined;
  const inDetail        = (topSegment === 'events' || topSegment === 'leagues') && routeSegments.length > 1;
  const mainPageLabel   = topSegment ? PAGE_TITLES[topSegment] : undefined;
  useDocumentTitle(inDetail || !mainPageLabel ? null : `GFP ${mainPageLabel}`);

  // The Super Admin outside a support session has only the console pages;
  // an org page left open when a session ends goes back to the console.
  const topRoute = segments.filter(seg => !String(seg).startsWith('('))[0] as string | undefined;
  const activeSegment = activeNavSegment(navItems, routeSegments as string[]);
  useEffect(() => {
    if (isSuperAdmin && topRoute && !SUPER_ADMIN_SEGMENTS.has(topRoute)) router.replace('/(app)/admin' as any);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- expo-router's router is a module singleton
  }, [isSuperAdmin, topRoute]);

  async function handleLogout() {
    await logout();
    router.replace('/(auth)/login');
  }

  async function handleExitSupport() {
    await endSupport();
    router.replace('/(app)/admin' as any);
  }

  const banner = support ? <SupportBanner orgName={support.orgName} onExit={handleExitSupport} /> : null;

  // ── Mobile: horizontal top bar ─────────────────────────────────────────────
  if (isMobile) {
    return (
      <View style={styles.rootColumn}>
        {/* Two rows: four links, the email and Sign out don't fit one phone-width
            line (they printed over each other at 390px). */}
        <View style={[styles.topBar, { backgroundColor: theme.colors.primary }]}>
          <View style={styles.topIdentityRow}>
            <View style={styles.topLogoRow}>
              <GfpLogo variant="onDark" size={26} />
              <Text style={[styles.topLogo, { color: theme.colors.surface }]}>GFP</Text>
            </View>
            {/* Identity/logout text derives from buttonLabel (readable-on-primary):
                accent has no validated contrast against the primary bar. */}
            <Text style={[styles.topEmail, { color: theme.buttonLabel, opacity: 0.8 }]} numberOfLines={1}>
              {identityLabel}
            </Text>
            <Pressable
              onPress={handleLogout}
              style={[styles.topLogout, { borderColor: theme.buttonLabel }]}
              accessibilityRole="button"
              accessibilityLabel="Sign out"
            >
              <Text style={[styles.topLogoutText, { color: theme.buttonLabel }]}>Sign out</Text>
            </Pressable>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.topNav}>
            {navItems.map(item => {
              const isActive = item.segment === activeSegment;
              return (
                <Pressable
                  key={item.href}
                  style={[styles.topNavItem, isActive && styles.topNavItemActive]}
                  onPress={() => router.push(item.href as any)}
                  accessibilityRole="link"
                  accessibilityLabel={item.label}
                  aria-current={isActive ? 'page' : undefined}
                >
                  <Text style={[styles.topNavLabel, { color: theme.colors.surface }]}>
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
        {banner}
        <View style={[styles.content, { backgroundColor: theme.pageBackground }]}>
          <Slot />
        </View>
      </View>
    );
  }

  // ── Tablet / Desktop: sidebar ─────────────────────────────────────────────
  return (
    <View style={styles.root}>
      <View style={[styles.sidebar, { backgroundColor: theme.colors.primary }]}>
        <View style={styles.logoBox}>
          <View style={styles.logoRow}>
            <GfpLogo variant="onDark" size={40} />
            <Text style={[styles.logoText, { color: theme.colors.surface }]}>GFP</Text>
          </View>
          <Text style={[styles.logoSub,  { color: theme.buttonLabel, opacity: 0.75 }]}>Admin</Text>
        </View>

        <View style={styles.nav}>
          {navItems.map(item => {
            const isActive = item.segment === activeSegment;
            return (
              <Pressable
                key={item.href}
                style={[
                  styles.navItem,
                  isActive && { backgroundColor: 'rgba(255,255,255,0.15)' },
                ]}
                  onPress={() => router.push(item.href as any)}
                accessibilityRole="link"
                accessibilityLabel={item.label}
                aria-current={isActive ? 'page' : undefined}
              >
                <Text style={[styles.navLabel, { color: theme.colors.surface }]}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.bottomBox}>
          {/* buttonLabel (readable-on-primary) instead of accent — accent has
              no validated contrast against the primary sidebar. */}
          <Text style={[styles.userEmail, { color: theme.buttonLabel, opacity: 0.8 }]} numberOfLines={1}>
            {identityLabel}
          </Text>
          <Pressable
            style={({ pressed }) => [
              styles.logoutBtn,
              { borderColor: theme.buttonLabel },
              pressed && { opacity: 0.7 },
            ]}
            onPress={handleLogout}
            accessibilityRole="button"
            accessibilityLabel="Sign out"
          >
            <Text style={[styles.logoutText, { color: theme.buttonLabel }]}>Sign out</Text>
          </Pressable>
        </View>
      </View>

      <View style={[styles.content, { backgroundColor: theme.pageBackground }]}>
        {banner}
        <Slot />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root:       { flex: 1, flexDirection: 'row' },
  rootColumn: { flex: 1, flexDirection: 'column' },

  // ── Mobile top bar ──────────────────────────────────────────────────────────
  topBar:         { paddingHorizontal: spacing[4], paddingTop: spacing[3], paddingBottom: spacing[2], gap: spacing[2] },
  topIdentityRow: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  topLogoRow:     { flexDirection: 'row', alignItems: 'center', gap: spacing[1] },
  topLogo:        { fontSize: fontSize.xl, fontWeight: '800' },
  topNav:         { flexDirection: 'row', gap: spacing[1] },
  topNavItem:     { paddingVertical: spacing[2], paddingHorizontal: spacing[3], borderRadius: radius.sm },
  topNavItemActive: { backgroundColor: 'rgba(255,255,255,0.15)' },
  topNavLabel:    { fontSize: fontSize.md, fontWeight: '600' },
  topEmail:       { flex: 1, fontSize: fontSize.xs, textAlign: 'right' },
  topLogout:      { borderWidth: 1, borderRadius: radius.sm, paddingVertical: spacing[2], paddingHorizontal: spacing[3], minHeight: minTouchTarget, justifyContent: 'center' },
  topLogoutText:  { fontSize: fontSize.xs, fontWeight: '600' },

  // ── Sidebar ─────────────────────────────────────────────────────────────────
  sidebar: {
    width: 220,
    paddingTop: spacing[6],
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[6],
    justifyContent: 'space-between',
  },
  logoBox: { alignItems: 'center', marginBottom: spacing[8] },
  logoRow: { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
  logoText: { fontSize: fontSize.display, fontWeight: '800' },
  logoSub: {
    fontSize: fontSize.xxs,
    fontWeight: '600',
    letterSpacing: 1.5,
    textTransform: 'uppercase',
    marginTop: spacing[0.5],
  },
  nav:      { flex: 1, gap: spacing[1] },
  navItem:  { paddingVertical: spacing[3], paddingHorizontal: spacing[4], borderRadius: radius.md },
  navLabel: { fontSize: fontSize.lg, fontWeight: '600' },
  bottomBox: { gap: spacing[3] },
  userEmail: { fontSize: fontSize.xs, textAlign: 'center' },
  logoutBtn: { borderWidth: 1, borderRadius: radius.md, paddingVertical: spacing[2], alignItems: 'center' },
  logoutText: { fontSize: fontSize.sm, fontWeight: '600' },

  content: { flex: 1 },

  // ── Support banner (fixed colours: it must read the same on any org theme) ──
  supportBar:      { flexDirection: 'row', alignItems: 'center', gap: spacing[3], paddingVertical: spacing[2], paddingHorizontal: spacing[4], backgroundColor: '#5b2c87' },
  supportText:     { flex: 1, color: '#ffffff', fontSize: fontSize.sm },
  supportOrg:      { fontWeight: '800' },
  supportExit:     { borderWidth: 1, borderColor: '#ffffff', borderRadius: radius.sm, paddingVertical: spacing[2], paddingHorizontal: spacing[4], minHeight: minTouchTarget, justifyContent: 'center' },
  supportExitText: { color: '#ffffff', fontSize: fontSize.sm, fontWeight: '700' },
});
