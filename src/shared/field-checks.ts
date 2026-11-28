import type { CandidateProfile } from "./types";

// Review-time format checks (experiment exp/ocria-nano-ocr). OCR engines'
// own confidence does not separate right from wrong text (OCRia rated the
// misread "Giröna" 98.3, above correct lines), so the review screen flags
// values that fail deterministic checks instead. Pure and cheap: run live on
// every edit so a flag disappears as soon as the user fixes the value.
// Keys are the same field paths the review form uses ("work[0].start").

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const NAME_RE = /^\p{L}[\p{L}\p{M}' .-]*$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const PHONE_CHARS_RE = /^\+?[\d\s().\-/]+$/;
// glyphs OCR leaves behind that never belong in a title / company / school
const OCR_GLYPH_RE = /[«»©®¢°¬|_~^]/;
// 0 or 1 inside a word ("Micr0soft", "Goog1e"): a classic O/l misread
const DIGIT_IN_WORD_RE = /\p{L}[01]\p{L}/u;

function thisMonth(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function textIssue(value: string): string | undefined {
  if (OCR_GLYPH_RE.test(value)) return "Has a stray symbol, likely a misread character";
  if (DIGIT_IN_WORD_RE.test(value)) return "Looks like a misread letter (0 for O, 1 for l)";
  return undefined;
}

/** Field path -> short reason the value looks wrong. Empty values are never flagged. */
export function fieldIssues(p: CandidateProfile, now = new Date()): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (path: string, issue: string | undefined) => {
    if (issue) out[path] = issue;
  };

  for (const key of ["firstName", "lastName"] as const) {
    const v = p.basics[key].trim();
    if (v && !NAME_RE.test(v)) add(`basics.${key}`, "Has digits or symbols a name usually doesn't");
  }
  const email = p.basics.email.trim();
  if (email && !EMAIL_RE.test(email)) add("basics.email", "Doesn't look like a complete email address");
  const phone = p.basics.phone.trim();
  if (phone) {
    const digits = phone.replace(/\D/g, "").length;
    if (!PHONE_CHARS_RE.test(phone)) add("basics.phone", "Has characters a phone number shouldn't");
    else if (digits < 7 || digits > 15) add("basics.phone", `Has ${digits} digits; phone numbers have 7 to 15`);
  }

  const month = thisMonth(now);
  p.work.forEach((w, i) => {
    add(`work[${i}].title`, w.title && textIssue(w.title));
    add(`work[${i}].company`, w.company && textIssue(w.company));
    add(`work[${i}].location`, w.location && textIssue(w.location));
    if (w.start && !MONTH_RE.test(w.start)) add(`work[${i}].start`, "Use YYYY-MM, e.g. 2021-03");
    else if (w.start > month) add(`work[${i}].start`, "Starts in the future");
    if (w.end && !MONTH_RE.test(w.end)) add(`work[${i}].end`, "Use YYYY-MM, e.g. 2023-08");
    else if (w.end && w.start && MONTH_RE.test(w.start) && w.end < w.start) add(`work[${i}].end`, "Ends before it starts");
  });
  p.education.forEach((e, i) => {
    add(`education[${i}].school`, e.school && textIssue(e.school));
    add(`education[${i}].degree`, e.degree && textIssue(e.degree));
    if (e.end && !MONTH_RE.test(e.end)) add(`education[${i}].end`, "Use YYYY-MM, e.g. 2019-06");
  });
  return out;
}
