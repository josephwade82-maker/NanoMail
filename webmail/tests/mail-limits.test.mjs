import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const LOCAL = 'alice';
const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIMIT_ENV_KEYS = [
  'WEBMAIL_MAX_MESSAGE_SIZE',
  'WEBMAIL_MAX_ATTACHMENT_SIZE',
  'WEBMAIL_MAX_PARTS',
  'WEBMAIL_MAX_CONCURRENCY'
];

const env = {};
let vite;
let mail;
let configModule;
let attachmentRoute;
let pageRoute;
let root;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setLimits({
  messageSize = '64K',
  attachmentSize = '1K',
  parts = '50',
  concurrency = '4'
} = {}) {
  env.WEBMAIL_MAX_MESSAGE_SIZE = messageSize;
  env.WEBMAIL_MAX_ATTACHMENT_SIZE = attachmentSize;
  env.WEBMAIL_MAX_PARTS = parts;
  env.WEBMAIL_MAX_CONCURRENCY = concurrency;
}

function simpleMessage({ subject = 'Limit test', body = 'Hello' } = {}) {
  return [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    `Subject: ${subject}`,
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <limit-test@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body
  ].join('\r\n');
}

function fixedSizeMessage(size, subject = 'Exact size') {
  const prefix = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    `Subject: ${subject}`,
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <fixed-size@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    ''
  ].join('\r\n');
  const bodySize = size - Buffer.byteLength(prefix);
  assert.ok(bodySize >= 0, `size ${size} is too small for message headers`);
  return Buffer.concat([Buffer.from(prefix, 'utf8'), Buffer.alloc(bodySize, 0x61)]);
}

function textPart(text) {
  return {
    headers: ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 7bit'],
    body: text
  };
}

function attachmentPart(filename, data, contentType = 'application/octet-stream') {
  return {
    headers: [
      `Content-Type: ${contentType}; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64'
    ],
    body: Buffer.from(data).toString('base64')
  };
}

function multipartMessage(parts, boundary = 'nanomail-limit-boundary') {
  const lines = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Multipart limit test',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <multipart-limit@example.com>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ''
  ];
  for (const part of parts) {
    lines.push(`--${boundary}`, ...part.headers, '', part.body);
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

async function writeMessage(id, raw, sub = 'new', folder = '') {
  const dir = path.join(root, LOCAL, folder, sub);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, id), raw);
}

async function expectLimitError(promise, code, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof mail.MailLimitError, `expected MailLimitError, got ${err}`);
    assert.equal(err.code, code);
    assert.match(err.message, pattern);
    return true;
  });
}

async function expectHttpError(promise, status, pattern) {
  await assert.rejects(promise, (err) => {
    assert.equal(err?.status, status);
    assert.match(String(err?.body?.message || ''), pattern);
    return true;
  });
}

async function withReadTracker(fn) {
  const originalOpen = fs.open;
  let active = 0;
  let maxActive = 0;
  const tracker = {
    get active() {
      return active;
    },
    get maxActive() {
      return maxActive;
    },
    reset() {
      maxActive = 0;
    }
  };

  fs.open = async (...args) => {
    const handle = await originalOpen.apply(fs, args);
    active += 1;
    if (active > maxActive) maxActive = active;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        active -= 1;
      }
    };
    return {
      stat: (...statArgs) => handle.stat(...statArgs),
      read: async (...readArgs) => {
        await delay(20);
        return handle.read(...readArgs);
      },
      close: async (...closeArgs) => {
        try {
          return await handle.close(...closeArgs);
        } finally {
          release();
        }
      }
    };
  };

  try {
    return await fn(tracker);
  } finally {
    fs.open = originalOpen;
  }
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-mail-limits-'));
  globalThis.__nanomailTestEnv = env;
  vite = await createServer({
    configFile: false,
    root: WEBMAIL_ROOT,
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { '#lib': path.join(WEBMAIL_ROOT, 'src/lib') } },
    plugins: [
      {
        name: 'nanomail-test-env',
        enforce: 'pre',
        resolveId(id) {
          if (id === '$app/env/private') return '\0nanomail-test-env';
        },
        load(id) {
          if (id === '\0nanomail-test-env') {
            const keys = [...LIMIT_ENV_KEYS, 'MAILDIR_ROOT'];
            return [
              'const target = globalThis.__nanomailTestEnv;',
              ...keys.map((key) => `export let ${key} = target.${key};`),
              ...keys.map(
                (key) =>
                  `Object.defineProperty(target, '${key}', { enumerable: true, configurable: true, get() { return ${key}; }, set(value) { ${key} = value; } });`
              )
            ].join('\n');
          }
        }
      }
    ],
    server: { middlewareMode: true }
  });
  mail = await vite.ssrLoadModule('/src/lib/server/mail.ts');
  configModule = await vite.ssrLoadModule('/src/lib/server/config.ts');
  attachmentRoute = await vite.ssrLoadModule('/src/routes/(app)/api/attachment/[id]/+server.ts');
  pageRoute = await vite.ssrLoadModule('/src/routes/(app)/mail/[id]/+page.server.ts');
});

after(async () => {
  if (vite) await vite.close();
  delete globalThis.__nanomailTestEnv;
  if (root) await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const key of LIMIT_ENV_KEYS) env[key] = undefined;
  env.MAILDIR_ROOT = root;
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(path.join(root, LOCAL, 'new'), { recursive: true });
  await fs.mkdir(path.join(root, LOCAL, 'cur'), { recursive: true });
});

test('message size limit accepts the exact limit, rejects larger messages, and skips them in lists', async () => {
  setLimits({ messageSize: '512B' });
  await writeMessage('exact-limit', fixedSizeMessage(512), 'new');
  await writeMessage('too-large-new', fixedSizeMessage(513), 'new');
  await writeMessage('too-large-cur', fixedSizeMessage(513), 'cur');
  await writeMessage('duplicate-base', fixedSizeMessage(513), 'new');
  await writeMessage(
    'duplicate-base:2,S',
    simpleMessage({ subject: 'Valid copy', body: 'ok' }),
    'cur'
  );

  const message = await mail.getMessage(LOCAL, 'inbox', 'exact-limit');
  assert.ok(message);
  assert.equal(message.subject, 'Exact size');
  assert.equal(message.size, 512);

  await expectLimitError(
    mail.getMessage(LOCAL, 'inbox', 'too-large-new'),
    'message_too_large',
    /512 byte limit/
  );
  await expectLimitError(
    mail.readMessageRaw(LOCAL, 'inbox', 'too-large-new'),
    'message_too_large',
    /512 byte limit/
  );

  const listed = await mail.listMessages(LOCAL, 'inbox');
  assert.deepEqual(
    listed.map((entry) => entry.id).sort(),
    ['duplicate-base', 'exact-limit']
  );
  assert.equal(listed.find((entry) => entry.id === 'duplicate-base')?.subject, 'Valid copy');
});

test('invalid limit environment values fall back to defaults', () => {
  env.WEBMAIL_MAX_MESSAGE_SIZE = 'bogus';
  env.WEBMAIL_MAX_ATTACHMENT_SIZE = '0';
  env.WEBMAIL_MAX_PARTS = '-1';
  env.WEBMAIL_MAX_CONCURRENCY = '0';
  assert.equal(configModule.maxMessageBytes(), 25 * 1024 * 1024);
  assert.equal(configModule.maxAttachmentBytes(), 10 * 1024 * 1024);
  assert.equal(configModule.maxMimeParts(), 200);
  assert.equal(configModule.mailConcurrency(), 4);
  env.WEBMAIL_MAX_MESSAGE_SIZE = ' 512B ';
  assert.equal(configModule.maxMessageBytes(), 512);
});

test('MIME part count limit rejects messages with too many parts and skips them in lists', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  await writeMessage(
    'two-parts',
    multipartMessage([textPart('first'), textPart('second')]),
    'new'
  );
  await writeMessage(
    'three-parts',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );

  const allowed = await mail.getMessage(LOCAL, 'inbox', 'two-parts');
  assert.ok(allowed);
  assert.match(allowed.textBody, /^first/);

  await expectLimitError(
    mail.getMessage(LOCAL, 'inbox', 'three-parts'),
    'too_many_parts',
    /more than 2 MIME parts/
  );
  await expectLimitError(
    mail.getAttachment(LOCAL, 'inbox', 'three-parts', 0),
    'too_many_parts',
    /more than 2 MIME parts/
  );

  const listed = await mail.listMessages(LOCAL, 'inbox');
  assert.deepEqual(
    listed.map((entry) => entry.id).sort(),
    ['two-parts']
  );
});

test('multipart boundaries match exactly and flush an unterminated final part', async () => {
  setLimits({ messageSize: '64K', parts: '1' });
  const boundary = 'limit-boundary';
  await writeMessage(
    'boundary-text',
    multipartMessage(
      [
        textPart(
          [
            'first line',
            `--${boundary}-extra is part of the text`,
            `--${boundary}--not-a-close is also text`,
            'last line'
          ].join('\r\n')
        )
      ],
      boundary
    ),
    'cur'
  );
  const boundaryMessage = await mail.getMessage(LOCAL, 'inbox', 'boundary-text');
  assert.ok(boundaryMessage);
  assert.match(boundaryMessage.textBody, /--limit-boundary-extra is part of the text/);
  assert.match(boundaryMessage.textBody, /--limit-boundary--not-a-close is also text/);

  const unterminated = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Unterminated multipart',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <unterminated@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="cut"',
    '',
    '--cut',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'first part',
    '--cut',
    'Content-Type: application/octet-stream; name="tail.bin"',
    'Content-Disposition: attachment; filename="tail.bin"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('tail-data').toString('base64')
  ].join('\r\n');
  await writeMessage('unterminated', unterminated, 'cur');
  await expectLimitError(
    mail.getMessage(LOCAL, 'inbox', 'unterminated'),
    'too_many_parts',
    /more than 1 MIME parts/
  );
  env.WEBMAIL_MAX_PARTS = '2';
  const final = await mail.getMessage(LOCAL, 'inbox', 'unterminated');
  assert.ok(final);
  assert.equal(final.attachments.length, 1);
  assert.equal(final.attachments[0].filename, 'tail.bin');
  const attachment = await mail.getAttachment(LOCAL, 'inbox', 'unterminated', 0);
  assert.ok(attachment);
  assert.equal(attachment.data.toString('utf8'), 'tail-data');
});

test('attachment size limit is checked when downloading, not when reading metadata', async () => {
  setLimits({ messageSize: '64K', attachmentSize: '8B', parts: '10' });
  await writeMessage(
    'small-attachment',
    multipartMessage([
      textPart('body'),
      attachmentPart('small.bin', Buffer.from('12345678'))
    ]),
    'new'
  );
  await writeMessage(
    'large-attachment',
    multipartMessage([
      textPart('body'),
      attachmentPart('large.bin', Buffer.from('123456789'))
    ]),
    'cur'
  );

  const small = await mail.getMessage(LOCAL, 'inbox', 'small-attachment');
  assert.ok(small);
  assert.equal(small.attachments.length, 1);
  assert.equal(small.attachments[0].filename, 'small.bin');
  assert.equal(small.attachments[0].size, 8);
  const smallData = await mail.getAttachment(LOCAL, 'inbox', 'small-attachment', 0);
  assert.ok(smallData);
  assert.equal(smallData.data.toString('utf8'), '12345678');

  const large = await mail.getMessage(LOCAL, 'inbox', 'large-attachment');
  assert.ok(large);
  assert.equal(large.attachments.length, 1);
  assert.equal(large.attachments[0].filename, 'large.bin');
  assert.equal(large.attachments[0].size, 9);
  await expectLimitError(
    mail.getAttachment(LOCAL, 'inbox', 'large-attachment', 0),
    'attachment_too_large',
    /8 byte limit/
  );

  const listed = await mail.listMessages(LOCAL, 'inbox');
  assert.deepEqual(
    listed.map((entry) => entry.id).sort(),
    ['large-attachment', 'small-attachment']
  );
});

test('concurrency limit caps parallel message and attachment reads and releases slots after errors', async () => {
  setLimits({
    messageSize: '64K',
    attachmentSize: '1K',
    parts: '10',
    concurrency: '2'
  });
  const ids = ['c1', 'c2', 'c3', 'c4', 'c5'];
  for (const id of ids) {
    await writeMessage(
      id,
      multipartMessage([
        textPart('body'),
        attachmentPart(`${id}.bin`, Buffer.from(`data-${id}`))
      ]),
      'new'
    );
  }
  await writeMessage(
    'too-big',
    Buffer.concat([Buffer.from(simpleMessage({ body: '' })), Buffer.alloc(70 * 1024, 0x78)]),
    'cur'
  );

  await withReadTracker(async (tracker) => {
    const messages = await Promise.all(ids.map((id) => mail.getMessage(LOCAL, 'inbox', id)));
    assert.deepEqual(
      messages.map((message) => message.id),
      ids
    );
    assert.equal(tracker.maxActive, 2);
    assert.equal(tracker.active, 0);

    tracker.reset();
    const attachments = await Promise.all(
      ids.map((id) => mail.getAttachment(LOCAL, 'inbox', id, 0))
    );
    assert.ok(attachments.every((attachment) => attachment && attachment.data.length > 0));
    assert.equal(tracker.maxActive, 2);
    assert.equal(tracker.active, 0);

    tracker.reset();
    const settled = await Promise.allSettled([
      mail.getMessage(LOCAL, 'inbox', 'too-big'),
      ...ids.slice(0, 3).map((id) => mail.getMessage(LOCAL, 'inbox', id))
    ]);
    assert.equal(settled[0].status, 'rejected');
    assert.ok(settled[0].reason instanceof mail.MailLimitError);
    assert.equal(settled[0].reason.code, 'message_too_large');
    assert.ok(settled.slice(1).every((result) => result.status === 'fulfilled' && result.value));
    assert.ok(tracker.maxActive <= 2);
    assert.equal(tracker.active, 0);

    const attachment = await mail.getAttachment(LOCAL, 'inbox', ids[4], 0);
    assert.ok(attachment);
  });
});

test('attachment download route maps limit errors to 413 and validates request errors', async () => {
  setLimits({ messageSize: '64K', attachmentSize: '8B', parts: '10' });
  await writeMessage(
    'small-attachment',
    multipartMessage([
      textPart('body'),
      attachmentPart('report.txt', Buffer.from('12345678'), 'text/plain')
    ]),
    'new'
  );
  await writeMessage(
    'large-attachment',
    multipartMessage([
      textPart('body'),
      attachmentPart('large.bin', Buffer.from('123456789'))
    ]),
    'cur'
  );
  await writeMessage(
    'three-parts',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await writeMessage(
    'bad-content-type',
    multipartMessage([
      textPart('body'),
      {
        headers: [
          'Content-Type: text/plain\u0000bad; name="bad.bin"',
          'Content-Disposition: attachment; filename="bad.bin"',
          'Content-Transfer-Encoding: base64'
        ],
        body: Buffer.from('safe').toString('base64')
      }
    ]),
    'cur'
  );

  const callDownload = ({
    id = 'small-attachment',
    index = '0',
    signedIn = true
  } = {}) => {
    const url = new URL(`http://localhost/api/attachment/${encodeURIComponent(id)}`);
    url.searchParams.set('folder', 'inbox');
    if (index !== null) url.searchParams.set('index', index);
    return attachmentRoute.GET({
      locals: { user: signedIn ? { local: LOCAL } : null },
      params: { id },
      url
    });
  };

  await expectHttpError(callDownload({ signedIn: false }), 401, /Not signed in/);
  await expectHttpError(callDownload({ index: null }), 400, /Bad attachment index/);
  await expectHttpError(callDownload({ index: 'abc' }), 400, /Bad attachment index/);
  await expectHttpError(callDownload({ index: '9'.repeat(400) }), 400, /Bad attachment index/);
  await expectHttpError(callDownload({ id: 'missing-message' }), 404, /Attachment not found/);
  await expectHttpError(callDownload({ index: '1' }), 404, /Attachment not found/);

  const response = await callDownload();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.match(response.headers.get('content-disposition') || '', /filename="report\.txt"/);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString('utf8'), '12345678');

  const safeType = await callDownload({ id: 'bad-content-type' });
  assert.equal(safeType.status, 200);
  assert.equal(safeType.headers.get('content-type'), 'application/octet-stream');
  assert.equal(Buffer.from(await safeType.arrayBuffer()).toString('utf8'), 'safe');

  await expectHttpError(
    callDownload({ id: 'large-attachment' }),
    413,
    /Attachment is larger than the 8 byte limit/
  );

  env.WEBMAIL_MAX_MESSAGE_SIZE = '512B';
  await writeMessage('too-large-message', fixedSizeMessage(513), 'cur');
  await expectHttpError(
    callDownload({ id: 'too-large-message' }),
    413,
    /Message is larger than the 512 byte limit/
  );
  env.WEBMAIL_MAX_MESSAGE_SIZE = '64K';

  env.WEBMAIL_MAX_PARTS = '2';
  await expectHttpError(
    callDownload({ id: 'three-parts' }),
    413,
    /more than 2 MIME parts/
  );
});

test('message page load returns 413 for message size and MIME part count limit errors', async () => {
  setLimits({ messageSize: '512B', parts: '2' });
  await writeMessage('too-large-message', fixedSizeMessage(513), 'cur');
  const load = (id) =>
    pageRoute.load({
      locals: { user: { local: LOCAL } },
      params: { id },
      url: new URL(`http://localhost/mail/${encodeURIComponent(id)}`)
    });

  await expectHttpError(
    load('too-large-message'),
    413,
    /Message is larger than the 512 byte limit/
  );

  env.WEBMAIL_MAX_MESSAGE_SIZE = '64K';
  await writeMessage(
    'three-parts',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await expectHttpError(load('three-parts'), 413, /more than 2 MIME parts/);
});

test('spam training actions return 413 for oversized messages', async () => {
  setLimits({ messageSize: '512B' });
  await writeMessage('too-large-inbox', fixedSizeMessage(513), 'cur');
  await writeMessage('too-large-junk', fixedSizeMessage(513), 'cur', '.Junk');
  const event = (id, folder) => ({
    locals: { user: { local: LOCAL } },
    params: { id },
    request: new Request(`http://localhost/mail/${id}`, {
      method: 'POST',
      body: new URLSearchParams({ folder })
    })
  });

  const spam = await pageRoute.actions.reportSpam(event('too-large-inbox', 'inbox'));
  assert.equal(spam.status, 413);
  assert.match(spam.data?.error || '', /512 byte limit/);

  const ham = await pageRoute.actions.notSpam(event('too-large-junk', 'junk'));
  assert.equal(ham.status, 413);
  assert.match(ham.data?.error || '', /512 byte limit/);
});
