import { error, fail, redirect } from '@sveltejs/kit';
import { senderAddress } from '#lib/format';
import {
  deleteMessage,
  getMessage,
  MailLimitError,
  moveMessageToInbox,
  moveMessageToJunk,
  readMessageRaw
} from '#lib/server/mail';
import { trainMessage } from '#lib/server/rspamd';
import {
  getSenderList,
  isSenderList,
  normalizeSenderAddress,
  setSenderList,
  type SenderList
} from '#lib/server/senderLists';
import type { MailFolder } from '#lib/types';
import type { Actions, PageServerLoad } from './$types';

function folderOf(url: URL): MailFolder {
  const folder = url.searchParams.get('folder');
  return folder === 'sent' || folder === 'junk' ? folder : 'inbox';
}

function noticeFor(listed: string | null, sender: string | null): string | null {
  if (!listed || !sender) return null;
  if (listed === 'blacklist' || listed === 'greylist' || listed === 'whitelist') {
    return `${sender} added to the ${listed}.`;
  }
  if (listed === 'none') return `${sender} removed from the sender lists.`;
  return null;
}

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  const folder = folderOf(url);
  let message;
  try {
    message = await getMessage(user.local, folder, params.id);
  } catch (err) {
    if (err instanceof MailLimitError) error(413, err.message);
    throw err;
  }
  if (!message) error(404, 'Message not found');
  const sender = normalizeSenderAddress(senderAddress(message.from));
  const senderList = sender ? await getSenderList(user.local, sender) : null;
  const notice = noticeFor(url.searchParams.get('listed'), sender);
  return { message, folder, sender, senderList, notice };
};

export const actions: Actions = {
  delete: async ({ locals, params, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    const rawFolder = form.get('folder');
    const folder: MailFolder = rawFolder === 'sent' || rawFolder === 'junk' ? rawFolder : 'inbox';
    const deleted = await deleteMessage(user.local, folder, params.id);
    if (!deleted) return fail(404, { error: 'Message not found' });
    redirect(303, folder === 'sent' ? '/sent' : folder === 'junk' ? '/junk' : '/inbox');
  },
  moveToInbox: async ({ locals, params, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    if (form.get('folder') !== 'junk') {
      return fail(400, { error: 'Only messages in Junk can be moved to Inbox.' });
    }
    const result = await moveMessageToInbox(user.local, params.id);
    if (result === 'missing') return fail(404, { error: 'Message not found' });
    if (result === 'error') return fail(500, { error: 'Could not move the message to Inbox.' });
    redirect(303, '/inbox');
  },
  reportSpam: async ({ locals, params, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    if (form.get('folder') !== 'inbox') {
      return fail(400, { error: 'Only messages in Inbox can be reported as spam.' });
    }
    let raw: Buffer | null;
    try {
      raw = await readMessageRaw(user.local, 'inbox', params.id);
    } catch (err) {
      if (err instanceof MailLimitError) return fail(413, { error: err.message });
      console.error('[mail] read message for spam training failed:', err);
      return fail(500, { error: 'Could not read the message.' });
    }
    if (!raw) return fail(404, { error: 'Message not found' });
    try {
      await trainMessage('spam', raw);
    } catch (err) {
      console.error('[mail] RSPAMD spam training failed:', err);
      return fail(500, { error: 'Could not train RSPAMD. The message was not moved.' });
    }
    const result = await moveMessageToJunk(user.local, params.id);
    if (result === 'missing') return fail(404, { error: 'Message not found' });
    if (result === 'error') return fail(500, { error: 'Could not move the message to Junk.' });
    redirect(303, '/junk');
  },
  notSpam: async ({ locals, params, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    if (form.get('folder') !== 'junk') {
      return fail(400, { error: 'Only messages in Junk can be marked as not spam.' });
    }
    let raw: Buffer | null;
    try {
      raw = await readMessageRaw(user.local, 'junk', params.id);
    } catch (err) {
      if (err instanceof MailLimitError) return fail(413, { error: err.message });
      console.error('[mail] read message for ham training failed:', err);
      return fail(500, { error: 'Could not read the message.' });
    }
    if (!raw) return fail(404, { error: 'Message not found' });
    try {
      await trainMessage('ham', raw);
    } catch (err) {
      console.error('[mail] RSPAMD ham training failed:', err);
      return fail(500, { error: 'Could not train RSPAMD. The message was not moved.' });
    }
    const result = await moveMessageToInbox(user.local, params.id);
    if (result === 'missing') return fail(404, { error: 'Message not found' });
    if (result === 'error') return fail(500, { error: 'Could not move the message to Inbox.' });
    redirect(303, '/inbox');
  },
  senderList: async ({ locals, params, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    const rawFolder = form.get('folder');
    const folder: MailFolder = rawFolder === 'sent' || rawFolder === 'junk' ? rawFolder : 'inbox';
    const address = normalizeSenderAddress(String(form.get('address') || ''));
    if (!address) return fail(400, { error: 'This message has no valid sender address.' });
    const rawList = String(form.get('list') || '');
    if (rawList !== 'none' && !isSenderList(rawList)) {
      return fail(400, { error: 'Unknown sender list.' });
    }
    const list: SenderList | null = rawList === 'none' ? null : rawList;
    try {
      await setSenderList(user.local, address, list);
    } catch (err) {
      console.error('[sender-list] update failed:', err);
      return fail(500, { error: 'Could not update the sender list.' });
    }
    redirect(
      303,
      `/mail/${encodeURIComponent(params.id)}?folder=${folder}&listed=${list ?? 'none'}`
    );
  }
};
