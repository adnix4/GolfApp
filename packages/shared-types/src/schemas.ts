// ── ZOD SCHEMAS ───────────────────────────────────────────────────────────────
// Zod schemas mirror the DTO interfaces and are used to validate API responses
// at runtime.  This is especially important for offline-capable mobile scenarios
// where stale cached data might not match the current schema.
//
// Pattern: z.object({...}).strict() — "strict" rejects unknown keys, catching
// accidental extra fields that could indicate a schema mismatch.
//
// Import from '@gfp/shared-types/src/schemas', only where a schema is really
// used: this file is kept out of the main entry so that zod (about 500 KB)
// stays out of apps that don't validate anything with it.

import { z } from 'zod';

// Re-exported so the apps never import 'zod' directly. Everything shared is
// built here, and routing every other workspace through this one module keeps
// the whole monorepo on a single zod instance. That matters even though the
// versions now agree: npm can nest a second copy at any time, and two zod
// instances break `instanceof ZodError`, `.extend()` and `.merge()` even at
// the same major. The matching lint rule lives in eslint.config.mjs.
export { z } from 'zod';

export const GFPThemeSchema = z.object({
  primary:   z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Must be a hex color'),
  action:    z.string().regex(/^#[0-9a-fA-F]{6}$/),
  accent:    z.string().regex(/^#[0-9a-fA-F]{6}$/),
  highlight: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  surface:   z.string().regex(/^#[0-9a-fA-F]{6}$/),
}).strict();

export const EventSchema = z.object({
  id:        z.uuid(),
  orgId:     z.uuid(),
  name:      z.string().min(1),
  eventCode: z.string().length(8),
  format:    z.enum(['scramble', 'stroke', 'stableford', 'best_ball', 'match']),
  startType: z.enum(['shotgun', 'tee_times']),
  holes:     z.union([z.literal(9), z.literal(18)]),
  status:    z.enum(['draft', 'registration', 'active', 'scoring', 'completed', 'cancelled']),
  startAt:   z.string().nullable(),
  config:    z.record(z.string(), z.unknown()),  // flexible JSONB — validated per-field elsewhere
  course:    z.unknown().nullable(), // CourseSchema defined separately
});

export const LeaderboardEntrySchema = z.object({
  rank:          z.number().int().positive(),
  teamId:        z.uuid(),
  teamName:      z.string(),
  toPar:         z.number().int(),
  grossTotal:    z.number().int().nonnegative(),
  holesComplete: z.number().int().min(0).max(18),
  isComplete:    z.boolean(),
  strokesBack:   z.number().int().nonnegative(),
  bestHole:      z.number().int().min(1).max(18).nullable(),
  bestHoleScore: z.number().int().positive().nullable(),
  sponsorBadge:  z.unknown().nullable(),
});

export const LeaderboardSchema = z.array(LeaderboardEntrySchema);

/**
 * Type helpers — infer TypeScript types from Zod schemas so we don't duplicate
 * the type definitions.  The z.infer<> pattern ensures the Schema and the type
 * are always in sync.
 */
export type GFPThemeFromSchema = z.infer<typeof GFPThemeSchema>;
export type LeaderboardEntry   = z.infer<typeof LeaderboardEntrySchema>;
