import { useMemo, useState } from 'react';
import {
  View, Text, TextInput, ScrollView, Pressable, RefreshControl,
  ActivityIndicator, StyleSheet,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, StatusPill, useClasses, Heading, Button, AsyncSection } from '@gfp/ui';
import { formatDate } from '@gfp/shared-types';
import { fontSize, neutral, radius, spacing, status } from '@gfp/theme';
import { useAuth } from '@/lib/auth';
import { useResponsive } from '@/lib/responsive';
import { useAllOrganizations, useAllEvents, useOrgDetail, superAdminKeys } from '@/lib/queries';
import { superAdminApi, type OrgSummary, type OrgDetail, type OrgLogin } from '@/lib/api';
import { confirmAction, alertAction } from '@/lib/confirmAction';
import { alertFailure } from '@/lib/dialog';

// Super-admin uses a different palette than the organizer event view —
// here Completed is blue (legacy) and Archived is a real status.
const STATUS_COLOR: Record<string, string> = {
  Draft:     '#95a5a6',
  Active:    status.success,
  Completed: '#2980b9',
  Archived:  '#7f8c8d',
};

function Badge({ status: s }: { status: string }) {
  return <StatusPill color={STATUS_COLOR[s] ?? '#95a5a6'} label={s} size="sm" />;
}

const ACTION_LABEL: Record<string, string> = {
  request:       'Change',
  unlock:        'Unlocked',
  'reset-email': 'Reset email sent',
  'reset-link':  'Reset link made',
  'sign-out':    'Signed out everywhere',
};

/** Where a pick in an org's dropdown goes once the org is open. */
type Target = { href: string; label: string };

export default function SuperAdminDashboard() {
  const theme = useTheme();
  const c = useClasses();
  const { isMobile, pagePadding } = useResponsive();
  const { supportNotice, clearSupportNotice } = useAuth();

  const orgList   = useAllOrganizations();
  const eventList = useAllEvents();
  const orgs      = useMemo(() => orgList.data ?? [], [orgList.data]);
  const events    = eventList.data ?? [];
  const loading   = orgList.isPending || eventList.isPending;
  const error     = orgList.error || eventList.error
    ? 'Failed to load data. Please try again.' : null;
  const [refreshing, setRefreshing] = useState(false);
  const [search,     setSearch]     = useState('');
  const [openOrgId,  setOpenOrgId]  = useState<string | null>(null);

  async function refresh() {
    setRefreshing(true);
    await Promise.all([orgList.refetch(), eventList.refetch()]);
    setRefreshing(false);
  }

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? orgs.filter(o => o.name.toLowerCase().includes(q) || o.slug.toLowerCase().includes(q)) : orgs;
  }, [orgs, search]);

  // Only orgs with logins are listed, so count their events, not the stray ones.
  const listedIds    = new Set(orgs.map(o => o.id));
  const listedEvents = events.filter(e => listedIds.has(e.orgId));
  const stats = [
    { label: 'Organizations', value: orgs.length },
    { label: 'Events',        value: listedEvents.length },
    { label: 'Active Now',    value: listedEvents.filter(e => e.status === 'Active').length },
    { label: 'Leagues',       value: orgs.reduce((s, o) => s + o.leagueCount, 0) },
  ];

  if (loading) {
    return (
      <View style={c.center}>
        <ActivityIndicator size="large" color={theme.colors.primary} />
      </View>
    );
  }

  return (
    <ScrollView
      style={c.screen}
      contentContainerStyle={{ padding: pagePadding, paddingBottom: 60 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      <Heading level={1} style={[styles.pageTitle, { color: theme.colors.primary }]}>Organizations</Heading>
      <Text style={[styles.pageSub, { color: theme.mutedText }]}>
        Every organization with an organizer login. Open one to work in its events and leagues, or help with its logins.
      </Text>

      {supportNotice && (
        <View style={styles.notice} accessibilityRole="alert">
          <Text style={styles.noticeText}>{supportNotice}</Text>
          <Pressable onPress={clearSupportNotice} accessibilityRole="button" accessibilityLabel="Dismiss">
            <Text style={styles.noticeDismiss}>Dismiss</Text>
          </Pressable>
        </View>
      )}

      {error && (
        <View style={c.errorBox}>
          <Text style={c.errorText}>{error}</Text>
        </View>
      )}

      <View style={[styles.statsRow, isMobile && styles.statsRowWrap]}>
        {stats.map(s => (
          <View key={s.label} style={[styles.statCard, isMobile && styles.statCardMobile, { borderColor: theme.colors.accent + '44' }]}>
            <Text style={[styles.statValue, { color: theme.colors.primary }]}>{s.value}</Text>
            <Text style={[styles.statLabel, { color: theme.mutedText }]}>{s.label}</Text>
          </View>
        ))}
      </View>

      <TextInput
        style={[c.input, styles.search]}
        value={search}
        onChangeText={setSearch}
        placeholder="Search by name or slug"
        placeholderTextColor={neutral.placeholder}
        accessibilityLabel="Search organizations"
        maxLength={100}
      />

      {shown.length === 0 && (
        <Text style={[styles.emptyMsg, { color: theme.mutedText }]}>
          {orgs.length === 0 ? 'No organizations with logins yet.' : 'No organization matches that search.'}
        </Text>
      )}

      {shown.map(org => (
        <OrgCard
          key={org.id}
          org={org}
          open={openOrgId === org.id}
          onToggle={() => setOpenOrgId(id => (id === org.id ? null : org.id))}
        />
      ))}
    </ScrollView>
  );
}

// ── One organization ────────────────────────────────────────────────────────

function OrgCard({ org, open, onToggle }: { org: OrgSummary; open: boolean; onToggle: () => void }) {
  const theme = useTheme();
  const { isMobile } = useResponsive();
  const counts = [
    `${org.userCount} login${org.userCount === 1 ? '' : 's'}`,
    `${org.eventCount} event${org.eventCount === 1 ? '' : 's'}`,
    `${org.leagueCount} league${org.leagueCount === 1 ? '' : 's'}`,
  ].join(' · ');

  return (
    <View style={[styles.card, { borderColor: open ? theme.colors.primary : '#e8e8e8' }]}>
      <Pressable
        onPress={onToggle}
        style={styles.cardHead}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityLabel={`${org.name}, ${counts}`}
      >
        <View style={{ flex: 1 }}>
          <Text style={[styles.orgName, { color: theme.colors.primary }]} numberOfLines={1}>{org.name}</Text>
          <Text style={[styles.orgMeta, { color: theme.mutedText }]} numberOfLines={isMobile ? 2 : 1}>
            {org.slug} · {counts} · joined {formatDate(org.createdAt)}{org.is501c3 ? ' · 501(c)3' : ''}
          </Text>
        </View>
        <Text style={[styles.chevron, { color: theme.colors.primary }]} aria-hidden>{open ? '▴' : '▾'}</Text>
      </Pressable>
      {open && <OrgPanel org={org} />}
    </View>
  );
}

function OrgPanel({ org }: { org: OrgSummary }) {
  const theme  = useTheme();
  const router = useRouter();
  const { startSupport } = useAuth();
  const detail = useOrgDetail(org.id, true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [opening,  setOpening]  = useState(false);

  /** Confirms, starts a support session for the org and goes to the target. */
  function openIn(target: Target) {
    confirmAction(
      `Open ${org.name}?`,
      `You'll work in ${org.name}'s account with their organizer screens for up to an hour. ` +
        'Every change you make is saved to their account and logged.',
      async reason => {
        setOpening(true);
        try {
          await startSupport(org.id, reason.trim() || undefined);
          router.push(target.href as any);
        } catch (e) {
          alertFailure(`Couldn't open ${org.name}`, e);
        } finally {
          setOpening(false);
        }
      },
      `Open ${target.label}`,
      { input: { label: 'Reason (optional, saved in the log)', placeholder: 'e.g. login trouble, event setup', maxLength: 500 } },
    );
  }

  const d = detail.data;
  return (
    <View style={styles.panel}>
      <AsyncSection
        loading={detail.isPending}
        error={detail.error ? `Couldn't load ${org.name}. Try again.` : null}
        onRetry={() => void detail.refetch()}
        size="small"
      >
        {d && (
          <>
            <View style={styles.actionsRow}>
              <Button
                label={menuOpen ? 'Events & leagues ▴' : `Events & leagues (${d.events.length + d.leagues.length}) ▾`}
                variant="secondary"
                size="sm"
                onPress={() => setMenuOpen(o => !o)}
                accessibilityLabel={`Events and leagues of ${org.name}`}
              />
              <Button
                label="Open organization"
                size="sm"
                loading={opening}
                onPress={() => openIn({ href: '/(app)/events', label: 'organization' })}
              />
            </View>

            {menuOpen && <EventLeagueMenu detail={d} onPick={t => { setMenuOpen(false); openIn(t); }} />}

            <Text style={[styles.sectionLabel, { color: theme.colors.primary }]}>Logins</Text>
            {d.users.map(u => <LoginRow key={u.id} orgId={org.id} login={u} />)}
            {d.invites.length > 0 && (
              <Text style={[styles.smallNote, { color: theme.mutedText }]}>
                Pending invites: {d.invites.map(i => `${i.email} (${i.role === 'OrgAdmin' ? 'organizer' : 'staff'})`).join(', ')}.
                Resend or revoke them under Settings → Team members after opening the organization.
              </Text>
            )}

            {d.recentActions.length > 0 && (
              <>
                <Text style={[styles.sectionLabel, { color: theme.colors.primary }]}>Recent Super Admin activity</Text>
                {d.recentActions.slice(0, 8).map((a, i) => (
                  <Text key={i} style={[styles.logLine, { color: theme.mutedText }]} numberOfLines={1}>
                    {formatDate(a.at)} · {ACTION_LABEL[a.action] ?? a.action}
                    {a.method ? ` · ${a.method} ${a.path}` : ''}
                    {a.statusCode ? ` (${a.statusCode})` : ''}
                    {a.targetEmail ? ` · ${a.targetEmail}` : ''}
                  </Text>
                ))}
              </>
            )}
          </>
        )}
      </AsyncSection>
    </View>
  );
}

/** The dropdown: the org's events, then its leagues; picking one opens it. */
function EventLeagueMenu({ detail, onPick }: { detail: OrgDetail; onPick: (t: Target) => void }) {
  const theme = useTheme();
  if (detail.events.length === 0 && detail.leagues.length === 0) {
    return <Text style={[styles.smallNote, { color: theme.mutedText }]}>No events or leagues yet.</Text>;
  }
  return (
    <View style={styles.menu} accessibilityRole="menu">
      {detail.events.length > 0 && <Text style={[styles.menuGroup, { color: theme.mutedText }]}>Events</Text>}
      {detail.events.map(ev => (
        <Pressable
          key={ev.id}
          style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
          onPress={() => onPick({ href: `/(app)/events/${ev.id}`, label: 'event' })}
          accessibilityRole="menuitem"
          accessibilityLabel={`Open event ${ev.name}`}
        >
          <View style={{ flex: 1 }}>
            <Text style={[styles.itemName, { color: theme.colors.primary }]} numberOfLines={1}>{ev.name}</Text>
            <Text style={[styles.menuMeta, { color: theme.mutedText }]}>
              {ev.eventCode} · {formatDate(ev.startAt) || 'no date'} · {ev.teamCount} team{ev.teamCount === 1 ? '' : 's'}
            </Text>
          </View>
          <Badge status={ev.status} />
        </Pressable>
      ))}
      {detail.leagues.length > 0 && <Text style={[styles.menuGroup, { color: theme.mutedText }]}>Leagues</Text>}
      {detail.leagues.map(lg => (
        <Pressable
          key={lg.id}
          style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}
          onPress={() => onPick({ href: `/(app)/leagues/${lg.id}`, label: 'league' })}
          accessibilityRole="menuitem"
          accessibilityLabel={`Open league ${lg.name}`}
        >
          <View style={{ flex: 1 }}>
            <Text style={[styles.itemName, { color: theme.colors.primary }]} numberOfLines={1}>{lg.name}</Text>
            <Text style={[styles.menuMeta, { color: theme.mutedText }]} numberOfLines={1}>
              {lg.format} · {lg.seasons.length === 0 ? 'no seasons'
                : `${lg.seasons[0].name} (${lg.seasons[0].status})${lg.seasons.length > 1 ? ` + ${lg.seasons.length - 1} more` : ''}`}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

// ── One organizer login, with the login-help actions ───────────────────────

function LoginRow({ orgId, login }: { orgId: string; login: OrgLogin }) {
  const theme  = useTheme();
  const client = useQueryClient();
  const [busy, setBusy]       = useState<string | null>(null);
  const [link, setLink]       = useState<string | null>(null);
  const locked = !!login.lockedOutUntil;

  async function run(key: string, fn: () => Promise<void>, failTitle: string) {
    setBusy(key);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: superAdminKeys.org(orgId) });
    } catch (e) {
      alertFailure(failTitle, e);
    } finally {
      setBusy(null);
    }
  }

  const unlock = () => run('unlock', () => superAdminApi.unlockUser(orgId, login.id), `Couldn't unlock ${login.email}`);

  const sendReset = () => run('email', async () => {
    const r = await superAdminApi.passwordReset(orgId, login.id, true);
    setLink(r.url);
    alertAction(
      r.emailSent ? 'Reset email sent' : 'The email didn’t go out',
      r.emailSent
        ? `${login.email} has a link to choose a new password. It works once, for 1 hour. The link is also shown below if they can't find the email.`
        : `The reset email to ${login.email} couldn't be sent. The link is shown below: read or send it to them yourself. It works once, for 1 hour.`,
      r.emailSent ? undefined : { kind: 'warning' },
    );
  }, `Couldn't make a reset link for ${login.email}`);

  const copyLink = () => run('link', async () => {
    const r = await superAdminApi.passwordReset(orgId, login.id, false);
    setLink(r.url);
    try { await navigator.clipboard?.writeText(r.url); } catch { /* the link is on screen to copy by hand */ }
  }, `Couldn't make a reset link for ${login.email}`);

  const signOut = () => confirmAction(
    `Sign ${login.email} out everywhere?`,
    'Every device signed in to this login is signed out. Use it when a password may be known to someone else. ' +
      'They can sign straight back in with their password.',
    () => void run('signout', () => superAdminApi.signOutEverywhere(orgId, login.id), `Couldn't sign ${login.email} out`),
    'Sign out everywhere',
    { kind: 'warning', destructive: true },
  );

  const facts = [
    login.role === 'OrgAdmin' ? 'Organizer' : login.role === 'EventStaff' ? 'Event staff' : login.role,
    login.lastActiveAt ? `last active ${formatDate(login.lastActiveAt)}` : 'never signed in',
    login.emailConfirmed ? null : 'email not confirmed',
    login.failedAttempts > 0 && !locked ? `${login.failedAttempts} failed sign-in${login.failedAttempts === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <View style={styles.loginRow}>
      <View style={styles.loginHead}>
        <View style={{ flex: 1, minWidth: 200 }}>
          <Text style={[styles.loginEmail, { color: theme.colors.primary }]} numberOfLines={1}>
            {login.displayName ? `${login.displayName} · ` : ''}{login.email}
          </Text>
          <Text style={[styles.menuMeta, { color: theme.mutedText }]}>{facts}</Text>
          {locked && (
            <Text style={[styles.lockedText, { color: theme.statusText.danger }]}>
              Locked out after failed sign-ins until {new Date(login.lockedOutUntil!).toLocaleTimeString()}
            </Text>
          )}
        </View>
        <View style={styles.loginActions}>
          {locked && <Button label="Unlock" size="sm" loading={busy === 'unlock'} onPress={unlock} />}
          <Button label="Send reset email" size="sm" variant="secondary" loading={busy === 'email'} onPress={sendReset} />
          <Button label="Copy reset link" size="sm" variant="secondary" loading={busy === 'link'} onPress={copyLink} />
          <Button label="Sign out everywhere" size="sm" variant="danger" loading={busy === 'signout'} onPress={signOut} />
        </View>
      </View>
      {link && (
        <View style={styles.linkBox}>
          <Text style={[styles.menuMeta, { color: theme.mutedText }]}>
            Reset link for {login.email} (works once, for 1 hour; copied if your browser allowed it):
          </Text>
          <Text selectable style={[styles.linkText, { color: theme.colors.primary }]}>{link}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  pageTitle: { fontSize: fontSize.display, fontWeight: '900', marginBottom: spacing[1] },
  pageSub:   { fontSize: fontSize.md, marginBottom: spacing[5] },

  notice:        { flexDirection: 'row', alignItems: 'center', gap: spacing[3], backgroundColor: status.warningBg, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[4], borderLeftWidth: 3, borderLeftColor: status.warning },
  noticeText:    { flex: 1, color: status.warningText, fontSize: fontSize.md },
  noticeDismiss: { color: status.warningText, fontWeight: '700', fontSize: fontSize.sm, padding: spacing[2] },

  statsRow:       { flexDirection: 'row', gap: spacing[3], marginBottom: spacing[5] },
  statsRowWrap:   { flexWrap: 'wrap' },
  statCard:       { flex: 1, backgroundColor: '#fff', borderRadius: radius.lg, padding: spacing[4], alignItems: 'center', borderWidth: 1 },
  // Two per row. Not flex: 0 + width: react-native-web turns flex: 0 into a 0% basis that beats the width.
  statCardMobile: { flexGrow: 1, flexShrink: 0, flexBasis: '45%' },
  statValue:      { fontSize: fontSize.display, fontWeight: '900' },
  statLabel:      { fontSize: fontSize.xs, fontWeight: '600', marginTop: spacing[0.5], textTransform: 'uppercase', letterSpacing: 0.5 },

  search:   { marginBottom: spacing[4] },
  emptyMsg: { padding: spacing[6], textAlign: 'center', fontSize: fontSize.md },

  card:     { backgroundColor: '#fff', borderRadius: radius.lg, borderWidth: 1, marginBottom: spacing[3], overflow: 'hidden' },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing[3], padding: spacing[4] },
  orgName:  { fontSize: fontSize.lg, fontWeight: '800' },
  orgMeta:  { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  chevron:  { fontSize: fontSize.xl, fontWeight: '800' },

  panel:        { paddingHorizontal: spacing[4], paddingBottom: spacing[4], borderTopWidth: 1, borderTopColor: '#f0f0f0', paddingTop: spacing[3] },
  actionsRow:   { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[2] },
  sectionLabel: { fontSize: fontSize.xs, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5, marginTop: spacing[4], marginBottom: spacing[2] },
  smallNote:    { fontSize: fontSize.sm, marginTop: spacing[2] },
  logLine:      { fontSize: fontSize.xs, marginBottom: 2 },

  menu:            { borderWidth: 1, borderColor: '#e8e8e8', borderRadius: radius.md, marginTop: spacing[1], marginBottom: spacing[2], overflow: 'hidden' },
  menuGroup:       { fontSize: fontSize.xxs, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5, paddingHorizontal: spacing[3], paddingTop: spacing[2], paddingBottom: spacing[1], backgroundColor: '#fafafa' },
  menuItem:        { flexDirection: 'row', alignItems: 'center', gap: spacing[2], paddingVertical: spacing[2], paddingHorizontal: spacing[3], borderTopWidth: 1, borderTopColor: '#f0f0f0' },
  menuItemPressed: { backgroundColor: '#f4f4f4' },
  itemName:        { fontSize: fontSize.md, fontWeight: '700' },
  menuMeta:        { fontSize: fontSize.xs, marginTop: 1 },

  loginRow:     { borderTopWidth: 1, borderTopColor: '#f0f0f0', paddingVertical: spacing[3] },
  loginHead:    { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing[3] },
  loginEmail:   { fontSize: fontSize.md, fontWeight: '700' },
  lockedText:   { fontSize: fontSize.xs, fontWeight: '700', marginTop: 2 },
  loginActions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  linkBox:      { marginTop: spacing[2], padding: spacing[3], borderRadius: radius.md, backgroundColor: '#fafafa' },
  linkText:     { fontSize: fontSize.xs, fontFamily: 'monospace', marginTop: spacing[1] },
});
