import { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, Pressable, StyleSheet, ActivityIndicator,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { useRouter } from 'expo-router';
import * as Brightness from 'expo-brightness';
import QRCode from 'react-native-qrcode-svg';
import { useTheme, useClasses, Heading, GlyphText } from '@gfp/ui';
import { useSession } from '@/lib/session';
import { buildQrPayloads, type QrScore } from '@/lib/qrPayload';
import { fontSize, radius, spacing } from '@gfp/theme';
import { useLineClamp } from '@/lib/a11y';

// ── MAIN SCREEN ───────────────────────────────────────────────────────────────

export default function QrTransferScreen() {
  const clamp = useLineClamp();
  const theme               = useTheme();
  const c = useClasses();
  const router              = useRouter();
  const { session, pendingScores, deviceId, confirmQrHandover } = useSession();

  const [qrValues,    setQrValues]    = useState<string[]>([]);
  const [activePart,  setActivePart]  = useState(0);
  const [building,    setBuilding]    = useState(true);
  const [error,       setError]       = useState<string | null>(null);
  const [handingOver, setHandingOver] = useState(false);

  // "Admin Has Scanned": reload the card from the server first, so the screen
  // the golfer lands on shows what the organizer now has (confirmQrHandover).
  // A failed reload still leaves: the next foreground poll catches up.
  //
  // Then back to wherever the QR was opened from (round summary, or the
  // read-only card after the round). With nothing to go back to (the page was
  // reloaded here, or opened from a link) back() did nothing and logged
  // GO_BACK, leaving the golfer stuck on the QR, so land on the scorecard.
  // Leaving without a scan: no handover is recorded (handleScanned records one).
  function handleBack() {
    if (router.canGoBack()) router.back();
    else router.replace('/scorecard');
  }

  async function handleScanned() {
    if (handingOver) return;
    setHandingOver(true);
    try {
      await confirmQrHandover();
    } catch { /* storage or network hiccup: leave anyway */ }
    if (router.canGoBack()) router.back();
    else router.replace('/scorecard');
  }

  const savedBrightness = useRef<number | null>(null);

  // Maximize screen brightness while QR is shown, restore on leave
  useEffect(() => {
    let restored = false;
    Brightness.getBrightnessAsync()
      .then(b => {
        savedBrightness.current = b;
        return Brightness.setBrightnessAsync(1.0);
      })
      .catch(() => { /* ignore — not critical */ });

    return () => {
      if (!restored && savedBrightness.current !== null) {
        restored = true;
        Brightness.setBrightnessAsync(savedBrightness.current).catch(() => {});
      }
    };
  }, []);

  // Build QR payload(s) on mount
  const build = useCallback(async () => {
    if (!session?.team) return;
    setBuilding(true);
    setError(null);
    try {
      const { event, team } = session;
      const scores: QrScore[] = pendingScores.map(s => ({
        h: s.holeNumber,
        g: s.grossScore,
        p: s.putts,
      }));
      // One QR, or two when the card is long (see lib/qrPayload.ts, D22).
      setQrValues(buildQrPayloads({
        eventCode: event.eventCode, teamId: team.id, teamName: team.name,
        deviceId, scores, ts: Math.floor(Date.now() / 1000),
      }));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to generate QR code.');
    } finally {
      setBuilding(false);
    }
  }, [session, pendingScores, deviceId]);

  useEffect(() => { build(); }, [build]);

  if (!session?.team) return null;

  const isSplit  = qrValues.length === 2;
  const qrValue  = qrValues[activePart] ?? '';

  return (
    <SafeAreaView style={[c.page, { backgroundColor: '#111' }]}>
      {/* Light icons on the dark QR screen (AX7). */}
      <StatusBar style="light" />
      {/* ── HEADER ── */}
      <View style={styles.header}>
        <Pressable onPress={handleBack} style={styles.backBtn} accessibilityRole="button" accessibilityLabel="Back" hitSlop={8}>
          <Text style={styles.backText}>← Back</Text>
        </Pressable>
        <Heading level={1} style={styles.headerTitle}>Scorecard QR</Heading>
        <Text style={styles.headerSub} numberOfLines={clamp(1)}>{session.team.name}</Text>
      </View>

      {/* ── QR AREA ── */}
      <View style={styles.qrContainer}>
        {building ? (
          <View style={styles.qrPlaceholder}>
            <ActivityIndicator size="large" color="#fff" />
            <Text style={styles.qrPlaceholderText}>Generating…</Text>
          </View>
        ) : error ? (
          <View style={styles.qrPlaceholder}>
            <Text style={styles.errorText}>{error}</Text>
            <Pressable accessibilityRole="button" onPress={build} style={styles.retryBtn}>
              <Text style={styles.retryText}>Retry</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.qrWrapper}>
            <QRCode
              value={qrValue || ' '}
              size={280}
              ecl="M"
              backgroundColor="#ffffff"
              color="#000000"
            />
          </View>
        )}
      </View>

      {/* ── SPLIT SELECTOR ── */}
      {isSplit && !building && !error && (
        <View accessibilityRole="tablist" style={styles.partRow}>
          <Pressable accessibilityRole="tab" aria-selected={activePart === 0}
            onPress={() => setActivePart(0)}
            style={[styles.partBtn, activePart === 0 && styles.partBtnActive]}
          >
            <Text style={[styles.partBtnText, activePart === 0 && styles.partBtnTextActive]}>
              Part 1 of 2
            </Text>
          </Pressable>
          <Pressable accessibilityRole="tab" aria-selected={activePart === 1}
            onPress={() => setActivePart(1)}
            style={[styles.partBtn, activePart === 1 && styles.partBtnActive]}
          >
            <Text style={[styles.partBtnText, activePart === 1 && styles.partBtnTextActive]}>
              Part 2 of 2
            </Text>
          </Pressable>
        </View>
      )}

      {/* ── INFO ── */}
      {!building && !error && (
        <View style={styles.info}>
          <Text style={styles.infoText}>
            {isSplit
              ? `Show Part ${activePart + 1} of 2 to the organizer, then switch to Part ${activePart === 0 ? 2 : 1}.`
              : 'Show this QR to the organizer to transfer your scorecard.'}
          </Text>
          <Text style={styles.infoSub}>
            {pendingScores.length} hole{pendingScores.length !== 1 ? 's' : ''} · Keep screen bright
          </Text>
        </View>
      )}

      {/* ── BOTTOM ACTIONS ── */}
      <View style={styles.actions}>
        <Pressable
          onPress={handleScanned}
          disabled={handingOver}
          style={({ pressed }) => [
            styles.doneBtn,
            { backgroundColor: theme.colors.action, opacity: pressed || handingOver ? 0.8 : 1 },
          ]}
          accessibilityRole="button"
          aria-busy={handingOver}
          aria-disabled={handingOver}
        >
          <GlyphText style={[styles.doneBtnText, { color: theme.ctaLabel }]}>Admin Has Scanned ✓</GlyphText>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

// ── STYLES ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({

  header: {
    paddingTop:        Platform.OS === 'android' ? 12 : 0,
    paddingBottom:     spacing[3],
    paddingHorizontal: spacing[5],
    alignItems:        'center',
  },
  headerTitle: { fontSize: fontSize.xxl, fontWeight: '800', color: '#fff' },
  backBtn:     { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  backText:    { fontSize: fontSize.md, fontWeight: '700', color: '#fff' },
  headerSub:   { fontSize: fontSize.sm, color: 'rgba(255,255,255,0.6)', marginTop: spacing[1] },

  qrContainer: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  qrWrapper:   { backgroundColor: '#fff', padding: spacing[5], borderRadius: radius.xl },
  qrPlaceholder: { alignItems: 'center', gap: spacing[4] },
  qrPlaceholderText: { color: '#fff', fontSize: fontSize.md },

  // Pale red: this sits on the dark QR screen, where dangerText is 3.5:1.
  errorText: { color: '#ffc9c2', textAlign: 'center', fontSize: fontSize.md, paddingHorizontal: spacing[8] },
  retryBtn:  { marginTop: spacing[3], paddingVertical: spacing[3], paddingHorizontal: spacing[6], borderRadius: radius.md, borderWidth: 1, borderColor: '#fff' },
  retryText: { color: '#fff', fontWeight: '700' },

  partRow: { flexDirection: 'row', justifyContent: 'center', gap: spacing[3], marginBottom: spacing[3], paddingHorizontal: spacing[6] },
  partBtn: { flex: 1, paddingVertical: spacing[3], borderRadius: radius.lg, borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.3)', alignItems: 'center' },
  partBtnActive: { backgroundColor: '#fff', borderColor: '#fff' },
  partBtnText:   { color: 'rgba(255,255,255,0.7)', fontWeight: '700', fontSize: fontSize.md },
  partBtnTextActive: { color: '#111' },

  info:     { alignItems: 'center', paddingHorizontal: spacing[8], marginBottom: spacing[2] },
  infoText: { color: 'rgba(255,255,255,0.85)', fontSize: fontSize.md, textAlign: 'center', lineHeight: 20 },
  infoSub:  { color: 'rgba(255,255,255,0.45)', fontSize: fontSize.xs, marginTop: spacing[2] },

  actions: {
    paddingHorizontal: spacing[6],
    paddingBottom: Platform.OS === 'ios' ? 36 : 24,
    paddingTop: spacing[3],
  },
  doneBtn: { paddingVertical: spacing[4], borderRadius: radius.xl, alignItems: 'center' },
  doneBtnText: { fontSize: fontSize.xl, fontWeight: '700' },
});
