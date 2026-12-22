/**
 * LeaderboardRow — Team Standings Display Component
 * ─────────────────────────────────────────────────────────────────────────────
 * Displays one row of the leaderboard: rank, team name, to-par score,
 * holes completed ("thru"), and an optional sponsor badge.
 *
 * USED BY:
 *   • apps/admin — admin-only leaderboard (Phase 1)
 *   • apps/web   — public Next.js leaderboard via react-native-web (Phase 2+)
 *   • apps/mobile — in-round leaderboard view (Phase 2+)
 *
 * RULE: No Platform.OS checks.  StyleSheet.create() only.
 */

import React from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { fontSize, radius, readableTextOn, spacing, status } from '@gfp/theme';
import type { LeaderboardEntryDTO } from '@gfp/shared-types';
import { useTheme } from './ThemeProvider';

// ── PROPS ─────────────────────────────────────────────────────────────────────

interface LeaderboardRowProps {
  entry: LeaderboardEntryDTO;
  /** Highlight this row — used when displaying the current user's team */
  isCurrentTeam?: boolean;
}

// ── COMPONENT ─────────────────────────────────────────────────────────────────

export function LeaderboardRow({ entry, isCurrentTeam = false }: LeaderboardRowProps) {
  const theme = useTheme();

  /**
   * toParLabel — format the integer toPar value for display.
   *   -4  → "−4"  (under par, displayed in green)
   *    0  → "E"   (even par)
   *   +3  → "+3"  (over par, displayed in red)
   */
  const toParLabel =
    entry.toPar === 0
      ? 'E'
      : entry.toPar > 0
        ? `+${entry.toPar}`
        : `${entry.toPar}`;

  /**
   * toParColor — semantic color for score relative to par.
   * Under par = good = green.  Over par = red.  Even = neutral primary.
   */
  const toParColor =
    entry.toPar < 0
      ? status.success
      : entry.toPar > 0
        ? status.danger
        : theme.colors.primary;

  /**
   * thruLabel — how many holes the team has completed.
   * Shows "F" (finished) if all holes are done.
   */
  const thruLabel = entry.isComplete ? 'F' : `${entry.holesComplete}`;

  /** Strokes (Stableford: points) behind the leader. Leader shows "—". */
  const backLabel = entry.holesComplete === 0 || entry.strokesBack === 0
    ? '—'
    : `${entry.strokesBack}`;

  /** Best hole number + the gross score recorded on it. */
  const bestHoleLabel  = entry.bestHole == null ? '—' : `${entry.bestHole}`;
  const bestScoreLabel = entry.bestHoleScore == null ? '—' : `${entry.bestHoleScore}`;

  /**
   * Row background — highlighted (lime) for the current user's team,
   * alternating surface white otherwise.
   */
  const rowBackground = isCurrentTeam
    ? theme.colors.highlight
    : theme.colors.surface;

  return (
    <View
      style={[styles.row, { backgroundColor: rowBackground }]}
      accessibilityLabel={
        `Rank ${entry.rank}, ${entry.teamName}, ` +
        `${toParLabel === 'E' ? 'even par' : `${entry.toPar} to par`}, ` +
        `through ${entry.holesComplete} holes`
      }
      accessibilityRole="none"
    >
      {/* ── RANK ── */}
      <Text style={[styles.rank, { color: theme.colors.primary }]}>
        {entry.rank}
      </Text>

      {/* ── TEAM NAME + SPONSOR BADGE ── */}
      <View style={styles.teamNameWrapper}>
        <Text
          style={[styles.teamName, { color: theme.colors.primary }]}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {entry.teamName}
        </Text>

        {/*
          * Sponsor badge — shown if this team's hole sponsor wants logo placement
          * on the leaderboard.  The SponsorBadgeDTO contains name + logoUrl.
          */}
        {entry.sponsorBadge && (
          <View style={[styles.badge, { backgroundColor: theme.colors.accent }]}>
            {entry.sponsorBadge.logoUrl ? (
              <Image
                source={{ uri: entry.sponsorBadge.logoUrl }}
                style={styles.badgeLogo}
                accessibilityLabel={`Sponsored by ${entry.sponsorBadge.name}`}
              />
            ) : (
              <Text
                style={[styles.badgeText, { color: readableTextOn(theme.colors.accent) }]}
                numberOfLines={1}
              >
                {entry.sponsorBadge.name}
              </Text>
            )}
          </View>
        )}
      </View>

      {/* ── TO PAR ── */}
      <Text style={[styles.toPar, { color: toParColor }]}>
        {toParLabel}
      </Text>

      {/* ── STROKES BACK FROM LEADER ── */}
      <Text style={[styles.num, { color: theme.colors.primary }]}>
        {backLabel}
      </Text>

      {/* ── BEST HOLE ── */}
      <Text style={[styles.num, { color: theme.colors.primary }]}>
        {bestHoleLabel}
      </Text>

      {/* ── BEST HOLE SCORE ── */}
      <Text style={[styles.num, { color: theme.colors.primary }]}>
        {bestScoreLabel}
      </Text>

      {/* ── THRU (holes completed) ── */}
      <Text style={[styles.thru, { color: theme.mutedText }]}>
        {thruLabel}
      </Text>
    </View>
  );
}

// ── STYLES ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing[4],
    paddingHorizontal: spacing[4],
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#eef0f2',
  },
  rank: {
    width: 32,
    fontSize: fontSize.xl,
    fontWeight: '700',
    textAlign: 'center',
  },
  teamNameWrapper: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    paddingHorizontal: spacing[3],
  },
  teamName: {
    fontSize: fontSize.lg,
    fontWeight: '600',
    flexShrink: 1,
  },
  badge: {
    paddingHorizontal: spacing[2],
    paddingVertical: spacing[1],
    borderRadius: radius.md,
    maxWidth: 80,
  },
  badgeLogo: {
    width: 48,
    height: 18,
    resizeMode: 'contain',
  },
  badgeText: {
    fontSize: fontSize.xxs,
    fontWeight: '600',
  },
  toPar: {
    width: 44,
    fontSize: fontSize.xl,
    fontWeight: '800',
    textAlign: 'right',
  },
  num: {
    width: 44,
    fontSize: fontSize.sm,
    fontWeight: '600',
    textAlign: 'right',
    marginLeft: spacing[2],
  },
  thru: {
    width: 36,
    fontSize: fontSize.sm,
    fontWeight: '500',
    textAlign: 'right',
    marginLeft: spacing[2],
  },
});
