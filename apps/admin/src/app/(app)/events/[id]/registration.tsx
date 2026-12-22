import { useState, useEffect, useCallback } from 'react';
import {
  View, Text, Pressable, FlatList, Modal, TextInput,
  StyleSheet, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useEventDetail } from '@/lib/eventContext';
import { useTeamList, usePlayerList } from '@/lib/queries';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { eventsApi, teamsApi, playersApi, type Team, type Player } from '@/lib/api';
import { useResponsive } from '@/lib/responsive';
import { confirmAction } from '@/lib/confirmAction';
import {
  isCheckedIn as statusIsCheckedIn, checkInConfirmCopy, cardlessHint,
  canCheckInWholeTeam, golfersWithoutCard,
} from '@/lib/checkIn';
import { AddCardModal, cardCaptureEnabled } from '@/components/AddCardModal';
import { formatTime, digitsOnly, fmtPhoneInput, validateGolfer, toPlayerInput } from '@gfp/shared-types';
import { fontSize, radius, spacing, status, neutral, readableTextOn } from '@gfp/theme';

type Filter = 'all' | 'pending' | 'checked_in';

export default function RegistrationScreen() {
  const { id }   = useLocalSearchParams<{ id: string }>();
  const theme    = useTheme();
  const c        = useClasses();

  const { isMobile, pagePadding } = useResponsive();

  const teamList   = useTeamList(id);
  const playerList = usePlayerList(id);
  const { items: teams, setItems: setTeams } = teamList;
  // Guests are the team-less attendees — they never appear on a roster.
  const guests     = playerList.items.filter(p => p.registrationType === 'Attendee');
  const setPlayers = playerList.setItems;
  const loading    = teamList.loading || playerList.loading;
  const { refetch: refetchTeams }   = teamList;
  const { refetch: refetchPlayers } = playerList;
  const load = useCallback(async () => {
    setError(null);
    await Promise.all([refetchTeams(), refetchPlayers()]);
  }, [refetchTeams, refetchPlayers]);
  const { event } = useEventDetail();
  const eventStatus = event.status;
  // A free event has no fee state worth showing (D16) — without this the screen
  // offers "Mark All Paid", which records a 0 that every reader treats as
  // unpaid, so the button never resolves.
  // Fee lives in the raw event config — EventDetail has no typed field.
  const fee = event.config?.entryFeeCents;
  const entryFeeCents = typeof fee === 'number' ? fee : null;
  const [actionError, setError] = useState<string | null>(null);
  const loadError = teamList.error ?? playerList.error;
  const error = actionError
    ?? (loadError ? (loadError.message || 'Failed to load teams.') : null);
  const [filter,  setFilter]  = useState<Filter>('all');
  const [busy,       setBusy]       = useState<Record<string, boolean>>({});
  const [walkUpOpen, setWalkUpOpen] = useState(false);
  // Capturing a card at the desk is what stops a checked-in golfer bidding all
  // evening against a charge that can never land.
  const [cardFor, setCardFor] = useState<Player | null>(null);

  // Check-in is Active/Scoring only server-side; without the event status this
  // screen would render Check In buttons that 400 once the round ends.
  const checkInOpen = eventStatus === 'Active' || eventStatus === 'Scoring';

  async function handleCheckIn(teamId: string) {
    setBusy(b => ({ ...b, [teamId + '_ci']: true }));
    setError(null);
    try {
      const updated = await teamsApi.checkIn(id, teamId);
      setTeams(prev => prev.map(t => t.id === teamId ? updated : t));
    } catch (e: any) { setError(e.message ?? 'Check-in failed.'); }
    finally { setBusy(b => ({ ...b, [teamId + '_ci']: false })); }
  }

  // Guests have no team, so there is no team status to promote — just merge.
  async function checkInGuest(guest: Player) {
    setBusy(b => ({ ...b, [guest.id + '_ci']: true }));
    setError(null);
    try {
      const updated = await playersApi.checkIn(id, guest.id);
      setPlayers(prev => prev.map(g => g.id === updated.id ? updated : g));
    } catch (e: any) { setError(e.message ?? 'Check-in failed.'); }
    finally { setBusy(b => ({ ...b, [guest.id + '_ci']: false })); }
  }

  // Per-golfer check-in. The server promotes the team to Complete once the last
  // golfer is in, so the team status below repaints from the merged player.
  async function checkInGolfer(player: Player) {
    setBusy(b => ({ ...b, [player.id + '_ci']: true }));
    setError(null);
    try {
      const updated = await playersApi.checkIn(id, player.id);
      setTeams(prev => prev.map(t => {
        if (t.id !== player.teamId) return t;
        const players = t.players.map(p => p.id === updated.id ? updated : p);
        return {
          ...t,
          players,
          checkInStatus: players.every(p => statusIsCheckedIn(p.checkInStatus))
            ? 'Complete'
            : t.checkInStatus,
        };
      }));
    } catch (e: any) { setError(e.message ?? 'Check-in failed.'); }
    finally { setBusy(b => ({ ...b, [player.id + '_ci']: false })); }
  }

  // Per-golfer fee (D11). This is the cash actually handed over at the desk, so
  // EventStaff can record it; the roster-wide "Mark All Paid" below stays
  // OrgAdmin. Updates the team's playersPaid count so the pill repaints.
  async function markGolferPaid(player: Player) {
    setBusy(b => ({ ...b, [player.id + '_fee']: true }));
    setError(null);
    try {
      const updated = await playersApi.markFeePaid(id, player.id);
      setTeams(prev => prev.map(t => {
        if (t.id !== player.teamId) return t;
        const players = t.players.map(p => p.id === updated.id ? updated : p);
        return {
          ...t,
          players,
          playersPaid: players.filter(p => p.entryFeePaidCents > 0).length,
        };
      }));
    } catch (e: any) { setError(e.message ?? 'Failed to record the fee.'); }
    finally { setBusy(b => ({ ...b, [player.id + '_fee']: false })); }
  }

  async function handleMarkPaid(teamId: string) {
    setBusy(b => ({ ...b, [teamId + '_fee']: true }));
    try {
      const updated = await teamsApi.markFeePaid(id, teamId);
      setTeams(prev => prev.map(t => t.id === teamId ? updated : t));
    } catch (e: any) { setError(e.message ?? 'Failed to mark fee paid.'); }
    finally { setBusy(b => ({ ...b, [teamId + '_fee']: false })); }
  }

  const filtered = teams.filter(t =>
    filter === 'all'        ? true :
    filter === 'pending'    ? !statusIsCheckedIn(t.checkInStatus) :
    /* checked_in */          statusIsCheckedIn(t.checkInStatus),
  );

  const checkedIn   = teams.filter(t => statusIsCheckedIn(t.checkInStatus)).length;
  // Fees are per golfer — count paid golfers across all rosters.
  const golfersPaid  = teams.reduce((n, t) => n + t.playersPaid, 0);
  const golfersTotal = teams.reduce((n, t) => n + t.players.length, 0);
  // Nothing to collect — hide every fee affordance rather than show a state
  // that can never resolve.
  const hasEntryFee  = (entryFeeCents ?? 0) > 0;

  return (
    <View style={styles.page}>
      {/* Walk-up modal */}
      <WalkUpModal
        visible={walkUpOpen}
        eventId={id}
        onClose={() => setWalkUpOpen(false)}
        onRegistered={team => { setTeams(prev => [...prev, team]); setWalkUpOpen(false); }}
        onGuestRegistered={guest => { setPlayers(prev => [...prev, guest]); setWalkUpOpen(false); }}
      />

      {/* Header */}
      <View style={[styles.header, { paddingHorizontal: pagePadding }]}>
        <Heading level={1} style={c.title}>
          Registration
        </Heading>
        <View style={{ flexDirection: 'row', gap: spacing[2] }}>
          <Pressable accessibilityRole="button"
            onPress={() => setWalkUpOpen(true)}
            style={[styles.walkUpBtn, { backgroundColor: theme.colors.action }]}
          >
            <Text style={[styles.walkUpBtnText, { color: theme.ctaLabel }]}>+ Walk-Up</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={load} style={styles.refreshBtn} accessibilityLabel="Refresh">
            <Text style={[styles.refreshText, { color: theme.mutedText }]}>↻ Refresh</Text>
          </Pressable>
        </View>
      </View>

      {/* Stats strip */}
      {!loading && (
        <View style={[
          styles.statsRow,
          { backgroundColor: theme.colors.surface, paddingHorizontal: pagePadding },
          isMobile && styles.statsRowMobile,
        ]}>
          <StatChip label="Total"      value={teams.length}              color={theme.colors.primary} style={isMobile ? styles.statHalf : undefined} />
          {/* StatChip draws its value in `color`: text tokens, not the status fills. */}
          <StatChip label="Checked In" value={checkedIn}                 color={status.successText}          style={isMobile ? styles.statHalf : undefined} />
          {hasEntryFee && (
            <StatChip label={`Golfers Paid (of ${golfersTotal})`} value={golfersPaid} color={status.infoText} style={isMobile ? styles.statHalf : undefined} />
          )}
          <StatChip label="Pending"    value={teams.length - checkedIn}  color={status.warningText}          style={isMobile ? styles.statHalf : undefined} />
        </View>
      )}

      {/* Filter tabs */}
      <View accessibilityRole="tablist" style={[styles.filterRow, { borderBottomColor: '#e0e0e0' }]}>
        {(['all', 'pending', 'checked_in'] as Filter[]).map(f => (
          <Pressable accessibilityRole="tab" aria-selected={filter === f}
            key={f}
            onPress={() => setFilter(f)}
            style={[styles.filterBtn, filter === f && { borderBottomColor: theme.colors.primary }]}
          >
            <Text style={[
              styles.filterText,
              { color: filter === f ? theme.colors.primary : theme.mutedText },
              filter === f && { fontWeight: '700' },
            ]}>
              {f === 'all' ? 'All' : f === 'pending' ? 'Pending' : 'Checked In'}
            </Text>
          </Pressable>
        ))}
      </View>

      {error && (
        <View style={[c.errorBox, styles.errorBox]}>
          <Text style={c.errorText}>{error}</Text>
        </View>
      )}

      {loading ? (
        <View style={c.center}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      ) : filtered.length === 0 ? (
        <ScrollView contentContainerStyle={styles.list}>
          <View style={c.center}>
            <Text style={c.emptyText}>No teams match this filter.</Text>
          </View>
          <GuestsSection
            guests={guests} checkInOpen={checkInOpen} busy={busy}
            onCheckIn={checkInGuest} theme={theme}
          />
        </ScrollView>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={t => t.id}
          contentContainerStyle={styles.list}
          ListFooterComponent={
            <GuestsSection
              guests={guests} checkInOpen={checkInOpen} busy={busy}
              onCheckIn={checkInGuest} theme={theme}
            />
          }
          renderItem={({ item: team }) => {
            const isCheckedIn = statusIsCheckedIn(team.checkInStatus);
            // The whole-team fast path is only offered when nobody on the roster
            // is cardless — a cardless check-in carries a collection risk the
            // organizer must accept per golfer, not in bulk.
            const cardless      = golfersWithoutCard(team.players);
            const canCheckInAll = canCheckInWholeTeam(team.players);
            return (
              <View style={[styles.card, { borderColor: '#e8e8e8' }]}>
                <View style={styles.cardTop}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.teamName, { color: theme.colors.primary }]}>{team.name}</Text>
                    <Text style={[styles.meta, { color: theme.mutedText }]}>
                      {team.players.length} player{team.players.length !== 1 ? 's' : ''}
                      {team.startingHole ? ` · Hole ${team.startingHole}` : ''}
                      {team.teeTime ? ` · ${formatTime(team.teeTime)}` : ''}
                    </Text>
                  </View>
                  <View style={[
                    styles.statusBadge,
                    { backgroundColor: isCheckedIn ? status.active : status.warning },
                  ]}>
                    <Text style={[styles.statusText, { color: readableTextOn(isCheckedIn ? status.active : status.warning) }]}>
                      {isCheckedIn ? 'Checked In' : 'Pending'}
                    </Text>
                  </View>
                </View>

                <View style={styles.cardActions}>
                  {/* Fee status — per golfer; the button marks the whole roster
                      paid. Suppressed entirely on a free event (D16). */}
                  {!hasEntryFee ? null : team.entryFeePaid ? (
                    <View style={[styles.pill, { borderColor: status.success }]}>
                      <Text style={[styles.pillText, { color: theme.statusText.success }]}>✓ Fees Paid</Text>
                    </View>
                  ) : (
                    <>
                      {/* Always show the count, including 0 — hiding it at zero
                          left a team with an unpaid roster looking identical to
                          one with no fee at all. */}
                      <View style={[styles.pill, { borderColor: status.warning }]}>
                        <Text style={[styles.pillText, { color: theme.statusText.warning }]}>
                          {team.playersPaid}/{team.players.length} paid
                        </Text>
                      </View>
                      <Pressable accessibilityRole="button" accessibilityLabel="Mark All Paid"
                        onPress={() => handleMarkPaid(team.id)}
                        disabled={busy[team.id + '_fee']}
                        style={[styles.actionBtn, { borderColor: '#2980b9' }]}
                      >
                        {busy[team.id + '_fee']
                          ? <ActivityIndicator size="small" color="#2980b9" />
                          : <Text style={[styles.actionBtnText, { color: theme.statusText.info }]}>Mark All Paid</Text>}
                      </Pressable>
                    </>
                  )}

                  {/* Whole-team check-in — only when no golfer is cardless */}
                  {checkInOpen && !isCheckedIn && canCheckInAll && (
                    <Pressable accessibilityRole="button" accessibilityLabel="Check In Team"
                      onPress={() => handleCheckIn(team.id)}
                      disabled={busy[team.id + '_ci']}
                      style={[styles.actionBtn, { borderColor: theme.colors.action, backgroundColor: theme.colors.action }]}
                    >
                      {busy[team.id + '_ci']
                        ? <ActivityIndicator size="small" color={theme.ctaLabel} />
                        : <Text style={[styles.actionBtnText, { color: theme.ctaLabel }]}>Check In Team</Text>}
                    </Pressable>
                  )}
                </View>

                {/* Why the team button is missing — otherwise the organizer just
                    sees it on some teams and not others with no explanation. */}
                {checkInOpen && !isCheckedIn && !canCheckInAll && team.players.length > 0 && (
                  <Text style={[styles.cardlessHint, { color: theme.mutedText }]}>
                    {cardlessHint(cardless.length, team.players.length)}
                  </Text>
                )}

                {/* Roster — per-golfer check-in */}
                {team.players.length > 0 && (
                  <View style={styles.roster}>
                    {team.players.map(player => {
                      const golferIn = statusIsCheckedIn(player.checkInStatus);
                      const name = `${player.firstName} ${player.lastName}`.trim();
                      return (
                        <View key={player.id} style={styles.golferRow}>
                          <Text style={[styles.golferName, { color: theme.colors.primary }]} numberOfLines={1}>
                            {name}
                          </Text>
                          {player.hasPaymentMethod ? (
                            <Text style={[styles.cardTag, { color: theme.statusText.success }]}>✓ card</Text>
                          ) : cardCaptureEnabled ? (
                            // Tap the warning to key the card in at the desk.
                            <Pressable accessibilityRole="button" accessibilityLabel={`Add card for ${name}`} onPress={() => setCardFor(player)}>
                              <Text style={[styles.cardTag, styles.cardTagAction, { color: theme.statusText.warning }]}>
                                ⚠ add card
                              </Text>
                            </Pressable>
                          ) : (
                            <Text style={[styles.cardTag, { color: theme.statusText.warning }]}>⚠ no card</Text>
                          )}
                          {/* Cash/check taken at the desk — one golfer (D11).
                              Hidden on free events, same rule as the team row. */}
                          {hasEntryFee && (
                            player.entryFeePaidCents > 0 ? (
                              <Text style={[styles.cardTag, { color: theme.statusText.success }]}>✓ paid</Text>
                            ) : (
                              <Pressable accessibilityRole="button" accessibilityLabel={`Take fee from ${name}`}
                                onPress={() => confirmAction(
                                  'Record entry fee?',
                                  `Mark ${name} as having paid the entry fee in cash or by check. `
                                  + 'This records only this golfer, not the rest of the team.',
                                  () => markGolferPaid(player),
                                  'Record Payment',
                                  // A payment check: always asks.
                                  { payment: true },
                                )}
                                disabled={busy[player.id + '_fee']}
                                style={[styles.golferBtn, { borderColor: '#2980b9' }]}
                              >
                                {busy[player.id + '_fee']
                                  ? <ActivityIndicator size="small" color="#2980b9" />
                                  : <Text style={[styles.golferBtnText, { color: theme.statusText.info }]}>Take Fee</Text>}
                              </Pressable>
                            )
                          )}
                          {golferIn ? (
                            <Text style={[styles.golferDone, { color: theme.statusText.success }]}>Checked In</Text>
                          ) : !checkInOpen ? (
                            <Text style={[styles.golferDone, { color: theme.mutedText }]}>Pending</Text>
                          ) : (
                            <Pressable accessibilityRole="button" accessibilityLabel={`Check in ${name}`}
                              onPress={() => {
                                const c = checkInConfirmCopy(name, player.hasPaymentMethod);
                                confirmAction(c.title, c.message, () => checkInGolfer(player), c.confirmText, c.dialog);
                              }}
                              disabled={busy[player.id + '_ci']}
                              style={[styles.golferBtn, { borderColor: theme.colors.action }]}
                            >
                              {busy[player.id + '_ci']
                                ? <ActivityIndicator size="small" color={theme.colors.action} />
                                : <Text style={[styles.golferBtnText, { color: theme.actionText }]}>Check In</Text>}
                            </Pressable>
                          )}
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            );
          }}
        />
      )}

      {cardFor && (
        <AddCardModal
          visible
          eventId={id}
          playerId={cardFor.id}
          playerName={`${cardFor.firstName} ${cardFor.lastName}`.trim()}
          onClose={() => setCardFor(null)}
          onSaved={load}
        />
      )}
    </View>
  );
}

// ── GUESTS ────────────────────────────────────────────────────────────────────
//
// Non-golfers registered so they can bid. They have no team, so they appear
// nowhere in the roster list above — without this section they could never be
// checked in, and check-in is precisely what lets a cardless guest bid.

interface GuestsSectionProps {
  guests:      Player[];
  checkInOpen: boolean;
  busy:        Record<string, boolean>;
  onCheckIn:   (guest: Player) => void;
  theme:       ReturnType<typeof useTheme>;
}

function GuestsSection({ guests, checkInOpen, busy, onCheckIn, theme }: GuestsSectionProps) {
  if (guests.length === 0) return null;

  return (
    <View style={[styles.card, { borderColor: '#e8e8e8' }]}>
      <Text style={[styles.teamName, { color: theme.colors.primary }]}>
        Guests ({guests.length})
      </Text>
      <Text style={[styles.meta, { color: theme.mutedText }]}>
        Not playing — auction bidding only
      </Text>

      <View style={styles.roster}>
        {guests.map(guest => {
          const guestIn = statusIsCheckedIn(guest.checkInStatus);
          const name    = `${guest.firstName} ${guest.lastName}`.trim();
          return (
            <View key={guest.id} style={styles.golferRow}>
              <Text style={[styles.golferName, { color: theme.colors.primary }]} numberOfLines={1}>
                {name}
              </Text>
              <Text style={[
                styles.cardTag,
                { color: guest.hasPaymentMethod ? theme.statusText.success : theme.statusText.warning },
              ]}>
                {guest.hasPaymentMethod ? '✓ card' : '⚠ no card'}
              </Text>
              {guestIn ? (
                <Text style={[styles.golferDone, { color: theme.statusText.success }]}>Checked In</Text>
              ) : !checkInOpen ? (
                <Text style={[styles.golferDone, { color: theme.mutedText }]}>Pending</Text>
              ) : (
                <Pressable accessibilityRole="button" accessibilityLabel={`Check in ${name}`}
                  onPress={() => {
                    const c = checkInConfirmCopy(name, guest.hasPaymentMethod);
                    confirmAction(c.title, c.message, () => onCheckIn(guest), c.confirmText, c.dialog);
                  }}
                  disabled={busy[guest.id + '_ci']}
                  style={[styles.golferBtn, { borderColor: theme.colors.action }]}
                >
                  {busy[guest.id + '_ci']
                    ? <ActivityIndicator size="small" color={theme.colors.action} />
                    : <Text style={[styles.golferBtnText, { color: theme.actionText }]}>Check In</Text>}
                </Pressable>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

// ── WALK-UP MODAL ─────────────────────────────────────────────────────────────

interface WalkUpModalProps {
  visible:          boolean;
  eventId:          string;
  onClose:          () => void;
  onRegistered:     (team: Team) => void;
  onGuestRegistered:(guest: Player) => void;
}

function WalkUpModal({ visible, eventId, onClose, onRegistered, onGuestRegistered }: WalkUpModalProps) {
  const theme = useTheme();
  const c = useClasses();
  const [firstName, setFirstName] = useState('');
  const [lastName,  setLastName]  = useState('');
  const [email,     setEmail]     = useState('');
  const [phone,     setPhone]     = useState('');
  const [teamName,  setTeamName]  = useState('');
  const [handicap,  setHandicap]  = useState('');
  const [isGuest,   setIsGuest]   = useState(false);
  const [saving,    setSaving]    = useState(false);
  const [err,       setErr]       = useState<string | null>(null);
  const [enabling,  setEnabling]  = useState(false);

  // An Active event only takes new teams when walk-ups are switched on
  // (config.allowWalkUps; the API enforces it). Offer the switch right here so
  // the check-in desk isn't sent off to Settings mid-line. Guests aren't gated.
  const { event, setEvent } = useEventDetail();
  const walkUpsOff = event.status === 'Active' && !(event.config as { allowWalkUps?: boolean })?.allowWalkUps;
  const blocked    = walkUpsOff && !isGuest;

  // With walk-ups off the only thing this window can add is a guest, so start
  // there. Set once per opening, not on every render, so the organizer can
  // still untick it (the notice below then offers to turn walk-ups on).
  useEffect(() => {
    if (visible) setIsGuest(walkUpsOff);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only on open; walkUpsOff flipping mid-form must not undo the organizer's choice
  }, [visible]);

  async function enableWalkUps() {
    setEnabling(true); setErr(null);
    try { setEvent(await eventsApi.update(eventId, { config: { allowWalkUps: true } })); }
    catch (e: any) { setErr(e.message ?? 'Could not turn on walk-ups.'); }
    finally { setEnabling(false); }
  }

  function reset() {
    setFirstName(''); setLastName(''); setEmail(''); setPhone('');
    setTeamName(''); setHandicap(''); setIsGuest(false); setErr(null);
  }

  function handleClose() { reset(); onClose(); }

  async function handleSubmit() {
    // Same fields and rules as every other registration form
    // (packages/shared-types/src/registration.ts); desk entry, so phone is optional.
    const golfer = { firstName, lastName, email, phone, handicap: isGuest ? '' : handicap };
    const problem = validateGolfer(golfer);
    if (problem) { setErr(problem); return; }
    const player = toPlayerInput(golfer);
    setSaving(true); setErr(null);
    try {
      if (isGuest) {
        // A guest is not playing, so they get no team — which keeps them off the
        // leaderboard, out of pairings, and out of the check-in counts that gate
        // Open Scoring. They still become a player row so they can bid.
        const guest = await playersApi.add(eventId, {
          firstName: player.firstName,
          lastName:  player.lastName,
          email:     player.email,
          ...(player.phone ? { phone: player.phone } : {}),
          isAttendee: true,
        });
        reset();
        onGuestRegistered(guest);
        return;
      }
      const name = teamName.trim() || `${lastName.trim()} Walk-up`;
      const { team } = await teamsApi.registerTeam(eventId, { teamName: name, players: [player] });
      reset();
      onRegistered(team);
    } catch (e: any) {
      setErr(e.message ?? 'Registration failed.');
    } finally { setSaving(false); }
  }

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={handleClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.modalOverlay}>
        <View style={[styles.modalCard, { backgroundColor: '#fff' }]}>
          <View style={styles.modalHeader}>
            <Heading level={2} style={[styles.modalTitle, { color: theme.colors.primary }]}>
              {isGuest ? 'Add Guest' : 'Walk-Up Registration'}
            </Heading>
            <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={handleClose} style={styles.modalClose}>
              <Text style={{ fontSize: fontSize.xxl, color: theme.mutedText }}>✕</Text>
            </Pressable>
          </View>

          <ScrollView style={{ maxHeight: 420 }} keyboardShouldPersistTaps="handled">
            <Pressable
              onPress={() => setIsGuest(v => !v)}
              style={styles.guestToggleRow}
              accessibilityRole="checkbox"
              aria-checked={isGuest}
            >
              <View style={[
                styles.guestCheckbox,
                { borderColor: theme.colors.action },
                isGuest && { backgroundColor: theme.colors.action },
              ]}>
                {isGuest && <Text style={[styles.guestCheckboxTick, { color: theme.ctaLabel }]}>✓</Text>}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.guestToggleLabel, { color: theme.colors.primary }]}>
                  Guest — not playing
                </Text>
                <Text style={[styles.guestToggleHint, { color: theme.mutedText }]}>
                  Spouse, sponsor, or banquet guest. They can bid in the auction but
                  won't join a team, appear on the leaderboard, or be charged an entry fee.
                </Text>
              </View>
            </Pressable>

            {walkUpsOff && isGuest && (
              <Text style={[styles.guestToggleHint, { color: theme.mutedText, marginBottom: spacing[3] }]}>
                Walk-up registration is off, so this adds a guest. Untick Guest to add a golfer.
              </Text>
            )}

            {blocked && (
              <View style={styles.walkUpOffBox}>
                <Text style={styles.walkUpOffText}>
                  Walk-up registration is off for this event, so new teams can't be added while
                  it's Active. Guests can still be added.
                </Text>
                <Pressable
                  onPress={enableWalkUps}
                  disabled={enabling}
                  style={[styles.walkUpOffBtn, { backgroundColor: theme.colors.primary }, enabling && { opacity: 0.6 }]}
                  accessibilityRole="button"
                >
                  {enabling
                    ? <ActivityIndicator size="small" color={theme.buttonLabel} />
                    : <Text style={[styles.walkUpOffBtnText, { color: theme.buttonLabel }]}>Turn on walk-ups</Text>}
                </Pressable>
              </View>
            )}

            <LabeledInput label="First Name *" value={firstName} onChangeText={setFirstName} placeholder="Jane" />
            <LabeledInput label="Last Name *"  value={lastName}  onChangeText={setLastName}  placeholder="Smith" />
            <LabeledInput label="Email *"      value={email}     onChangeText={setEmail}     placeholder="jane@example.com" keyboardType="email-address" autoCapitalize="none" />
            <LabeledInput label="Phone"        value={phone}     onChangeText={v => setPhone(fmtPhoneInput(digitsOnly(v)))} placeholder="(555) 867-5309 — optional" keyboardType="phone-pad" />
            {!isGuest && (
              <>
                <LabeledInput label="Team Name"    value={teamName}  onChangeText={setTeamName}  placeholder={lastName.trim() ? `${lastName.trim()} Walk-up` : 'Auto-filled from last name'} />
                <LabeledInput label="Handicap"     value={handicap}  onChangeText={setHandicap}  placeholder="e.g. 12 — optional" keyboardType="decimal-pad" />
              </>
            )}
          </ScrollView>

          {err && <Text style={[styles.modalErr, { color: theme.statusText.danger }]}>{err}</Text>}

          <View style={c.formActions}>
            <Pressable accessibilityRole="button" onPress={handleClose} style={styles.modalCancel}>
              <Text style={[styles.modalCancelText, { color: theme.mutedText }]}>Cancel</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Register"
              onPress={handleSubmit}
              disabled={saving || blocked}
              style={[styles.modalSubmit, { backgroundColor: theme.colors.action }, blocked && { opacity: 0.5 }]}
            >
              {saving
                ? <ActivityIndicator size="small" color={theme.ctaLabel} />
                : <Text style={[styles.modalSubmitText, { color: theme.ctaLabel }]}>Register</Text>}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function LabeledInput({ label, ...props }: { label: string } & React.ComponentProps<typeof TextInput>) {
  return (
    <View style={styles.inputRow}>
      <Text style={styles.inputLabel}>{label}</Text>
      <TextInput style={styles.textInput} placeholderTextColor={neutral.placeholder} {...props} />
    </View>
  );
}

function StatChip({ label, value, color, style }: { label: string; value: number; color: string; style?: object }) {
  const theme = useTheme();
  return (
    <View style={[styles.statChip, style]}>
      <Text style={[styles.statValue, { color }]}>{value}</Text>
      <Text style={[styles.statLabel, { color: theme.mutedText }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page:   { flex: 1, backgroundColor: '#f7f8fa' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: spacing[6], paddingBottom: spacing[3] },
  refreshBtn:    { paddingVertical: spacing[2], paddingHorizontal: spacing[3] },
  refreshText:   { fontSize: fontSize.md, fontWeight: '600' },
  walkUpBtn:     { paddingVertical: spacing[2], paddingHorizontal: spacing[4], borderRadius: radius.md },
  walkUpBtnText: { fontSize: fontSize.sm, fontWeight: '700' },

  // Modal
  modalOverlay:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  modalCard:       { borderTopLeftRadius: radius.xxl, borderTopRightRadius: radius.xxl, padding: spacing[6], paddingBottom: spacing[10], boxShadow: '0px 0px 12px rgba(0, 0, 0, 0.15)' },
  modalHeader:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing[5] },
  modalTitle:      { fontSize: fontSize.xl, fontWeight: '800' },
  modalClose:      { padding: spacing[1] },
  inputRow:        { marginBottom: spacing[4] },
  inputLabel:      { fontSize: fontSize.xs, fontWeight: '700', color: '#555', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: spacing[1] },
  textInput:       { borderWidth: 1.5, borderColor: '#ddd', borderRadius: radius.md, paddingHorizontal: spacing[3], paddingVertical: spacing[2], fontSize: fontSize.lg, color: '#222', backgroundColor: '#fafafa' },
  modalErr:        { fontSize: fontSize.sm, marginTop: spacing[3], marginBottom: spacing[1] },
  walkUpOffBox:     { backgroundColor: status.warningBg, borderColor: status.warning, borderWidth: 1, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[3], gap: spacing[3] },
  walkUpOffText:    { color: '#6d4c00', fontSize: fontSize.sm, lineHeight: 18 },
  walkUpOffBtn:     { alignSelf: 'flex-start', paddingVertical: spacing[2], paddingHorizontal: spacing[4], borderRadius: radius.md, minWidth: 140, alignItems: 'center' },
  walkUpOffBtnText: { fontSize: fontSize.sm, fontWeight: '700' },
  modalCancel:     { flex: 1, paddingVertical: spacing[3], borderRadius: radius.md, borderWidth: 1.5, borderColor: '#ddd', alignItems: 'center' },
  modalCancelText: { fontSize: fontSize.md, fontWeight: '700' },
  modalSubmit:     { flex: 2, paddingVertical: spacing[3], borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', minHeight: 44 },
  modalSubmitText: { fontSize: fontSize.md, fontWeight: '800' },

  statsRow:       { flexDirection: 'row', paddingVertical: spacing[4], gap: spacing[4], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#e0e0e0' },
  statsRowMobile: { flexWrap: 'wrap', gap: 0 },
  statChip:       { alignItems: 'center', flex: 1 },
  statHalf:       { flex: 0, width: '50%', paddingVertical: spacing[3], paddingHorizontal: spacing[2] },
  statValue: { fontSize: fontSize.title, fontWeight: '900' },
  statLabel: { fontSize: fontSize.xxs, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4 },

  filterRow: { flexDirection: 'row', paddingHorizontal: spacing[6], borderBottomWidth: 1 },
  filterBtn: { paddingVertical: spacing[3], paddingHorizontal: spacing[1], marginRight: spacing[6], borderBottomWidth: 3, borderBottomColor: 'transparent' },
  filterText: { fontSize: fontSize.md },

  errorBox: { marginHorizontal: spacing[4], marginTop: spacing[4] },   // inset: the page has no padding

  list: { padding: spacing[4], gap: spacing[3] },
  card: { backgroundColor: '#fff', borderWidth: 1, borderRadius: radius.lg, padding: spacing[4], gap: spacing[3] },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing[3] },
  teamName: { fontSize: fontSize.xl, fontWeight: '700' },
  meta: { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  statusBadge: { paddingHorizontal: spacing[3], paddingVertical: spacing[1], borderRadius: radius.lg },
  statusText: { fontSize: fontSize.xxs, fontWeight: '700', color: '#fff' },

  cardActions: { flexDirection: 'row', gap: spacing[3], flexWrap: 'wrap' },
  pill: { borderWidth: 1, borderRadius: radius.md, paddingHorizontal: spacing[3], paddingVertical: spacing[1] },
  pillText: { fontSize: fontSize.sm, fontWeight: '600' },
  actionBtn: { borderWidth: 1.5, borderRadius: radius.md, paddingHorizontal: spacing[4], paddingVertical: spacing[2], minWidth: 110, alignItems: 'center', justifyContent: 'center' },
  actionBtnText: { fontSize: fontSize.sm, fontWeight: '700' },

  cardlessHint: { fontSize: fontSize.xs, marginTop: spacing[2], fontStyle: 'italic' },
  roster: { marginTop: spacing[3], paddingTop: spacing[2], borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#e8e8e8', gap: spacing[2] },
  golferRow: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  golferName: { fontSize: fontSize.md, fontWeight: '600', flex: 1 },
  cardTag: { fontSize: fontSize.xs, fontWeight: '600', minWidth: 66 },
  cardTagAction: { textDecorationLine: 'underline' },
  golferDone: { fontSize: fontSize.xs, fontWeight: '700', minWidth: 96, textAlign: 'right' },
  golferBtn: { borderWidth: 1.5, borderRadius: radius.md, paddingHorizontal: spacing[3], paddingVertical: spacing[1], minWidth: 96, alignItems: 'center', justifyContent: 'center' },
  golferBtnText: { fontSize: fontSize.xs, fontWeight: '700' },

  guestToggleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing[3], paddingVertical: spacing[3] },
  guestCheckbox: {
    width: 22, height: 22, borderRadius: radius.sm, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center', marginTop: 1,
  },
  guestCheckboxTick: { color: '#fff', fontSize: fontSize.md, fontWeight: '900', lineHeight: 16 },
  guestToggleLabel: { fontSize: fontSize.md, fontWeight: '700' },
  guestToggleHint:  { fontSize: fontSize.xs, marginTop: spacing[0.5], lineHeight: 16 },
});
