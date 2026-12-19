const ENV_KEYS = [
  'MAIL_DOMAIN',
  'MAIL_HOSTNAME',
  'FORGEJO_URL',
  'FORGEJO_CLIENT_ID',
  'FORGEJO_CLIENT_SECRET',
  'ORIGIN',
  'SESSION_SECRET',
  'MAILDIR_ROOT',
  'MAIL_VUSERS_FILE',
  'FORGEJO_MAILBOX_MAP',
  'MAIL_USERS',
  'SENDER_LISTS_DIR',
  'SMTP_HOST',
  'RSPAMD_URL',
  'SMTP_PORT',
  'MAIL_STORAGE_SIZE',
  'WEBMAIL_MAX_MESSAGE_SIZE',
  'WEBMAIL_MAX_ATTACHMENT_SIZE',
  'WEBMAIL_MAX_PARTS',
  'WEBMAIL_MAX_CONCURRENCY',
  'MAIL_LOW_SPACE_PERCENT'
];

// Mirrors src/env.ts for Vite-based unit tests. Exported `let` bindings and
// property accessors keep test mutations visible through $app/env/private.
export function testEnvPlugin() {
  const id = '\0nanomail-test-env';
  return {
    name: 'nanomail-test-env',
    enforce: 'pre',
    resolveId(source) {
      if (source === '$app/env/private') return id;
    },
    load(source) {
      if (source !== id) return;
      return [
        'const target = globalThis.__nanomailTestEnv;',
        ...ENV_KEYS.map((key) => `export let ${key} = target.${key};`),
        ...ENV_KEYS.map(
          (key) =>
            `Object.defineProperty(target, '${key}', { enumerable: true, configurable: true, get() { return ${key}; }, set(value) { ${key} = value; } });`
        )
      ].join('\n');
    }
  };
}
