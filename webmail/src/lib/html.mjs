import { sanitizeHtml } from './sanitizeHtml.mjs';

export const BLOCKED_REMOTE_IMAGES_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; object-src \'none\'; frame-src \'none\'; connect-src \'none\'; img-src data:; style-src \'unsafe-inline\'; font-src data:; media-src data:; base-uri \'none\'; form-action \'none\'">';

/**
 * Sanitize HTML mail and put it in a complete document with a restrictive CSP
 * in the head, so it cannot load remote resources until the user chooses to
 * show them.
 * @param {string} html
 * @returns {string}
 */
export function withBlockedRemoteImages(html) {
  const safe = sanitizeHtml(html);
  return `<!doctype html><html><head><meta charset="utf-8">${BLOCKED_REMOTE_IMAGES_META}</head><body>${safe}</body></html>`;
}
