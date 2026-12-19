import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { testEnvPlugin } from './test-env-plugin.mjs';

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
let inboxRoute;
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

function simpleMessage({
  subject = 'Limit test',
  body = 'Hello',
  date = 'Tue, 01 Dec 2026 10:00:00 +0000'
} = {}) {
  return [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    `Subject: ${subject}`,
    `Date: ${date}`,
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
    plugins: [testEnvPlugin()],
    server: { middlewareMode: true }
  });
  mail = await vite.ssrLoadModule('/src/lib/server/mail.ts');
  configModule = await vite.ssrLoadModule('/src/lib/server/config.ts');
  attachmentRoute = await vite.ssrLoadModule('/src/routes/(app)/api/attachment/[id]/+server.ts');
  pageRoute = await vite.ssrLoadModule('/src/routes/(app)/mail/[id]/+page.server.ts');
  inboxRoute = await vite.ssrLoadModule('/src/routes/(app)/inbox/+page.server.ts');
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

test('300-message listing cap selects candidates by file time, sorts by Date, and falls back to a duplicate Maildir copy', async () => {
  setLimits({ messageSize: '64K' });
  const total = 350;
  const cap = 300;
  const selectedStart = total - cap;
  const duplicateIndex = 250;
  const baseTime = Date.UTC(2026, 0, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const newDir = path.join(root, LOCAL, 'new');
  const idFor = (index) => `bulk-${String(index).padStart(3, '0')}`;
  const duplicateId = idFor(duplicateIndex);

  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = idFor(index);
      // File times increase with index, while Date headers decrease with index.
      const fileTime = new Date(baseTime + index * minute);
      const date = new Date(baseTime - index * minute);
      const subject = `Bulk message ${index}`;
      const body = `Body for bulk message ${index}`;
      if (index === duplicateIndex) {
        // The newer copy is too large. Make the valid copy older than every
        // other file so the failed copy's time must select this group.
        const broken = Buffer.concat([
          Buffer.from(
            simpleMessage({
              subject: 'Broken newest copy',
              body: 'This copy must not appear',
              date: date.toUTCString()
            })
          ),
          Buffer.alloc(70 * 1024, 0x78)
        ]);
        await writeMessage(id, broken, 'new');
        await fs.utimes(path.join(newDir, id), fileTime, fileTime);
        await writeMessage(
          `${id}:2,S`,
          simpleMessage({ subject, body, date: date.toUTCString() }),
          'cur'
        );
        const staleTime = new Date(baseTime - minute);
        await fs.utimes(path.join(curDir, `${id}:2,S`), staleTime, staleTime);
      } else {
        await writeMessage(
          id,
          simpleMessage({ subject, body, date: date.toUTCString() }),
          'cur'
        );
        await fs.utimes(path.join(curDir, id), fileTime, fileTime);
      }
    })
  );

  const opened = [];
  const originalOpen = fs.open;
  fs.open = async (filePath, ...args) => {
    opened.push(path.basename(String(filePath)));
    return originalOpen.call(fs, filePath, ...args);
  };
  let listed;
  try {
    listed = await mail.listMessages(LOCAL, 'inbox');
  } finally {
    fs.open = originalOpen;
  }

  // File time selects the newest 300 groups, 50..349. They have the newest
  // Date headers only in reverse, so Date sorting must flip their order.
  const expectedIds = Array.from(
    { length: cap },
    (_, offset) => idFor(offset + selectedStart)
  );
  assert.equal(listed.length, cap);
  assert.deepEqual(listed.map((entry) => entry.id), expectedIds);

  // The list reads each selected group once, plus the valid fallback copy.
  // No older file (0..49) may be opened.
  const expectedOpened = [...expectedIds, `${duplicateId}:2,S`].sort();
  assert.deepEqual([...opened].sort(), expectedOpened);

  const duplicate = listed.find((entry) => entry.id === duplicateId);
  assert.equal(duplicate?.subject, `Bulk message ${duplicateIndex}`);
  assert.equal(duplicate?.snippet, `Body for bulk message ${duplicateIndex}`);
});

test('mailbox pages reach messages past the 300 cap and report the real total', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 1, 1, 12, 0, 0);
  const curDir = path.join(root, LOCAL, 'cur');

  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `page-${String(index).padStart(3, '0')}`;
      const timestamp = new Date(baseTime + index * 60000);
      await writeMessage(
        id,
        simpleMessage({
          subject: `Page message ${index}`,
          body: `Body for page message ${index}`,
          date: timestamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, id), timestamp, timestamp);
    })
  );

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  const page3 = await mail.listMailboxPage(LOCAL, 'inbox', 3);
  const beyond = await mail.listMailboxPage(LOCAL, 'inbox', 99);

  assert.equal(page1.total, total);
  assert.equal(page1.unread, total);
  assert.equal(page1.page, 1);
  assert.equal(page1.pageSize, 300);
  assert.equal(page1.totalPages, 3);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.hasNewer, false);
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.messages[0].id, 'page-649');
  assert.equal(page1.messages[299].id, 'page-350');

  assert.equal(page2.total, total);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.hasNewer, true);
  assert.equal(page2.hasOlder, true);
  assert.equal(page2.messages[0].id, 'page-349');
  assert.equal(page2.messages[299].id, 'page-050');

  assert.equal(page3.total, total);
  assert.equal(page3.page, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.hasNewer, true);
  assert.equal(page3.hasOlder, false);
  assert.equal(page3.messages[0].id, 'page-049');
  assert.equal(page3.messages[49].id, 'page-000');

  assert.equal(beyond.page, 3);
  assert.equal(beyond.messages.length, 50);
  assert.deepEqual(beyond.messages.map((entry) => entry.id), page3.messages.map((entry) => entry.id));

  const allIds = new Set([
    ...page1.messages.map((entry) => entry.id),
    ...page2.messages.map((entry) => entry.id),
    ...page3.messages.map((entry) => entry.id)
  ]);
  assert.equal(allIds.size, total);

  const loadedPage2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/inbox?page=2')
  });
  assert.equal(loadedPage2.total, total);
  assert.equal(loadedPage2.unread, total);
  assert.equal(loadedPage2.page, 2);
  assert.equal(loadedPage2.totalPages, 3);
  assert.equal(loadedPage2.hasOlder, true);
  assert.equal(loadedPage2.messages[0].id, 'page-349');

  assert.equal(mail.parsePageParam(null), 1);
  assert.equal(mail.parsePageParam('0'), 1);
  assert.equal(mail.parsePageParam('2'), 2);
  const loadedDefault = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/inbox?page=bad')
  });
  assert.equal(loadedDefault.page, 1);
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
