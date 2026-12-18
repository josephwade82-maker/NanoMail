import type { Handle } from '@sveltejs/kit';
import { isConfiguredMailbox } from '$lib/server/config';
import { mailboxExists } from '$lib/server/mail';
import { SESSION_COOKIE, verifySessionToken } from '$lib/server/session';

export const handle: Handle = async ({ event, resolve }) => {
  const token = event.cookies.get(SESSION_COOKIE);
  let user = token ? verifySessionToken(token) : null;
  if (user && (!isConfiguredMailbox(user.local) || !(await mailboxExists(user.local)))) {
    user = null;
  }
  event.locals.user = user;
  const response = await resolve(event);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
};
