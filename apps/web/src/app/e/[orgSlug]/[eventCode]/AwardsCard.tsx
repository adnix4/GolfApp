import {
  challengeHoleLabel, challengeResultLabel, hasPublicWinners, winnerLabel, type PublicAwards,
} from '@gfp/shared-types';
import { s } from './eventPageStyles';

/**
 * The event's winners: player awards and hole-challenge winners (AW1).
 * The API only announces them once the event is Completed, so this renders
 * nothing before then — or when nothing was won.
 */
export default function AwardsCard({ awards }: { awards: PublicAwards | null }) {
  if (!awards || !hasPublicWinners(awards)) return null;

  return (
    <section style={s.card} aria-labelledby="gfp-winners-title">
      <h2 id="gfp-winners-title" style={s.cardTitle}>🏆 Winners</h2>

      {awards.challenges.length > 0 && (
        <>
          <h3 style={a.groupTitle}>Hole Challenges</h3>
          <ul style={a.list}>
            {awards.challenges.map(c => {
              const result = challengeResultLabel(c);
              return (
                <li key={c.id} style={a.item}>
                  <p style={a.title}>
                    {c.description}
                    <span style={a.meta}> · {challengeHoleLabel(c.holeNumber)}</span>
                  </p>
                  <p style={a.winner}>{winnerLabel(c)}</p>
                  {(result || c.prizeDescription || c.sponsorName) && (
                    <p style={a.detail}>
                      {[result, c.prizeDescription && `Prize: ${c.prizeDescription}`,
                        c.sponsorName && `Sponsored by ${c.sponsorName}`].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {awards.awards.length > 0 && (
        <>
          <h3 style={a.groupTitle}>Player Awards</h3>
          <ul style={a.list}>
            {awards.awards.map(w => (
              <li key={w.key} style={a.item}>
                <p style={a.title}>{w.name}</p>
                <p style={a.winner}>{winnerLabel(w)}</p>
                <p style={a.detail}>
                  {[w.display, w.description].filter(Boolean).join(' · ')}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const a = {
  groupTitle: { fontSize: '0.8rem', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase' as const, color: '#4b5563', margin: '0.75rem 0 0.5rem' },
  list:       { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '0.75rem' },
  item:       { borderLeft: '3px solid var(--color-action)', paddingLeft: '0.75rem' },
  title:      { margin: 0, fontWeight: 700, color: 'var(--color-primary)' },
  meta:       { fontWeight: 400, color: '#4b5563' },
  winner:     { margin: '0.15rem 0 0', fontSize: '1rem', color: '#111827' },
  detail:     { margin: '0.15rem 0 0', fontSize: '0.85rem', color: '#4b5563', lineHeight: 1.5 },
};
