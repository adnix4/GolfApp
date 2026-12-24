/**
 * The nav item for the route: the one whose segment path is the longest
 * prefix of it, so /admin/settings lights Settings and not Organizations.
 */
export function activeNavSegment(items: readonly { segment: string }[], route: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestLen = 0;
  for (const { segment } of items) {
    const parts = segment.split('/');
    if (parts.length > bestLen && parts.every((part, i) => route[i] === part)) {
      best = segment; bestLen = parts.length;
    }
  }
  return best;
}
