/**
 * Scoring → Awards
 *
 * Two jobs for the end of the round:
 *   1. Challenge Winners — record who won each hole challenge (closest to the
 *      pin, longest drive …). EventStaff can do this.
 *   2. Player Awards — fun awards ranked from each golfer's shots. The list
 *      depends on the event's format: Scramble awards count the shots of
 *      yours the team used (MVP, Big Hitter …); Stroke, Best Ball and
 *      Stableford awards read each golfer's own strokes (Flat Stick, Par
 *      Machine, Anchor, Points Leader …). The organizer turns them on/off,
 *      renames them, and can pick a winner over the leader (ties). EventStaff
 *      see them read-only.
 *
 * Rankings are computed by the API (apps/api/Features/Awards) from completed
 * scores, which also decides which awards a format offers (AwardCatalog).
 * Match play has none (problemList AW3).
 */
import { useEffect, useMemo, useState } from 'react';
import {
  View, Text, Pressable, TextInput, Switch, ScrollView, ActivityIndicator, StyleSheet,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { FORMAT_LABELS, useTimedMessage, challengeUnit, formatChallengeMeasurement } from '@gfp/shared-types';
import { fontSize, radius, spacing, status } from '@gfp/theme';
import {
  awardsApi, challengesApi,
  type Award, type AwardEntry, type AwardsResponse, type HoleChallenge, type Team,
} from '@/lib/api';
import { eventKeys, useAwards, useChallengeList, useTeamList } from '@/lib/queries';
import { useAuth } from '@/lib/auth';
import { confirmAction } from '@/lib/confirmAction';
import { alertFailure } from '@/lib/dialog';

export default function AwardsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const c      = useClasses();
  const { user } = useAuth();
  const canEditAwards = user?.role !== 'EventStaff';

  return (
    <ScrollView style={c.page} contentContainerStyle={styles.content}>
      <Heading level={1} style={c.title}>Awards</Heading>
      <ChallengeWinnersSection eventId={id} />
      <PlayerAwardsSection eventId={id} canEdit={canEditAwards} />
    </ScrollView>
  );
}

// ── Challenge winners ─────────────────────────────────────────────────────────

function ChallengeWinnersSection({ eventId }: { eventId: string }) {
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const challengeList = useChallengeList(eventId);
  const teamList      = useTeamList(eventId);
  const { items: challenges, setItems: setChallenges } = challengeList;

  function replace(updated: HoleChallenge) {
    setChallenges(prev => prev.map(ch => ch.id === updated.id ? updated : ch));
  }

  return (
    <View style={styles.section}>
      <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>
        Challenge Winners
      </Heading>

      {challengeList.loading || teamList.loading ? (
        <ActivityIndicator color={theme.colors.primary} style={styles.spinner} />
      ) : challengeList.error ? (
        <View style={c.errorBox}>
          <Text style={c.errorText}>Couldn't load the hole challenges. Refresh to try again.</Text>
        </View>
      ) : challenges.length === 0 ? (
        <View style={[styles.card, { backgroundColor: theme.cardBackground }]}>
          <Text style={c.muted}>This event has no hole challenges yet.</Text>
          <Pressable
            accessibilityRole="link"
            onPress={() => router.push(`/events/${eventId}/challenges`)}
            style={styles.linkBtn}
          >
            <Text style={[styles.linkText, { color: theme.actionText }]}>Add challenges →</Text>
          </Pressable>
        </View>
      ) : (
        challenges.map(ch => (
          <ChallengeWinnerCard
            key={ch.id}
            eventId={eventId}
            challenge={ch}
            teams={teamList.items}
            onSaved={replace}
          />
        ))
      )}
    </View>
  );
}

const UNIT_WORDS = { ft: 'feet', yd: 'yards', putts: 'putts' } as const;

function ChallengeWinnerCard({ eventId, challenge, teams, onSaved }: {
  eventId:   string;
  challenge: HoleChallenge;
  teams:     Team[];
  onSaved:   (c: HoleChallenge) => void;
}) {
  const theme = useTheme();
  const c     = useClasses();
  const winner = challenge.winner;
  // The number typed here is shown to golfers with this unit appended.
  const unit   = challengeUnit(challenge.challengeType);

  const [editing,  setEditing]  = useState(false);
  const [teamId,   setTeamId]   = useState<string | null>(null);
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [value,    setValue]    = useState('');
  const [notes,    setNotes]    = useState('');
  const [saving,   setSaving]   = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  function startEdit() {
    setTeamId(winner?.teamId ?? null);
    setPlayerId(winner?.playerId ?? null);
    setValue(winner?.resultValue != null ? String(winner.resultValue) : '');
    setNotes(winner?.resultNotes ?? '');
    setFormError(null);
    setEditing(true);
  }

  const team = teams.find(t => t.id === teamId) ?? null;
  const holeLabel = challenge.holeNumber != null ? `Hole ${challenge.holeNumber}` : 'All day';

  async function save() {
    if (!teamId) { setFormError('Choose the winning team.'); return; }
    const trimmed = value.trim();
    const parsed  = trimmed === '' ? null : Number(trimmed);
    if (parsed != null && (!Number.isFinite(parsed) || parsed < 0)) {
      setFormError('The measurement must be a number, e.g. 4.5.');
      return;
    }
    // Matches the API's [Range(0, 1000)] on RecordChallengeResultRequest.ResultValue.
    if (parsed != null && parsed > 1000) {
      setFormError('The measurement must be 1,000 or less.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const updated = await challengesApi.setWinner(eventId, challenge.id, {
        teamId, playerId, resultValue: parsed, resultNotes: notes.trim() || null,
      });
      onSaved(updated);
      setEditing(false);
    } catch (e) {
      alertFailure("Couldn't save the winner", e);
    } finally {
      setSaving(false);
    }
  }

  function clear() {
    if (!winner) return;
    const who = winner.playerName ?? winner.teamName;
    confirmAction(
      'Clear winner?',
      `${who} will no longer be the winner of ${challenge.description} (${holeLabel}).`,
      async () => {
        try {
          onSaved(await challengesApi.clearWinner(eventId, challenge.id));
        } catch (e) {
          alertFailure("Couldn't clear the winner", e);
        }
      },
      'Clear winner',
      { destructive: true, kind: 'warning' },
    );
  }

  return (
    <View style={[styles.card, { backgroundColor: theme.cardBackground }]}>
      <View style={styles.cardHeader}>
        <View style={[styles.holeTag, { backgroundColor: theme.buttonBackground }]}>
          <Text style={[styles.holeTagText, { color: theme.buttonLabel }]}>{holeLabel}</Text>
        </View>
        <View style={styles.flex}>
          <Heading level={3} style={[styles.cardTitle, { color: theme.colors.primary }]}>{challenge.description}</Heading>
          {(challenge.prizeDescription || challenge.sponsorName) && (
            <Text style={c.muted}>
              {[challenge.prizeDescription && `Prize: ${challenge.prizeDescription}`,
                challenge.sponsorName && `Sponsored by ${challenge.sponsorName}`]
                .filter(Boolean).join(' · ')}
            </Text>
          )}
        </View>
      </View>

      {!editing && (
        <View style={styles.winnerRow}>
          {winner ? (
            <View style={styles.flex}>
              <Text style={[styles.winnerText, { color: theme.statusText.success }]}>
                🏆 {winner.playerName ? `${winner.playerName} · ${winner.teamName}` : winner.teamName}
              </Text>
              {(winner.resultValue != null || winner.resultNotes) && (
                <Text style={c.muted}>
                  {[
                    winner.resultValue != null && formatChallengeMeasurement(winner.resultValue, challenge.challengeType),
                    winner.resultNotes,
                  ].filter(Boolean).join(' · ')}
                </Text>
              )}
            </View>
          ) : (
            <Text style={[c.muted, styles.flex]}>No winner yet.</Text>
          )}
          <Pressable accessibilityRole="button" onPress={startEdit}
            accessibilityLabel={`${winner ? 'Change' : 'Set'} winner for ${challenge.description}, ${holeLabel}`}
            style={[styles.smallBtn, { backgroundColor: theme.buttonBackground }]}>
            <Text style={[styles.smallBtnText, { color: theme.buttonLabel }]}>
              {winner ? 'Change' : 'Set winner'}
            </Text>
          </Pressable>
          {winner && (
            <Pressable accessibilityRole="button" onPress={clear}
              accessibilityLabel={`Clear winner for ${challenge.description}, ${holeLabel}`}
              style={[styles.smallBtn, styles.outlineBtn, { borderColor: status.danger }]}>
              <Text style={[styles.smallBtnText, { color: theme.statusText.danger }]}>Clear</Text>
            </Pressable>
          )}
        </View>
      )}

      {editing && (
        <View>
          <Text style={c.fieldLabel}>Winning team</Text>
          {teams.length === 0 ? (
            <Text style={c.muted}>No teams yet.</Text>
          ) : (
            <View accessibilityRole="radiogroup" style={styles.chipWrap}>
              {teams.map(t => (
                <Chip key={t.id} label={t.name} selected={t.id === teamId}
                  onPress={() => { setTeamId(t.id); setPlayerId(null); }} />
              ))}
            </View>
          )}

          {team && team.players.length > 0 && (
            <>
              <Text style={c.fieldLabel}>Golfer (optional)</Text>
              <View accessibilityRole="radiogroup" style={styles.chipWrap}>
                <Chip label="Whole team" selected={playerId == null} onPress={() => setPlayerId(null)} />
                {team.players.map(p => (
                  <Chip key={p.id} label={`${p.firstName} ${p.lastName}`.trim()}
                    selected={p.id === playerId} onPress={() => setPlayerId(p.id)} />
                ))}
              </View>
            </>
          )}

          <View style={styles.fieldRow}>
            <View style={styles.valueField}>
              <Text style={c.fieldLabel}>
                {unit ? `Measurement in ${UNIT_WORDS[unit]} (optional)` : 'Measurement (optional)'}
              </Text>
              <TextInput
                accessibilityLabel={unit ? `Measurement in ${UNIT_WORDS[unit]}` : 'Measurement'}
                style={c.input}
                value={value}
                onChangeText={setValue}
                placeholder={unit === 'putts' ? 'e.g. 2' : unit === 'yd' ? 'e.g. 285' : 'e.g. 4.5'}
                keyboardType="decimal-pad"
              />
            </View>
            <View style={styles.flex}>
              <Text style={c.fieldLabel}>Note (optional)</Text>
              <TextInput
                accessibilityLabel="Note"
                style={c.input}
                value={notes}
                onChangeText={setNotes}
                placeholder="e.g. 4 ft 6 in from the pin"
                maxLength={500}
              />
            </View>
          </View>

          {formError && <Text style={[c.errorText, styles.formError]}>{formError}</Text>}

          <View style={c.formActions}>
            <Pressable accessibilityRole="button" style={c.cancelBtn} onPress={() => setEditing(false)} disabled={saving}>
              <Text style={c.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={[c.submitBtn, saving && styles.dim]} onPress={save} disabled={saving}>
              <Text style={c.submitText}>{saving ? 'Saving…' : 'Save winner'}</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

function Chip({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      aria-checked={selected}
      onPress={onPress}
      style={[
        styles.chip,
        { borderColor: theme.colors.primary },
        selected && { backgroundColor: theme.buttonBackground },
      ]}
    >
      <Text style={[styles.chipText, { color: selected ? theme.buttonLabel : theme.colors.primary }]}>
        {label}
      </Text>
    </Pressable>
  );
}

// ── Player awards ─────────────────────────────────────────────────────────────

interface Draft { enabled: boolean; name: string; winnerPlayerId: string | null }

function draftsFrom(data: AwardsResponse): Record<string, Draft> {
  return Object.fromEntries(data.awards.map(a => [a.key, {
    enabled:        a.enabled,
    name:           a.name === a.defaultName ? '' : a.name,
    winnerPlayerId: a.winnerChosen ? a.winner?.playerId ?? null : null,
  }]));
}

function PlayerAwardsSection({ eventId, canEdit }: { eventId: string; canEdit: boolean }) {
  const theme  = useTheme();
  const c      = useClasses();
  const client = useQueryClient();
  const awards = useAwards(eventId);
  const data   = awards.data;

  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [dirty,  setDirty]  = useState(false);
  const [saving, setSaving] = useState(false);
  const saved = useTimedMessage<string>();

  // Take the server's settings whenever they arrive, unless the organizer
  // has unsaved edits (a background refetch must not wipe them).
  useEffect(() => {
    if (data && !dirty) setDrafts(draftsFrom(data));
  }, [data, dirty]);

  const nameTooLong = useMemo(
    () => Object.values(drafts).some(d => d.name.trim().length > 40), [drafts]);

  function update(key: string, patch: Partial<Draft>) {
    setDrafts(prev => ({ ...prev, [key]: { ...prev[key], ...patch } }));
    setDirty(true);
  }

  async function persist(next: Record<string, Draft>, message: string) {
    if (!data) return;
    setSaving(true);
    try {
      const res = await awardsApi.save(eventId, data.awards.map(a => ({
        key:            a.key,
        enabled:        next[a.key]?.enabled ?? a.enabled,
        name:           next[a.key]?.name.trim() || null,
        winnerPlayerId: next[a.key]?.winnerPlayerId ?? null,
      })));
      client.setQueryData(eventKeys.awards(eventId), res);
      setDrafts(draftsFrom(res));
      setDirty(false);
      saved.show(message);
    } catch (e) {
      alertFailure("Couldn't save the awards", e);
    } finally {
      setSaving(false);
    }
  }

  // A pick saves straight away (with any other unsaved edits): it is the
  // organizer announcing a winner, not a setting they'll fiddle with.
  function pick(award: Award, playerId: string | null) {
    const next = { ...drafts, [award.key]: { ...drafts[award.key], winnerPlayerId: playerId } };
    setDrafts(next);
    void persist(next, playerId ? `Winner picked for ${award.name}.` : `${award.name} goes to the leader again.`);
  }

  if (awards.isPending) {
    return (
      <View style={styles.section}>
        <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>Player Awards</Heading>
        <ActivityIndicator color={theme.colors.primary} style={styles.spinner} />
      </View>
    );
  }
  if (awards.error || !data) {
    return (
      <View style={styles.section}>
        <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>Player Awards</Heading>
        <View style={c.errorBox}>
          <Text style={c.errorText}>Couldn't load the player awards. Refresh to try again.</Text>
        </View>
      </View>
    );
  }

  const { coverage } = data;
  const formatLabel = FORMAT_LABELS[data.format] ?? data.format;
  const scramble    = data.format === 'Scramble';

  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <Heading level={2} style={[styles.sectionTitle, styles.flex, { color: theme.colors.primary }]}>
          Player Awards
        </Heading>
        {canEdit && data.supported && (
          <Pressable
            accessibilityRole="button"
            onPress={() => persist(drafts, 'Awards saved.')}
            disabled={!dirty || saving || nameTooLong}
            style={[styles.saveBtn, { backgroundColor: theme.buttonBackground },
              (!dirty || saving || nameTooLong) && styles.dim]}
          >
            <Text style={[styles.smallBtnText, { color: theme.buttonLabel }]}>
              {saving ? 'Saving…' : 'Save awards'}
            </Text>
          </Pressable>
        )}
      </View>
      {saved.message && (
        <Text accessibilityLiveRegion="polite" style={[styles.savedText, { color: theme.statusText.success }]}>
          {saved.message}
        </Text>
      )}

      {!data.supported ? (
        <View style={[styles.card, { backgroundColor: theme.cardBackground }]}>
          <Text style={c.muted}>
            There are no player awards for {formatLabel}: its results depend on who played whom.
            Hole challenges above still work as usual.
          </Text>
        </View>
      ) : (
        <>
          <Text style={[c.muted, styles.intro]}>
            {scramble
              ? `Ranked from completed holes (${coverage.teamHolesScored} team holes so far). MVP compares each `
                + "golfer's share of their team's shots to a fair share for the team's size, so teams of every "
                + 'size compete evenly.'
              : `The awards for ${formatLabel}, ranked from each golfer's own strokes on completed holes `
                + `(${coverage.teamHolesScored} team holes so far).`}
            {canEdit ? ' Turn awards on or off, rename them, and pick a winner to settle a tie.' : ''}
          </Text>
          {(coverage.teamHolesWithoutShotSplit > 0 || coverage.teamHolesWithoutPlayerShots > 0) && (
            <View style={[styles.notice, { borderLeftColor: status.warning, backgroundColor: WARNING_BG }]}>
              {coverage.teamHolesWithoutShotSplit > 0 && (
                <Text style={{ color: theme.statusText.warning }}>
                  {coverage.teamHolesWithoutShotSplit} team {coverage.teamHolesWithoutShotSplit === 1 ? 'hole was' : 'holes were'} entered
                  as golfer totals without a drive/approach/putt split, so {coverage.teamHolesWithoutShotSplit === 1 ? "it doesn't" : "they don't"} count
                  toward the awards that need the split ({scramble ? 'drives, approaches and putts' : 'putts and greens in regulation'}).
                </Text>
              )}
              {coverage.teamHolesWithoutPlayerShots > 0 && (
                <Text style={{ color: theme.statusText.warning }}>
                  {coverage.teamHolesWithoutPlayerShots} team {coverage.teamHolesWithoutPlayerShots === 1 ? 'hole has' : 'holes have'} only
                  a team score with no golfer's shots, so {coverage.teamHolesWithoutPlayerShots === 1 ? 'it counts' : 'they count'} toward no award.
                </Text>
              )}
            </View>
          )}
          {data.awards.map(a => (
            <AwardCard
              key={a.key}
              award={a}
              draft={drafts[a.key] ?? { enabled: a.enabled, name: '', winnerPlayerId: null }}
              hasPars={data.hasPars}
              canEdit={canEdit}
              busy={saving}
              onChange={patch => update(a.key, patch)}
              onPick={playerId => pick(a, playerId)}
            />
          ))}
        </>
      )}
    </View>
  );
}

function AwardCard({ award, draft, hasPars, canEdit, busy, onChange, onPick }: {
  award:    Award;
  draft:    Draft;
  hasPars:  boolean;
  canEdit:  boolean;
  busy:     boolean;
  onChange: (patch: Partial<Draft>) => void;
  onPick:   (playerId: string | null) => void;
}) {
  const theme = useTheme();
  const c     = useClasses();
  const shownName = draft.name.trim() || award.defaultName;
  const tooLong   = draft.name.trim().length > 40;

  return (
    <View style={[styles.card, { backgroundColor: theme.cardBackground }, !draft.enabled && styles.cardOff]}>
      <View style={styles.cardHeader}>
        <Switch
          accessibilityLabel={`${shownName} award on`}
          value={draft.enabled}
          onValueChange={enabled => onChange({ enabled })}
          trackColor={{ false: SWITCH_OFF, true: theme.colors.primary }}
          disabled={!canEdit || busy}
        />
        {canEdit ? (
          <View style={styles.flex}>
            <TextInput
              accessibilityLabel={`Name for the ${award.defaultName} award`}
              style={[c.input, styles.nameInput, tooLong && c.inputError]}
              value={draft.name}
              onChangeText={name => onChange({ name })}
              placeholder={award.defaultName}
              maxLength={60}
            />
            {tooLong && <Text style={c.errorText}>Keep the name to 40 characters or fewer.</Text>}
          </View>
        ) : (
          <Heading level={3} style={[styles.cardTitle, styles.flex, { color: theme.colors.primary }]}>{shownName}</Heading>
        )}
        {canEdit && draft.name.trim() !== '' && (
          <Pressable accessibilityRole="button" onPress={() => onChange({ name: '' })}
            accessibilityLabel={`Reset name to ${award.defaultName}`} style={styles.linkBtn}>
            <Text style={[styles.linkText, { color: theme.actionText }]}>Reset</Text>
          </Pressable>
        )}
      </View>
      <Text style={[c.muted, styles.description]}>
        {award.description}
        {draft.name.trim() !== '' ? ` (${award.defaultName})` : ''}
      </Text>

      {draft.enabled && (
        award.needs === 'pars' && !hasPars ? (
          <Text style={c.muted}>Needs course pars — attach a course to this event to rank it.</Text>
        ) : award.standings.length === 0 && !award.winner ? (
          <Text style={c.muted}>No one qualifies yet.</Text>
        ) : (
          <>
            <WinnerLine award={award} canEdit={canEdit} busy={busy} onPick={onPick} />
            {award.standings.map(e => (
              <StandingRow key={e.playerId} entry={e} award={award}
                canEdit={canEdit} busy={busy} onPick={() => onPick(e.playerId)} />
            ))}
          </>
        )
      )}
    </View>
  );
}

function WinnerLine({ award, canEdit, busy, onPick }: {
  award: Award; canEdit: boolean; busy: boolean; onPick: (playerId: string | null) => void;
}) {
  const theme = useTheme();
  if (award.tied) {
    return (
      <Text style={[styles.winnerText, { color: theme.statusText.warning }]}>
        Tied for first{canEdit ? ' — pick a winner below.' : '.'}
      </Text>
    );
  }
  if (!award.winner) return null;
  return (
    <View style={styles.winnerRow}>
      <Text style={[styles.winnerText, styles.flex, { color: theme.statusText.success }]}>
        🏆 {award.winner.playerName} · {award.winner.teamName}
        {award.winnerChosen ? '  (picked)' : ''}
      </Text>
      {canEdit && award.winnerChosen && (
        <Pressable accessibilityRole="button" onPress={() => onPick(null)} disabled={busy}
          accessibilityLabel={`Give ${award.name} to the leader instead`} style={styles.linkBtn}>
          <Text style={[styles.linkText, { color: theme.actionText }]}>Use leader</Text>
        </Pressable>
      )}
    </View>
  );
}

function StandingRow({ entry, award, canEdit, busy, onPick }: {
  entry: AwardEntry; award: Award; canEdit: boolean; busy: boolean; onPick: () => void;
}) {
  const theme = useTheme();
  const isWinner = award.winner?.playerId === entry.playerId;
  return (
    <View style={[styles.standingRow, { borderTopColor: CARD_BORDER }]}>
      <Text style={[styles.rank, { color: theme.colors.primary }]}>{entry.rank ?? '–'}</Text>
      <View style={styles.flex}>
        <Text style={[styles.standingName, { color: theme.colors.primary }]}>
          {entry.playerName} <Text style={{ color: theme.mutedText }}>· {entry.teamName}</Text>
        </Text>
        <Text style={{ color: theme.mutedText }}>{entry.display}</Text>
      </View>
      {canEdit && !isWinner && (
        <Pressable accessibilityRole="button" onPress={onPick} disabled={busy}
          accessibilityLabel={`Pick ${entry.playerName} as the ${award.name} winner`}
          style={[styles.smallBtn, styles.outlineBtn, { borderColor: theme.colors.primary }]}>
          <Text style={[styles.smallBtnText, { color: theme.colors.primary }]}>Pick</Text>
        </Pressable>
      )}
    </View>
  );
}

// Same neutrals as the Challenges cards and Scoring's conflict chip.
const CARD_BORDER = '#e8e8e8';
const WARNING_BG  = status.warningBg;
// An off switch's default track is near-invisible on the light card.
const SWITCH_OFF  = '#b8b8b8';

const styles = StyleSheet.create({
  content:       { padding: spacing[4], paddingBottom: spacing[8], maxWidth: 900, width: '100%' },
  section:       { marginTop: spacing[5] },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  sectionTitle:  { fontSize: fontSize.xl, fontWeight: '800', marginBottom: spacing[3] },
  spinner:       { marginVertical: spacing[4] },
  intro:         { marginBottom: spacing[3] },
  notice:        { borderLeftWidth: 3, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[3], gap: spacing[2] },
  card: {
    borderWidth: 1, borderColor: CARD_BORDER, borderRadius: radius.lg,
    padding: spacing[4], marginBottom: spacing[3], gap: spacing[2],
  },
  cardOff:       { opacity: 0.6 },
  cardHeader:    { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  cardTitle:     { fontSize: fontSize.lg, fontWeight: '700' },
  description:   { fontSize: fontSize.sm },
  holeTag:       { borderRadius: radius.md, paddingHorizontal: spacing[2], paddingVertical: spacing[1] },
  holeTagText:   { fontSize: fontSize.sm, fontWeight: '700' },
  flex:          { flex: 1 },
  winnerRow:     { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
  winnerText:    { fontSize: fontSize.md, fontWeight: '700' },
  smallBtn:      { borderRadius: radius.md, paddingHorizontal: spacing[3], paddingVertical: spacing[2] },
  outlineBtn:    { borderWidth: 1, backgroundColor: 'transparent' },
  smallBtnText:  { fontSize: fontSize.sm, fontWeight: '700' },
  saveBtn:       { borderRadius: radius.md, paddingHorizontal: spacing[4], paddingVertical: spacing[2], marginBottom: spacing[3] },
  savedText:     { fontWeight: '600', marginBottom: spacing[2] },
  linkBtn:       { paddingVertical: spacing[1] },
  linkText:      { fontSize: fontSize.sm, fontWeight: '700' },
  chipWrap:      { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  chip:          { borderWidth: 1, borderRadius: radius.full, paddingHorizontal: spacing[3], paddingVertical: spacing[1] },
  chipText:      { fontSize: fontSize.sm, fontWeight: '600' },
  fieldRow:      { flexDirection: 'row', gap: spacing[3] },
  valueField:    { width: 160 },
  formError:     { marginTop: spacing[2] },
  nameInput:     { paddingVertical: spacing[2], fontSize: fontSize.md },
  standingRow:   { flexDirection: 'row', alignItems: 'center', gap: spacing[3], borderTopWidth: 1, paddingTop: spacing[2] },
  rank:          { width: 24, fontSize: fontSize.lg, fontWeight: '800', textAlign: 'center' },
  standingName:  { fontWeight: '700' },
  dim:           { opacity: 0.5 },
});
