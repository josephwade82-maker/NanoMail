const BLOCKED_REMOTE_IMAGES_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; font-src data:; media-src data:; base-uri \'none\'; form-action \'none\'">';

/**
 * Add a restrictive CSP to HTML mail so it cannot load remote resources until
 * the user chooses to show them.
 */
export function withBlockedRemoteImages(html: string): string {
  const withoutDoctype = html.replace(/^\s*<!doctype[^>]*>/i, '');
  return `<!doctype html>${BLOCKED_REMOTE_IMAGES_META}${withoutDoctype}`;
}
