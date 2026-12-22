import { View, Text, StyleSheet } from 'react-native';
import { useTheme, Heading } from '@gfp/ui';
import { screenStyles } from './scorecardStyles';
import { fontSize, outlineFor, radius, spacing, status } from '@gfp/theme';
import { useLineClamp } from '@/lib/a11y';

export function ScoringHeader({
  teamName, eventName, currentHoleNumber, par, isCurrentHoleDone, roundFullySynced,
}: {
  teamName:          string;
  eventName:         string;
  currentHoleNumber: number;
  par:               number;
  isCurrentHoleDone: boolean;
  roundFullySynced:  boolean;
}) {
  const clamp = useLineClamp();
  const theme = useTheme();
  // The badge keeps its status colour whatever the brand, so a green header
  // swallowed the green tick (1.6:1 on the default brand). Under 3:1 it gets
  // an outline in the header's own text colour.
  const badgeFill = roundFullySynced ? SYNCED_FILL : PENDING_FILL;
  const badgeOutline = outlineFor(badgeFill, theme.colors.primary, theme.highlightText);
  return (
    <View style={[screenStyles.header, { backgroundColor: theme.colors.primary }]}>
      <Heading level={1} style={[styles.headerTeam, { color: theme.highlightText }]} numberOfLines={clamp(1)}>
        {teamName}
      </Heading>
      {/* Hole counter and sync state ride the event line rather than owning a
          row in the nav bar — same information, ~30px more scroll area. */}
      <View style={styles.headerMetaRow}>
        <Text style={[styles.headerEvent, { color: theme.highlightText }]} numberOfLines={clamp(1)}>
          {eventName}
        </Text>
        {/* The hole the golfer is standing on, NOT their position in the
            round. getHoleOrder wraps for shotgun starts, so a team starting
            on 12 plays 12..18,1..11 — "Hole 1/18" there was flatly wrong, and
            contradicted the Hole N button and detail modal, which have always
            shown the real number. Progress is the Through chip's job. */}
        <Heading level={2} style={[styles.headerHole, { color: theme.highlightText }]}>
          Hole {currentHoleNumber}
          <Text style={styles.headerPar}>  Par {par}</Text>
        </Heading>
        {isCurrentHoleDone && (
          // A bare "✓" was all TalkBack said here; name what it means.
          <View style={[styles.completedBadge, { backgroundColor: badgeFill }, badgeOutline ? { borderColor: badgeOutline } : null]}
            accessible accessibilityLabel={roundFullySynced ? 'Hole complete, saved' : 'Hole complete, pending sync'}>
            <Text style={[styles.completedBadgeText, !roundFullySynced && styles.badgePendingText]}>
              {roundFullySynced ? '✓' : 'Pending sync'}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

// White on the old #27ae60 was 2.87:1; on successText it is 5.05.
const SYNCED_FILL = status.successText;
// Amber reads as "in flight", not "broken": an unsynced hole is normal on a
// course with patchy signal and resolves itself. Dark label, 5.72:1.
const PENDING_FILL = status.warning;

const styles = StyleSheet.create({
  headerTeam:  { fontSize: fontSize.xl, fontWeight: '800' },
  headerEvent: { fontSize: fontSize.sm, fontWeight: '500', opacity: 0.85, flexShrink: 1 },
  headerMetaRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: spacing[2], marginTop: spacing[0.5],
  },
  headerHole: { fontSize: fontSize.sm, fontWeight: '700' },
  headerPar:  { fontSize: fontSize.sm, fontWeight: '500', opacity: 0.85 },
  completedBadge: {
    borderRadius: radius.lg,
    // Always 2px so the badge does not jump when the outline comes and goes.
    borderWidth: 2, borderColor: 'transparent',
    paddingHorizontal: spacing[2], paddingVertical: spacing[0.5],
  },
  completedBadgeText:  { color: '#fff', fontSize: fontSize.xxs, fontWeight: '700' },
  badgePendingText:    { color: '#4a3300' },
});
