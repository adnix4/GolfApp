import { FORMAT_LABELS, scoringRules, scoringRulesSummary } from '@gfp/shared-types';
import type { PublicEventData } from '@/lib/api';

/**
 * The format with its scoring options (U8), e.g. "Best Ball · 2 best balls
 * count · pick up at double par", so a golfer knows the rules before signing up.
 */
export function formatLine(event: Pick<PublicEventData, 'format' | 'maxHoleScore' | 'bestBallRule'>): string {
  const label   = FORMAT_LABELS[event.format] ?? titleCase(event.format);
  const options = scoringRulesSummary(scoringRules(event.format, event.maxHoleScore, event.bestBallRule));
  return options ? `${label} · ${options}` : label;
}

function titleCase(snake: string): string {
  return snake.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
