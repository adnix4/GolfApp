/** What the organizer can change on the League Emails screen. */
export interface EmailDraft { subject: string; message: string; isActive: boolean }

export interface TextSelection { start: number; end: number }

/** Puts {{NAME}} where the cursor is (replacing a selection) and says where the cursor goes next. */
export function insertToken(text: string, at: TextSelection, name: string): { text: string; cursor: number } {
  const start = Math.min(at.start, text.length);
  const token = `{{${name}}}`;
  return { text: text.slice(0, start) + token + text.slice(Math.min(at.end, text.length)), cursor: start + token.length };
}

export const sameDraft = (a: EmailDraft, b: EmailDraft) =>
  a.subject === b.subject && a.message === b.message && a.isActive === b.isActive;
