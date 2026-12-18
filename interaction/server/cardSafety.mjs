import { problem } from './store.mjs';

export const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export const forbidden = /(?:FFT|FPT|SFT|SPT|OFT|OPT|GST|TKT)-|頭獎|特等獎|[一二三]等獎|大獎|小獎|\b(?:Grand|Large|Medium|Small|FT|PT|Guest|tier|pool|ticket_?no|participant_?id)\b/i;

export function extractVisibleCardText(output) {
  return String(output)
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>|<!doctype[^>]*>/gi, ' ');
}

export function assertSafeCardOutput(output, participant = {}) {
  const visible = extractVisibleCardText(output);
  if (forbidden.test(visible)) throw problem('UNSAFE_CARD_OUTPUT', 422);
  const id = participant?.participantId;
  if (id) {
    const isShortNumeric = /^\d{1,6}$/.test(id);
    const leaked = isShortNumeric
      ? visible.trim() === id
      : [id, escapeHtml(id), encodeURIComponent(id)].some(value => visible.includes(value));
    if (leaked) throw problem('UNSAFE_CARD_OUTPUT', 422);
  }
  return output;
}

export function checkParticipantCardSafety(participant) {
  const issues = [];
  const shortNumericId = /^\d{1,6}$/.test(String(participant?.participantId ?? ''));
  for (const field of ['name', 'department', 'tableNo']) {
    const value = String(participant?.[field] ?? '');
    try {
      if (field === 'tableNo' && shortNumericId) assertSafeCardOutput(value);
      else assertSafeCardOutput(value, participant);
    } catch {
      issues.push(field);
    }
  }
  return issues;
}
