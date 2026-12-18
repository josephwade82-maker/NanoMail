import { fail, redirect } from '@sveltejs/kit';
import { listMessages, moveMessageToInbox } from '$lib/server/mail';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  return { messages: await listMessages(user.local, 'junk') };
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
