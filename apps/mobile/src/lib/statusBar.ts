/**
 * The status bar's icon colour (clock, signal, battery) for what is drawn
 * behind it. AX7: nothing set it, so Android drew its default WHITE icons on
 * the cream page and they all but vanished.
 *
 * Pure so it is testable; the screens render expo-status-bar's <StatusBar>
 * with it. React Native keeps a stack of mounted status bars and the newest
 * wins, so the root layout sets the page colour and a screen or banner that
 * paints the top inset differently mounts its own over it.
 */
import { readableTextOn } from '@gfp/theme';

export function statusBarStyleOn(background: string): 'light' | 'dark' {
  return readableTextOn(background) === '#ffffff' ? 'light' : 'dark';
}
