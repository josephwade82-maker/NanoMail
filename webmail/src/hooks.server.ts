import type { Handle } from '@sveltejs/kit/hooks';
import { isConfiguredMailbox } from '#lib/server/config';
import { mailboxExists } from '#lib/server/mail';
import { isMailboxOwnedByUser } from '#lib/server/oauth';
import { SESSION_COOKIE, verifySessionToken } from '#lib/server/session';
import type { SessionUser } from '#lib/types';

async function ownsMappedMailbox(user: SessionUser): Promise<boolean> {
  try {
    return await isMailboxOwnedByUser(user.forgejoUserId, user.local);
  } catch (err) {
    console.error('[auth] Could not verify Forgejo mailbox ownership for session:', err);
    return false;
  }
}

export const handle: Handle = async ({ event, resolve }) => {
  const token = event.cookies.get(SESSION_COOKIE);
  let user = token ? verifySessionToken(token) : null;
  if (
    user &&
    (!isConfiguredMailbox(user.local) ||
      !(await mailboxExists(user.local)) ||
      !(await ownsMappedMailbox(user)))
  ) {
    user = null;
  }
  event.locals.user = user;
  const response = await resolve(event);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
};
