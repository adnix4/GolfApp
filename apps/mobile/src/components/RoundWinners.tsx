import { View, Text, StyleSheet } from 'react-native';
import { useTheme, Heading } from '@gfp/ui';
import {
  challengeHoleLabel, challengeResultLabel, hasPublicWinners, winnerLabel, type PublicAwards,
} from '@gfp/shared-types';
import { fontSize, radius, spacing } from '@gfp/theme';

/**
 * The event's winners on the round summary (AW1): hole-challenge winners and
 * player awards. The API announces them only once the event is Completed, so
 * this renders nothing before then — or when nothing was won.
 */
export function RoundWinners({ awards }: { awards: PublicAwards | null }) {
  const theme = useTheme();
  if (!hasPublicWinners(awards)) return null;
  const { challenges, awards: playerAwards } = awards!;

  const card = [styles.card, { backgroundColor: theme.colors.surface, borderLeftColor: theme.colors.action }];

  return (
    <View style={styles.section}>
      <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>🏆 Winners</Heading>

      {challenges.length > 0 && (
        <>
          <Heading level={3} style={[styles.groupTitle, { color: theme.mutedText }]}>Hole Challenges</Heading>
          {challenges.map(c => {
            const detail = [
              challengeResultLabel(c),
              c.prizeDescription && `Prize: ${c.prizeDescription}`,
              c.sponsorName && `Sponsored by ${c.sponsorName}`,
            ].filter(Boolean).join(' · ');
            return (
              <View key={c.id} style={card}>
                <Text accessibilityRole="text" style={[styles.title, { color: theme.colors.primary }]}>
                  {c.description}
                  <Text style={[styles.meta, { color: theme.mutedText }]}> · {challengeHoleLabel(c.holeNumber)}</Text>
                </Text>
                <Text style={[styles.winner, { color: theme.colors.primary }]}>{winnerLabel(c)}</Text>
                {detail ? <Text style={[styles.detail, { color: theme.mutedText }]}>{detail}</Text> : null}
              </View>
            );
          })}
        </>
      )}

      {playerAwards.length > 0 && (
        <>
          <Heading level={3} style={[styles.groupTitle, { color: theme.mutedText }]}>Player Awards</Heading>
          {playerAwards.map(w => (
            <View key={w.key} style={card}>
              <Text accessibilityRole="text" style={[styles.title, { color: theme.colors.primary }]}>{w.name}</Text>
              <Text style={[styles.winner, { color: theme.colors.primary }]}>{winnerLabel(w)}</Text>
              <Text style={[styles.detail, { color: theme.mutedText }]}>
                {[w.display, w.description].filter(Boolean).join(' · ')}
              </Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section:      { marginTop: spacing[4] },
  sectionTitle: { fontSize: fontSize.xl, fontWeight: '800', marginBottom: spacing[2] },
  groupTitle:   {
    fontSize: fontSize.xs, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5,
    marginTop: spacing[2], marginBottom: spacing[2],
  },
  card: {
    borderRadius: radius.md, borderLeftWidth: 4, padding: spacing[3], marginBottom: spacing[2],
    boxShadow: '0px 1px 4px rgba(0, 0, 0, 0.07)', elevation: 2,
  },
  title:  { fontSize: fontSize.md, fontWeight: '700' },
  meta:   { fontSize: fontSize.sm, fontWeight: '400' },
  winner: { fontSize: fontSize.md, marginTop: spacing[1] },
  detail: { fontSize: fontSize.sm, marginTop: spacing[1] },
});
