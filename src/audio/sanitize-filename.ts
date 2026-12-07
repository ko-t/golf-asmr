import { FALLBACK_BASENAME } from '../types/audio';

const FORBIDDEN_FILENAME_CHARS = new Set(['/', '\\', ':', '*', '?', '"', '<', '>', '|']);

function isForbiddenOrControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x1f || code === 0x7f) {
    return true;
  }
  return FORBIDDEN_FILENAME_CHARS.has(ch);
}

/**
 * Sanitizes an untrusted original file name once into a safe base name
 * per BR4.1 / SD-06.
 *
 * 1. Strips the final extension once when `lastDot > 0` (leading-dot names like `.m4a` keep it).
 * 2. Replaces filesystem-forbidden characters (`/ \ : * ? " < > |`) and ASCII control chars
 *    (`U+0000..U+001F`, `U+007F`) with `_`.
 * 3. Trims leading/trailing whitespace and repeatedly strips trailing dots and whitespace.
 * 4. Falls back to `shot-track` when empty or consisting solely of `_`.
 */
export function sanitizeBaseName(originalFileName: string): string {
  const lastDot = originalFileName.lastIndexOf('.');
  const withoutExt = lastDot > 0 ? originalFileName.slice(0, lastDot) : originalFileName;

  let replaced = '';
  for (let i = 0; i < withoutExt.length; i += 1) {
    const ch = withoutExt[i];
    replaced += isForbiddenOrControlChar(ch) ? '_' : ch;
  }

  const cleaned = replaced
    .trim()
    .replace(/[.\s]+$/, '')
    .trim();
  if (cleaned.length === 0 || /^_+$/.test(cleaned)) {
    return FALLBACK_BASENAME;
  }

  return cleaned;
}
