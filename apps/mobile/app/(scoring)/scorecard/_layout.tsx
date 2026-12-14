import { Stack } from 'expo-router';

/**
 * The Scorecard tab is a small stack: the card itself, and the end-of-round
 * summary that "Finish ✓" on the last hole pushes on top of it.
 *
 * The summary used to be a tab of its own hidden with `href: null`. Since
 * SDK 58, expo-router's Tabs treat a hidden tab as unreachable: focusing one
 * redirects to the first visible tab. "Finish ✓" flashed a blank screen and
 * landed back on the scorecard, remounted at hole 1, and the summary (with the
 * round winners) could never be opened. Inside this stack the tab bar — and
 * the Auction tab — stays on screen, and Back returns to the last hole.
 */
export default function ScorecardStack() {
  return <Stack screenOptions={{ headerShown: false }} />;
}
