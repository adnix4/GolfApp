import { describe, it, expect } from 'vitest';
import { insertToken, sameDraft } from '../lib/leagueEmails';

describe('insertToken', () => {
  it('goes in at the cursor and moves the cursor past it', () => {
    expect(insertToken('Hi , welcome', { start: 3, end: 3 }, 'FIRST_NAME'))
      .toEqual({ text: 'Hi {{FIRST_NAME}}, welcome', cursor: 17 });
  });
  it('replaces what is selected', () => {
    expect(insertToken('Hi golfer!', { start: 3, end: 9 }, 'FIRST_NAME').text).toBe('Hi {{FIRST_NAME}}!');
  });
  it('goes at the end when the remembered cursor is past a shortened text', () => {
    expect(insertToken('Hi', { start: 50, end: 60 }, 'X')).toEqual({ text: 'Hi{{X}}', cursor: 7 });
  });
});

it('sameDraft notices a change to any part', () => {
  const draft = { subject: 'a', message: 'b', isActive: true };
  expect(sameDraft(draft, { ...draft })).toBe(true);
  for (const change of [{ subject: 'x' }, { message: 'x' }, { isActive: false }]) {
    expect(sameDraft(draft, { ...draft, ...change })).toBe(false);
  }
});
