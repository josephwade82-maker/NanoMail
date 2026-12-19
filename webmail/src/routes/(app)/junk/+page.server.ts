import { fail, redirect } from '@sveltejs/kit';
import { listMailboxPage, moveMessageToInbox, parsePageParam } from '#lib/server/mail';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  return await listMailboxPage(
    user.local,
    'junk',
    parsePageParam(url.searchParams.get('page')),
    url.searchParams.get('snapshot'),
    url.searchParams.get('olderThan'),
    url.searchParams.get('newerThan')
  );
};

export const actions: Actions = {
  moveToInbox: async ({ locals, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    const id = form.get('id');
    if (typeof id !== 'string' || !id) return fail(400, { error: 'Message not found.' });
    const result = await moveMessageToInbox(user.local, id);
    if (result === 'missing') return fail(404, { error: 'Message not found.' });
    if (result === 'error') return fail(500, { error: 'Could not move the message to Inbox.' });
    redirect(303, '/junk');
  }
};
