/**
 * Presentational sub-components for the scorecard screen.
 *
 * Hoisted out of scorecard.tsx (was 1199 LOC) so each piece sits next to
 * its own styles. The main file keeps only screen-level orchestration:
 * state management, hole-order/sponsor/challenge map construction, layout,
 * and routing.
 *
 * All components below are pure — they read theme through useTheme() so
 * the call sites stay terse and parents don't have to thread theme through.
 */

import { useEffect, useRef } from 'react';
import {
  Animated, Linking, Modal, Pressable,
  StyleSheet, Text, View,
} from 'react-native';
import { AdaptiveLogoFrame, DialogFrame, useTheme, Heading, GlyphText } from '@gfp/ui';
import { useSession } from '@/lib/session';
import type { ThemeContextValue } from '@gfp/ui';
import { challengeTypeLabel } from '@gfp/shared-types';
import type { ChallengeCacheDto, HoleCacheDto, SponsorCacheDto } from '@/lib/api';
import { chipSpeech, formatToPar, toParColor } from '@/lib/toPar';
import { tickHaptic } from '@/lib/haptics';
import { announce, useReducedMotion } from '@/lib/a11y';
import { fontSize, radius, spacing } from '@gfp/theme';

// ── HOLE INFO CHIP ────────────────────────────────────────────────────────────

export function HoleInfoChip({ label, value, toPar }: {
  label: string;
  value: string;
  /**
   * Strokes relative to par, rendered as a subscript beside the value the same
   * way ScoreChip does. Used by the Round total; omitted by Par/HCP/yardages,
   * which aren't scores.
   */
  toPar?: number | null;
}) {
  const theme = useTheme();
  const showToPar = toPar !== undefined;

  return (
    // One stop for a screen reader ("Hole handicap 2"), not "HCP", "2".
    <View style={[infoChipStyles.chip, { backgroundColor: theme.colors.surface }]}
      accessible accessibilityLabel={chipSpeech(label, value, showToPar ? toPar : undefined)}>
      <Text style={[infoChipStyles.label, { color: theme.mutedText }]}>{label}</Text>
      <View style={infoChipStyles.valueRow}>
        <Text style={[infoChipStyles.value, { color: theme.colors.primary }]}>{value}</Text>
        {showToPar && (
          <Text style={[infoChipStyles.rel, { color: toParColor(toPar ?? null, theme.mutedText) }]}>
            {formatToPar(toPar ?? null)}
          </Text>
        )}
      </View>
    </View>
  );
}

const infoChipStyles = StyleSheet.create({
  chip:     { paddingHorizontal: spacing[3], paddingVertical: spacing[2], borderRadius: radius.lg, alignItems: 'center' },
  label:    { fontSize: fontSize.xxs, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 },
  valueRow: { flexDirection: 'row', alignItems: 'flex-end', marginTop: spacing[0.5] },
  value:    { fontSize: fontSize.xl, fontWeight: '700', lineHeight: 20 },
  rel:      { fontSize: fontSize.xxs, fontWeight: '700', marginLeft: spacing[1], lineHeight: 15 },
});

// ── SCORE CHIP ────────────────────────────────────────────────────────────────

export function ScoreChip({ grossScore, par }: { grossScore: number | null; par: number }) {
  const theme = useTheme();
  const rel      = grossScore !== null ? grossScore - par : null;
  const relLabel = formatToPar(rel);
  const relColor = toParColor(rel, theme.mutedText);

  return (
    <View style={[scoreChipStyles.chip, { backgroundColor: theme.colors.primary + '12', borderColor: theme.colors.primary + '40' }]}
      accessible accessibilityLabel={chipSpeech('Score', grossScore !== null ? String(grossScore) : '—', rel)}>
      <Text style={[scoreChipStyles.label, { color: theme.mutedText }]}>Score</Text>
      {/* To-par rides beside the number on its baseline, the way a scoreboard
          reads it — and one line shorter than stacking it underneath. */}
      <View style={scoreChipStyles.valueRow}>
        <Text style={[scoreChipStyles.value, { color: theme.colors.primary }]}>
          {grossScore !== null ? grossScore : '—'}
        </Text>
        <Text style={[scoreChipStyles.rel, { color: relColor }]}>{relLabel}</Text>
      </View>
    </View>
  );
}

const scoreChipStyles = StyleSheet.create({
  chip:  { paddingHorizontal: spacing[4], paddingVertical: spacing[2], borderRadius: radius.lg, alignItems: 'center', borderWidth: 1 },
  label: { fontSize: fontSize.xxs, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 },
  valueRow: { flexDirection: 'row', alignItems: 'flex-end', marginTop: spacing[0.5] },
  value:    { fontSize: fontSize.title, fontWeight: '800', lineHeight: 26 },
  rel:      { fontSize: fontSize.sm, fontWeight: '700', marginLeft: spacing[1], lineHeight: 18 },
});

// ── HOLE-IN-ONE CELEBRATION MODAL ────────────────────────────────────────────

export function HoleInOneModal({ visible, holeName, onDismiss }: {
  visible:   boolean;
  holeName:  string;
  onDismiss: () => void;
}) {
  const reduceMotion = useReducedMotion();
  const scale   = useRef(new Animated.Value(0.3)).current;
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      announce(`Hole in one on ${holeName}!`);
      // Reduce Motion gets the fade alone — no zoom, no bounce (MCAG 4.1.3).
      if (reduceMotion) {
        scale.setValue(1);
        Animated.timing(opacity, { toValue: 1, duration: 250, useNativeDriver: true }).start();
      } else {
        Animated.parallel([
          Animated.spring(scale, { toValue: 1, useNativeDriver: true, bounciness: 18 }),
          Animated.timing(opacity, { toValue: 1, duration: 250, useNativeDriver: true }),
        ]).start();
      }
    } else {
      scale.setValue(0.3);
      opacity.setValue(0);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- opacity and scale are useRef(new Animated.Value()).current — stable for the component's life; holeName and reduceMotion are read at open time only
  }, [visible]);

  return (
    <Modal transparent visible={visible} animationType="none" onRequestClose={onDismiss}>
      <View style={hioStyles.backdrop}>
        {/* The dismiss layer is a sibling of the card, not its parent: inside a
            button the card's text was read as just "Dismiss". The card passes
            taps through, so tapping anywhere still closes it. */}
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onDismiss}
          accessibilityLabel="Dismiss hole-in-one celebration"
          accessibilityRole="button"
        />
        <Animated.View
          style={[hioStyles.card, { opacity, transform: [{ scale }] }]}
          pointerEvents="none"
          accessibilityRole="alert"
        >
          <Text style={hioStyles.emoji} aria-hidden>⛳</Text>
          <Heading level={2} style={hioStyles.headline}>HOLE IN ONE!</Heading>
          <Text style={hioStyles.sub}>{holeName}</Text>
          <Text style={hioStyles.hint}>Tap anywhere to dismiss</Text>
        </Animated.View>
      </View>
    </Modal>
  );
}

const hioStyles = StyleSheet.create({
  backdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center', alignItems: 'center',
  },
  card: {
    backgroundColor: '#1a1a2e', borderRadius: 24, padding: spacing[10],
    alignItems: 'center', marginHorizontal: spacing[8],
    borderWidth: 3, borderColor: '#f1c40f',
    boxShadow: '0px 0px 20px rgba(241, 196, 15, 0.6)', elevation: 20,
  },
  emoji:    { fontSize: 64, marginBottom: spacing[3] },
  headline: { fontSize: 34, fontWeight: '900', color: '#f1c40f', letterSpacing: 2, textAlign: 'center' },
  sub:      { fontSize: fontSize.xl, fontWeight: '600', color: '#fff', marginTop: spacing[2], textAlign: 'center' },
  // 0.7, not 0.4: 0.4 white on #1a1a2e was ~3.7:1, under the 4.5:1 floor (AX4).
  hint:     { fontSize: fontSize.sm, color: 'rgba(255,255,255,0.7)', marginTop: spacing[5] },
});

// ── CHALLENGE DETAIL MODAL ────────────────────────────────────────────────────

// Keyed by the API's ChallengeType; the words come from the shared labels.
const CHALLENGE_TYPE_EMOJI: Record<string, string> = {
  ClosestToPin:     '📍',
  LongestDrive:     '💨',
  Putting:          '⛳',
  BeatThePro:       '🎯',
  HoleInOne:        '🎰',
  StraightestDrive: '📏',
};

export function ChallengeDetailModal({
  challenge,
  onDismiss,
}: {
  challenge: ChallengeCacheDto | null;
  onDismiss: () => void;
}) {
  const theme = useTheme();
  const { session } = useSession();
  if (!challenge) return null;

  const where = challenge.holeNumber != null ? `Hole ${challenge.holeNumber} Challenge` : 'Event Challenge';
  const label = challengeTypeLabel(challenge.challengeType);
  const emoji = challenge.challengeType ? CHALLENGE_TYPE_EMOJI[challenge.challengeType] : undefined;
  const type  = label && emoji ? `${emoji} ${label}` : label;
  // The sponsor is named in the message so the frame sets it on a sponsor chip.
  const message = [
    challenge.description,
    challenge.sponsorName ? `Presented by ${challenge.sponsorName}.` : '',
  ].filter(Boolean).join('\n\n');

  return (
    <DialogFrame
      headerTitle={session?.event.name ?? 'Golf Fundraiser Pro'}
      title={type ? `${where} · ${type}` : where}
      message={message}
      highlights={challenge.sponsorName ? [{ text: challenge.sponsorName, kind: 'sponsor' }] : []}
      buttons={[{ text: 'Got It' }]}
      onButton={onDismiss}
      onDismiss={onDismiss}
    >
      {challenge.prizeDescription ? (
        <View style={[chalModalStyles.prizeBox, { backgroundColor: theme.colors.highlight }]}>
          <GlyphText style={[chalModalStyles.prizeLabel, { color: theme.highlightLabel }]}>🏆 Prize</GlyphText>
          <Text style={[chalModalStyles.prizeText, { color: theme.highlightLabel }]}>{challenge.prizeDescription}</Text>
        </View>
      ) : null}
    </DialogFrame>
  );
}

const chalModalStyles = StyleSheet.create({
  prizeBox:   { borderRadius: radius.lg, padding: spacing[3], marginTop: spacing[3] },
  prizeLabel: { fontSize: fontSize.xs, fontWeight: '800', marginBottom: spacing[1] },
  prizeText:  { fontSize: fontSize.md, lineHeight: 20 },
});

// ── HOLE INFO MODAL ───────────────────────────────────────────────────────────

/**
 * Par, handicap and every tee yardage for one hole.
 *
 * Shown when the chips row can't fit them inline — a course carrying
 * white/blue/red yardages plus the round totals is eight chips, which wraps to a
 * second row and overruns the scorecard's vertical budget (see lib/chipsFit.ts).
 * Collapsing them behind a "Hole N" button keeps the row to one line without
 * dropping any information.
 */
export function HoleInfoModal({ hole, onDismiss }: {
  hole:      HoleCacheDto | null;
  onDismiss: () => void;
}) {
  const theme = useTheme();
  const { session } = useSession();
  if (!hole) return null;

  const rows: { label: string; value: string }[] = [
    { label: 'Par', value: String(hole.par) },
    { label: 'Handicap', value: String(hole.handicapIndex) },
  ];
  if (hole.yardageWhite != null) rows.push({ label: 'White tees', value: `${hole.yardageWhite} yds` });
  if (hole.yardageBlue  != null) rows.push({ label: 'Blue tees',  value: `${hole.yardageBlue} yds` });
  if (hole.yardageRed   != null) rows.push({ label: 'Red tees',   value: `${hole.yardageRed} yds` });

  return (
    <DialogFrame
      headerTitle={session?.event.name ?? 'Golf Fundraiser Pro'}
      title={`Hole ${hole.holeNumber}`}
      buttons={[{ text: 'Close' }]}
      onButton={onDismiss}
      onDismiss={onDismiss}
    >
      {rows.map((r, i) => (
        <View
          key={r.label}
          style={[
            holeInfoStyles.row,
            i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.accent + '33' },
          ]}
        >
          <Text style={[holeInfoStyles.rowLabel, { color: theme.mutedText }]}>{r.label}</Text>
          <Text style={[holeInfoStyles.rowValue, { color: theme.colors.primary }]}>{r.value}</Text>
        </View>
      ))}
    </DialogFrame>
  );
}

const holeInfoStyles = StyleSheet.create({
  row:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: spacing[3] },
  rowLabel: { fontSize: fontSize.md, fontWeight: '600' },
  rowValue: { fontSize: fontSize.xl, fontWeight: '800' },
});

// ── SPONSOR MODAL ────────────────────────────────────────────────────────────

export function SponsorModal({
  sponsor,
  onDismiss,
}: {
  sponsor:   SponsorCacheDto | null;
  onDismiss: () => void;
}) {
  const theme = useTheme();
  const { session } = useSession();
  if (!sponsor) return null;

  const website = sponsor.websiteUrl;
  return (
    <DialogFrame
      headerTitle={session?.event.name ?? 'Golf Fundraiser Pro'}
      title="🤝 Hole Sponsor"
      message={`Thank you to ${sponsor.name} for generously sponsoring this hole and supporting our event!`}
      highlights={[{ text: sponsor.name, kind: 'sponsor' }]}
      buttons={[
        // "Visit website" leaves the popup open; only "Got It" closes it.
        ...(website ? [{ text: 'Visit website →', style: 'secondary' as const, onPress: () => { void Linking.openURL(website); } }] : []),
        { text: 'Got It' },
      ]}
      onButton={b => (b.onPress ? b.onPress() : onDismiss())}
      onDismiss={onDismiss}
    >
      {(sponsor.logoUrl || sponsor.tagline) ? (
        <View style={sponModalStyles.brand}>
          {/* Logo — AdaptiveLogoFrame picks the backing colour automatically. */}
          {sponsor.logoUrl ? (
            <AdaptiveLogoFrame
              uri={sponsor.logoUrl}
              width={200} height={70}
              primaryColor={theme.colors.primary}
              borderColor={theme.colors.primary}
              borderWidth={2}
              borderRadius={12}
              padding={12}
              accessibilityLabel={`${sponsor.name} logo`}
            />
          ) : null}
          {sponsor.tagline ? (
            <Text style={[sponModalStyles.tagline, { color: theme.colors.primary }]}>{sponsor.tagline}</Text>
          ) : null}
        </View>
      ) : null}
    </DialogFrame>
  );
}

const sponModalStyles = StyleSheet.create({
  brand:   { alignItems: 'center', gap: spacing[3], marginTop: spacing[4] },
  tagline: { fontSize: fontSize.lg, fontWeight: '700', fontStyle: 'italic', textAlign: 'center', lineHeight: 21 },
});

// ── SHOT COUNTER COLUMN ───────────────────────────────────────────────────────

/**
 * Sizes come from useScorecardLayout so the column can tighten on short screens.
 * Defaults reproduce the original fixed layout, so callers that don't measure
 * anything are unaffected. `button` is never below 44 — see scorecardLayout.ts.
 */
export interface ShotColumnSize {
  button:    number;
  gap:       number;
  labelFont: number;
  valueFont: number;
}

const DEFAULT_SHOT_SIZE: ShotColumnSize = {
  button: 44, gap: spacing[2], labelFont: 11, valueFont: 28,
};

export function ShotColumn({
  label, value, onDecrement, onIncrement, disabled, theme, size = DEFAULT_SHOT_SIZE,
  showLabel = true, who,
}: {
  label:       string;
  value:       number;
  onDecrement: () => void;
  onIncrement: () => void;
  disabled:    boolean;
  theme:       ThemeContextValue;
  size?:       ShotColumnSize;
  /**
   * When false the caller renders one shared header row of labels above all the
   * golfers instead of repeating them per player — the same information for
   * ~16px per golfer less, which is what lets a foursome stay expanded.
   */
  showLabel?:  boolean;
  /** The golfer's name: every golfer has a Drive column, so it names them apart. */
  who?:        string;
}) {
  // "Ava's drive" — what VoiceOver/TalkBack call this column.
  const name = who ? `${who}'s ${label.toLowerCase()}` : label;
  // Speak the new value after a tap here (and only then: moving to another
  // hole also changes `value`, and that must stay quiet). A tap the scorecard
  // refuses (the stroke limit) changes nothing, so nothing is said.
  const pressedAt = useRef(0);
  useEffect(() => {
    if (Date.now() - pressedAt.current > 1500) return;
    pressedAt.current = 0;
    announce(`${name}: ${value > 0 ? value : 'none'}`);
  }, [value, name]);
  const tap = (change: () => void) => { pressedAt.current = Date.now(); tickHaptic(); change(); };

  const btnStyle = {
    width: size.button, height: size.button, borderRadius: size.button / 2,
  };
  const btnTextStyle = { fontSize: Math.round(size.button * 0.55), lineHeight: Math.round(size.button * 0.64) };

  return (
    // collapsable={false}: kept as a real view so Android reads this column's
    // +, value and − together. Flattened, its buttons became siblings of every
    // other column's and of the golfer's name, and TalkBack (which orders
    // siblings top-to-bottom) read all the + buttons before the name.
    <View style={[shotColStyles.col, { gap: size.gap }]} collapsable={false}>
      {showLabel && (
        <Text style={[shotColStyles.label, { color: theme.mutedText, fontSize: size.labelFont }]}>{label}</Text>
      )}
      <Pressable
        onPress={() => tap(onIncrement)}
        disabled={disabled}
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        style={({ pressed }) => [
          shotColStyles.btn,
          btnStyle,
          { backgroundColor: pressed ? theme.colors.accent : theme.colors.primary },
          disabled && shotColStyles.btnDisabled,
        ]}
        accessibilityLabel={`Increase ${name}`}
        accessibilityRole="button"
      >
        <Text style={[shotColStyles.btnText, btnTextStyle]}>+</Text>
      </Pressable>
      <Text
        style={[
          shotColStyles.value,
          { color: theme.colors.primary, fontSize: size.valueFont, lineHeight: Math.round(size.valueFont * 1.15) },
        ]}
        accessibilityLabel={`${name}: ${value > 0 ? value : 'none'}`}
      >
        {value > 0 ? value : '—'}
      </Text>
      <Pressable
        onPress={() => tap(onDecrement)}
        disabled={disabled || value <= 0}
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        style={({ pressed }) => [
          shotColStyles.btn,
          btnStyle,
          { backgroundColor: pressed ? theme.colors.accent : theme.colors.primary },
          (disabled || value <= 0) && shotColStyles.btnDisabled,
        ]}
        accessibilityLabel={`Decrease ${name}`}
        accessibilityRole="button"
      >
        <Text style={[shotColStyles.btnText, btnTextStyle]}>−</Text>
      </Pressable>
    </View>
  );
}

const shotColStyles = StyleSheet.create({
  // Dimensions that adapt live in ShotColumnSize; what stays here is the part
  // that never varies with density.
  col:        { alignItems: 'center', flex: 1 },
  label:      { fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  btn:        { alignItems: 'center', justifyContent: 'center' },
  btnDisabled: { opacity: 0.3 },
  btnText:    { fontWeight: '300', color: '#fff' },
  value:      { fontWeight: '800', minWidth: 36, textAlign: 'center' },
});
