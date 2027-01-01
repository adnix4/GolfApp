/**
 * Scan — staff scan golfers' QR codes (problemList QR1): a check-in code checks
 * the golfer in, a scorecard code imports the card. By camera, by a USB scanner
 * (it types the code and presses Enter), or pasted.
 *
 * Only signed-in staff do this, by the user's decision (2026-12-31): a golfer's
 * own code can't check them in.
 */
import { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputInstance } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, Heading, LiveRegion } from '@gfp/ui';
import { describeFailure, formatCentsShort } from '@gfp/shared-types';
import { fontSize, neutral, radius, spacing, status } from '@gfp/theme';
import { playersApi, qrApi, scoresApi } from '@/lib/api';
import { checkInConfirmCopy, isCheckedIn } from '@/lib/checkIn';
import { notify } from '@/lib/dialog';
import { useEventDetail } from '@/lib/eventContext';
import { eventKeys } from '@/lib/queries';
import { readScan, type DecodedQrPayload } from '@/lib/qrUtils';
import { useResponsive } from '@/lib/responsive';
import { QrCamera } from '@/components/QrCamera';

type Tone = 'success' | 'warning' | 'error';
interface ScanResult { id: number; tone: Tone; title: string; lines: string[] }

/** Enough to look back over a busy few minutes at the desk. */
const KEEP_RESULTS = 20;

const TONE: Record<Tone, { border: string; icon: string }> = {
  success: { border: status.success, icon: '✓' },
  warning: { border: status.warning, icon: '⚠' },
  error:   { border: status.danger,  icon: '✕' },
};

export default function ScanScreen() {
  const { id }      = useLocalSearchParams<{ id: string }>();
  const theme       = useTheme();
  const c           = useClasses();
  const { event }   = useEventDetail();
  const queryClient = useQueryClient();
  const { isMobile, pagePadding } = useResponsive();

  const [typed,   setTyped]   = useState('');
  const [waiting, setWaiting] = useState(0);
  const [results, setResults] = useState<ScanResult[]>([]);
  const inputRef = useRef<TextInputInstance>(null);
  const nextId   = useRef(0);
  // One at a time, in the order scanned: a USB scanner can be faster than the
  // server, and the "no card on file" question must belong to one golfer.
  const queue    = useRef(Promise.resolve());

  const report = (tone: Tone, title: string, ...lines: (string | false | null | undefined)[]) =>
    setResults(prev => [{ id: nextId.current++, tone, title, lines: lines.filter(l => !!l) as string[] }, ...prev].slice(0, KEEP_RESULTS));

  function handleScan(raw: string) {
    if (!raw.trim()) return;
    setWaiting(n => n + 1);
    queue.current = queue.current.then(async () => {
      try {
        const code = readScan(raw);
        if (!code) report('error', 'Not one of our codes', 'Scan a golfer’s check-in code or scorecard code.');
        else if (code.kind === 'checkin') await checkIn(code.token);
        else await importCard(code.payload, code.card);
      } catch (e) {
        // A refused code (4xx) will be refused again; a dropped connection or a
        // server error is worth another try.
        const httpStatus = (e as { status?: number } | null)?.status;
        report('error', 'That scan didn’t work', describeFailure(e, { dev: __DEV__ }).message,
          (!httpStatus || httpStatus >= 500) && 'Then scan the code again.');
      } finally {
        setWaiting(n => n - 1);
      }
    });
  }

  function submitTyped() {
    handleScan(typed);
    setTyped('');
    inputRef.current?.focus();
  }

  async function checkIn(token: string) {
    const { player, teamName } = await qrApi.checkInLookup(id, token);
    const name = `${player.firstName} ${player.lastName}`;
    const team = teamName ?? 'No team';
    const fee  = event.config?.entryFeeCents;
    const feeDue = typeof fee === 'number' && fee > 0 && player.entryFeePaidCents <= 0
      && `Entry fee not paid: ${formatCentsShort(fee)}. Take it on the Registration tab.`;

    if (isCheckedIn(player.checkInStatus)) {
      report('warning', `${name} is already checked in`, team, feeDue);
      return;
    }
    // The same warning as the Check In buttons. When check-in isn't open there
    // is nothing to warn about: the server says so below.
    const open = event.status === 'Active' || event.status === 'Scoring';
    if (open && !player.hasPaymentMethod && !await confirmNoCard(name)) {
      report('warning', `${name} was not checked in`, team);
      return;
    }
    await playersApi.checkIn(id, player.id);
    queryClient.invalidateQueries({ queryKey: eventKeys.teams(id) });
    queryClient.invalidateQueries({ queryKey: eventKeys.players(id) });
    report(feeDue ? 'warning' : 'success', `${name} is checked in`, team, feeDue);
  }

  async function importCard(payload: string, card: DecodedQrPayload) {
    const res = await scoresApi.qrCollect(id, payload);
    // The Leaderboard and Scoring tabs read the board from the cache.
    queryClient.invalidateQueries({ queryKey: eventKeys.leaderboard(id) });
    const holes = `${res.scoresImported} hole${res.scoresImported === 1 ? '' : 's'} imported`;
    const part  = card.part != null && card.total != null
      && `Part ${card.part} of ${card.total}. Scan the other part too.`;
    if (res.conflicts === 0) {
      report('success', `${res.teamName}: ${holes}`, part);
      return;
    }
    report('warning', `${res.teamName}: ${holes}, ${res.conflicts} to check`,
      ...res.conflictDetails.map(x => `Hole ${x.holeNumber}: you have ${x.existingScore}, the card says ${x.qrScore}.`),
      'An organizer can choose the right score on the Scoring tab.', part);
  }

  const understood = typed.trim() ? readScan(typed) : null;

  return (
    <ScrollView style={styles.page} contentContainerStyle={[styles.content, { padding: pagePadding }]} keyboardShouldPersistTaps="handled">
      <Heading level={1} style={c.title}>Scan</Heading>
      <Text style={[styles.subtitle, { color: theme.mutedText }]}>
        Scan a golfer’s check-in code to check them in, or their scorecard code to import their scores.
      </Text>

      <QrCamera onScan={handleScan} paused={waiting > 0} />

      {/* Right under the camera, so a phone shows both without scrolling. */}
      <LiveRegion message={results[0]?.title} style={styles.results}>
        {waiting > 0 && <Text style={{ color: theme.mutedText }}>Working…</Text>}
        {results[0] && <ResultCard result={results[0]} />}
      </LiveRegion>

      <View style={styles.typedBlock}>
        <Text style={[c.fieldLabel, styles.label]}>USB scanner or pasted code</Text>
        <View style={styles.typedRow}>
          <TextInput
            ref={inputRef}
            style={[c.input, styles.input, { color: theme.colors.primary }]}
            value={typed}
            onChangeText={setTyped}
            onSubmitEditing={submitTyped}
            // Keep the field ready for the next scan: by default web leaves it on
            // Enter, after submitTyped has focused it, and every later scan is lost.
            blurOnSubmit={false}
            placeholder="Click here, then scan"
            placeholderTextColor={neutral.placeholder}
            // On a phone this would open the keyboard over the camera.
            autoFocus={!isMobile}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="USB scanner or pasted code"
          />
          <Pressable
            onPress={submitTyped}
            disabled={!typed.trim()}
            style={[styles.goBtn, { backgroundColor: theme.colors.primary }, !typed.trim() && { opacity: 0.4 }]}
            accessibilityRole="button"
          >
            <Text style={[styles.goText, { color: theme.buttonLabel }]}>Submit</Text>
          </Pressable>
        </View>
        {understood && (
          <Text style={[styles.understood, { color: theme.mutedText }]}>
            {understood.kind === 'checkin'
              ? 'Check-in code'
              : `Scorecard: ${understood.card.teamName}, ${understood.card.holeCount} hole${understood.card.holeCount === 1 ? '' : 's'}`}
          </Text>
        )}
      </View>

      {results.length > 1 && (
        <View style={styles.results}>
          <Heading level={2} style={[styles.earlier, { color: theme.colors.primary }]}>Earlier scans</Heading>
          {results.slice(1).map(r => <ResultCard key={r.id} result={r} small />)}
        </View>
      )}
    </ScrollView>
  );
}

/** Asks about a golfer with no card on file. False when staff cancel or close it. */
function confirmNoCard(name: string): Promise<boolean> {
  const copy = checkInConfirmCopy(name, false);
  return new Promise(resolve => notify(copy.title, copy.message, [
    { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
    { text: copy.confirmText, onPress: () => resolve(true) },
  ], copy.dialog));
}

function ResultCard({ result, small }: { result: ScanResult; small?: boolean }) {
  const theme = useTheme();
  const { border, icon } = TONE[result.tone];
  const color = theme.statusText[result.tone === 'error' ? 'danger' : result.tone];
  return (
    <View style={[styles.card, { borderColor: border }, small && styles.cardSmall]}>
      <Heading level={small ? 3 : 2} style={[styles.cardTitle, { color }, small && styles.cardTitleSmall]}>{icon} {result.title}</Heading>
      {result.lines.map((line, i) => <Text key={i} style={styles.cardLine}>{line}</Text>)}
    </View>
  );
}

const styles = StyleSheet.create({
  page:     { flex: 1, backgroundColor: '#f7f8fa' },
  content:  { gap: spacing[4], maxWidth: 680, width: '100%', alignSelf: 'center' },
  subtitle: { fontSize: fontSize.md, lineHeight: 20 },

  typedBlock: { gap: spacing[2] },
  label:      { marginTop: 0, marginBottom: 0 },
  typedRow:   { flexDirection: 'row', gap: spacing[2] },
  input:      { flex: 1, minWidth: 0 },
  goBtn:      { borderRadius: radius.md, paddingHorizontal: spacing[5], justifyContent: 'center' },
  goText:     { fontSize: fontSize.md, fontWeight: '700' },
  understood: { fontSize: fontSize.sm },

  results:        { gap: spacing[3] },
  earlier:        { fontSize: fontSize.lg, fontWeight: '700' },
  card:           { borderWidth: 2, borderRadius: radius.lg, padding: spacing[4], gap: spacing[1], backgroundColor: '#fff' },
  cardSmall:      { borderWidth: 1, padding: spacing[3] },
  cardTitle:      { fontSize: fontSize.xl, fontWeight: '800' },
  cardTitleSmall: { fontSize: fontSize.md },
  cardLine:       { fontSize: fontSize.md, color: '#333', lineHeight: 20 },
});
