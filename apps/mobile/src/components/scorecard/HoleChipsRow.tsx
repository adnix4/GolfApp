import { View, Text, Pressable, StyleSheet } from 'react-native';
import { useTheme } from '@gfp/ui';
import type { HoleCacheDto } from '@/lib/api';
import type { ChipSpec, ChipsRowLayout } from '@/lib/chipsFit';
import { HoleInfoChip, ScoreChip } from '@/components/scorecardComponents';
import { fontSize, radius, spacing } from '@gfp/theme';

export function HoleChipsRow({
  hole, chipsRow, displayScore, scorePar, roundChips, roundToPar, currentHoleNumber,
  onWidth, onOpenHoleInfo,
}: {
  hole:              HoleCacheDto;
  chipsRow:          ChipsRowLayout;
  displayScore:      number | null;
  /** Par the hole's score is measured against: the hole's par once per golfer in Stroke / Stableford (teamHolePar). */
  scorePar:          number;
  roundChips:        ChipSpec[];
  roundToPar:        number | null;
  currentHoleNumber: number;
  /** The row's measured width; the screen resolves the arrangement from it. */
  onWidth:           (width: number) => void;
  onOpenHoleInfo:    () => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.infoRow} onLayout={e => onWidth(e.nativeEvent.layout.width)}>
      {chipsRow.showYardagesButton && (
        <Pressable
          onPress={onOpenHoleInfo}
          style={({ pressed }) => [
            styles.holeInfoBtn,
            { borderColor: theme.colors.primary, backgroundColor: pressed ? theme.colors.primary + '18' : theme.colors.surface },
          ]}
          accessibilityRole="button"
          accessibilityLabel={`Yardages and handicap for hole ${currentHoleNumber}`}
        >
          <Text style={[styles.holeInfoBtnText, { color: theme.colors.primary }]}>
            Yardages
          </Text>
          <Text style={[styles.holeInfoBtnChevron, { color: theme.colors.primary }]}>›</Text>
        </Pressable>
      )}

      <ScoreChip grossScore={displayScore} par={scorePar} />

      {chipsRow.showHcp && (
        <HoleInfoChip label="HCP" value={String(hole.handicapIndex)} />
      )}

      {!chipsRow.showYardagesButton && (
        <>
          {hole.yardageWhite != null && <HoleInfoChip label="White" value={`${hole.yardageWhite}y`} />}
          {hole.yardageBlue  != null && <HoleInfoChip label="Blue"  value={`${hole.yardageBlue}y`} />}
          {hole.yardageRed   != null && <HoleInfoChip label="Red"   value={`${hole.yardageRed}y`} />}
        </>
      )}

      {roundChips.map(c => (
        <HoleInfoChip
          key={c.label}
          label={c.label}
          value={c.value}
          {...(c.label === 'Round' ? { toPar: roundToPar } : {})}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  // Stand-in for Par/HCP/yardages when they won't fit on one line.
  holeInfoBtn: {
    flexDirection: 'row', alignItems: 'center', gap: spacing[1],
    borderWidth: 1.5, borderRadius: radius.lg,
    paddingHorizontal: spacing[3], paddingVertical: spacing[3],
  },
  // Sizes are mirrored by the BUTTON_* constants in lib/chipsFit — "Yardages"
  // is far wider than the old "Hole 13", and the collapsed row has no further
  // fallback if it overflows.
  holeInfoBtnText:    { fontSize: fontSize.sm, fontWeight: '800' },
  holeInfoBtnChevron: { fontSize: fontSize.xl, fontWeight: '400', lineHeight: 20 },
  infoRow: {
    flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2],
    justifyContent: 'center', marginBottom: spacing[3],
    alignItems: 'flex-start',
  },
});
