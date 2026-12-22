/**
 * TeamCard — Player Roster, Starting Hole, Tee Time, Check-In Status
 * ─────────────────────────────────────────────────────────────────────────────
 * Displays a team's complete information card used on:
 *   • Admin Registration Panel (team list with check-in controls)
 *   • Free Agent Board (team cards on the right side of the kanban)
 *   • Check-In Screen (team expanded view after QR scan)
 *
 * RULE: No Platform.OS checks.  StyleSheet.create() only.
 *
 * NOTE: This is the foundational structure.  Phase 1 implementation will
 * flesh out the full check-in interaction and invite link controls.
 */

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { TeamDTO } from '@gfp/shared-types';
import { useTheme } from './ThemeProvider';
import { formatTime } from '@gfp/shared-types';
import { fontSize, radius, spacing, status } from '@gfp/theme';

interface TeamCardProps {
  team: TeamDTO;
  /** If true, shows the QR scan button for individual player check-in */
  showCheckIn?: boolean;
}

export function TeamCard({ team, showCheckIn: _showCheckIn = false }: TeamCardProps) {
  const theme = useTheme();

  /**
   * checkInColor — reflects the team's overall check-in progress.
   *   Complete   → green (every golfer on the roster is in)
   *   CheckedIn  → amber (some golfers scanned)
   *   Pending    → grey  (no one has scanned yet)
   *
   * PascalCase because that is the wire format — the API projects the enum with
   * `.ToString()`. These comparisons previously used snake_case and silently
   * never matched, so every team rendered grey.
   */
  const checkInColor =
    team.checkInStatus === 'Complete'   ? status.success :
    team.checkInStatus === 'CheckedIn'  ? status.warning :
                                          '#95a5a6';

  return (
    <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.accent }]}>
      {/* ── TEAM HEADER ── */}
      <View style={styles.header}>
        <Text style={[styles.teamName, { color: theme.colors.primary }]} numberOfLines={1}>
          {team.name}
        </Text>
        {/* Check-in status dot */}
        <View style={[styles.statusDot, { backgroundColor: checkInColor }]} />
      </View>

      {/* ── START INFO ── */}
      <View style={styles.startInfo}>
        {team.startingHole && (
          <Text style={[styles.infoText, { color: theme.actionText }]}>
            Hole {team.startingHole}
          </Text>
        )}
        {team.teeTime && (
          <Text style={[styles.infoText, { color: theme.actionText }]}>
            {formatTime(team.teeTime)}
          </Text>
        )}
        <Text style={[styles.infoText, { color: theme.mutedText }]}>
          {team.players.length}/{team.maxPlayers} players
        </Text>
      </View>

      {/* ── PLAYER LIST ── */}
      {team.players.map((player) => (
        <View key={player.id} style={styles.playerRow}>
          <Text style={[styles.playerName, { color: theme.colors.primary }]}>
            {player.firstName} {player.lastName}
          </Text>
          <View style={[
            styles.playerStatus,
            { backgroundColor: player.checkInStatus === 'CheckedIn' ? '#eafaf1' : '#f8f9fa' }
          ]}>
            <Text style={{ fontSize: fontSize.xxs, color: player.checkInStatus === 'CheckedIn' ? theme.statusText.success : theme.mutedText }}>
              {player.checkInStatus === 'CheckedIn' ? '✓ In' : 'Pending'}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing[4],
    marginVertical: spacing[2],
    boxShadow: '0px 2px 10px rgba(0, 0, 0, 0.06)',
    elevation: 2,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing[2],
  },
  teamName: {
    fontSize: fontSize.xl,
    fontWeight: '700',
    flex: 1,
  },
  statusDot: {
    width: 12,
    height: 12,
    borderRadius: radius.sm,
    marginLeft: spacing[2],
  },
  startInfo: {
    flexDirection: 'row',
    gap: spacing[4],
    marginBottom: spacing[3],
  },
  infoText: {
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  playerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing[2],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#eeeeee',
  },
  playerName: {
    fontSize: fontSize.md,
    fontWeight: '500',
  },
  playerStatus: {
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1],
    borderRadius: radius.full,
  },
});
