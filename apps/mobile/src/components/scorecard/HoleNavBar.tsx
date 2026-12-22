import { View, Text, Pressable, StyleSheet, ActivityIndicator, Platform } from 'react-native';
import { useTheme } from '@gfp/ui';
import { fontSize, minTouchTarget, radius, spacing, status } from '@gfp/theme';

/** Prev / Complete Hole (or Edit Score) / Next. */
export function HoleNavBar({
  isFirstHole, isLastHole, isCurrentHoleDone, scoringEnabled, hasShots, completing,
  currentHoleNumber, onPrev, onNext, onComplete, onEdit,
}: {
  isFirstHole:       boolean;
  isLastHole:        boolean;
  isCurrentHoleDone: boolean;
  scoringEnabled:    boolean;
  hasShots:          boolean;
  completing:        boolean;
  currentHoleNumber: number;
  onPrev:            () => void;
  onNext:            () => void;
  onComplete:        () => void;
  onEdit:            () => Promise<void>;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.navBar, { backgroundColor: theme.colors.surface, borderTopColor: '#e0e0e0' }]}>
      {/* Button row */}
      <View style={styles.btnRow}>
        <Pressable
          onPress={onPrev}
          disabled={isFirstHole}
          style={({ pressed }) => [
            styles.navBtn,
            {
              backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary,
              opacity: isFirstHole ? 0.3 : 1,
            },
          ]}
          accessibilityLabel="Previous hole"
          accessibilityRole="button"
        >
          <Text style={[styles.navBtnText, { color: theme.buttonLabel }]}>← Prev</Text>
        </Pressable>

        {/* Complete Hole button */}
        {isCurrentHoleDone ? (
          scoringEnabled ? (
            // Own key and an explicit aria-busy={false}: this button takes the
            // Complete Hole button's place, and React reused that native view.
            // Android kept the busy state Complete Hole had while saving, so
            // TalkBack read "Edit score for hole 7, busy".
            <Pressable
              key="edit-score"
              onPress={() => { void onEdit(); }}
              style={({ pressed }) => [styles.completedBtn, pressed && { opacity: 0.75 }]}
              accessibilityLabel={`Edit score for hole ${currentHoleNumber}`}
              accessibilityRole="button"
              aria-busy={false}
            >
              <Text style={[styles.completedBtnText, { color: theme.statusText.success }]}>✎ Edit Score</Text>
            </Pressable>
          ) : (
            <View style={styles.completedBtn} accessible accessibilityLabel={`Hole ${currentHoleNumber} done`}>
              <Text style={[styles.completedBtnText, { color: theme.statusText.success }]}>✓ Done</Text>
            </View>
          )
        ) : (
          <Pressable
            key="complete-hole"
            onPress={onComplete}
            disabled={!hasShots || !scoringEnabled || completing}
            style={({ pressed }) => [
              styles.completeBtn,
              { backgroundColor: pressed ? '#145c33' : status.successText },
              (!hasShots || !scoringEnabled || completing) && styles.completeBtnDisabled,
            ]}
            accessibilityLabel="Complete hole"
            accessibilityRole="button"
            aria-busy={completing}
          >
            {completing
              ? <ActivityIndicator size="small" color="#fff" />
              : <Text style={styles.completeBtnText}>Complete Hole</Text>}
          </Pressable>
        )}

        <Pressable
          onPress={onNext}
          style={({ pressed }) => [
            styles.navBtn,
            {
              backgroundColor: pressed
                ? theme.colors.accent
                : isLastHole ? theme.colors.action : theme.colors.primary,
            },
          ]}
          accessibilityLabel={isLastHole ? 'Finish round' : 'Next hole'}
          accessibilityRole="button"
        >
          <Text style={[styles.navBtnText, { color: isLastHole ? theme.ctaLabel : theme.buttonLabel }]}>{isLastHole ? 'Finish ✓' : 'Next →'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  navBar: {
    borderTopWidth: 1,
    paddingTop: spacing[3],
    paddingHorizontal: spacing[3],
    paddingBottom: Platform.OS === 'ios' ? 28 : 12,
  },
  btnRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing[2],
  },
  navBtn: {
    paddingHorizontal: spacing[4], paddingVertical: spacing[3],
    borderRadius: radius.lg, minWidth: 80, minHeight: minTouchTarget,
    alignItems: 'center', justifyContent: 'center',
  },
  navBtnText: { fontSize: fontSize.md, fontWeight: '700' },
  completeBtn: {
    flex: 1, paddingVertical: spacing[3], minHeight: minTouchTarget, borderRadius: radius.lg,
    alignItems: 'center', justifyContent: 'center',
  },
  completeBtnDisabled: { opacity: 0.4 },
  completeBtnText:     { fontSize: fontSize.md, fontWeight: '700', color: '#fff' },
  completedBtn: {
    flex: 1, paddingVertical: spacing[3], minHeight: minTouchTarget, borderRadius: radius.lg,
    alignItems: 'center', justifyContent: 'center', backgroundColor: status.success + '22',
    borderWidth: 1, borderColor: status.success,
  },
  completedBtnText: { fontSize: fontSize.md, fontWeight: '700', },
});
