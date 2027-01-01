/**
 * Response headers for every page of the public site (EA8), set from
 * next.config.ts.
 *
 * Two policies go out together. The enforced one only covers rules that no page
 * can break: nobody may frame the site, and there are no plugins or <base> tags.
 * The full one is REPORT-ONLY: the browser logs what it would have blocked in
 * the console and blocks nothing. Once a real event has run without reports,
 * send it as Content-Security-Policy instead.
 *
 * 'unsafe-inline' scripts are needed because Next writes its page data as inline
 * scripts. The alternative, a nonce, would make every cached page render per
 * request.
 */
interface Options {
  /** Base URL of the API the browser calls (NEXT_PUBLIC_API_URL). */
  apiUrl: string;
  /** `next dev`: React's dev tools need eval, and there is no HTTPS. */
  isDev: boolean;
}

const LOCKED = ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"];

export function contentSecurityPolicy({ apiUrl, isDev }: Options): string {
  const api = new URL(apiUrl).origin;
  const hub = api.replace(/^http/, 'ws'); // SignalR: http → ws, https → wss
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''} https://js.stripe.com https://*.js.stripe.com`,
    "style-src 'self' 'unsafe-inline'",
    // Event, sponsor and course logos can live on any https host.
    `img-src 'self' data: blob: https: ${api}`,
    "font-src 'self' data:",
    `connect-src 'self' ${api} ${hub} https://api.stripe.com`,
    'frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com',
    "form-action 'self'",
    ...LOCKED,
  ].join('; ');
}

export function securityHeaders(options: Options): { key: string; value: string }[] {
  return [
    { key: 'Content-Security-Policy', value: LOCKED.join('; ') },
    { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicy(options) },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ...(options.isDev ? [] : [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }]),
  ];
}
