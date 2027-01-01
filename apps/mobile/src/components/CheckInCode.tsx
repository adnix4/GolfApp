import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';
import QRCode from 'react-native-qrcode-svg';
import { useTheme } from '@gfp/ui';
import { useSession } from '@/lib/session';
import { fontSize, minTouchTarget, radius, spacing } from '@gfp/theme';

/**
 * A golfer's check-in QR. Event staff scan it on the admin's Scan tab; it does
 * nothing when the golfer, or anyone not signed in as staff, scans it (QR1).
 */
export function CheckInQr({ code, size = 260 }: { code: string; size?: number }) {
  return (
    <View style={styles.qr} accessible accessibilityRole="image" accessibilityLabel="Your check-in QR code">
      <QRCode value={code} size={size} ecl="M" backgroundColor="#ffffff" color="#000000" />
    </View>
  );
}

/** Opens the check-in code. Hidden once checked in, and when the event is over. */
export function CheckInCodeButton({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme  = useTheme();
  const router = useRouter();
  const { session } = useSession();

  if (!session?.player.checkInCode || session.player.isCheckedIn) return null;
  if (session.event.status === 'Completed' || session.event.status === 'Cancelled') return null;

  return (
    <Pressable
      onPress={() => router.push('/check-in-code')}
      style={({ pressed }) => [styles.btn, { borderColor: theme.colors.primary, opacity: pressed ? 0.65 : 1 }, style]}
      accessibilityRole="button"
    >
      <Text style={[styles.btnText, { color: theme.colors.primary }]}>Show Check-In Code</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // White all round: scanners need the margin.
  qr:      { backgroundColor: '#fff', padding: spacing[5], borderRadius: radius.xl, alignSelf: 'center' },
  btn:     { borderWidth: 1.5, borderRadius: radius.lg, minHeight: minTouchTarget, alignItems: 'center', justifyContent: 'center', paddingVertical: spacing[3], paddingHorizontal: spacing[4], alignSelf: 'stretch' },
  btnText: { fontSize: fontSize.lg, fontWeight: '700' },
});
