'use client';

import type { Ref } from 'react';
import {
  challengeHoleLabel, challengeResultLabel, type PublicAwards,
} from '@gfp/shared-types';
import { tvWin } from './scoresPollerStyles';

/**
 * The winner, split over two lines: at TV size "Josh Martinez · Sand Trap
 * Snipers" wraps mid-team-name, so the golfer gets the big line and the team
 * a smaller one beneath. A challenge credited to the whole team has no golfer,
 * so the team takes the big line instead.
 */
function Winner({ playerName, teamName }: { playerName: string | null; teamName: string }) {
  return (
    <>
      <p style={tvWin.winner}>{playerName ?? teamName}</p>
      {playerName && <p style={tvWin.team}>{teamName}</p>}
    </>
  );
}

/**
 * The TV board's winners slide (AW1). The board alternates it with the final
 * standings once the event is Completed: a ceremony is the one time the whole
 * room is looking at the screen, and the table alone never said who won the
 * long drive. Same content as the event page's AwardsCard, sized for a room.
 *
 * `ref` lands on the scrolling element so the shared TV auto-scroll can move
 * it when a long list of winners doesn't fit the screen.
 */
export default function TvWinnersPanel(
  { awards, ref }: { awards: PublicAwards; ref?: Ref<HTMLElement> },
) {
  return (
    <section ref={ref} style={tvWin.wrap} className="gfp-motion" aria-labelledby="gfp-tv-winners-title">
      <h2 id="gfp-tv-winners-title" style={tvWin.title}>🏆 Winners</h2>

      {awards.challenges.length > 0 && (
        <>
          <h3 style={tvWin.group}>Hole Challenges</h3>
          <ul style={tvWin.grid}>
            {awards.challenges.map(c => {
              const result = challengeResultLabel(c);
              const detail = [result, c.prizeDescription && `Prize: ${c.prizeDescription}`,
                c.sponsorName && `Sponsored by ${c.sponsorName}`].filter(Boolean).join(' · ');
              return (
                <li key={c.id} style={tvWin.card}>
                  <p style={tvWin.name}>
                    {c.description}
                    <span style={tvWin.meta}> · {challengeHoleLabel(c.holeNumber)}</span>
                  </p>
                  <Winner playerName={c.playerName} teamName={c.teamName} />
                  {detail && <p style={tvWin.detail}>{detail}</p>}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {awards.awards.length > 0 && (
        <>
          <h3 style={tvWin.group}>Player Awards</h3>
          <ul style={tvWin.grid}>
            {awards.awards.map(w => {
              const detail = [w.display, w.description].filter(Boolean).join(' · ');
              return (
                <li key={w.key} style={tvWin.card}>
                  <p style={tvWin.name}>{w.name}</p>
                  <Winner playerName={w.playerName} teamName={w.teamName} />
                  {detail && <p style={tvWin.detail}>{detail}</p>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
