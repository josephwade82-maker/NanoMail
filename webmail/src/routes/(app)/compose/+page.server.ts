import { fail, redirect } from '@sveltejs/kit';
import { mailboxExists, saveToSent } from '#lib/server/mail';
import { parseAddressList, sendMail } from '#lib/server/smtp';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
  if (!locals.user) redirect(303, '/login');
  return {
    to: url.searchParams.get('to') || '',
    subject: url.searchParams.get('subject') || ''
  };
};

export const actions: Actions = {
  default: async ({ request, locals }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    if (!(await mailboxExists(user.local))) {
      return fail(403, { error: 'Your account has no mailbox on this server.' });
    }

    const form = await request.formData();
    const toRaw = String(form.get('to') || '').trim();
    const ccRaw = String(form.get('cc') || '').trim();
    const subject = String(form.get('subject') || '').trim();
    const body = String(form.get('body') || '');
    const values = { to: toRaw, cc: ccRaw, subject, body };

    if (!toRaw) return fail(400, { error: 'Add at least one recipient.', ...values });
    if (toRaw.length > 4000 || ccRaw.length > 4000) {
      return fail(400, { error: 'Too many recipients.', ...values });
    }
    if (subject.length > 500) return fail(400, { error: 'The subject is too long.', ...values });
    if (body.length > 500000) return fail(400, { error: 'The message body is too large.', ...values });

    let to: string[];
    let cc: string[];
    try {
      to = parseAddressList(toRaw, 'To');
      cc = parseAddressList(ccRaw, 'Cc');
    } catch (err) {
      return fail(400, {
        error: err instanceof Error ? err.message : 'Invalid email address.',
        ...values
      });
    }
    if (!to.length) return fail(400, { error: 'Add at least one recipient.', ...values });

    try {
      const sent = await sendMail({
        fromName: user.name,
        fromAddress: user.address,
        to,
        cc,
        subject: subject || '(no subject)',
        text: body.replace(/\r\n/g, '\n')
      });
      try {
        await saveToSent(user.local, sent.raw);
      } catch (err) {
        console.error('[compose] sent message but could not save the Sent copy:', err);
      }
      return {
        success: true,
        sentTo: [...to, ...cc].join(', '),
        to: '',
        cc: '',
        subject: '',
        body: ''
      };
    } catch (err) {
      console.error('[compose] send failed:', err);
      return fail(502, {
        error: err instanceof Error ? err.message : 'Could not send the message.',
        ...values
      });
    }
  }
};
