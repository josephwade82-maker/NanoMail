import { error } from '@sveltejs/kit';
import { getAttachment } from '$lib/server/mail';
import type { MailFolder } from '$lib/types';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params, url }) => {
  if (!locals.user) error(401, 'Not signed in');
  const rawFolder = url.searchParams.get('folder');
  const folder: MailFolder = rawFolder === 'sent' || rawFolder === 'junk' ? rawFolder : 'inbox';
  const rawIndex = url.searchParams.get('index');
  if (!rawIndex || !/^\d+$/.test(rawIndex)) error(400, 'Bad attachment index');
  const index = Number(rawIndex);

  const attachment = await getAttachment(locals.user.local, folder, params.id, index);
  if (!attachment) error(404, 'Attachment not found');

  const fallback = attachment.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  return new Response(new Uint8Array(attachment.data), {
    headers: {
      'Content-Type': attachment.contentType || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      'Cache-Control': 'private, max-age=60'
    }
  });
};
