import { useState, useEffect, useMemo } from 'react';
import {
  View, Text, Pressable, StyleSheet, ActivityIndicator,
  ScrollView, Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useTheme, useClasses, Heading, GlyphText } from '@gfp/ui';
import { useSession, getHoleOrder } from '@/lib/session';
import { confirmLeaveEvent, unsyncedHoleCount } from '@/lib/confirmLeave';
// Same challenge popup as the scorecard (the shared DialogFrame, sponsor highlighted).
import { ChallengeDetailModal } from '@/components/scorecardComponents';
import { ColumnHeader, ColumnTip, useColumnTip } from '@/components/scorecard/ColumnTip';
import { RoundWinners } from '@/components/RoundWinners';
import {
  fetchPublicAwards,
  fetchPublicChallenges,
  type SyncConflictDto,
  type ChallengeCacheDto,
} from '@/lib/api';
import { possessive, type PublicAwards } from '@gfp/shared-types';
import { eventRules, holeRowPar } from '@/lib/holeUtils';
import { fontSize, radius, spacing, status, neutral } from '@gfp/theme';

// ── CONFLICT CARD ─────────────────────────────────────────────────────────────

function ConflictCard({ conflict }: { conflict: SyncConflictDto }) {
  const theme = useTheme();
  return (
    <View style={[conflictStyles.card, { backgroundColor: '#fff8f0', borderColor: '#e67e22' }]}>
      <Heading level={3} style={[conflictStyles.title, { color: theme.statusText.warning }]} accessibilityLabel={`Score conflict — Hole ${conflict.holeNumber}`}>⚠ Score conflict — Hole {conflict.holeNumber}</Heading>
      <Text style={[conflictStyles.detail, { color: theme.colors.primary }]}>
        Your score: {conflict.submittedScore}{'  '}|{'  '}Other device: {conflict.existingScore}
      </Text>
      <Text style={[conflictStyles.hint, { color: theme.mutedText }]}>Contact the event organizer to resolve.</Text>
    </View>
  );
}

const conflictStyles = StyleSheet.create({
  card:   { borderWidth: 1, borderRadius: radius.lg, padding: spacing[4], marginBottom: spacing[2] },
  title:  { fontSize: fontSize.md, fontWeight: '700', marginBottom: spacing[1] },
  detail: { fontSize: fontSize.sm, marginBottom: spacing[1] },
  hint:   { fontSize: fontSize.xs, },
});

// ── MAIN SCREEN ───────────────────────────────────────────────────────────────

export default function SyncScreen() {
  const theme  = useTheme();
  const c = useClasses();
  const router = useRouter();
  const { session, loading, pendingScores, syncStatus, syncScores, clearSession, completedHoles, syncedHoles, sponsorsRevision } = useSession();

  const [syncing,           setSyncing]           = useState(false);
  const [conflicts,         setConflicts]         = useState<SyncConflictDto[]>([]);
  const [challenges,        setChallenges]        = useState<ChallengeCacheDto[]>([]);
  const [selectedChallenge, setSelectedChallenge] = useState<ChallengeCacheDto | null>(null);
  const [winners,           setWinners]           = useState<PublicAwards | null>(null);
  const columnTip = useColumnTip();

  useEffect(() => {
    if (!loading && !session) router.replace('/join');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- expo-router's router is a module singleton, so its identity never changes
  }, [loading, session]);


  // Refetched on sponsorsRevision, like the scorecard; a failed read keeps the list.
  useEffect(() => {
    if (!session) return;
    let stale = false;
    fetchPublicChallenges(session.event.eventCode, {
      playerId: session.player.id, sessionToken: session.sessionToken,
    }).then(list => {
      if (list && !stale) setChallenges(list);
    }).catch(() => {});
    return () => { stale = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reads eventCode, player.id and sessionToken, all fixed for one joined event (the token is minted once per player)
  }, [session?.event.eventCode, sponsorsRevision]);

  // Winners are announced once the event is Completed (AW1). The session
  // follows status pushes, so this runs again when the round closes.
  const eventCompleted = session?.event.status === 'Completed';
  useEffect(() => {
    if (!session || !eventCompleted) return;
    let live = true;
    void fetchPublicAwards(session.event.eventCode).then(w => { if (live) setWinners(w); });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the closure reads only session.event.eventCode, which is a dep
  }, [session?.event.eventCode, eventCompleted]);

  const holeOrder = useMemo(
    () => session?.team
      ? getHoleOrder(session.team.startingHole, session.event.holes)
      : [],
    [session],
  );

  // hole number → first associated sponsor name
  const holeSponsorMap = useMemo(() => {
    const map = new Map<number, string>();
    session?.sponsors.forEach(s => {
      s.holeNumbers.forEach(h => { if (!map.has(h)) map.set(h, s.name); });
    });
    return map;
  }, [session?.sponsors]);

  // hole number → challenge (only hole-specific challenges)
  const challengeMap = useMemo(() => {
    const map = new Map<number, ChallengeCacheDto>();
    challenges.forEach(c => {
      if (c.holeNumber != null) map.set(c.holeNumber, c);
    });
    return map;
  }, [challenges]);

  if (loading || !session?.team) {
    return (
      <View style={[c.center, { backgroundColor: theme.pageBackground }]}>
        <ActivityIndicator size="large" color={theme.colors.primary} />
      </View>
    );
  }

  // Scoring is only live in Scoring or Draft (test) status
  const scoringLive = session.event.status === 'Scoring' || session.event.status === 'Draft';
  const openHole = (hole: number) => router.navigate(`/scorecard?hole=${hole}`);

  const grossTotal = pendingScores.reduce((sum, s) => sum + s.grossScore, 0);
  const rules      = eventRules(session.event);
  const toPar      = pendingScores.reduce((sum, s) => {
    const hole = session.course?.holes.find(h => h.holeNumber === s.holeNumber);
    return sum + s.grossScore - holeRowPar(rules, s.playerShots, hole?.par ?? 4, s.holeNumber);
  }, 0);
  const toParLabel =
    toPar === 0 ? 'Even' : toPar > 0 ? `+${toPar}` : `${toPar}`;
  const toParColor = toPar < 0 ? theme.statusText.success : toPar > 0 ? theme.statusText.danger : theme.mutedText;

  const holesComplete = pendingScores.length;
  const totalHoles    = session.event.holes;

  async function handleSync() {
    setSyncing(true);
    try {
      const result = await syncScores();
      setConflicts(result?.conflictDetails.length ? result.conflictDetails : []);
    } finally {
      setSyncing(false);
    }
  }

  function handleLeave() {
    confirmLeaveEvent(async () => {
      await clearSession();
      router.replace('/join');
    }, unsyncedHoleCount(completedHoles, syncedHoles));
  }

  return (
    <SafeAreaView edges={['left', 'right']} style={c.screen}>

      {/* ── HEADER ── */}
      <View style={[styles.header, { backgroundColor: theme.colors.primary }]}>
        <Heading level={1} style={[styles.headerEventName, { color: theme.highlightText }]} numberOfLines={2}>
          {session.event.name}
        </Heading>
        {/* The organizer hosts; the course is where. It used to name the course as host. */}
        {session.org?.name ? (
          <Text style={[styles.headerHostedBy, { color: theme.highlightText }]} numberOfLines={2}>
            Hosted by {session.org.name}{session.course ? ` at ${session.course.name}` : ''}
          </Text>
        ) : null}
      </View>

      <ScrollView contentContainerStyle={styles.scroll}>

        {/* ── TOTALS ── */}
        <View style={[styles.totalsCard, { backgroundColor: theme.colors.surface }]}>
          <View style={styles.totalsRow}>
            <View style={styles.totalItem}>
              <Text style={[styles.totalValue, { color: theme.colors.primary }]}>{grossTotal || '—'}</Text>
              <Text style={[styles.totalLabel, { color: theme.mutedText }]}>Strokes</Text>
            </View>
            <View style={[styles.totalDivider, { backgroundColor: '#e0e0e0' }]} />
            <View style={styles.totalItem}>
              <Text style={[styles.totalValue, { color: toParColor }]}>
                {holesComplete > 0 ? toParLabel : '—'}
              </Text>
              <Text style={[styles.totalLabel, { color: theme.mutedText }]}>To Par</Text>
            </View>
            <View style={[styles.totalDivider, { backgroundColor: '#e0e0e0' }]} />
            <View style={styles.totalItem}>
              <Text style={[styles.totalValue, { color: theme.colors.primary }]}>
                {holesComplete}/{totalHoles}
              </Text>
              <Text style={[styles.totalLabel, { color: theme.mutedText }]}>Holes</Text>
            </View>
          </View>
        </View>

        {/* ── CONFLICTS ── */}
        {conflicts.length > 0 && (
          <View style={styles.section}>
            <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>Score Conflicts</Heading>
            {conflicts.map(c => <ConflictCard key={c.holeNumber} conflict={c} />)}
          </View>
        )}

        {/* ── SYNC BUTTON ── */}
        <Pressable
          onPress={handleSync}
          disabled={syncing || syncStatus === 'synced' || !scoringLive}
          style={({ pressed }) => [
            styles.syncBtn,
            {
              backgroundColor:
                !scoringLive            ? neutral.greyFill :
                syncStatus === 'synced' ? status.successText :
                pressed                 ? theme.buttonPressed :
                                          theme.colors.primary,
              opacity: syncing ? 0.7 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={
            scoringLive
              ? 'Sync scores to server'
              : 'Sync unavailable until scoring begins'
          }
        >
          {syncing ? (
            <ActivityIndicator color={theme.buttonLabel} />
          ) : (
            <GlyphText style={[styles.syncBtnText, {
              // White on the grey and green fills; the brand label on Primary.
              color: !scoringLive || syncStatus === 'synced' ? '#fff' : theme.buttonLabel,
            }]}>
              {!scoringLive
                ? '⏸  Sync Scores  (Scoring Not Live)'
                : syncStatus === 'synced' ? '✓  Scores Synced'
                : syncStatus === 'error'  ? 'Retry Sync'
                :                          'Sync Scores'}
            </GlyphText>
          )}
        </Pressable>

        {syncStatus === 'error' && (
          <Text style={[styles.syncError, { color: theme.statusText.danger }]}>
            Sync failed — check your connection and try again.
          </Text>
        )}

        {/* ── WINNERS (once the event is Completed) ── */}
        {eventCompleted && <RoundWinners awards={winners} />}

        {/* ── SCORECARD TABLE ── */}
        <View style={styles.section}>
          <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>
            {possessive(session.team.name)} Scorecard
          </Heading>

          {/* Table header — tap any abbreviation for the full label */}
          <View style={[styles.tableHeader, { backgroundColor: theme.colors.primary }]}>
            <ColumnHeader abbr="#" name="Hole Number" style={[col.hole, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="Yds" name="Yardage" style={[col.yds, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="Par" name="Par" style={[col.par, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="Scr" name="Strokes" style={[col.score, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="+/−" name="Score vs. Par" style={[col.rel, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="Spon" name="Hole Sponsor" style={[col.spon, styles.thText]} onTip={columnTip.show} />
            <ColumnHeader abbr="Chal" name="Hole Challenge" style={[col.chal, styles.thText]} onTip={columnTip.show} />
          </View>
          <ColumnTip tip={columnTip.message} />

          {holeOrder.map((holeNum, idx) => {
            const scoreEntry = pendingScores.find(s => s.holeNumber === holeNum);
            const holeData   = session.course?.holes.find(h => h.holeNumber === holeNum);
            const par        = holeData?.par ?? 4;
            const isConflict = conflicts.some(c => c.holeNumber === holeNum);
            const challenge  = challengeMap.get(holeNum);
            const sponsor    = holeSponsorMap.get(holeNum);

            // Prefer White → Blue → Red yardage
            const yardage =
              holeData?.yardageWhite ?? holeData?.yardageBlue ?? holeData?.yardageRed;

            const hasScore = !!scoreEntry;
            const gross    = scoreEntry?.grossScore ?? 0;
            const relative = hasScore ? gross - holeRowPar(rules, scoreEntry.playerShots, par, holeNum) : null;
            const relLabel =
              relative === null ? '—' :
              relative === 0    ? 'E' :
              relative > 0      ? `+${relative}` : `${relative}`;
            const relColor =
              relative === null ? theme.mutedText :
              relative < 0      ? theme.statusText.success :
              relative > 0      ? theme.statusText.danger : theme.mutedText;

            const rowBg = isConflict
              ? '#fff8f0'
              : idx % 2 === 0
                ? theme.colors.surface
                : theme.colors.highlight + 'cc';

            return (
              <View key={holeNum} style={styles.holeBlock}>
                <View style={[col.row, { backgroundColor: rowBg }]}>
                  {/* Hole number and score open the hole on the scorecard, where a
                      submitted score can be edited while scoring is open. */}
                  <Text
                    style={[col.hole, styles.cellHole, { color: theme.colors.primary }, scoringLive && styles.cellLink]}
                    onPress={scoringLive ? () => openHole(holeNum) : undefined}
                    accessibilityRole={scoringLive ? 'link' : undefined}
                    accessibilityLabel={scoringLive ? `Open hole ${holeNum} on the scorecard` : undefined}
                  >
                    {holeNum}
                  </Text>
                  <Text style={[col.yds, styles.cellYds, { color: theme.mutedText }]}>
                    {yardage != null ? `${yardage}` : '—'}
                  </Text>
                  <Text style={[col.par, styles.cellPar, { color: theme.mutedText }]}>
                    {par}
                  </Text>
                  <Text
                    style={[
                      col.score, styles.cellScore,
                      { color: theme.colors.primary, opacity: hasScore ? 1 : 0.35 },
                    ]}
                    onPress={scoringLive ? () => openHole(holeNum) : undefined}
                  >
                    {hasScore ? gross : '—'}
                  </Text>
                  <Text style={[col.rel, styles.cellRel, { color: relColor }]}
                    accessibilityLabel={isConflict ? `${relLabel}, score conflict` : undefined}>
                    {relLabel}{isConflict ? ' ⚠' : ''}
                  </Text>
                  {sponsor ? (
                    <Text style={[col.spon, styles.cellSpon, { color: theme.mutedText }]} numberOfLines={1}>
                      {sponsor}
                    </Text>
                  ) : (
                    <Text style={[col.spon, styles.cellDash, { color: theme.mutedText }]}>—</Text>
                  )}
                  {challenge ? (
                    <Pressable
                      style={col.chal}
                      onPress={() => setSelectedChallenge(challenge)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="button"
                      accessibilityLabel={`View challenge for hole ${holeNum}`}
                    >
                      <Text style={styles.challengeIcon} aria-hidden>🏆</Text>
                    </Pressable>
                  ) : (
                    <Text style={[col.chal, styles.cellDash, { color: theme.mutedText }]}>—</Text>
                  )}
                </View>
              </View>
            );
          })}
        </View>

        {/* ── QR TRANSFER (only when scoring live) ── */}
        {scoringLive && (
          <Pressable
            onPress={() => router.push('/qr-transfer')}
            style={({ pressed }) => [
              styles.qrBtn,
              { borderColor: theme.colors.primary, opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Generate scorecard QR for admin scan"
          >
            <Text style={[styles.qrBtnText, { color: theme.colors.primary }]}>
              Generate Scorecard QR
            </Text>
          </Pressable>
        )}

        {/* ── LEAVE ── */}
        <Pressable
          onPress={handleLeave}
          style={({ pressed }) => [
            styles.leaveBtn,
            { borderColor: theme.colors.primary, opacity: pressed ? 0.6 : 1 },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Leave this event"
        >
          <Text style={[styles.leaveBtnText, { color: theme.colors.primary }]}>Leave Event</Text>
        </Pressable>

        <Text style={[styles.hint, { color: theme.mutedText }]}>
          {scoringLive
            ? 'Your scores are saved locally. Sync ensures the organizer has your latest results. '
              + 'Tap a hole number to open it on the scorecard and edit it.'
            : 'Sync will be available once the organizer opens scoring.'}
        </Text>
      </ScrollView>

      {/* ── CHALLENGE MODAL ── */}
      <ChallengeDetailModal
        challenge={selectedChallenge}
        onDismiss={() => setSelectedChallenge(null)}
      />
    </SafeAreaView>
  );
}

// ── COLUMN LAYOUT ─────────────────────────────────────────────────────────────

// The columns are flex shares of the row, so the header and the hole rows must
// have the same side padding: with different padding each column's width
// differs between header and rows and the headings drift off their numbers.
const TABLE_SIDE_PAD = spacing[2];

const col = StyleSheet.create({
  row:   { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing[2], paddingHorizontal: TABLE_SIDE_PAD },
  hole:  { flex: 1.4,   textAlign: 'center' },   // "#"   — up to "18" — 1.4 keeps the header cell 48dp wide
  yds:   { flex: 1.5, textAlign: 'center' },   // "Yds" — 3-digit yardage
  par:   { flex: 1.4,   textAlign: 'center' },   // "Par" — single digit — 1.4 keeps the header cell 48dp wide
  score: { flex: 1.5, textAlign: 'center' },   // "Scr" — up to 2 digits
  rel:   { flex: 1.5, textAlign: 'center' },   // "+/−" — up to "+10"
  spon:  { flex: 2.2,   textAlign: 'center' },   // "Spon" — absorbs remaining space (gave 0.8 to # and Par)
  chal:  { flex: 1.5, alignItems: 'center' },  // "Chal" — 🏆 or —
});

// ── MAIN STYLES ───────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  cellLink:    { textDecorationLine: 'underline' },
  scroll: { padding: spacing[4], paddingBottom: spacing[12] },

  // Header
  header: {
    paddingTop:        Platform.OS === 'android' ? 12 : 0,
    paddingBottom:     spacing[4],
    paddingHorizontal: spacing[5],
    alignItems:        'center',
  },
  headerEventName: { fontSize: fontSize.xxl, fontWeight: '800', textAlign: 'center' },
  headerHostedBy:  { fontSize: fontSize.sm, fontWeight: '500', marginTop: spacing[1], opacity: 0.82 },

  // Totals card
  totalsCard: {
    borderRadius: radius.xl, padding: spacing[5], marginBottom: spacing[4],
    boxShadow: '0px 2px 8px rgba(0, 0, 0, 0.07)', elevation: 3,
  },
  totalsRow:    { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around' },
  totalItem:    { alignItems: 'center', flex: 1 },
  totalValue:   { fontSize: 36, fontWeight: '800' },
  totalLabel:   { fontSize: fontSize.xxs, fontWeight: '600', marginTop: spacing[1], textTransform: 'uppercase', letterSpacing: 0.5 },
  totalDivider: { width: 1, height: 44, marginHorizontal: spacing[2] },

  section:      { marginTop: spacing[4] },
  sectionTitle: { fontSize: fontSize.xl, fontWeight: '800', marginBottom: spacing[3] },

  // Table
  tableHeader: {
    // No vertical padding: the ColumnHeader cells are full-height tap targets.
    flexDirection: 'row', paddingHorizontal: TABLE_SIDE_PAD,
    borderRadius: radius.md, marginBottom: spacing[0.5],
  },
  thText: { color: '#fff', fontSize: fontSize.xxs, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.4, textAlign: 'center' },

  // Row cells
  cellHole:  { fontWeight: '700', fontSize: fontSize.md, textAlign: 'center' },
  cellYds:   { fontSize: fontSize.xs, textAlign: 'center' },
  cellPar:   { fontSize: fontSize.md, textAlign: 'center' },
  cellScore: { fontSize: fontSize.md, fontWeight: '700', textAlign: 'center' },
  cellRel:   { fontSize: fontSize.md, fontWeight: '600', textAlign: 'center' },
  cellSpon:  { fontSize: fontSize.xxs, textAlign: 'center' },
  cellDash:  { textAlign: 'center', fontSize: fontSize.sm },
  challengeIcon: { fontSize: fontSize.xl, textAlign: 'center' },

  // Hole block
  holeBlock: { marginBottom: 1 },

  // Column-label tooltip (tap a header abbreviation to reveal full name)

  // Sync button
  syncBtn:     { paddingVertical: spacing[4], borderRadius: radius.lg, alignItems: 'center', marginBottom: spacing[1] },
  syncBtnText: { fontSize: fontSize.lg, fontWeight: '700', color: '#fff' },
  syncError:   { fontSize: fontSize.xs, textAlign: 'center', marginBottom: spacing[2] },

  // QR + Leave
  qrBtn:       { paddingVertical: spacing[4], borderRadius: radius.lg, alignItems: 'center', borderWidth: 1.5, marginBottom: spacing[2], marginTop: spacing[4] },
  qrBtnText:   { fontSize: fontSize.lg, fontWeight: '600' },
  leaveBtn:    { marginTop: spacing[3], paddingVertical: spacing[4], borderRadius: radius.lg, alignItems: 'center', borderWidth: 2 },
  leaveBtnText:{ fontSize: fontSize.lg, fontWeight: '700' },

  hint: { fontSize: fontSize.xs, textAlign: 'center', marginTop: spacing[4], lineHeight: 18 },
});
