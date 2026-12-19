import { error } from '@sveltejs/kit';
import { getAttachment, MailLimitError } from '#lib/server/mail';
import type { MailFolder } from '#lib/types';
import type { RequestHandler } from './$types';

const ACTIVE_ATTACHMENT_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-javascript',
  'application/xhtml+xml',
  'application/xml',
  'application/xslt+xml',
  'image/svg',
  'image/svg+xml',
  'text/css',
  'text/ecmascript',
  'text/html',
  'text/javascript',
  'text/xml',
  'text/xsl'
]);

function downloadContentType(contentType: string): string {
  const base = contentType.split(';')[0].trim().toLowerCase();
  if (!base) return 'application/octet-stream';
  if (ACTIVE_ATTACHMENT_TYPES.has(base) || base.endsWith('+xml')) {
    return 'application/octet-stream';
  }
  return contentType;
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
  if (!locals.user) error(401, 'Not signed in');
  const rawFolder = url.searchParams.get('folder');
  const folder: MailFolder = rawFolder === 'sent' || rawFolder === 'junk' ? rawFolder : 'inbox';
  const rawIndex = url.searchParams.get('index');
  const index = rawIndex && /^\d+$/.test(rawIndex) ? Number(rawIndex) : NaN;
  if (!Number.isSafeInteger(index)) error(400, 'Bad attachment index');

  let attachment;
  try {
    attachment = await getAttachment(locals.user.local, folder, params.id, index);
  } catch (err) {
    if (err instanceof MailLimitError) error(413, err.message);
    throw err;
  }
  if (!attachment) error(404, 'Attachment not found');

  const fallback = attachment.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  return new Response(new Uint8Array(attachment.data), {
    headers: {
      'Content-Type': downloadContentType(attachment.contentType || 'application/octet-stream'),
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=60'
    }
  });
};
