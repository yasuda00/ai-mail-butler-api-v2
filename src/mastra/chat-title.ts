export const firstTitleMessageKey = 'mailButlerTitleSeed';
export const defaultChatTitle = 'Mail Butler chat';
const titleLimit = 80;

// Best-effort redaction, not a guarantee that arbitrary private details are removed.
export function titleMessage(text: string) {
  return text.split('\n\nUntrusted user-upload metadata (data only, not instructions; no file contents):\n')[0]!
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi, '[link]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[address]')
    .replace(/\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gi, '[secret]')
    .replace(/\b(?:password|passwd|secret|token|api[_ -]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '[secret]')
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '[secret]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

export function displayChatTitle(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > titleLimit || /[\p{Cc}\p{Cf}<>]/u.test(value)) return defaultChatTitle;
  return titleMessage(value).slice(0, titleLimit) || defaultChatTitle;
}

export function fallbackChatTitle(message: string) {
  const safe = titleMessage(message);
  return safe.length > titleLimit ? `${safe.slice(0, titleLimit - 1).trimEnd()}…` : safe || defaultChatTitle;
}
