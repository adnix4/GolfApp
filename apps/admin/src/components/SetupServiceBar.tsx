/**
 * Top of the organizer's Events / Leagues page: the "Have GFP set this up"
 * offer (when the Super Admin has switched it on) and the org's requests of
 * that kind with their progress. Organizers only; inside a support session
 * the Super Admin sees the requests but not the offer.
 */
import { useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme } from '@gfp/ui';
import { formatCentsShort } from '@gfp/shared-types';
import { fontSize, radius, spacing } from '@gfp/theme';
import { useAuth } from '@/lib/auth';
import { setupRequestsApi, type SetupKind, type SetupRequest } from '@/lib/api';
import { setupKeys, useSetupOffer, useSetupRequests } from '@/lib/queries';
import { SETUP_STATUS_LABELS, setupPaymentLine, visibleSetupRequests } from '@/lib/setupForm';
import { confirmAction } from '@/lib/confirmAction';
import { alertFailure } from '@/lib/dialog';
import { SetupRequestModal } from '@/components/SetupRequestModal';

export function SetupServiceBar({ kind }: { kind: SetupKind }) {
  const theme  = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const organizer = user?.role === 'OrgAdmin';
  const offerQuery = useSetupOffer(organizer && !user?.support);
  const requests   = useSetupRequests(organizer);
  const [open, setOpen]     = useState(false);
  const [payFor, setPayFor] = useState<SetupRequest | null>(null);

  if (!organizer) return null;
  const offer = offerQuery.data?.[kind === 'Event' ? 'event' : 'league'] ?? null;
  const rows  = visibleSetupRequests(requests.data ?? [], kind);
  if (!offer && rows.length === 0) return null;

  const refresh = () => queryClient.invalidateQueries({ queryKey: setupKeys.requests });
  const noun = kind === 'Event' ? 'event' : 'league';

  function withdraw(r: SetupRequest) {
    confirmAction(
      'Withdraw this request?',
      `“${r.title}” hasn't been paid for. Withdraw it if you no longer want the GFP team to set it up.`,
      async () => {
        try { await setupRequestsApi.cancel(r.id); await refresh(); }
        catch (e) { alertFailure("Couldn't withdraw the request", e); }
      },
      'Withdraw',
      { destructive: true },
    );
  }

  return (
    <View style={styles.wrap}>
      {offer && !user?.support && (
        <Pressable accessibilityRole="button"
          accessibilityLabel={`Have GFP set up your ${noun} for ${formatCentsShort(offer.priceCents)}`}
          style={[styles.offer, { borderColor: theme.colors.accent }]}
          onPress={() => { setPayFor(null); setOpen(true); }}
        >
          <Text style={[styles.offerLead, { color: theme.colors.primary }]}>
            Short on time? Have GFP set up your {noun} — {formatCentsShort(offer.priceCents)}
          </Text>
          <Text style={[styles.offerSub, { color: theme.mutedText }]}>
            Tell us what you need and our team builds it for you. →
          </Text>
        </Pressable>
      )}

      {rows.map(r => (
        <View key={r.id} style={[styles.row, { borderColor: theme.colors.accent }]}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowName, { color: theme.colors.primary }]}>
              Setup request: {r.title}
            </Text>
            <Text style={[styles.rowMeta, { color: theme.mutedText }]}>
              {SETUP_STATUS_LABELS[r.status]} · {setupPaymentLine(r)}
            </Text>
          </View>
          {r.status === 'AwaitingPayment' && (
            <>
              {offerQuery.data?.cardPaymentAvailable && !user?.support && (
                <RowButton label="Pay now" onPress={() => { setPayFor(r); setOpen(true); }} primary />
              )}
              <RowButton label="Withdraw" onPress={() => withdraw(r)} />
            </>
          )}
          {r.status === 'Completed' && (r.eventId || r.leagueId) && (
            <RowButton label="Open" primary onPress={() =>
              router.push((r.eventId ? `/(app)/events/${r.eventId}` : `/(app)/leagues/${r.leagueId}`) as never)} />
          )}
        </View>
      ))}

      {open && (offer || payFor) && (
        <SetupRequestModal
          visible={open}
          kind={kind}
          offer={offer ?? { priceCents: payFor!.priceCents, description: null }}
          cardPaymentAvailable={!!offerQuery.data?.cardPaymentAvailable}
          payFor={payFor}
          onClose={() => { setOpen(false); setPayFor(null); }}
          onChanged={refresh}
        />
      )}
    </View>
  );
}

function RowButton({ label, onPress, primary }: { label: string; onPress: () => void; primary?: boolean }) {
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="button" onPress={onPress}
      style={[styles.btn, { borderColor: theme.colors.primary }, primary && { backgroundColor: theme.colors.primary }]}>
      <Text style={[styles.btnText, { color: primary ? theme.buttonLabel : theme.colors.primary }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap:       { paddingHorizontal: spacing[4], paddingTop: spacing[3], gap: spacing[2] },
  offer:      { borderWidth: 1, borderStyle: 'dashed', borderRadius: radius.lg, padding: spacing[3], backgroundColor: '#fff' },
  offerLead:  { fontSize: fontSize.md, fontWeight: '800' },
  offerSub:   { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  row:        { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing[2], borderWidth: 1, borderRadius: radius.lg, padding: spacing[3], backgroundColor: '#fff' },
  rowName:    { fontSize: fontSize.md, fontWeight: '700' },
  rowMeta:    { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  btn:        { borderWidth: 1, borderRadius: radius.md, paddingVertical: spacing[1], paddingHorizontal: spacing[3] },
  btnText:    { fontSize: fontSize.sm, fontWeight: '700' },
});
