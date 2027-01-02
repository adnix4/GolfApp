import { useState } from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView } from 'react-native';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { useResponsive } from '@/lib/responsive';
import { useAuth } from '@/lib/auth';
import { fontSize, radius, spacing, status, toneText } from '@gfp/theme';

// ── Content ───────────────────────────────────────────────────────────────────

// Each tone fills a numbered circle with a white digit and colours the
// bullets, so it resolves to the theme's surface-derived text shade
// (toneText, AX8); white reads ≥ 4.5:1 on each, unlike the status fills.
const LIFECYCLE = [
  {
    step: 1, status: 'Draft', tone: 'muted' as const,
    title: 'Draft — Set Up Your Event',
    items: [
      'Create the event from the Events list (name, format, start type, holes). The form starts from GFP\'s defaults for new events; change anything you like.',
      'Short on time? When GFP offers it, the Events page shows "Have GFP set up your event": describe what you need, pay by card (or arrange payment with GFP), and the GFP team builds it in your account and emails you when it is ready. Its progress shows at the top of the Events page.',
      'On the Overview tab, set a Start Date & Time — this is required before golfers can register.',
      'Attach a Course (required before you go Active on event day), and set the entry fee if there is one.',
      'Pre-load teams and players via the Teams tab at any time.',
      'Configure Sponsors, Challenges, and Auction Items while in Draft.',
      'Optionally use Seed Test Data to preview the event. Golfers can join a Draft event only with its event code.',
      'Click "Open Registration" on the Overview tab when ready.',
    ],
  },
  {
    step: 2, status: 'Registration', tone: 'info' as const,
    title: 'Registration — Golfers Join',
    items: [
      'Your tournament appears in the mobile app event picker and on the public event site.',
      'Golfers can register themselves: start a team, join one with a captain\'s invite link, or sign up with no team yet (a free agent).',
      'To join the scoring app, golfers enter their email and then a 6-digit code emailed to them.',
      'Share your event code from the Print Kit so golfers can find the event manually.',
      'Track sign-ups on the Teams tab, and assign free agents on the Free Agents tab.',
      'On event day, attach a Course (if not done), then click "Go Active". Without a course you\'ll get a warning and a shortcut to add one.',
    ],
  },
  {
    step: 3, status: 'Active', tone: 'success' as const,
    title: 'Active — Day of Event',
    items: [
      'Scan golfers\' check-in codes on the Scan tab as they arrive, or check them in by name on the Registration tab, and take entry fees.',
      'For Shotgun Start: open the Shotgun tab to set starting holes. Any team without a hole got one automatically when the event went Active.',
      '"Open Scoring" unlocks once every team is checked in. "Open Scoring anyway →" lets you start without a missing team; they can check in late.',
    ],
  },
  {
    step: 4, status: 'Scoring', tone: 'warning' as const,
    title: 'Scoring — Round in Progress',
    items: [
      'Golfers enter scores hole by hole on their mobile Scorecard tab.',
      'Scores sync automatically when online; they are saved on the phone if offline.',
      'Monitor progress on the admin Scoring and Leaderboard tabs; late arrivals can still check in.',
      'Use the Scan or Scoring tab to enter scores from a golfer\'s phone or a paper card.',
      'Run a Live Auction session from the Live Auction tab at any point.',
      'Click "Mark Complete" once all teams have finished.',
    ],
  },
  {
    step: 5, status: 'Completed', tone: 'success' as const,
    title: 'Completed — Wrap Up',
    items: [
      'Scoring closes and the final leaderboard is published on the public event page.',
      'Print the final leaderboard from the Print Kit for the trophy presentation.',
      'The auction can keep running into the banquet. Settle up with winners on the Checkout tab.',
      'View the Fundraising tab for a full revenue breakdown.',
    ],
  },
];

const TAB_GROUPS = [
  {
    id: 'overview', label: 'Overview', color: status.info,
    desc: 'Event summary, status progression, and core configuration.',
    tabs: [
      {
        name: 'Overview',
        desc: 'Central command for your event. Shows the setup checklist while in Draft, or the current status after. Edit the event name, format (with its options: a max score per hole and, for Best Ball, how many balls count), start date, holes and entry fee here, and advance the event status (Draft → Registration → Active → Scoring → Completed).',
      },
    ],
  },
  {
    id: 'players', label: 'Players', color: '#9b59b6',
    desc: 'Manage every person in the event.',
    tabs: [
      { name: 'Teams',        desc: 'View all registered teams and their players. Add teams with "+ Register Team", edit or remove teams and players, and check in a team or a single golfer. Admins can add teams in any event status.' },
      { name: 'Registration', desc: 'The day-of check-in desk, open while the event is Active or Scoring. Check in golfers, take entry fees, see who has a card on file, register walk-ups, and check in guests. Use the filter to see who is still pending.' },
      { name: 'Free Agents',  desc: 'Golfers who registered without a team, or were added here by hand. Assign each to a team before scoring opens.' },
    ],
  },
  {
    id: 'scan', label: 'Scan', color: status.info,
    desc: 'Scan golfers\' QR codes.',
    tabs: [
      { name: 'Scan', desc: 'Scan a golfer\'s check-in code to check them in, or the scorecard code on their phone to import their whole round. Use this device\'s camera, a USB scanner, or paste the code.' },
    ],
  },
  {
    id: 'scoring', label: 'Scoring', color: status.warning,
    desc: 'Track and review round scores.',
    tabs: [
      { name: 'Scoring',     desc: 'Manual score entry for any team, hole by hole — a backup when a phone is lost or for paper cards. Also where you resolve score conflicts and confirm holes-in-one.' },
      { name: 'Leaderboard', desc: 'Standings by golfer or by team, ranked by score to par (points for Stableford). Click Refresh for the latest scores.' },
      { name: 'Awards',      desc: "Record hole-challenge winners and present player awards for the event's format: MVP, Big Hitter and more for a Scramble; Flat Stick, Par Machine, Hot Streak and more for Stroke, Best Ball and Stableford. Rename awards, turn them on or off, and pick winners for ties." },
      { name: 'Shotgun',     desc: 'For Shotgun Start events only. Give each team a starting hole. Auto-Assign gives every team without a hole a random one and keeps the holes you set. Duplicate holes are flagged.' },
    ],
  },
  {
    id: 'fundraising', label: 'Fundraising', color: status.danger,
    desc: 'Revenue tools, sponsorships, and auctions.',
    tabs: [
      { name: 'Fundraising',   desc: 'Revenue dashboard: total raised, broken down into entry fees, donations, sponsors, hole challenges and auction. Re-charge or waive a failed auction charge, and clear test data.' },
      { name: 'Sponsors',      desc: 'Add sponsors with logos and assign a tier (Title, Gold, Hole, Silver, Bronze). Any sponsor can be placed on holes, where it appears on the mobile scorecard.' },
      { name: 'Challenges',    desc: 'Set up hole contests: Closest to Pin, Longest Drive, Longest Putt, or your own. Optionally attach a prize and a sponsor to each challenge.' },
      { name: 'Auction Items', desc: 'Create silent or live auction lots with photos, description, starting bid, bid increment, buy-now price and closing time. Fund-a-Need donation items are also created here.' },
      { name: 'Live Auction',  desc: 'Auctioneer control panel. Step through items, update the called amount, and award each item to its winner. Golfers see the live item and price on their mobile Auction tab.' },
      { name: 'Checkout',      desc: 'Winners and pledgers settle up here: charge the card on file or record cash or a check, then mark items as handed over. Nothing is charged automatically when lots close.' },
    ],
  },
  {
    id: 'tools', label: 'Tools', color: status.success,
    desc: 'Communication, print materials, and branding.',
    tabs: [
      { name: 'Print Kit',      desc: 'Print team scorecards, the leaderboard, a sponsor sheet, and the tee time schedule.' },
      { name: 'Email Builder',  desc: 'Build an event email from sections — hero banner, where & when, mission statement, pricing & register, registration QR, sponsor showcase, and footer. Send it, print it as a PDF, or export the HTML.' },
      { name: 'Settings',       desc: 'Event branding (logo, mission statement, colors, or brand from your website) and event options: Offline Event Mode, free-agent sign-up and walk-up registration. The theme applies to the mobile app and the public event pages.' },
    ],
  },
];

// What the public and the golfers see (problemList U7(c)): organizers should
// know before an event what each surface shows, sponsors above all — they
// appear in more places than the Sponsors tab suggests.
const PUBLIC_ITEMS = [
  'Public event page (from Registration on; Draft and Cancelled events have no public page): event details, your mission statement, registration and entry-fee payment while sign-up is open, the live leaderboard during play, and winners once Completed.',
  'Its sidebar shows the fundraising thermometer once money is raised, a Donate button, the hole challenges with their prizes and sponsors, and a sponsor banner listing every sponsor with logo and tagline, ordered by tier (turn off "Show on Public Pages" in the sponsor form to leave it out of the banner and the ticker).',
  'Live scores page and TV scoreboard (the scores page with ?tv=1, for a screen at the clubhouse): the leaderboard plus a scrolling ticker of every sponsor and the auction lots still open. After the event the TV board alternates the final standings with the winners.',
  'Scorer app (golfers, by event code and email): Scorecard, Standings, Team, Auction (bid, buy now, or pledge), League and Help. A hole\'s sponsor and its challenge show on the scorecard at that hole.',
  'Emails you send from the Email Builder, and the Print Kit sponsor sheet, also carry your sponsors.',
  'Your branding (logo and colours from Settings or the event\'s Settings tab) is applied across all of these.',
];

const LEAGUE_ITEMS = [
  'Create a League from the Leagues navigation item: name, format, handicap system and cap, how many flights it has, and dues. The form starts from GFP\'s defaults for new leagues.',
  'Short on time? When GFP offers it, the Leagues page shows "Have GFP set up your league": tell us the format, members, flights, season and schedule, and the GFP team sets it up for you.',
  'Add Seasons to the league, then add members with their handicaps.',
  'Add Rounds to a season. For each round: Generate Pairings, Open Scoring, Enter Scores for each member, then Close Round. Set a skins pot when you close, or leave it blank for no skins.',
  'Create flights from the Roster tab with + Flight, then use the Flight button on each member to assign them.',
  'Closing a round recalculates handicaps, updates the standings, and resolves skins.',
  'The Season Dashboard has Overview, Roster, Rounds, Handicaps, Standings, and Skins tabs, with printable pairings and a standings PDF.',
  'League Emails, on the Leagues page, is the wording of the three emails golfers get: pairings when you lock them, round results and handicap changes when you close a round. Each starts with GFP\'s wording. Change it, preview it, send yourself a test, or switch an email off. The same wording is used for all your leagues.',
  'League rounds are separate from fundraising tournaments and are not listed in the mobile event picker.',
];

const SETTINGS_ITEMS = [
  'Update your organization profile — name, logo, and mission statement — and brand colors from the Settings nav item.',
  'The org-level theme is the default for all events; each event\'s Settings tab can override it.',
  'Invite other Organizers or Event Staff from Team Members on the Settings page.',
];

// Shown only to the Super Admin (GFP's own login).
const SUPER_ADMIN_ITEMS = [
  'Organizations lists every organization with at least one login: its logins, events, leagues and join date. Search by name or slug.',
  '"Events & leagues" on a row lists the org\'s events (code, status, date) and leagues (format, current season). Pick one to open it; "Open organization" opens their Events list.',
  'Opening an org starts a support session: you work in their account with the normal organizer screens for up to an hour. Add a reason if you like; it is saved in the log. A purple "Super Admin — helping …" banner stays at the top, every change you make is logged, and Exit takes you back to the console.',
  'Logins (on each org row) shows each organizer and staff member: role, email confirmed, locked out, failed sign-ins and last active, plus pending invites. Unlock clears a lockout; Send reset email sends a password reset; Copy reset link gives you the link to read out when email is not arriving; Sign out everywhere ends all their sessions. Each is logged.',
  'Setup requests is the paid setup queue. Record payment (check, cash or invoice) or Waive fee for an unpaid one. Start opens the org in a support session with Create Event or Create League already filled in from the request; build it, Exit, then Mark complete: pick what you built and the organizer is emailed. Cancel notes when a card payment needs refunding in Stripe. "+ New request" enters one taken by phone.',
  'Settings sets what new events and leagues start with (format, start, holes, entry fee, team limit, minutes between tee times, max score per hole, Best Ball balls counted, walk-ups, free agents, Offline Event Mode; for leagues the format, handicap system and cap, flights and dues). Organizers can change any of it when they create one, and existing events are untouched.',
  'Settings → Paid setup service turns the event and league offers on or off, with a price (at least $1.00) and what is included. A price change applies to new requests only.',
];

const STAFF_ITEMS = [
  'Event Staff accounts run the day: check-in, entry fees, score entry, scanning, and auction checkout.',
  'Staff see the Events list and Help, and every event tab except Settings.',
  'Leagues and organization Settings are for organizers only, so staff menus leave them out.',
  'Organizers invite staff from Settings → Team Members; the invite arrives by email.',
];

// ── Components ────────────────────────────────────────────────────────────────

function Section({ title, subtitle, children, defaultOpen = true }: {
  title: string; subtitle?: string; children: React.ReactNode; defaultOpen?: boolean;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <View style={styles.card}>
      <Pressable accessibilityRole="button" aria-expanded={open} style={styles.cardHeader} onPress={() => setOpen(o => !o)}>
        <View style={{ flex: 1 }}>
          <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>{title}</Heading>
          {subtitle && <Text style={[styles.cardSubtitle, { color: theme.mutedText }]}>{subtitle}</Text>}
        </View>
        <Text style={[styles.chevron, { color: theme.mutedText }]}>{open ? '▲' : '▼'}</Text>
      </Pressable>
      {open && <View style={styles.cardBody}>{children}</View>}
    </View>
  );
}

function LifecycleStep({ step, tone, title, items }: typeof LIFECYCLE[0]) {
  const theme = useTheme();
  const color = toneText(theme, tone);
  return (
    <View style={styles.stepRow}>
      <View style={[styles.stepBadge, { backgroundColor: color }]}>
        <Text style={styles.stepNum}>{step}</Text>
      </View>
      <View style={styles.stepBody}>
        <Heading level={3} style={[styles.stepTitle, { color: theme.colors.primary }]}>{title}</Heading>
        {items.map((item, i) => (
          <View key={i} style={styles.bullet}>
            <Text style={[styles.bulletDot, { color: color }]}>•</Text>
            <Text style={[styles.bulletText, { color: theme.mutedText }]}>{item}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function TabGroupSection({ group }: { group: typeof TAB_GROUPS[0] }) {
  const theme = useTheme();
  return (
    <View style={styles.tabGroup}>
      <View style={styles.tabGroupHeader}>
        <View style={[styles.groupDot, { backgroundColor: group.color }]} />
        <View style={{ flex: 1 }}>
          <Text style={[styles.groupLabel, { color: theme.colors.primary }]}>{group.label}</Text>
          <Text style={[styles.groupDesc, { color: theme.mutedText }]}>{group.desc}</Text>
        </View>
      </View>
      {group.tabs.map(tab => (
        <View key={tab.name} style={styles.tabItem}>
          <Text style={[styles.tabName, { color: theme.colors.primary }]}>{tab.name}</Text>
          <Text style={[styles.tabDesc, { color: theme.mutedText }]}>{tab.desc}</Text>
        </View>
      ))}
    </View>
  );
}

function BulletList({ items, color }: { items: string[]; color: string }) {
  const theme = useTheme();
  return (
    <View style={{ gap: spacing[2] }}>
      {items.map((item, i) => (
        <View key={i} style={styles.bullet}>
          <Text style={[styles.bulletDot, { color }]}>•</Text>
          <Text style={[styles.bulletText, { color: theme.mutedText }]}>{item}</Text>
        </View>
      ))}
    </View>
  );
}

// ── Screen ────────────────────────────────────────────────────────────────────

export default function HelpScreen() {
  const theme = useTheme();
  const c = useClasses();
  const { pagePadding } = useResponsive();
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'SuperAdmin' && !user.support;

  return (
    <ScrollView style={c.page} contentContainerStyle={[styles.content, { padding: pagePadding }]}>
      <View style={styles.pageHeader}>
        <Heading level={1} style={c.title}>Help & Guide</Heading>
        <Text style={[styles.pageSubtitle, { color: theme.mutedText }]}>
          Everything you need to plan, run, and wrap up a fundraising tournament.
        </Text>
      </View>

      <Section title="How to Run an Event" subtitle="Step-by-step from creation to completion">
        <View style={{ gap: spacing[5] }}>
          {LIFECYCLE.map(step => <LifecycleStep key={step.step} {...step} />)}
        </View>
      </Section>

      <Section title="Event Management Tabs" subtitle="What each tab is for and when to use it">
        <View style={{ gap: spacing[5] }}>
          {TAB_GROUPS.map(group => <TabGroupSection key={group.id} group={group} />)}
        </View>
      </Section>

      <Section title="What Golfers and Guests See" subtitle="Every public page and app screen, and where sponsors appear" defaultOpen={false}>
        <BulletList items={PUBLIC_ITEMS} color={theme.colors.primary} />
      </Section>

      <Section title="Leagues" subtitle="Season-long competitive play with handicap tracking" defaultOpen={false}>
        <BulletList items={LEAGUE_ITEMS} color={theme.colors.primary} />
      </Section>

      <Section title="Organization & Settings" subtitle="Branding and account management" defaultOpen={false}>
        <BulletList items={SETTINGS_ITEMS} color={theme.colors.primary} />
      </Section>

      <Section title="Event Staff" subtitle="What staff accounts can do" defaultOpen={false}>
        <BulletList items={STAFF_ITEMS} color={theme.colors.primary} />
      </Section>

      {isSuperAdmin && (
        <Section title="Super Admin Console" subtitle="Organizations, support sessions, setup requests and defaults">
          <BulletList items={SUPER_ADMIN_ITEMS} color={theme.colors.primary} />
        </Section>
      )}
    </ScrollView>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  content: { gap: spacing[4], paddingBottom: spacing[10] },

  pageHeader:   { marginBottom: spacing[1] },
  pageSubtitle: { fontSize: fontSize.md, lineHeight: 20, marginTop: spacing[1] },

  card:       { backgroundColor: '#fff', borderWidth: 1, borderColor: '#e8e8e8', borderRadius: radius.lg, overflow: 'hidden' },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start', padding: spacing[4], gap: spacing[3] },
  cardTitle:  { fontSize: fontSize.xl, fontWeight: '800' },
  cardSubtitle: { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  chevron:    { fontSize: fontSize.xxs, marginTop: spacing[1] },
  cardBody:   { paddingHorizontal: spacing[4], paddingBottom: spacing[5], gap: spacing[3] },

  stepRow:   { flexDirection: 'row', gap: spacing[4], alignItems: 'flex-start' },
  stepBadge: { width: 32, height: 32, borderRadius: radius.xl, alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginTop: 1 },
  stepNum:   { fontSize: fontSize.lg, fontWeight: '900', color: '#fff' },
  stepBody:  { flex: 1, gap: spacing[2] },
  stepTitle: { fontSize: fontSize.md, fontWeight: '800' },

  bullet:     { flexDirection: 'row', gap: spacing[2], alignItems: 'flex-start' },
  bulletDot:  { fontSize: fontSize.md, lineHeight: 20, width: 12 },
  bulletText: { flex: 1, fontSize: fontSize.sm, lineHeight: 19 },

  tabGroup:       { gap: spacing[3] },
  tabGroupHeader: { flexDirection: 'row', gap: spacing[3], alignItems: 'flex-start' },
  groupDot:       { width: 10, height: 10, borderRadius: radius.sm, marginTop: spacing[1], flexShrink: 0 },
  groupLabel:     { fontSize: fontSize.md, fontWeight: '700' },
  groupDesc:      { fontSize: fontSize.xs, marginTop: 1 },
  tabItem:        { marginLeft: spacing[5], paddingLeft: spacing[3], borderLeftWidth: 2, borderLeftColor: '#e8e8e8', gap: spacing[0.5] },
  tabName:        { fontSize: fontSize.sm, fontWeight: '700' },
  tabDesc:        { fontSize: fontSize.sm, lineHeight: 18 },
});
