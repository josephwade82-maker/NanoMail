import { defineEnvVars } from '@sveltejs/kit/env';

const optionalString = (value: string | undefined) => value ?? '';

export const variables = defineEnvVars({
  MAIL_DOMAIN: { schema: optionalString },
  MAIL_HOSTNAME: { schema: optionalString },
  FORGEJO_URL: { schema: optionalString },
  FORGEJO_CLIENT_ID: { schema: optionalString },
  FORGEJO_CLIENT_SECRET: { schema: optionalString },
  ORIGIN: { schema: optionalString },
  SESSION_SECRET: { schema: optionalString },
  MAILDIR_ROOT: { schema: optionalString },
  MAIL_VUSERS_FILE: { schema: optionalString },
  FORGEJO_MAILBOX_MAP: { schema: optionalString },
  MAIL_USERS: { schema: optionalString },
  SENDER_LISTS_DIR: { schema: optionalString },
  SMTP_HOST: { schema: optionalString },
  RSPAMD_URL: { schema: optionalString },
  SMTP_PORT: { schema: optionalString },
  MAIL_STORAGE_SIZE: { schema: optionalString },
  WEBMAIL_MAX_MESSAGE_SIZE: { schema: optionalString },
  WEBMAIL_MAX_ATTACHMENT_SIZE: { schema: optionalString },
  WEBMAIL_MAX_PARTS: { schema: optionalString },
  WEBMAIL_MAX_CONCURRENCY: { schema: optionalString },
  MAIL_LOW_SPACE_PERCENT: { schema: optionalString }
});
