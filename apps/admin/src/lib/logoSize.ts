/**
 * Is an event logo big enough for the TV scoreboard? (problem list U7h)
 *
 * The TV board (web /scores?tv=1) shows the event logo in its header at up to
 * 64 px tall and 220 px wide, scaled to fit. Most screens it runs on are 4K
 * TVs or high-density displays that draw each CSS pixel with two device
 * pixels, so a logo needs about twice that box to stay sharp. Nothing in
 * admin said so — and brand extraction can land a site's 32 px favicon there,
 * which looks fine in a small preview and blurry across a ballroom.
 *
 * Kept free of React so the rule is testable.
 */

/** The TV header's logo box, in CSS pixels (scoresPollerStyles.ts tv.logo). */
export const TV_LOGO_BOX = { width: 220, height: 64 } as const;

/** Device pixels per CSS pixel to plan for: 4K TVs and most laptops. */
export const TV_LOGO_DENSITY = 2;

export interface LogoSizeAdvice {
  /** The logo's own size, as loaded. */
  width:  number;
  height: number;
  /** The smallest size that stays sharp on the board, same aspect ratio. */
  minWidth:  number;
  minHeight: number;
}

/**
 * Null when the logo is big enough (or can't be judged); otherwise its size and
 * the size it should be. SVGs are vector and scale cleanly, so a URL ending in
 * .svg is never flagged, whatever size the browser reports for it.
 */
export function logoSizeAdvice(width: number, height: number, url = ''): LogoSizeAdvice | null {
  if (!(width > 0 && height > 0)) return null;
  if (/\.svg(?:[?#]|$)/i.test(url)) return null;

  // How the board scales it: fit inside the box, keeping its proportions.
  const scale = Math.min(TV_LOGO_BOX.width / width, TV_LOGO_BOX.height / height);
  // Sharp when each displayed CSS pixel has TV_LOGO_DENSITY source pixels behind it.
  if (scale * TV_LOGO_DENSITY <= 1) return null;

  const factor = scale * TV_LOGO_DENSITY;
  // The epsilon keeps float noise (220 / 400 * 2 = 1.1000000000000001) from
  // rounding an exact answer up a pixel.
  const up = (n: number) => Math.ceil(n - 1e-9);
  return {
    width, height,
    minWidth:  up(width  * factor),
    minHeight: up(height * factor),
  };
}

/** The line admin shows under the logo preview. */
export function logoSizeMessage(a: LogoSizeAdvice): string {
  return `This logo is ${a.width}×${a.height} px, so it will look blurry on the TV scoreboard. ` +
    `For a sharp result, upload one at least ${a.minWidth}×${a.minHeight} px, or an SVG.`;
}
