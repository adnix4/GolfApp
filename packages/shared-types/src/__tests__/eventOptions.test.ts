/// <reference types="node" />  // the challenge-type test reads the API enum source
import { describe, it, expect } from 'vitest';
import {
  FORMAT_OPTIONS, FORMAT_LABELS, FORMAT_HINTS,
  START_OPTIONS, START_LABELS, START_HINTS,
  HOLES_OPTIONS,
  fmtAgeGroup,
  CHALLENGE_TYPE_OPTIONS, CHALLENGE_TYPE_LABELS, challengeTypeLabel,
} from '../eventOptions';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('event option tables', () => {
  it('FORMAT_LABELS covers every admin-form format choice', () => {
    for (const f of FORMAT_OPTIONS) {
      expect(FORMAT_LABELS[f]).toBeDefined();
    }
  });

  it('FORMAT_HINTS covers every admin-form format choice', () => {
    for (const f of FORMAT_OPTIONS) {
      expect(FORMAT_HINTS[f]).toBeDefined();
    }
  });

  it('FORMAT_LABELS includes Match for league display even though admin form omits it', () => {
    expect(FORMAT_LABELS.Match).toBe('Match Play');
    expect(FORMAT_OPTIONS).not.toContain('Match');
  });

  it('START_LABELS and START_HINTS cover every start choice', () => {
    for (const s of START_OPTIONS) {
      expect(START_LABELS[s]).toBeDefined();
      expect(START_HINTS[s]).toBeDefined();
    }
  });

  it('HOLES_OPTIONS exposes the canonical 9/18 choice', () => {
    expect(HOLES_OPTIONS).toEqual([9, 18]);
  });
});

describe('fmtAgeGroup', () => {
  it('returns null for null/undefined/empty input', () => {
    expect(fmtAgeGroup(null)).toBeNull();
    expect(fmtAgeGroup(undefined)).toBeNull();
    expect(fmtAgeGroup('')).toBeNull();
  });

  it('formats the three known buckets', () => {
    expect(fmtAgeGroup('Under30')).toBe('Under 30');
    expect(fmtAgeGroup('From30To50')).toBe('30–50');
    expect(fmtAgeGroup('Over50')).toBe('Over 50');
  });

  it('falls back to the raw value for unknown inputs', () => {
    expect(fmtAgeGroup('SeniorPro')).toBe('SeniorPro');
  });
});

describe('challenge types', () => {
  it('match the API ChallengeType enum, in order', () => {
    // A drifted list is how the mobile app came to label LongestPutt/KP (no
    // such types) and to miss three real ones.
    const cs = readFileSync(resolve(__dirname, '../../../../apps/api/Domain/Enums/AllEnums.cs'), 'utf8');
    const body = cs.match(/public enum ChallengeType\s*\{([\s\S]*?)\}/)![1];
    const names = body
      .replace(/\/\/.*$/gm, '')
      .split(',')
      .map((n: string) => n.trim())
      .filter(Boolean);
    expect(names).toEqual([...CHALLENGE_TYPE_OPTIONS]);
  });

  it('every type has a label', () => {
    for (const t of CHALLENGE_TYPE_OPTIONS) expect(CHALLENGE_TYPE_LABELS[t]).toBeTruthy();
  });

  it('challengeTypeLabel labels known types, passes unknown ones, nulls empty', () => {
    expect(challengeTypeLabel('LongestDrive')).toBe('Longest Drive');
    expect(challengeTypeLabel('ClosestToPin')).toBe('Closest to the Pin');
    expect(challengeTypeLabel('NewThing')).toBe('NewThing');
    expect(challengeTypeLabel('')).toBeNull();
    expect(challengeTypeLabel(null)).toBeNull();
  });
});
