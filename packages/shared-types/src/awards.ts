/**
 * Public award and hole-challenge winners — GET /api/v1/pub/events/{code}/awards
 * (problemList AW1). Shared by the web event page and the mobile round summary
 * so both word a winner the same way.
 *
 * The API announces winners only once the event is Completed: before that
 * `final` is false and both lists are empty. A mid-round leader is not a winner.
 */

import { formatChallengeMeasurement } from './eventOptions';

/** A player award's winner. Which awards exist depends on the event's format; Match play has none. */
export interface PublicAwardWinner {
  key:         string;
  /** The organizer's name for the award, e.g. "Big Hitter". */
  name:        string;
  description: string;
  playerName:  string;
  teamName:    string;
  /** The winning figure, e.g. "9 drives"; null when the organizer picked a golfer outside the ranking. */
  display:     string | null;
}

/** A hole challenge's winner. */
export interface PublicChallengeWinner {
  id:               string;
  /** Null = an all-day challenge. */
  holeNumber:       number | null;
  challengeType:    string;
  description:      string;
  prizeDescription: string | null;
  sponsorName:      string | null;
  teamName:         string;
  /** Null when the organizer credited the whole team. */
  playerName:       string | null;
  /** The organizer's measurement, in the challenge type's unit (challengeUnit). */
  value:            number | null;
  notes:            string | null;
}

export interface PublicAwards {
  /** False until the event is Completed; the lists are empty until then. */
  final:      boolean;
  awards:     PublicAwardWinner[];
  challenges: PublicChallengeWinner[];
}

/** Normalises a response body: missing lists become empty, anything but `final: true` is not final. */
export function normalizePublicAwards(data: Partial<PublicAwards> | null | undefined): PublicAwards {
  return {
    final:      data?.final === true,
    awards:     Array.isArray(data?.awards) ? data.awards : [],
    challenges: Array.isArray(data?.challenges) ? data.challenges : [],
  };
}

/** True when there is a winner to show. */
export function hasPublicWinners(awards: PublicAwards | null | undefined): boolean {
  return !!awards && awards.final && (awards.awards.length > 0 || awards.challenges.length > 0);
}

/** "Ann Lee · Eagles", or the team alone when the team was credited. */
export function winnerLabel(w: { playerName: string | null; teamName: string }): string {
  const player = w.playerName?.trim();
  return player ? `${player} · ${w.teamName}` : w.teamName;
}

/** "Hole 7", or "All day" for a challenge that runs the whole round. */
export function challengeHoleLabel(holeNumber: number | null): string {
  return holeNumber == null ? 'All day' : `Hole ${holeNumber}`;
}

/**
 * The winning result as the organizer recorded it: the measurement with its
 * unit, then the note ("4.5 ft · just right of the flag"). Null when neither
 * was recorded. The unit comes from the challenge type (challengeUnit) — the
 * admin form labels its field with the same unit, so the number means it.
 */
export function challengeResultLabel(w: {
  value: number | null; notes: string | null; challengeType?: string | null;
}): string | null {
  const parts = [
    w.value != null && Number.isFinite(w.value) ? formatChallengeMeasurement(w.value, w.challengeType) : null,
    w.notes?.trim() || null,
  ].filter((p): p is string => !!p);
  return parts.length ? parts.join(' · ') : null;
}
