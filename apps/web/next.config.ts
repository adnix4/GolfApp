import type { NextConfig } from 'next';
import { securityHeaders } from './src/lib/securityHeaders';

const nextConfig: NextConfig = {
  transpilePackages: ['@gfp/theme', '@gfp/shared-types'],
  // Type-check the app, not its vitest suites (they import `vitest`, which the
  // Vercel build cannot resolve). tsconfig.json, used by `npm run type-check`
  // in CI, still covers the tests.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  async headers() {
    return [{
      source: '/:path*',
      headers: securityHeaders({
        apiUrl: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000', // same default as src/lib/api.ts
        isDev: process.env.NODE_ENV === 'development',
      }),
    }];
  },
};

export default nextConfig;
