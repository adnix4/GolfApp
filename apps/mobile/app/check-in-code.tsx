import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useTheme, useClasses, Heading, LiveRegion } from '@gfp/ui';
import { CheckInQr } from '@/components/CheckInCode';
import { useSession } from '@/lib/session';
import { useMaxBrightness } from '@/lib/useMaxBrightness';
import { fontSize, minTouchTarget, spacing } from '@gfp/theme';

/**
 * The golfer's check-in code, for staff to scan on arrival (problemList QR1).
 * It comes from the saved session, so it shows with no signal.
 */
export default function CheckInCodeScreen() {
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const { session } = useSession();
  useMaxBrightness();

  // With no history (a reload on the web build) the scorer's own start page decides.
  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/'));

  if (!session) return null;
  const { player, team, event } = session;

  return (
    <SafeAreaView style={c.screen}>
      <View style={[styles.header, { backgroundColor: theme.colors.surface }]}>
        <Pressable onPress={goBack} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={24} color={theme.colors.primary} />
        </Pressable>
        <Heading level={1} style={[styles.headerTitle, { color: theme.colors.primary }]}>Check-In Code</Heading>
        <View style={styles.back} />
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <Heading level={2} style={[styles.name, { color: theme.colors.primary }]}>
          {player.firstName} {player.lastName}
        </Heading>
        <Text style={[styles.sub, { color: theme.mutedText }]}>{team ? `${team.name} · ${event.name}` : event.name}</Text>

        {/* Staff's scan reaches this phone live, so the screen changes as it happens. */}
        <LiveRegion message={player.isCheckedIn ? "You're checked in" : null} style={styles.status}>
          {player.isCheckedIn ? (
            <Text style={[styles.done, { color: theme.statusText.success }]}>✓ You're checked in</Text>
          ) : player.checkInCode ? (
            <>
              <CheckInQr code={player.checkInCode} />
              <Text style={[styles.sub, { color: theme.mutedText }]}>Show this to staff when you arrive.</Text>
            </>
          ) : (
            <Text style={[styles.sub, { color: theme.mutedText }]}>Give staff your name to check in.</Text>
          )}
        </LiveRegion>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header:      { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#e0e0e0', paddingHorizontal: spacing[2] },
  back:        { width: minTouchTarget, height: minTouchTarget, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: fontSize.xl, fontWeight: '700' },
  body:        { padding: spacing[6], gap: spacing[2], alignItems: 'center' },
  name:        { fontSize: fontSize.title, fontWeight: '800', textAlign: 'center' },
  sub:         { fontSize: fontSize.md, textAlign: 'center', lineHeight: 20 },
  status:      { marginTop: spacing[5], gap: spacing[4], alignItems: 'center' },
  done:        { fontSize: fontSize.title, fontWeight: '800', textAlign: 'center' },
});
