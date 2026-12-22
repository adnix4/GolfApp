import { useState, useEffect, useCallback } from 'react';
import {
  View, Text, Pressable, ScrollView, StyleSheet, ActivityIndicator, Switch,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useEventDetail } from '@/lib/eventContext';
import { ScoreCard, useTheme, useClasses } from '@gfp/ui';
import { useQueryClient } from '@tanstack/react-query';
import { scoresApi, testDataApi, type Scorecard } from '@/lib/api';
import { eventKeys, useTeams, useLeaderboard, useChallenges, useConflictedTeamIds } from '@/lib/queries';
import { useResponsive } from '@/lib/responsive';
import {
  resolveGrossScore, needsAceConfirmation, aceGolferIds, parseStoredShots, buildShotsJson,
  applySplitTap, storedSplit, holeFullySplit, SHOT_PARTS, type ShotPart, type StoredShotEntry,
} from '@/lib/scoring';
import {
  countingPlayerIds, isOwnBallFormat, stablefordPoints, FORMAT_LABELS, maxGolferStrokes, scoringRules, scoringRulesSummary,
} from '@gfp/shared-types';
import { TestDataWarningModal } from '@/components/TestDataWarningModal';
import { fontSize, neutral, radius, spacing, status } from '@gfp/theme';

export default function ScoringScreen() {
  const { id }   = useLocalSearchParams<{ id: string }>();
  const theme    = useTheme();
  const c        = useClasses();

  const { width, isMobile } = useResponsive();
  // 200px compact cards keep +/− buttons inside the card boundary (44pt × 2 + 60pt score = 148px + 24px padding = 172px ≤ 200px)
  const cardWidth = isMobile ? Math.floor((width - 40) / 2) : 200;
  // AW2: a card with the drive / approach / putt steppers open takes the whole
  // row on a phone (one line per golfer instead of four), and widens on desktop.
  const splitCardWidth = isMobile ? width - 32 : 420;

  const { event, setEvent } = useEventDetail();
  const queryClient  = useQueryClient();
  const teamsQuery   = useTeams(id);
  // The progress bar and challenge badges are secondary: if either fails it
  // reads as empty rather than blocking score entry.
  const leaderboard  = useLeaderboard(id).data ?? [];
  const challenges   = useChallenges(id).data ?? [];
  // Same rule for the conflict marks: a failed lookup shows no marks.
  const conflictedTeamIds = useConflictedTeamIds(id).data;
  const teams        = teamsQuery.data ?? [];
  const loading      = teamsQuery.isPending;
  const [selectedTeam, setSelectedTeam] = useState<string | null>(null);
  const [scorecard,    setScorecard]    = useState<Scorecard | null>(null);
  const [playerShotsByHole, setPlayerShotsByHole] = useState<Record<number, Record<string, number>>>({});
  /** The stored per-golfer entries behind those totals: phone splits are kept on save. */
  const [storedShotsByHole, setStoredShotsByHole] = useState<Record<number, Record<string, StoredShotEntry>>>({});
  const [saving,       setSaving]       = useState<number | null>(null);
  const [actionError,  setError]        = useState<string | null>(null);
  const error = actionError
    ?? (teamsQuery.error ? (teamsQuery.error.message || 'Failed to load data.') : null);
  const [togglingTest, setTogglingTest] = useState(false);
  const [showToggleWarning, setShowToggleWarning] = useState(false);
  /** Hole awaiting hole-in-one confirmation before it is marked complete. */
  const [pendingAce, setPendingAce] = useState<number | null>(null);
  /** Holes whose card shows the Drive / Approach / Putt steppers (AW2). Collapsed by default. */
  const [splitOpen, setSplitOpen] = useState<Record<number, boolean>>({});

  // Open on the first team once the roster arrives.
  const firstTeamId = teams[0]?.id ?? null;
  useEffect(() => {
    if (selectedTeam === null && firstTeamId) setSelectedTeam(firstTeamId);
  }, [firstTeamId, selectedTeam]);

  // Re-read the card after a save, and let the progress bar (and the
  // Leaderboard tab, which shares the cache) pick up the change.
  async function reloadAfterSave(teamId: string) {
    queryClient.invalidateQueries({ queryKey: eventKeys.leaderboard(id) });
    await loadScorecard(teamId);
  }

  const loadScorecard = useCallback(async (teamId: string) => {
    try {
      const sc = await scoresApi.getScorecard(id, teamId);
      setScorecard(sc);
      // Hydrate per-player shots from stored JSON on each hole. A golfer's
      // entry is a total typed here or a phone's drive/approach/putt split;
      // the steppers show totals either way.
      const hydrated: Record<number, Record<string, number>> = {};
      const stored:   Record<number, Record<string, StoredShotEntry>> = {};
      for (const hole of sc.holes) {
        const { totals, entries } = parseStoredShots(hole.playerShotsJson);
        if (Object.keys(totals).length > 0) {
          hydrated[hole.holeNumber] = totals;
          stored[hole.holeNumber]   = entries;
        }
      }
      setPlayerShotsByHole(hydrated);
      setStoredShotsByHole(stored);
    } catch {
      setScorecard(null);
      setPlayerShotsByHole({});
      setStoredShotsByHole({});
    }
  }, [id]);

  useEffect(() => {
    if (selectedTeam) {
      setPlayerShotsByHole({});
      setStoredShotsByHole({});
      loadScorecard(selectedTeam);
    }
  }, [selectedTeam, loadScorecard]);

  async function handleScoreChange(holeNumber: number, grossScore: number) {
    if (!selectedTeam) return;
    setSaving(holeNumber);
    setError(null);

    // Check for existing score to determine submit vs update
    const existingHole = scorecard?.holes.find(h => h.holeNumber === holeNumber);
    try {
      if (existingHole?.grossScore != null) {
        // Find score ID by fetching all scores — simplification: just submit again
        await scoresApi.submit(id, { teamId: selectedTeam, holeNumber, grossScore });
      } else {
        await scoresApi.submit(id, { teamId: selectedTeam, holeNumber, grossScore });
      }
      await reloadAfterSave(selectedTeam);
    } catch (e: any) {
      setError(e.message ?? 'Failed to save score.');
    } finally {
      setSaving(null);
    }
  }

  async function handlePlayerShotChange(holeNumber: number, playerId: string, delta: number) {
    if (!selectedTeam) return;
    const current = playerShotsByHole[holeNumber]?.[playerId] ?? 0;
    // Stops at the event's per-hole limit on an own ball (U8).
    const next    = Math.min(maxGolferStrokes(rules, parOf(holeNumber)), Math.max(0, current + delta));
    if (next === current) return;
    const newHoleShots = { ...(playerShotsByHole[holeNumber] ?? {}), [playerId]: next };
    if (next === 0) delete newHoleShots[playerId];
    setPlayerShotsByHole(prev => ({ ...prev, [holeNumber]: newHoleShots }));

    // The golfers' strokes drive the team score (U1), the way the event's
    // format counts them (U8) — see lib/scoring.ts.
    const existingGross = scorecard?.holes.find(h => h.holeNumber === holeNumber)?.grossScore;
    const grossScore    = resolveGrossScore(rules, newHoleShots, existingGross, holeNumber, parOf(holeNumber));
    if (grossScore == null) return;

    setSaving(holeNumber);
    setError(null);
    try {
      await scoresApi.submit(id, {
        teamId: selectedTeam,
        holeNumber,
        grossScore,
        // The golfer changed here becomes a typed total; teammates keep
        // the split their phone recorded.
        playerShotsJson: buildShotsJson(newHoleShots, storedShotsByHole[holeNumber] ?? {}, playerId),
      });
      await reloadAfterSave(selectedTeam);
    } catch (e: any) {
      setError(e.message ?? 'Failed to save player shots.');
    } finally {
      setSaving(null);
    }
  }

  // AW2: a paper card's drive / approach / putt split, entered so the split
  // awards can count a hole scored at the desk. Saved in the phone's shape;
  // the golfer's total (and so the team score) follows the split.
  async function handleSplitChange(holeNumber: number, playerId: string, part: ShotPart, delta: 1 | -1) {
    if (!selectedTeam) return;
    const next = applySplitTap(
      playerShotsByHole[holeNumber] ?? {}, storedShotsByHole[holeNumber] ?? {}, playerId, part, delta,
      maxGolferStrokes(rules, parOf(holeNumber)));
    if (!next) return;
    setPlayerShotsByHole(prev => ({ ...prev, [holeNumber]: next.totals }));
    setStoredShotsByHole(prev => ({ ...prev, [holeNumber]: next.entries }));

    const existingGross = scorecard?.holes.find(h => h.holeNumber === holeNumber)?.grossScore;
    const grossScore    = resolveGrossScore(rules, next.totals, existingGross, holeNumber, parOf(holeNumber));
    if (grossScore == null) return;

    setSaving(holeNumber);
    setError(null);
    try {
      await scoresApi.submit(id, {
        teamId: selectedTeam,
        holeNumber,
        grossScore,
        playerShotsJson: buildShotsJson(next.totals, next.entries, null),
      });
      await reloadAfterSave(selectedTeam);
    } catch (e: any) {
      setError(e.message ?? 'Failed to save the shot split.');
    } finally {
      setSaving(null);
    }
  }

  // U1: the desk transcribes paper cards after the round, so strokes auto-save
  // hole-by-hole and a hole sits half-entered for as long as it takes to type
  // the foursome. "Hole Complete" is the explicit done signal; "Edit Score"
  // reopens it. A hole synced from a golfer's phone arrives already complete.
  // Completing a hole is what publishes it: the leaderboard moves and, at a
  // gross of 1, a hole-in-one alert goes out to every scoreboard AND as a push
  // notification. An ace is a once-a-tournament event and the alert can't be
  // recalled, so the desk confirms before it fires. Miskeys are far more common
  // than aces — that asymmetry is the whole reason for this prompt.
  function handleToggleComplete(holeNumber: number, complete: boolean) {
    if (!selectedTeam) return;
    const gross = scorecard?.holes.find(h => h.holeNumber === holeNumber)?.grossScore;
    if (needsAceConfirmation(complete, format, gross, playerShotsByHole[holeNumber])) {
      setPendingAce(holeNumber);
      return;
    }
    doToggleComplete(holeNumber, complete);
  }

  async function doToggleComplete(holeNumber: number, complete: boolean) {
    if (!selectedTeam) return;
    setPendingAce(null);
    setSaving(holeNumber);
    setError(null);
    try {
      await scoresApi.setHoleComplete(id, selectedTeam, holeNumber, complete);
      await reloadAfterSave(selectedTeam);
    } catch (e: any) {
      setError(e.message ?? 'Failed to update hole status.');
    } finally {
      setSaving(null);
    }
  }

  async function handleResolveConflict(holeNumber: number, score: number) {
    const allScores = await scoresApi.getAll(id);
    const conflicted = allScores.find(
      s => s.teamId === selectedTeam && s.holeNumber === holeNumber && s.isConflicted
    );
    if (!conflicted) return;
    try {
      await scoresApi.resolveConflict(id, conflicted.id, score);
      if (selectedTeam) await reloadAfterSave(selectedTeam);
    } catch (e: any) {
      setError(e.message ?? 'Failed to resolve conflict.');
    }
  }

  function handleTestModeToggle(value: boolean) {
    if (!value && (event?.testDataSummary?.totalCount ?? 0) > 0) {
      // Turning off while data exists — warn first. The modal only ever asks
      // about disabling (see its copy), so the confirm hardcodes false rather
      // than parking the requested value the way pendingAce does below.
      setShowToggleWarning(true);
    } else {
      doToggleTestMode(value);
    }
  }

  async function doToggleTestMode(enabled: boolean) {
    setShowToggleWarning(false);
    setTogglingTest(true);
    try {
      const updated = await testDataApi.setTestMode(id, enabled);
      setEvent(updated);
    } catch (e: any) {
      setError(e.message ?? 'Failed to toggle test mode.');
    } finally {
      setTogglingTest(false);
    }
  }

  const selectedTeamPlayers = teams.find(t => t.id === selectedTeam)?.players ?? [];
  const format    = event?.format ?? 'Scramble';
  // The organizer's options for the format (U8): balls counted, per-hole cap.
  const rules     = scoringRules(format, event?.config?.maxHoleScore as string | undefined,
    event?.config?.bestBallRule as string | undefined);
  const rulesNote = scoringRulesSummary(rules);
  // U8: outside a scramble each golfer plays their own ball, so the team's
  // number is derived from the golfers (lowest, or the aggregate) and can't be
  // typed on the card directly — a typed total says nothing about whose
  // strokes it holds, and Stroke/Stableford score per golfer.
  const ownBall   = isOwnBallFormat(format);
  const typedGrossLocked = ownBall && selectedTeamPlayers.length > 0;

  // Who the ace confirmation is about: the golfers at 1, or the team.
  const aceNames = pendingAce === null ? [] : aceGolferIds(format, playerShotsByHole[pendingAce])
    .map(pid => selectedTeamPlayers.find(p => p.id === pid))
    .filter(p => p != null)
    .map(p => `${p.firstName} ${p.lastName}`.trim());
  const holes = event?.course?.holes ?? [];
  const parOf = (holeNumber: number) => holes.find(h => h.holeNumber === holeNumber)?.par ?? 4;
  const holesCount = event?.holes ?? 18;
  const holeNumbers = holes.length > 0
    ? holes.map(h => h.holeNumber)
    : Array.from({ length: holesCount }, (_, i) => i + 1);

  const totalTeams    = teams.length;
  const completedTeams = leaderboard.filter(e => e.isComplete).length;
  const allComplete   = totalTeams > 0 && completedTeams === totalTeams;
  const showSyncBar   = totalTeams > 0 && (event?.status === 'Scoring' || event?.status === 'Active');

  if (loading) {
    return <View style={c.center}><ActivityIndicator size="large" color={theme.colors.primary} /></View>;
  }

  return (
    <View style={c.page}>

      {/* Test mode toggle — Registration phase only */}
      {event?.status === 'Registration' && (
        <View style={[styles.testModeBar, { backgroundColor: status.warningBg, borderBottomColor: status.warning }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.testModeLabel}>Testing Mode</Text>
            <Text style={styles.testModeDesc}>
              {event.isTestMode
                ? `Active — ${event.testDataSummary?.totalCount ?? 0} test records. Seed from Overview tab.`
                : 'Enable to add test data and preview scoring flow.'}
            </Text>
          </View>
          {togglingTest
            ? <ActivityIndicator size="small" color={status.warning} />
            : (
              <Switch
                accessibilityLabel="Testing Mode"
                value={event.isTestMode}
                onValueChange={handleTestModeToggle}
                trackColor={{ false: '#ccc', true: status.warning }}
                thumbColor="#fff"
              />
            )}
        </View>
      )}

      <TestDataWarningModal
        visible={showToggleWarning}
        title="Disable Testing Mode?"
        description={`This event has ${event?.testDataSummary?.totalCount ?? 0} test record(s). Turning off test mode hides the warning bar but does not remove test data. Clear test data separately from the Fundraising tab.`}
        confirmLabel="Disable Test Mode"
        loading={togglingTest}
        onConfirm={() => doToggleTestMode(false)}
        onCancel={() => setShowToggleWarning(false)}
      />

      <TestDataWarningModal
        visible={pendingAce !== null}
        title="Confirm Hole-in-One"
        description={
          `Hole ${pendingAce} is recorded as 1 stroke for ${
            aceNames.length > 0
              ? aceNames.join(' & ')
              : teams.find(t => t.id === selectedTeam)?.name ?? 'this team'
          }. Completing it announces a hole-in-one on every live scoreboard and sends a push notification to subscribers. This cannot be undone.\n\n` +
          'If the hole is still half-entered, cancel and finish entering the rest of the team’s strokes first.'
        }
        confirmLabel="Yes, it's an ace"
        loading={saving === pendingAce}
        onConfirm={() => { if (pendingAce !== null) doToggleComplete(pendingAce, true); }}
        onCancel={() => setPendingAce(null)}
      />

      {/* Pending sync counter */}
      {showSyncBar && (
        <View style={[
          styles.syncBar,
          { backgroundColor: allComplete ? status.successBg : status.warningBg,
            borderBottomColor: allComplete ? status.success : status.warning },
        ]}>
          <Text style={[styles.syncText, { color: allComplete ? status.successText : status.warningText }]}>
            {allComplete
              ? `✓ All ${totalTeams} teams have complete scorecards`
              : `⏳ ${completedTeams} of ${totalTeams} teams have all holes scored · ${totalTeams - completedTeams} pending`}
          </Text>
          {!allComplete && event?.status === 'Scoring' && (
            <Text style={[styles.syncHint, { color: status.warningText }]}>
              Collect QR codes or enter scores for remaining teams before publishing final results.
            </Text>
          )}
        </View>
      )}

      {/* Team selector */}
      <View style={styles.teamBar}>
        <View accessibilityRole="tablist" style={styles.teamWrap}>
          {teams.map(team => {
            const isSelected = team.id === selectedTeam;
            // A team whose card has conflicts stands out in the row, so the
            // desk can find them without opening every card.
            const hasConflict = conflictedTeamIds?.has(team.id) ?? false;
            return (
              <Pressable accessibilityRole="tab" aria-selected={isSelected}
                accessibilityLabel={hasConflict ? `${team.name}, has scoring conflicts` : undefined}
                key={team.id}
                style={[
                  styles.teamChip,
                  { borderColor: isSelected ? theme.colors.primary : '#ccc' },
                  hasConflict && styles.teamChipConflict,
                  isSelected && { backgroundColor: theme.colors.primary },
                ]}
                onPress={() => setSelectedTeam(team.id)}
              >
                <Text style={[
                  styles.teamChipText,
                  { color: isSelected ? '#fff' : hasConflict ? theme.statusText.warning : theme.colors.primary },
                  hasConflict && styles.teamChipTextConflict,
                ]}>
                  {hasConflict ? `⚠ ${team.name}` : team.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {error && (
        <View style={[c.errorBox, styles.errorBox]}>
          <Text style={c.errorText}>{error}</Text>
        </View>
      )}

      {/* Scorecard summary */}
      {scorecard && (
        <View style={[styles.summaryBar, { backgroundColor: theme.colors.highlight }]}>
          <Text style={[styles.summaryText, { color: theme.highlightLabel }]}>
            {scorecard.teamName} · {FORMAT_LABELS[format] ?? format}{rulesNote ? ` (${rulesNote})` : ''} · {format === 'Stableford' ? `Points: ${scorecard.stablefordPoints} · ` : ''}Gross: {scorecard.grossTotal} · To Par: {scorecard.toPar >= 0 ? `+${scorecard.toPar}` : scorecard.toPar} · {scorecard.holesComplete}/{holesCount} holes
          </Text>
          {scorecard.hasConflicts && (
            <Text style={[styles.conflictWarning, { color: theme.statusText.warning }]}>⚠ Has conflicts</Text>
          )}
        </View>
      )}

      {/* Score cards grid */}
      {selectedTeam ? (
        <ScrollView contentContainerStyle={styles.grid}>
          {holeNumbers.map(holeNum => {
            const courseHole = holes.find(h => h.holeNumber === holeNum);
            const par = courseHole?.par ?? 4;
            const scoredHole = scorecard?.holes.find(h => h.holeNumber === holeNum);
            const score = scoredHole?.grossScore ?? null;
            const isConflicted = scoredHole?.hasConflict ?? false;
            const proposedScore = scoredHole?.proposedScore ?? null;
            const isSaving = saving === holeNum;
            const holeChallenge = challenges.find(c => c.holeNumber === holeNum) ?? null;
            const isComplete = scoredHole?.completedAt != null;

            return (
              <View key={holeNum} style={[styles.cardWrapper, { width: splitOpen[holeNum] ? splitCardWidth : cardWidth }]}>
                {isSaving && (
                  <View style={styles.savingOverlay}>
                    <ActivityIndicator color={theme.colors.primary} />
                  </View>
                )}
                <ScoreCard
                  holeNumber={holeNum}
                  par={par}
                  score={score}
                  onScoreChange={newScore => handleScoreChange(holeNum, newScore)}
                  isConflicted={isConflicted}
                  disabled={isSaving || isComplete || typedGrossLocked}
                  compact
                  challenge={holeChallenge}
                />
                {isConflicted && score != null && (
                  proposedScore != null ? (
                    <View style={styles.resolveRow}>
                      <Text style={[styles.resolvePrompt, { color: theme.statusText.danger }]}>
                        Golfer proposes {proposedScore} (recorded {score})
                      </Text>
                      <View style={styles.resolveBtnRow}>
                        <Pressable accessibilityRole="button"
                          style={[styles.resolveBtn, styles.resolveBtnHalf, { backgroundColor: status.successText }]}
                          onPress={() => handleResolveConflict(holeNum, proposedScore)}
                        >
                          <Text style={styles.resolveBtnText}>Approve {proposedScore}</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button"
                          style={[styles.resolveBtn, styles.resolveBtnHalf, { backgroundColor: neutral.greyFill }]}
                          onPress={() => handleResolveConflict(holeNum, score)}
                        >
                          <Text style={styles.resolveBtnText}>Keep {score}</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    <Pressable accessibilityRole="button"
                      style={[styles.resolveBtn, { backgroundColor: '#b34700' }]} // white label 5.5:1
                      onPress={() => handleResolveConflict(holeNum, score)}
                    >
                      <Text style={styles.resolveBtnText}>Accept {score}</Text>
                    </Pressable>
                  )
                )}
                {/* Per-player shot entry */}
                {selectedTeamPlayers.length > 0 && (
                  <View style={[styles.playerShotsBox, { backgroundColor: theme.colors.surface }]}>
                    <Text style={[styles.playerShotsCaption, { color: theme.mutedText }]}>
                      {ownBall ? 'Strokes (own ball)' : 'Shots used by the team'}
                    </Text>
                    {/* AW2: the paper card's drive / approach / putt split, collapsed to totals by default. */}
                    <Pressable
                      accessibilityRole="button"
                      aria-expanded={!!splitOpen[holeNum]}
                      accessibilityLabel={`Drive, approach and putt for hole ${holeNum}`}
                      onPress={() => setSplitOpen(prev => ({ ...prev, [holeNum]: !prev[holeNum] }))}
                      style={styles.splitToggle}
                    >
                      <Text style={[styles.splitToggleText, { color: theme.actionText }]}>
                        {splitOpen[holeNum] ? '▾' : '▸'} Drive / Approach / Putt
                        {holeFullySplit(playerShotsByHole[holeNum], storedShotsByHole[holeNum]) ? ' ✓' : ''}
                      </Text>
                    </Pressable>
                    {splitOpen[holeNum] && (playerShotsByHole[holeNum] && Object.keys(playerShotsByHole[holeNum]).length > 0)
                      && !holeFullySplit(playerShotsByHole[holeNum], storedShotsByHole[holeNum]) && (
                      <Text style={[styles.splitHint, { color: theme.statusText.warning }]}>
                        A golfer with only a total doesn't count toward the awards that need the drive/approach/putt split.
                      </Text>
                    )}
                    {splitOpen[holeNum] && (
                      <View style={styles.splitHeadRow} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                        <View style={styles.splitNameCol} />
                        {SHOT_PARTS.map(part => (
                          <Text key={part} style={[styles.splitColHead, { color: theme.mutedText }]}>{SPLIT_LABELS[part]}</Text>
                        ))}
                      </View>
                    )}
                    {splitOpen[holeNum] && selectedTeamPlayers.map(player => {
                      const entry = storedShotsByHole[holeNum]?.[player.id];
                      const split = storedSplit(entry);
                      const total = playerShotsByHole[holeNum]?.[player.id] ?? 0;
                      return (
                        <View key={player.id} style={styles.playerShotRow}>
                          <View style={styles.splitNameCol}>
                            <Text style={[styles.playerShotName, { color: theme.colors.primary }]} numberOfLines={1}>
                              {player.firstName}
                            </Text>
                            {total > 0 && (
                              <Text style={[styles.splitTotal, { color: theme.mutedText }]} numberOfLines={1}>
                                {split ? `${total} total` : `${total}, no split`}
                              </Text>
                            )}
                          </View>
                          {SHOT_PARTS.map(part => {
                            const n = split?.[part] ?? 0;
                            const label = SPLIT_LABELS[part];
                            const article = part === 'approach' ? 'an' : 'a';
                            return (
                              <View key={part} style={styles.splitStepper}>
                                <Pressable accessibilityRole="button"
                                  accessibilityLabel={`Remove ${article} ${label.toLowerCase()} for ${player.firstName}, hole ${holeNum}`}
                                  onPress={() => handleSplitChange(holeNum, player.id, part, -1)}
                                  disabled={n <= 0 || isSaving || isComplete}
                                  style={[styles.shotBtn, { backgroundColor: theme.colors.primary, opacity: n <= 0 || isComplete ? 0.3 : 1 }]}
                                >
                                  <Text style={[styles.shotBtnText, { color: theme.buttonLabel }]}>−</Text>
                                </Pressable>
                                <Text style={[styles.splitCount, { color: theme.colors.primary }]}
                                  accessibilityLabel={`${player.firstName}'s ${label.toLowerCase()}: ${split ? n : 'none'}`}>
                                  {split ? n : '—'}
                                </Text>
                                <Pressable accessibilityRole="button"
                                  accessibilityLabel={`Add ${article} ${label.toLowerCase()} for ${player.firstName}, hole ${holeNum}`}
                                  onPress={() => handleSplitChange(holeNum, player.id, part, 1)}
                                  disabled={isSaving || isComplete}
                                  style={[styles.shotBtn, { backgroundColor: theme.colors.primary, opacity: isComplete ? 0.3 : 1 }]}
                                >
                                  <Text style={[styles.shotBtnText, { color: theme.buttonLabel }]}>+</Text>
                                </Pressable>
                              </View>
                            );
                          })}
                        </View>
                      );
                    })}
                    {!splitOpen[holeNum] && selectedTeamPlayers.map(player => {
                      const shots = playerShotsByHole[holeNum]?.[player.id] ?? 0;
                      // Best Ball: mark whose ball counts. Stableford: each
                      // golfer's own points (they're summed for the team).
                      const counts = countingPlayerIds(rules, playerShotsByHole[holeNum], holeNum).includes(player.id);
                      const note = format === 'Stableford' && shots > 0
                        ? `${stablefordPoints(par, shots)}p`
                        : counts ? '★' : '';
                      return (
                        <View key={player.id} style={styles.playerShotRow}>
                          <Text style={[styles.playerShotName, { color: theme.colors.primary }]} numberOfLines={1}>
                            {player.firstName}
                          </Text>
                          <Text
                            style={[styles.playerShotNote, { color: theme.mutedText }]}
                            accessibilityLabel={counts ? 'counting score' : note ? `${stablefordPoints(par, shots)} Stableford points` : undefined}
                          >
                            {note}
                          </Text>
                          <Pressable accessibilityRole="button" accessibilityLabel={`Remove a shot for ${player.firstName}, hole ${holeNum}`}
                            onPress={() => handlePlayerShotChange(holeNum, player.id, -1)}
                            disabled={shots <= 0 || isSaving || isComplete}
                            style={[styles.shotBtn, { backgroundColor: theme.colors.primary, opacity: shots <= 0 || isComplete ? 0.3 : 1 }]}
                          >
                            <Text style={[styles.shotBtnText, { color: theme.buttonLabel }]}>−</Text>
                          </Pressable>
                          <Text style={[styles.shotCount, { color: theme.colors.primary }]}>
                            {shots > 0 ? shots : '—'}
                          </Text>
                          <Pressable accessibilityRole="button" accessibilityLabel={`Add a shot for ${player.firstName}, hole ${holeNum}`}
                            onPress={() => handlePlayerShotChange(holeNum, player.id, 1)}
                            disabled={isSaving || isComplete}
                            style={[styles.shotBtn, { backgroundColor: theme.colors.primary, opacity: isComplete ? 0.3 : 1 }]}
                          >
                            <Text style={[styles.shotBtnText, { color: theme.buttonLabel }]}>+</Text>
                          </Pressable>
                        </View>
                      );
                    })}

                    {/* Done signal for the hole — sits under the names (U1). */}
                    <Pressable accessibilityRole="button"
                      onPress={() => handleToggleComplete(holeNum, !isComplete)}
                      disabled={isSaving || score == null}
                      style={[
                        styles.completeBtn,
                        isComplete
                          ? { backgroundColor: 'transparent', borderColor: theme.colors.primary }
                          : { backgroundColor: status.successText, borderColor: status.successText },
                        score == null && { opacity: 0.35 },
                      ]}
                    >
                      <Text style={[
                        styles.completeBtnText,
                        { color: isComplete ? theme.colors.primary : '#fff' },
                      ]}>
                        {isComplete ? '✎ Edit Score' : '✓ Hole Complete'}
                      </Text>
                    </Pressable>
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>
      ) : (
        <View style={c.center}>
          <Text style={c.emptyText}>Select a team to enter scores.</Text>
        </View>
      )}
    </View>
  );
}

const SPLIT_LABELS: Record<ShotPart, string> = { drive: 'Drive', approach: 'Approach', putt: 'Putt' };
/** Two 26px buttons and the count; wide enough for the "Approach" head. */
const SPLIT_STEPPER_WIDTH = 72;

const styles = StyleSheet.create({
  splitToggle:     { paddingVertical: spacing[1], marginBottom: spacing[0.5] },
  splitToggleText: { fontSize: fontSize.xxs, fontWeight: '700' },
  splitHint:       { fontSize: fontSize.xxs, fontWeight: '600', marginBottom: spacing[1] },
  // One row per golfer: name, then a − n + stepper under each column head.
  splitHeadRow:    { flexDirection: 'row', alignItems: 'flex-end', gap: spacing[2] },
  splitNameCol:    { flex: 1, minWidth: 0 },
  splitColHead:    { width: SPLIT_STEPPER_WIDTH, fontSize: fontSize.xxs, fontWeight: '700', textAlign: 'center' },
  splitTotal:      { fontSize: fontSize.xxs, fontWeight: '600' },
  splitStepper:    { width: SPLIT_STEPPER_WIDTH, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  splitCount:      { fontSize: fontSize.sm, fontWeight: '700', minWidth: 16, textAlign: 'center' },
  syncBar:  { paddingHorizontal: spacing[4], paddingVertical: spacing[3], borderBottomWidth: 1 },
  syncText: { fontSize: fontSize.sm, fontWeight: '700' },
  syncHint: { fontSize: fontSize.xs, marginTop: spacing[0.5] },

  testModeBar: {
    flexDirection: 'row', alignItems: 'center', gap: spacing[3],
    paddingHorizontal: spacing[4], paddingVertical: spacing[3],
    borderBottomWidth: 1,
  },
  testModeLabel: { fontSize: fontSize.sm, fontWeight: '700', color: status.warningText },
  testModeDesc:  { fontSize: fontSize.xs, color: status.warningText, marginTop: 1 },
  teamBar: { paddingVertical: spacing[3], paddingHorizontal: spacing[4], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#e0e0e0' },
  teamWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  teamChip: {
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[2],
    borderRadius: radius.xxl,
    borderWidth: 1.5,
  },
  teamChipText: { fontSize: fontSize.sm, fontWeight: '600' },
  // Warning colors, matching the "⚠ Has conflicts" note on the open card. The
  // border shows on the selected chip too, where the fill is the brand color.
  teamChipConflict:     { borderColor: status.warning, borderWidth: 2, backgroundColor: status.warningBg },
  teamChipTextConflict: { fontWeight: '800' },
  errorBox: { marginHorizontal: spacing[4], marginTop: spacing[4] },   // inset: the page has no padding
  summaryBar: {
    paddingHorizontal: spacing[5],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  summaryText: { fontSize: fontSize.md, fontWeight: '600' },
  conflictWarning: { fontSize: fontSize.sm, fontWeight: '700', },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    padding: spacing[4],
    gap: spacing[2],
  },
  cardWrapper: {
    position: 'relative',
  },
  savingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(255,255,255,0.7)',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 1,
    borderRadius: radius.lg,
  },
  resolveBtn: {
    paddingVertical: spacing[2],
    borderRadius: radius.sm,
    alignItems: 'center',
    marginTop: spacing[1],
  },
  resolveBtnText: { fontSize: fontSize.xs, fontWeight: '700', color: '#fff' },
  resolveRow:     { marginTop: spacing[1] },
  resolvePrompt:  { fontSize: fontSize.xxs, fontWeight: '600', textAlign: 'center', marginBottom: spacing[1] },
  resolveBtnRow:  { flexDirection: 'row', gap: spacing[2] },
  resolveBtnHalf: { flex: 1, marginTop: 0 },

  playerShotsBox: {
    borderRadius: radius.md, marginTop: spacing[1],
    paddingVertical: spacing[2], paddingHorizontal: spacing[2],
  },
  playerShotRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: spacing[1], gap: spacing[2],
  },
  playerShotName: { flex: 1, fontSize: fontSize.xs, fontWeight: '600' },
  playerShotNote: { fontSize: fontSize.xxs, fontWeight: '700', minWidth: 18, textAlign: 'right' },
  playerShotsCaption: { fontSize: fontSize.xxs, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: spacing[0.5] },
  completeBtn: {
    marginTop: spacing[2], paddingVertical: spacing[2], borderRadius: radius.sm, borderWidth: 1.5,
    alignItems: 'center',
  },
  completeBtnText: { fontSize: fontSize.xs, fontWeight: '700' },
  shotBtn: {
    width: 26, height: 26, borderRadius: radius.xl,
    alignItems: 'center', justifyContent: 'center',
  },
  shotBtnText: { fontSize: fontSize.xl, fontWeight: '400', color: '#fff', lineHeight: 20 },
  shotCount:   { fontSize: fontSize.md, fontWeight: '700', minWidth: 22, textAlign: 'center' },
});
