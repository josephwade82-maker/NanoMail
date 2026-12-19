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
let junkRoute;
let sentRoute;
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

function multipartMessage(
  parts,
  boundary = 'nanomail-limit-boundary',
  date = 'Tue, 01 Dec 2026 10:00:00 +0000'
) {
  const lines = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Multipart limit test',
    `Date: ${date}`,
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

async function writeNumberedMessages({
  prefix,
  total,
  baseTime,
  folder = '',
  label = prefix,
  sub = () => 'new',
  fileName = (id) => id
}) {
  const ids = Array.from(
    { length: total },
    (_, index) => `${prefix}-${String(index).padStart(3, '0')}`
  );
  const batchSize = 128;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    await Promise.all(
      batch.map(async (id, batchIndex) => {
        const index = offset + batchIndex;
        const stamp = new Date(baseTime + index * 60000);
        const dirSub = sub(id, index);
        const name = fileName(id, index);
        await writeMessage(
          name,
          simpleMessage({
            subject: `${label} ${index}`,
            body: `Body for ${label} ${index}`,
            date: stamp.toUTCString()
          }),
          dirSub,
          folder
        );
        await fs.utimes(path.join(root, LOCAL, folder, dirSub, name), stamp, stamp);
      })
    );
  }
  return ids;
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
  junkRoute = await vite.ssrLoadModule('/src/routes/(app)/junk/+page.server.ts');
  sentRoute = await vite.ssrLoadModule('/src/routes/(app)/sent/+page.server.ts');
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

test('300-message listing cap selects candidates by message Date and falls back to a duplicate Maildir copy', async () => {
  setLimits({ messageSize: '64K' });
  const total = 350;
  const cap = 300;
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
        // The newer file-time copy is too large, so validation and summaries
        // must fall back to the older valid copy for the same group.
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

  // Message Date selects the newest 300 groups, 0..299, even though file time
  // runs in the opposite direction.
  const expectedIds = Array.from({ length: cap }, (_, offset) => idFor(offset));
  assert.equal(listed.length, cap);
  assert.deepEqual(listed.map((entry) => entry.id), expectedIds);

  // Index building header-checks every eligible file once so totals include
  // readable messages on unopened pages. Only the newest 300 groups get a
  // second, full read for the page; older files stay at the header check.
  const openCounts = new Map();
  for (const name of opened) {
    openCounts.set(name, (openCounts.get(name) ?? 0) + 1);
  }
  for (let index = cap; index < total; index += 1) {
    assert.equal(
      openCounts.get(idFor(index)),
      1,
      `${idFor(index)} should only be header-checked`
    );
  }
  for (const id of expectedIds) {
    if (id === duplicateId) {
      assert.equal(openCounts.get(`${id}:2,S`), 2);
      assert.equal(openCounts.get(id), 1);
    } else {
      assert.equal(openCounts.get(id), 2);
    }
  }

  const duplicate = listed.find((entry) => entry.id === duplicateId);
  assert.equal(duplicate?.subject, `Bulk message ${duplicateIndex}`);
  assert.equal(duplicate?.snippet, `Body for bulk message ${duplicateIndex}`);
});

test('mailbox pages, markers, ranges, and rows follow message Date over file time', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 1, 2, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = Array.from(
    { length: total },
    (_, index) => `date-order-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    ids.map(async (id, index) => {
      const date = new Date(baseTime + index * minute);
      const fileTime = new Date(baseTime - index * minute);
      await writeMessage(
        id,
        simpleMessage({
          subject: `Date order ${index}`,
          body: `Body ${index}`,
          date: date.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, id), fileTime, fileTime);
    })
  );

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(page1.total, total);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[649]);
  assert.equal(page1.messages[299].id, ids[350]);
  assert.equal(page1.rangeStart, 1);
  assert.equal(page1.rangeEnd, 300);
  assert.ok(page1.snapshot);
  assert.ok(page1.olderMarker);

  const deletedId = ids[500];
  await fs.rm(path.join(curDir, deletedId));
  await writeMessage(
    'date-order-new',
    simpleMessage({
      subject: 'Newest date, oldest file',
      body: 'Body for arrival',
      date: new Date(baseTime + total * minute).toUTCString()
    }),
    'cur'
  );
  await fs.utimes(
    path.join(curDir, 'date-order-new'),
    new Date(baseTime - total * minute),
    new Date(baseTime - total * minute)
  );

  const page2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(page1.snapshot)}&olderThan=${encodeURIComponent(page1.olderMarker)}`
    )
  });
  assert.equal(page2.total, total - 1);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, ids[349]);
  assert.equal(page2.messages[299].id, ids[50]);
  assert.equal(page2.messages.some((entry) => entry.id === deletedId), false);
  assert.equal(page2.messages.some((entry) => entry.id === 'date-order-new'), false);
  assert.equal(page2.rangeStart, 300);
  assert.equal(page2.rangeEnd, 599);
  assert.ok(page2.olderMarker);

  const page3 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    3,
    page1.snapshot,
    page2.olderMarker
  );
  assert.equal(page3.total, total - 1);
  assert.equal(page3.page, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.messages[0].id, ids[49]);
  assert.equal(page3.messages[49].id, ids[0]);
  assert.equal(page3.rangeStart, 600);
  assert.equal(page3.rangeEnd, 649);

  const fresh = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(fresh.total, total);
  assert.equal(fresh.messages[0].id, 'date-order-new');
  assert.equal(fresh.messages.some((entry) => entry.id === deletedId), false);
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
  assert.equal(page1.messages[0].id, 'page-649');
  assert.equal(page1.messages[299].id, 'page-350');

  assert.equal(page2.total, total);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, 'page-349');
  assert.equal(page2.messages[299].id, 'page-050');

  assert.equal(page3.total, total);
  assert.equal(page3.page, 3);
  assert.equal(page3.messages.length, 50);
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

test('mailbox with exactly 300 messages fits on one page and clamps later page requests', async () => {
  setLimits({ messageSize: '64K' });
  const total = 300;
  const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'exact300',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(page1.total, total);
  assert.equal(page1.unread, 0);
  assert.equal(page1.page, 1);
  assert.equal(page1.pageSize, 300);
  assert.equal(page1.totalPages, 1);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[299]);
  assert.equal(page1.messages[299].id, ids[0]);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.page, 1);
  assert.equal(page2.totalPages, 1);
  assert.equal(page2.messages.length, 300);
  assert.deepEqual(
    page2.messages.map((entry) => entry.id),
    page1.messages.map((entry) => entry.id)
  );

  const loaded = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/inbox?page=2')
  });
  assert.equal(loaded.total, total);
  assert.equal(loaded.page, 1);
  assert.equal(loaded.totalPages, 1);
  assert.equal(loaded.messages.length, 300);
});

test('mailbox with exactly 301 messages adds a second page and clamps high page numbers', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 5, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'exact301',
    total,
    baseTime
  });

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(page1.total, total);
  assert.equal(page1.unread, total);
  assert.equal(page1.page, 1);
  assert.equal(page1.pageSize, 300);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[300]);
  assert.equal(page1.messages[299].id, ids[1]);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.total, total);
  assert.equal(page2.unread, total);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].id, ids[0]);

  const beyond = await mail.listMailboxPage(LOCAL, 'inbox', 99);
  assert.equal(beyond.page, 2);
  assert.equal(beyond.totalPages, 2);
  assert.deepEqual(
    beyond.messages.map((entry) => entry.id),
    page2.messages.map((entry) => entry.id)
  );

  const loaded = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/inbox?page=2')
  });
  assert.equal(loaded.total, total);
  assert.equal(loaded.unread, total);
  assert.equal(loaded.page, 2);
  assert.equal(loaded.totalPages, 2);
  assert.equal(loaded.messages.length, 1);
  assert.equal(loaded.messages[0].id, ids[0]);
});

test('mailbox pages keep read and unread copies distinct and report unread totals per page', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 6, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'mixed',
    total,
    baseTime,
    sub: (_, index) => (index % 2 === 0 && index % 4 === 0 ? 'new' : 'cur'),
    fileName: (id, index) => {
      if (index % 2 === 1) return `${id}:2,S`;
      return index % 4 === 0 ? id : `${id}:2,F`;
    }
  });

  // Add an oversized unread copy for a read message. The readable read copy
  // must win, and the skipped copy must not add to the unread total.
  const mixedId = ids[5];
  const mixedOversized = Buffer.concat([
    Buffer.from(simpleMessage({ subject: 'Oversized unread copy', body: 'skip me' })),
    Buffer.alloc(70 * 1024, 0x78)
  ]);
  await writeMessage(mixedId, mixedOversized, 'new');
  const mixedTime = new Date(baseTime + total * 60000);
  await fs.utimes(path.join(root, LOCAL, 'new', mixedId), mixedTime, mixedTime);

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);

  // Odd indexes are read (150 total). Even indexes are unread (151 total),
  // with index 0 on page 2 and the rest spread across page 1.
  assert.equal(page1.total, total);
  assert.equal(page1.unread, 151);
  assert.equal(page1.page, 1);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages.filter((entry) => entry.unread).length, 150);
  assert.equal(page1.messages[0].id, ids[300]);
  assert.equal(page1.messages[299].id, ids[1]);
  assert.equal(page1.messages.find((entry) => entry.id === ids[1])?.unread, false);
  assert.equal(page1.messages.find((entry) => entry.id === ids[2])?.unread, true);
  assert.equal(page1.messages.find((entry) => entry.id === ids[4])?.unread, true);
  assert.equal(page1.messages.find((entry) => entry.id === mixedId)?.unread, false);

  assert.equal(page2.total, total);
  assert.equal(page2.unread, 151);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].id, ids[0]);
  assert.equal(page2.messages[0].unread, true);

  const allMessages = [...page1.messages, ...page2.messages];
  assert.equal(allMessages.length, total);
  assert.equal(allMessages.filter((entry) => entry.unread).length, 151);
  assert.equal(allMessages.filter((entry) => !entry.unread).length, 150);
});

test('empty folders return an empty first page for Inbox, Junk, and Sent', async () => {
  setLimits({ messageSize: '64K' });
  for (const folder of ['.Junk', '.Sent']) {
    for (const sub of ['new', 'cur']) {
      await fs.mkdir(path.join(root, LOCAL, folder, sub), { recursive: true });
    }
  }

  const cases = [
    ['inbox', inboxRoute],
    ['junk', junkRoute],
    ['sent', sentRoute]
  ];
  for (const [folder, route] of cases) {
    for (const requestedPage of [1, 4]) {
      const page = await mail.listMailboxPage(LOCAL, folder, requestedPage);
      assert.deepEqual(page, {
        messages: [],
        total: 0,
        unread: 0,
        page: 1,
        pageSize: 300,
        totalPages: 1,
        snapshot: null,
        olderMarker: null,
        newerMarker: null,
        rangeStart: 0,
        rangeEnd: 0
      });
    }
    const loaded = await route.load({
      locals: { user: { local: LOCAL } },
      url: new URL(`http://localhost/${folder}?page=4`)
    });
    assert.deepEqual(loaded, {
      messages: [],
      total: 0,
      unread: 0,
      page: 1,
      pageSize: 300,
      totalPages: 1,
      snapshot: null,
      olderMarker: null,
      newerMarker: null,
      rangeStart: 0,
      rangeEnd: 0
    });
  }
});

test('Junk and Sent folders page past 300 messages with their own totals', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const junkIds = await writeNumberedMessages({
    prefix: 'junk',
    total,
    baseTime: Date.UTC(2026, 7, 1, 12, 0, 0),
    folder: '.Junk',
    label: 'Junk message',
    sub: (_, index) => (index % 2 === 1 ? 'cur' : 'new'),
    fileName: (id, index) => (index % 2 === 1 ? `${id}:2,S` : id)
  });
  const sentIds = await writeNumberedMessages({
    prefix: 'sent',
    total,
    baseTime: Date.UTC(2026, 7, 2, 12, 0, 0),
    folder: '.Sent',
    label: 'Sent message',
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const junkPage1 = await mail.listMailboxPage(LOCAL, 'junk', 1);
  const junkPage2 = await mail.listMailboxPage(LOCAL, 'junk', 2);
  assert.equal(junkPage1.total, total);
  assert.equal(junkPage1.unread, 151);
  assert.equal(junkPage1.page, 1);
  assert.equal(junkPage1.totalPages, 2);
  assert.equal(junkPage1.messages.length, 300);
  assert.equal(junkPage1.messages[0].id, junkIds[300]);
  assert.equal(junkPage1.messages[299].id, junkIds[1]);
  assert.equal(junkPage2.total, total);
  assert.equal(junkPage2.unread, 151);
  assert.equal(junkPage2.page, 2);
  assert.equal(junkPage2.totalPages, 2);
  assert.equal(junkPage2.messages.length, 1);
  assert.equal(junkPage2.messages[0].id, junkIds[0]);

  const junkLoaded = await junkRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/junk?page=2')
  });
  assert.equal(junkLoaded.total, total);
  assert.equal(junkLoaded.unread, 151);
  assert.equal(junkLoaded.page, 2);
  assert.equal(junkLoaded.totalPages, 2);
  assert.deepEqual(
    junkLoaded.messages.map((entry) => entry.id),
    junkPage2.messages.map((entry) => entry.id)
  );

  const sentPage1 = await mail.listMailboxPage(LOCAL, 'sent', 1);
  const sentPage2 = await mail.listMailboxPage(LOCAL, 'sent', 2);
  assert.equal(sentPage1.total, total);
  assert.equal(sentPage1.unread, 0);
  assert.equal(sentPage1.page, 1);
  assert.equal(sentPage1.totalPages, 2);
  assert.equal(sentPage1.messages.length, 300);
  assert.equal(sentPage1.messages[0].id, sentIds[300]);
  assert.equal(sentPage1.messages[299].id, sentIds[1]);
  assert.equal(sentPage2.total, total);
  assert.equal(sentPage2.unread, 0);
  assert.equal(sentPage2.page, 2);
  assert.equal(sentPage2.totalPages, 2);
  assert.equal(sentPage2.messages.length, 1);
  assert.equal(sentPage2.messages[0].id, sentIds[0]);

  const sentLoaded = await sentRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL('http://localhost/sent?page=2')
  });
  assert.equal(sentLoaded.total, total);
  assert.equal(sentLoaded.unread, 0);
  assert.equal(sentLoaded.page, 2);
  assert.equal(sentLoaded.totalPages, 2);
  assert.deepEqual(
    sentLoaded.messages.map((entry) => entry.id),
    sentPage2.messages.map((entry) => entry.id)
  );
});

test('mailbox snapshots keep older pages stable when new mail arrives', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 9, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'stable',
    total,
    baseTime
  });

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(page1.total, total);
  assert.equal(page1.unread, total);
  assert.equal(page1.totalPages, 3);
  assert.equal(page1.page, 1);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[649]);
  assert.equal(page1.messages[299].id, ids[350]);
  assert.equal(typeof page1.snapshot, 'string');
  const snapshot = page1.snapshot;
  assert.ok(snapshot);

  const newDir = path.join(root, LOCAL, 'new');
  const arrival1Time = new Date(baseTime + total * 60000);
  await writeMessage(
    'arrival-1',
    simpleMessage({
      subject: 'Arrival 1',
      body: 'New mail after page one',
      date: arrival1Time.toUTCString()
    }),
    'new'
  );
  await fs.utimes(path.join(newDir, 'arrival-1'), arrival1Time, arrival1Time);
  await delay(20);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2, snapshot);
  assert.equal(page2.snapshot, snapshot);
  assert.equal(page2.total, total);
  assert.equal(page2.unread, total);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, ids[349]);
  assert.equal(page2.messages[299].id, ids[50]);

  const arrival2Time = new Date(baseTime + (total + 1) * 60000);
  await writeMessage(
    'arrival-2',
    simpleMessage({
      subject: 'Arrival 2',
      body: 'Another message after page two',
      date: arrival2Time.toUTCString()
    }),
    'new'
  );
  await fs.utimes(path.join(newDir, 'arrival-2'), arrival2Time, arrival2Time);
  await delay(20);

  const page3 = await mail.listMailboxPage(LOCAL, 'inbox', 3, snapshot);
  assert.equal(page3.snapshot, snapshot);
  assert.equal(page3.total, total);
  assert.equal(page3.unread, total);
  assert.equal(page3.page, 3);
  assert.equal(page3.totalPages, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.messages[0].id, ids[49]);
  assert.equal(page3.messages[49].id, ids[0]);

  const seen = new Set();
  for (const message of [...page1.messages, ...page2.messages, ...page3.messages]) {
    assert.equal(seen.has(message.id), false, `duplicate id ${message.id}`);
    seen.add(message.id);
  }
  assert.equal(seen.size, total);
  assert.equal(seen.has('arrival-1'), false);
  assert.equal(seen.has('arrival-2'), false);

  const loadedPage2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(snapshot)}`
    )
  });
  assert.equal(loadedPage2.snapshot, snapshot);
  assert.equal(loadedPage2.total, total);
  assert.deepEqual(
    loadedPage2.messages.map((entry) => entry.id),
    page2.messages.map((entry) => entry.id)
  );

  const loadedPage3 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(snapshot)}`
    )
  });
  assert.equal(loadedPage3.snapshot, snapshot);
  assert.equal(loadedPage3.total, total);
  assert.equal(loadedPage3.page, 3);
  assert.deepEqual(
    loadedPage3.messages.map((entry) => entry.id),
    page3.messages.map((entry) => entry.id)
  );

  const livePage1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(livePage1.total, total + 2);
  assert.equal(livePage1.unread, total + 2);
  assert.notEqual(livePage1.snapshot, snapshot);
  assert.equal(livePage1.messages[0].id, 'arrival-2');
  assert.equal(livePage1.messages[1].id, 'arrival-1');

  const invalidSnapshot = await mail.listMailboxPage(LOCAL, 'inbox', 1, 'not-a-snapshot');
  assert.equal(invalidSnapshot.total, total + 2);
  assert.equal(invalidSnapshot.messages[0].id, 'arrival-2');
});

test('page markers keep later pages stable after an earlier inbox message is deleted', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 10, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-delete',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.messages.length, 300);
  assert.equal(first.messages[0].id, ids[649]);
  assert.equal(first.messages[299].id, ids[350]);
  assert.equal(typeof first.snapshot, 'string');
  assert.equal(typeof first.olderMarker, 'string');
  const snapshot = first.snapshot;
  const olderMarker = first.olderMarker;
  assert.ok(snapshot);
  assert.ok(olderMarker);

  const deletedId = ids[500];
  await fs.rm(path.join(root, LOCAL, 'cur', `${deletedId}:2,S`));

  const loadedPage2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(snapshot)}&olderThan=${encodeURIComponent(olderMarker)}`
    )
  });
  assert.equal(loadedPage2.total, total - 1);
  assert.equal(loadedPage2.unread, 0);
  assert.equal(loadedPage2.page, 2);
  assert.equal(loadedPage2.totalPages, 3);
  assert.equal(loadedPage2.messages.length, 300);
  assert.equal(loadedPage2.messages[0].id, ids[349]);
  assert.equal(loadedPage2.messages[299].id, ids[50]);
  assert.equal(loadedPage2.messages.some((entry) => entry.id === deletedId), false);
  assert.equal(loadedPage2.rangeStart, 300);
  assert.equal(loadedPage2.rangeEnd, 599);

  assert.equal(typeof loadedPage2.olderMarker, 'string');
  const page3 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    3,
    snapshot,
    loadedPage2.olderMarker
  );
  assert.equal(page3.total, total - 1);
  assert.equal(page3.page, 3);
  assert.equal(page3.totalPages, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.messages[0].id, ids[49]);
  assert.equal(page3.messages[49].id, ids[0]);
  assert.equal(page3.rangeStart, 600);
  assert.equal(page3.rangeEnd, 649);
  assert.equal(typeof page3.newerMarker, 'string');

  const combined = [...first.messages, ...loadedPage2.messages, ...page3.messages]
    .map((entry) => entry.id)
    .filter((id) => id !== deletedId);
  assert.equal(combined.length, total - 1);
  assert.equal(new Set(combined).size, total - 1);

  const backToPage2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(snapshot)}&newerThan=${encodeURIComponent(page3.newerMarker)}`
    )
  });
  assert.equal(backToPage2.page, 2);
  assert.equal(backToPage2.rangeStart, 300);
  assert.equal(backToPage2.rangeEnd, 599);
  assert.equal(backToPage2.messages.length, 300);
  assert.deepEqual(
    backToPage2.messages.map((entry) => entry.id),
    loadedPage2.messages.map((entry) => entry.id)
  );

  const refreshedPage1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(refreshedPage1.total, total - 1);
  assert.equal(refreshedPage1.messages.length, 300);
  assert.equal(refreshedPage1.messages[299].id, ids[349]);
  assert.ok(refreshedPage1.olderMarker);
  assert.notEqual(refreshedPage1.olderMarker, olderMarker);

  const refreshedPage2 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    2,
    refreshedPage1.snapshot,
    refreshedPage1.olderMarker
  );
  assert.equal(refreshedPage2.messages.length, 300);
  assert.equal(refreshedPage2.messages[0].id, ids[348]);
  assert.equal(refreshedPage2.messages[299].id, ids[49]);
  const refreshedPage1Ids = new Set(refreshedPage1.messages.map((entry) => entry.id));
  assert.equal(
    refreshedPage2.messages.some((entry) => refreshedPage1Ids.has(entry.id)),
    false
  );
});

test('backward page markers do not repeat a message after a middle-page delete', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 10, 2, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-middle',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    2,
    first.snapshot,
    first.olderMarker
  );
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, ids[349]);
  assert.equal(page2.messages[299].id, ids[50]);

  const deletedId = ids[200];
  await fs.rm(path.join(root, LOCAL, 'cur', `${deletedId}:2,S`));

  const page3 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(page2.olderMarker)}`
    )
  });
  assert.equal(page3.total, total - 1);
  assert.deepEqual(
    page3.messages.map((entry) => entry.id),
    ids.slice(0, 50).reverse()
  );
  assert.equal(page3.rangeStart, 600);
  assert.equal(page3.rangeEnd, 649);
  assert.ok(page3.newerMarker);

  const back = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(page3.newerMarker)}`
    )
  });
  assert.equal(back.total, total - 1);
  assert.equal(back.page, 2);
  assert.equal(back.messages.length, 299);
  assert.equal(back.messages[0].id, ids[349]);
  assert.equal(back.messages[298].id, ids[50]);
  assert.equal(back.messages.some((entry) => entry.id === deletedId), false);
  assert.equal(back.messages.some((entry) => entry.id === ids[350]), false);
  assert.equal(back.rangeStart, 301);
  assert.equal(back.rangeEnd, 599);

  const combined = [...first.messages, ...back.messages, ...page3.messages];
  assert.equal(combined.length, total - 1);
  assert.equal(new Set(combined.map((entry) => entry.id)).size, total - 1);
});

test('page bounds stay exact through backward and forward navigation after a middle-page delete', async () => {
  setLimits({ messageSize: '64K' });
  const total = 950;
  const baseTime = Date.UTC(2026, 10, 3, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-bounds',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    2,
    first.snapshot,
    first.olderMarker
  );
  const page3 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    3,
    first.snapshot,
    page2.olderMarker
  );
  const page4 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    4,
    first.snapshot,
    page3.olderMarker
  );
  assert.equal(page4.messages.length, 50);
  assert.equal(page4.messages[0].id, ids[49]);
  assert.equal(page4.messages[49].id, ids[0]);

  await fs.rm(path.join(root, LOCAL, 'cur', `${ids[500]}:2,S`));

  const backToPage3 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(page4.newerMarker)}`
    )
  });
  assert.equal(backToPage3.total, total - 1);
  assert.equal(backToPage3.page, 3);
  assert.equal(backToPage3.messages.length, 300);
  assert.equal(backToPage3.messages[0].id, ids[349]);
  assert.equal(backToPage3.messages[299].id, ids[50]);
  assert.equal(backToPage3.rangeStart, 600);
  assert.equal(backToPage3.rangeEnd, 899);

  const backToPage2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(backToPage3.newerMarker)}`
    )
  });
  assert.equal(backToPage2.total, total - 1);
  assert.equal(backToPage2.page, 2);
  assert.equal(backToPage2.messages.length, 299);
  assert.equal(backToPage2.messages[0].id, ids[649]);
  assert.equal(backToPage2.messages[298].id, ids[350]);
  assert.equal(backToPage2.messages.some((entry) => entry.id === ids[500]), false);
  assert.equal(backToPage2.messages.some((entry) => entry.id === ids[650]), false);
  assert.equal(backToPage2.rangeStart, 301);
  assert.equal(backToPage2.rangeEnd, 599);

  const forwardToPage3 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(backToPage2.olderMarker)}`
    )
  });
  assert.equal(forwardToPage3.total, total - 1);
  assert.equal(forwardToPage3.page, 3);
  assert.equal(forwardToPage3.rangeStart, 600);
  assert.equal(forwardToPage3.rangeEnd, 899);
  assert.deepEqual(
    forwardToPage3.messages.map((entry) => entry.id),
    backToPage3.messages.map((entry) => entry.id)
  );
});

test('anchored pages past the real page count are clamped', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 10, 4, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-clamp',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });
  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(
    LOCAL,
    'inbox',
    2,
    first.snapshot,
    first.olderMarker
  );

  const loaded = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=99&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(page2.olderMarker)}`
    )
  });
  assert.equal(loaded.total, total);
  assert.equal(loaded.totalPages, 3);
  assert.equal(loaded.page, 3);
  assert.equal(loaded.messages.length, 50);
  assert.equal(loaded.messages[0].id, ids[49]);
  assert.equal(loaded.messages[49].id, ids[0]);
  assert.equal(loaded.rangeStart, 601);
  assert.equal(loaded.rangeEnd, 650);
});

test('page 99 with the first-page marker reports the marked page', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 10, 5, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-first-marker',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });
  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(typeof first.snapshot, 'string');
  assert.equal(typeof first.olderMarker, 'string');

  const loaded = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=99&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(first.olderMarker)}`
    )
  });
  assert.equal(loaded.total, total);
  assert.equal(loaded.totalPages, 3);
  assert.equal(loaded.page, 2);
  assert.equal(loaded.messages.length, 300);
  assert.equal(loaded.messages[0].id, ids[349]);
  assert.equal(loaded.messages[299].id, ids[50]);
  assert.equal(loaded.rangeStart, 301);
  assert.equal(loaded.rangeEnd, 600);
});

test('full anchored page reports the actual range after an earlier message moves', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 11, 3, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-range-move',
    total,
    baseTime,
    folder: '.Junk',
    label: 'Junk range move',
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'junk', 1);
  assert.equal(first.messages.length, 300);
  assert.equal(typeof first.snapshot, 'string');
  assert.equal(typeof first.olderMarker, 'string');
  const snapshot = first.snapshot;
  const olderMarker = first.olderMarker;
  assert.ok(snapshot);
  assert.ok(olderMarker);

  assert.equal(await mail.moveMessageToInbox(LOCAL, ids[500]), 'moved');

  const page2 = await junkRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/junk?page=2&snapshot=${encodeURIComponent(snapshot)}&olderThan=${encodeURIComponent(olderMarker)}`
    )
  });
  assert.equal(page2.total, total - 1);
  assert.equal(page2.page, 2);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, ids[349]);
  assert.equal(page2.messages[299].id, ids[50]);
  assert.equal(page2.messages.some((entry) => entry.id === ids[500]), false);
  assert.equal(page2.rangeStart, 300);
  assert.equal(page2.rangeEnd, 599);

  assert.equal(typeof page2.olderMarker, 'string');
  const page3 = await mail.listMailboxPage(
    LOCAL,
    'junk',
    3,
    snapshot,
    page2.olderMarker
  );
  assert.equal(page3.total, total - 1);
  assert.equal(page3.page, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.messages[0].id, ids[49]);
  assert.equal(page3.messages[49].id, ids[0]);
  assert.equal(page3.rangeStart, 600);
  assert.equal(page3.rangeEnd, 649);
});

test('anchored page stays reachable when earlier deletes shrink the mailbox to one page', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 11, 2, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-shrink',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.messages.length, 300);
  assert.equal(typeof first.snapshot, 'string');
  assert.equal(typeof first.olderMarker, 'string');
  const snapshot = first.snapshot;
  const olderMarker = first.olderMarker;
  assert.ok(snapshot);
  assert.ok(olderMarker);

  await fs.rm(path.join(root, LOCAL, 'cur', `${ids[150]}:2,S`));

  const page2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(snapshot)}&olderThan=${encodeURIComponent(olderMarker)}`
    )
  });
  assert.equal(page2.total, total - 1);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 1);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].id, ids[0]);
  assert.equal(page2.rangeStart, 300);
  assert.equal(page2.rangeEnd, 300);
  assert.equal(typeof page2.newerMarker, 'string');
});

test('page markers keep later pages stable after an earlier junk message is moved', async () => {
  setLimits({ messageSize: '64K' });
  const total = 302;
  const baseTime = Date.UTC(2026, 11, 1, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'anchor-move',
    total,
    baseTime,
    folder: '.Junk',
    label: 'Junk anchor',
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'junk', 1);
  assert.equal(first.messages.length, 300);
  assert.equal(first.messages[0].id, ids[301]);
  assert.equal(first.messages[299].id, ids[2]);
  assert.equal(typeof first.snapshot, 'string');
  assert.equal(typeof first.olderMarker, 'string');
  const snapshot = first.snapshot;
  const olderMarker = first.olderMarker;
  assert.ok(snapshot);
  assert.ok(olderMarker);

  const movedId = ids[200];
  assert.equal(await mail.moveMessageToInbox(LOCAL, movedId), 'moved');

  const page2 = await junkRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/junk?page=2&snapshot=${encodeURIComponent(snapshot)}&olderThan=${encodeURIComponent(olderMarker)}`
    )
  });
  assert.equal(page2.total, total - 1);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 2);
  assert.deepEqual(
    page2.messages.map((entry) => entry.id),
    [ids[1], ids[0]]
  );
  assert.equal(page2.messages.some((entry) => entry.id === movedId), false);
});

test('deep page navigation keeps markers bounded and bounds exact', async () => {
  setLimits({ messageSize: '64K' });
  const total = 3600;
  const pageSize = 300;
  const pageCount = total / pageSize;
  const baseTime = Date.UTC(2026, 9, 20, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'deep-pages',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.ok(first.snapshot);
  const forward = [first];
  for (let page = 2; page <= pageCount; page += 1) {
    const previous = forward[forward.length - 1];
    assert.ok(previous.olderMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(previous.olderMarker)}`
      )
    });
    forward.push(loaded);
  }

  for (let index = 0; index < forward.length; index += 1) {
    const page = forward[index];
    const pageNumber = index + 1;
    assert.equal(page.page, pageNumber);
    assert.equal(page.total, total);
    assert.equal(page.totalPages, pageCount);
    assert.equal(page.messages.length, pageSize);
    assert.equal(page.messages[0].id, ids[total - index * pageSize - 1]);
    assert.equal(page.messages[pageSize - 1].id, ids[total - (index + 1) * pageSize]);
    assert.equal(page.rangeStart, index * pageSize + 1);
    assert.equal(page.rangeEnd, (index + 1) * pageSize);
    assert.ok(page.olderMarker);
    assert.ok(page.olderMarker.length < 2048);
    if (pageNumber > 1) {
      assert.ok(page.newerMarker);
      assert.ok(page.newerMarker.length < 2048);
    }
  }

  const backward = [forward[forward.length - 1]];
  for (let page = pageCount - 1; page >= 1; page -= 1) {
    const current = backward[backward.length - 1];
    assert.ok(current.newerMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(current.newerMarker)}`
      )
    });
    backward.push(loaded);
  }
  backward.reverse();
  for (let index = 0; index < backward.length; index += 1) {
    const page = backward[index];
    assert.equal(page.page, index + 1);
    assert.equal(page.messages.length, pageSize);
    assert.deepEqual(
      page.messages.map((entry) => entry.id),
      forward[index].messages.map((entry) => entry.id)
    );
    assert.equal(page.rangeStart, forward[index].rangeStart);
    assert.equal(page.rangeEnd, forward[index].rangeEnd);
    if (page.newerMarker) assert.ok(page.newerMarker.length < 2048);
  }
});

test('long page marker chains use bounded page limits and fall back safely', async () => {
  setLimits({ messageSize: '64K' });
  const total = 650;
  const baseTime = Date.UTC(2026, 9, 21, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'marker-limit',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });
  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.ok(first.snapshot);
  assert.ok(first.olderMarker);
  const decoded = JSON.parse(Buffer.from(first.olderMarker, 'base64url').toString('utf8'));
  const longRanges = Array.from({ length: 20 }, () => decoded[1][0]);
  const longMarker = Buffer.from(JSON.stringify([2, longRanges]), 'utf8').toString(
    'base64url'
  );

  const page2 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=99&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(longMarker)}`
    )
  });
  assert.equal(page2.total, total);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.page, 2);
  assert.equal(page2.messages.length, 300);
  assert.equal(page2.messages[0].id, ids[349]);
  assert.equal(page2.messages[299].id, ids[50]);
  assert.equal(page2.rangeStart, 301);
  assert.equal(page2.rangeEnd, 600);
  assert.ok(page2.olderMarker);
  assert.ok(page2.olderMarker.length < 2048);
  const nextRanges = JSON.parse(
    Buffer.from(page2.olderMarker, 'base64url').toString('utf8')
  )[1];
  assert.ok(nextRanges.length <= 8);

  const page3 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(page2.olderMarker)}`
    )
  });
  assert.equal(page3.page, 3);
  assert.equal(page3.messages.length, 50);
  assert.equal(page3.messages[0].id, ids[49]);
  assert.equal(page3.messages[49].id, ids[0]);
  assert.equal(page3.rangeStart, 601);
  assert.equal(page3.rangeEnd, 650);
  assert.ok(page3.olderMarker);
  assert.ok(page3.olderMarker.length < 2048);

  const fallback = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=3&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${'A'.repeat(9000)}`
    )
  });
  assert.equal(fallback.total, total);
  assert.equal(fallback.totalPages, 3);
  assert.equal(fallback.page, 3);
  assert.equal(fallback.messages.length, 50);
  assert.equal(fallback.messages[0].id, ids[49]);
  assert.equal(fallback.rangeStart, 601);
  assert.equal(fallback.rangeEnd, 650);

  const oldMarker = Buffer.from(JSON.stringify(longRanges), 'utf8').toString('base64url');
  const oldFallback = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=2&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(oldMarker)}`
    )
  });
  assert.equal(oldFallback.total, total);
  assert.equal(oldFallback.totalPages, 3);
  assert.equal(oldFallback.page, 2);
  assert.equal(oldFallback.messages.length, 300);
  assert.equal(oldFallback.messages[0].id, ids[349]);
  assert.equal(oldFallback.messages[299].id, ids[50]);
  assert.equal(oldFallback.rangeStart, 301);
  assert.equal(oldFallback.rangeEnd, 600);
});

test('deep backward navigation past the marker cap keeps safe bounds after a middle-page delete', async () => {
  setLimits({ messageSize: '64K' });
  const total = 4500;
  const pageSize = 300;
  const pageCount = total / pageSize;
  const baseTime = Date.UTC(2026, 9, 22, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'deep-delete',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.ok(first.snapshot);
  const forward = [first];
  for (let page = 2; page <= pageCount; page += 1) {
    const previous = forward[forward.length - 1];
    assert.ok(previous.olderMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(previous.olderMarker)}`
      )
    });
    forward.push(loaded);
  }

  const deletedId = ids[total - 6 * pageSize + 150];
  await fs.rm(path.join(root, LOCAL, 'cur', `${deletedId}:2,S`));

  const page15 = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=15&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(forward[13].olderMarker)}`
    )
  });
  assert.equal(page15.page, pageCount);

  const backward = [page15];
  for (let page = pageCount - 1; page >= 1; page -= 1) {
    const current = backward[backward.length - 1];
    assert.ok(current.newerMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(current.newerMarker)}`
      )
    });
    backward.push(loaded);
  }
  backward.reverse();

  assert.equal(backward.length, pageCount);
  const seen = new Set();
  for (let index = 0; index < backward.length; index += 1) {
    const page = backward[index];
    const pageNumber = index + 1;
    assert.equal(page.page, pageNumber);
    assert.equal(page.total, total - 1);
    assert.equal(page.totalPages, pageCount);
    const startIndex = total - pageNumber * pageSize;
    const endIndex = total - (pageNumber - 1) * pageSize - 1;
    const expectedIds = [];
    for (let idIndex = endIndex; idIndex >= startIndex; idIndex -= 1) {
      if (ids[idIndex] !== deletedId) expectedIds.push(ids[idIndex]);
    }
    assert.deepEqual(
      page.messages.map((entry) => entry.id),
      expectedIds
    );
    const rangeStart =
      pageNumber <= 5
        ? (pageNumber - 1) * pageSize + 1
        : pageNumber === 6
          ? 5 * pageSize + 1
          : (pageNumber - 1) * pageSize;
    const rangeEnd =
      pageNumber <= 5
        ? pageNumber * pageSize
        : pageNumber === 6
          ? rangeStart + expectedIds.length - 1
          : pageNumber * pageSize - 1;
    assert.equal(page.rangeStart, rangeStart);
    assert.equal(page.rangeEnd, rangeEnd);
    assert.equal(page.messages.length, rangeEnd - rangeStart + 1);
    for (const entry of page.messages) {
      assert.equal(seen.has(entry.id), false);
      seen.add(entry.id);
    }
  }
  assert.equal(seen.size, total - 1);
  assert.equal(seen.has(deletedId), false);
});

test('delete beyond the marker cap keeps backward and forward bounds exact', async () => {
  setLimits({ messageSize: '64K' });
  const total = 4500;
  const pageSize = 300;
  const pageCount = total / pageSize;
  const baseTime = Date.UTC(2026, 9, 23, 12, 0, 0);
  const ids = await writeNumberedMessages({
    prefix: 'deep-forward',
    total,
    baseTime,
    sub: () => 'cur',
    fileName: (id) => `${id}:2,S`
  });

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.ok(first.snapshot);
  const forward = [first];
  for (let page = 2; page <= pageCount; page += 1) {
    const previous = forward[forward.length - 1];
    assert.ok(previous.olderMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(previous.olderMarker)}`
      )
    });
    forward.push(loaded);
  }

  const deletedId = ids[total - 6 * pageSize + 150];
  await fs.rm(path.join(root, LOCAL, 'cur', `${deletedId}:2,S`));

  const reloadedLast = await inboxRoute.load({
    locals: { user: { local: LOCAL } },
    url: new URL(
      `http://localhost/inbox?page=15&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(forward[13].olderMarker)}`
    )
  });
  assert.equal(reloadedLast.page, pageCount);

  function expectedPage(pageNumber) {
    const startIndex = total - pageNumber * pageSize;
    const endIndex = total - (pageNumber - 1) * pageSize - 1;
    const expectedIds = [];
    for (let idIndex = endIndex; idIndex >= startIndex; idIndex -= 1) {
      if (ids[idIndex] !== deletedId) expectedIds.push(ids[idIndex]);
    }
    const rangeStart =
      pageNumber <= 5
        ? (pageNumber - 1) * pageSize + 1
        : pageNumber === 6
          ? 5 * pageSize + 1
          : (pageNumber - 1) * pageSize;
    const rangeEnd =
      pageNumber <= 5
        ? pageNumber * pageSize
        : pageNumber === 6
          ? rangeStart + expectedIds.length - 1
          : pageNumber * pageSize - 1;
    return { expectedIds, rangeStart, rangeEnd };
  }

  const backward = [reloadedLast];
  for (let page = pageCount - 1; page >= 1; page -= 1) {
    const current = backward[backward.length - 1];
    assert.ok(current.newerMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&newerThan=${encodeURIComponent(current.newerMarker)}`
      )
    });
    backward.push(loaded);
  }
  backward.reverse();
  for (let index = 0; index < backward.length; index += 1) {
    const page = backward[index];
    const pageNumber = index + 1;
    const { expectedIds, rangeStart, rangeEnd } = expectedPage(pageNumber);
    assert.equal(page.page, pageNumber);
    assert.equal(page.total, total - 1);
    assert.equal(page.totalPages, pageCount);
    assert.deepEqual(
      page.messages.map((entry) => entry.id),
      expectedIds
    );
    assert.equal(page.rangeStart, rangeStart);
    assert.equal(page.rangeEnd, rangeEnd);
    assert.equal(page.messages.length, rangeEnd - rangeStart + 1);
  }

  const forwardAfter = [backward[0]];
  for (let page = 2; page <= pageCount; page += 1) {
    const previous = forwardAfter[forwardAfter.length - 1];
    assert.ok(previous.olderMarker);
    const loaded = await inboxRoute.load({
      locals: { user: { local: LOCAL } },
      url: new URL(
        `http://localhost/inbox?page=${page}&snapshot=${encodeURIComponent(first.snapshot)}&olderThan=${encodeURIComponent(previous.olderMarker)}`
      )
    });
    forwardAfter.push(loaded);
  }
  for (let index = 0; index < forwardAfter.length; index += 1) {
    const page = forwardAfter[index];
    const pageNumber = index + 1;
    const { expectedIds, rangeStart, rangeEnd } = expectedPage(pageNumber);
    assert.equal(page.page, pageNumber);
    assert.equal(page.total, total - 1);
    assert.equal(page.totalPages, pageCount);
    assert.deepEqual(
      page.messages.map((entry) => entry.id),
      expectedIds
    );
    assert.equal(page.rangeStart, rangeStart);
    assert.equal(page.rangeEnd, rangeEnd);
    assert.equal(page.messages.length, rangeEnd - rangeStart + 1);
  }
});

test('mailbox index refreshes by filename changes without a full scan or stat pass', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 2, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');

  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `cache-${String(index).padStart(3, '0')}`;
      const timestamp = new Date(baseTime + index * minute);
      await writeMessage(
        id,
        simpleMessage({
          subject: `Cache message ${index}`,
          body: `Body for cache message ${index}`,
          date: timestamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, id), timestamp, timestamp);
    })
  );

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.total, total);
  assert.equal(first.messages.length, 300);
  assert.equal(first.unread, total);

  async function measure(fn) {
    const originalReaddir = fs.readdir;
    const originalStat = fs.stat;
    let readdirCalls = 0;
    let statCalls = 0;
    fs.readdir = async (...args) => {
      readdirCalls += 1;
      return originalReaddir.apply(fs, args);
    };
    fs.stat = async (...args) => {
      statCalls += 1;
      return originalStat.apply(fs, args);
    };
    try {
      const result = await fn();
      return { result, readdirCalls, statCalls };
    } finally {
      fs.readdir = originalReaddir;
      fs.stat = originalStat;
    }
  }

  const warm = await measure(() => mail.listMailboxPage(LOCAL, 'inbox', 2));
  assert.equal(warm.result.total, total);
  assert.equal(warm.result.messages.length, 1);
  assert.equal(warm.result.messages[0].id, 'cache-000');
  assert.equal(warm.readdirCalls, 2);
  assert.equal(warm.statCalls, 0);

  const addedTime = new Date(baseTime + total * minute);
  await writeMessage(
    'cache-new',
    simpleMessage({
      subject: 'New cache message',
      body: 'Body for new cache message',
      date: addedTime.toUTCString()
    }),
    'cur'
  );
  const added = await measure(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.equal(added.result.total, total + 1);
  assert.equal(added.result.messages[0].id, 'cache-new');
  assert.equal(added.readdirCalls, 2);
  assert.equal(added.statCalls, 1);

  await fs.rm(path.join(curDir, 'cache-new'));
  const removed = await measure(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.equal(removed.result.total, total);
  assert.equal(removed.result.messages[0].id, 'cache-300');
  assert.equal(removed.readdirCalls, 2);
  assert.equal(removed.statCalls, 0);

  await fs.rename(path.join(curDir, 'cache-005'), path.join(curDir, 'cache-005:2,S'));
  const renamed = await measure(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.equal(renamed.result.total, total);
  assert.equal(renamed.result.unread, total - 1);
  assert.equal(renamed.result.page, 1);
  assert.equal(renamed.readdirCalls, 2);
  assert.equal(renamed.statCalls, 1);
  const renamedMessage = renamed.result.messages.find((entry) => entry.id === 'cache-005');
  assert.ok(renamedMessage);
  assert.equal(renamedMessage.unread, false);
});

test('saved mailbox validation results are reused after a restart', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const total = 301;
  const baseTime = Date.UTC(2026, 9, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = Array.from(
    { length: total },
    (_, index) => `saved-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Saved message ${index}`,
          body: `Body for saved message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const brokenStamp = new Date(baseTime - 3 * minute);
  await writeMessage(
    'saved-broken:2,S',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'saved-broken:2,S'), brokenStamp, brokenStamp);
  const oversizedStamp = new Date(baseTime - 2 * minute);
  await writeMessage(
    'saved-oversized:2,S',
    Buffer.concat([
      Buffer.from(simpleMessage({ subject: 'Saved oversized' })),
      Buffer.alloc(70 * 1024, 0x78)
    ]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'saved-oversized:2,S'), oversizedStamp, oversizedStamp);

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.total, total);
  assert.equal(first.unread, 0);
  assert.equal(first.messages.length, 300);

  const restarted = await vite.ssrLoadModule('/src/lib/server/mail.ts?restart=validation-reuse');
  const originalOpen = fs.open;
  const opened = new Map();
  fs.open = async (filePath, ...args) => {
    const name = path.basename(String(filePath));
    opened.set(name, (opened.get(name) ?? 0) + 1);
    return originalOpen.call(fs, filePath, ...args);
  };
  let loaded;
  try {
    loaded = await restarted.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  assert.equal(loaded.total, total);
  assert.equal(loaded.unread, 0);
  assert.equal(loaded.totalPages, 2);
  assert.equal(loaded.messages.length, 300);
  assert.equal(loaded.messages[0].id, ids[300]);
  assert.equal(loaded.messages[299].id, ids[1]);
  assert.equal(opened.get(`${ids[0]}:2,S`) ?? 0, 0, 'older message should not be validated again');
  assert.equal(opened.get('saved-broken:2,S') ?? 0, 0, 'broken multipart message should not be validated again');
  assert.equal(opened.get('saved-oversized:2,S') ?? 0, 0);
  assert.equal(opened.size, 300);
  for (const [name, count] of opened) {
    assert.equal(count, 1, `${name} should be opened once for its page summary`);
  }
});

test('saved validation cache ignores invalid results from an older parser revision', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const stamp = new Date(Date.UTC(2026, 9, 1, 13, 0, 0));
  await writeMessage(
    'parser-cache-valid:2,S',
    simpleMessage({
      subject: 'Parser cache valid',
      body: 'Readable after parser change',
      date: stamp.toUTCString()
    }),
    'cur'
  );
  await fs.utimes(path.join(root, LOCAL, 'cur', 'parser-cache-valid:2,S'), stamp, stamp);

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.total, 1);
  assert.equal(first.messages[0].id, 'parser-cache-valid');

  const cacheDir = path.join(root, '.nanomail-cache');
  const cacheName = (await fs.readdir(cacheDir)).find(
    (name) => name.startsWith('validation-') && name.endsWith('.json')
  );
  assert.ok(cacheName, 'expected a saved validation cache file');
  const cachePath = path.join(cacheDir, cacheName);
  const cache = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  const keyParts = String(cache.validationKey).split(':');
  assert.equal(keyParts.length, 3, 'validation key should include parser revision, size, and part limits');
  const [revision, bytes, parts] = keyParts.map(Number);
  assert.ok(revision >= 1);
  assert.equal(bytes, 64 * 1024);
  assert.equal(parts, 2);
  assert.equal(cache.entries.length, 1);
  assert.equal(cache.entries[0].valid, true);

  await fs.writeFile(
    cachePath,
    JSON.stringify({
      version: cache.version,
      validationKey: `${revision - 1}:${bytes}:${parts}`,
      entries: [
        {
          base: cache.entries[0].base,
          signature: cache.entries[0].signature,
          valid: false
        }
      ]
    })
  );

  const restarted = await vite.ssrLoadModule('/src/lib/server/mail.ts?restart=parser-revision');
  const loaded = await restarted.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(loaded.total, 1);
  assert.equal(loaded.messages.length, 1);
  assert.equal(loaded.messages[0].id, 'parser-cache-valid');

  const refreshed = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  assert.equal(refreshed.validationKey, cache.validationKey);
  assert.equal(refreshed.entries.length, 1);
  assert.equal(refreshed.entries[0].valid, true);
});

test('saved validation cache ignores message dates outside the valid Date range', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const baseTime = Date.UTC(2026, 9, 1, 14, 0, 0);
  const curDir = path.join(root, LOCAL, 'cur');
  for (const [id, minutes, subject] of [
    ['bad-date-older', 0, 'Older date message'],
    ['bad-date-newer', 1, 'Newer date message']
  ]) {
    const idName = `${id}:2,S`;
    const stamp = new Date(baseTime + minutes * 60000);
    await writeMessage(
      idName,
      simpleMessage({ subject, body: subject, date: stamp.toUTCString() }),
      'cur'
    );
    await fs.utimes(path.join(curDir, idName), stamp, stamp);
  }

  await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const cacheDir = path.join(root, '.nanomail-cache');
  const cacheName = (await fs.readdir(cacheDir)).find(
    (name) => name.startsWith('validation-') && name.endsWith('.json')
  );
  assert.ok(cacheName, 'expected a saved validation cache file');
  const cachePath = path.join(cacheDir, cacheName);
  const cache = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  const olderEntry = cache.entries.find((entry) => entry.base === 'bad-date-older');
  assert.ok(olderEntry);
  olderEntry.dateMs = 9_000_000_000_000_000;
  await fs.writeFile(cachePath, JSON.stringify(cache));

  const restarted = await vite.ssrLoadModule('/src/lib/server/mail.ts?restart=invalid-saved-date');
  const loaded = await restarted.listMailboxPage(LOCAL, 'inbox', 1);
  assert.deepEqual(
    loaded.messages.map((entry) => entry.id),
    ['bad-date-newer', 'bad-date-older']
  );
  assert.equal(loaded.messages[0].subject, 'Newer date message');

  const refreshed = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  const refreshedOlder = refreshed.entries.find((entry) => entry.base === 'bad-date-older');
  assert.ok(refreshedOlder);
  assert.equal(refreshedOlder.dateMs, baseTime);
});

test('saved validation results refresh after file changes and limit changes', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const baseTime = Date.UTC(2026, 9, 2, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = ['refresh-a', 'refresh-b'];
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Refresh message ${index === 0 ? 'A' : 'B'}`,
          body: `Body for refresh message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );
  const brokenStamp = new Date(baseTime - minute);
  await writeMessage(
    'refresh-parts:2,S',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'refresh-parts:2,S'), brokenStamp, brokenStamp);

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.total, 2);
  assert.equal(first.messages.length, 2);

  async function measureRestarted(query) {
    const restarted = await vite.ssrLoadModule(`/src/lib/server/mail.ts?restart=${query}`);
    const originalOpen = fs.open;
    const opened = new Map();
    fs.open = async (filePath, ...args) => {
      const name = path.basename(String(filePath));
      opened.set(name, (opened.get(name) ?? 0) + 1);
      return originalOpen.call(fs, filePath, ...args);
    };
    try {
      return { result: await restarted.listMailboxPage(LOCAL, 'inbox', 1), opened };
    } finally {
      fs.open = originalOpen;
    }
  }

  await delay(20);
  const updatedStamp = new Date(baseTime + 20 * minute);
  await writeMessage(
    'refresh-a:2,S',
    simpleMessage({
      subject: 'Refreshed message A',
      body: 'Updated body for refresh message A',
      date: updatedStamp.toUTCString()
    }),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'refresh-a:2,S'), updatedStamp, updatedStamp);

  const changed = await measureRestarted('validation-refresh-changed');
  assert.equal(changed.result.total, 2);
  assert.equal(changed.result.messages[0].id, 'refresh-a');
  assert.equal(changed.result.messages[0].subject, 'Refreshed message A');
  assert.equal(changed.opened.get('refresh-a:2,S'), 2);
  assert.equal(changed.opened.get('refresh-b:2,S'), 1);
  assert.equal(changed.opened.get('refresh-parts:2,S') ?? 0, 0);
  assert.equal(changed.opened.size, 2);

  setLimits({ messageSize: '64K', parts: '4' });
  const relaxed = await measureRestarted('validation-refresh-limits');
  assert.equal(relaxed.result.total, 3);
  assert.equal(relaxed.result.messages.length, 3);
  assert.ok(relaxed.result.messages.some((entry) => entry.id === 'refresh-parts'));
  assert.equal(relaxed.opened.size, 3);
  for (const [name, count] of relaxed.opened) {
    assert.equal(count, 2, `${name} should be validated and summarized after a limit change`);
  }
});

test('page summaries are cached for unchanged mail and invalidate on file changes', async () => {
  setLimits({ messageSize: '64K' });
  const total = 300;
  const baseTime = Date.UTC(2026, 5, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `summary-${String(index).padStart(3, '0')}`;
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Summary message ${index}`,
          body: `Body for summary message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(first.total, total);
  assert.equal(first.unread, 0);
  assert.equal(first.messages.length, 300);

  const originalOpen = fs.open;
  async function measureOpens(fn) {
    const opened = new Map();
    fs.open = async (filePath, ...args) => {
      const name = path.basename(String(filePath));
      opened.set(name, (opened.get(name) ?? 0) + 1);
      return originalOpen.call(fs, filePath, ...args);
    };
    try {
      const result = await fn();
      return { result, opened };
    } finally {
      fs.open = originalOpen;
    }
  }

  const hit = await measureOpens(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.equal(hit.opened.size, 0);
  assert.deepEqual(
    hit.result.messages.map((entry) => entry.id),
    first.messages.map((entry) => entry.id)
  );
  assert.equal(hit.result.messages[0].subject, 'Summary message 299');

  const updatedId = 'summary-005';
  const updatedName = `${updatedId}:2,S`;
  await delay(20);
  await writeMessage(
    updatedName,
    simpleMessage({
      subject: 'Updated summary message',
      body: 'Updated body for the cached message',
      date: new Date(baseTime + 400 * minute).toUTCString()
    }),
    'cur'
  );
  const updated = await measureOpens(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.deepEqual([...updated.opened.keys()], [updatedName]);
  assert.equal(updated.opened.get(updatedName), 1);
  const updatedMessage = updated.result.messages.find((entry) => entry.id === updatedId);
  assert.ok(updatedMessage);
  assert.equal(updatedMessage.subject, 'Updated summary message');
  assert.match(updatedMessage.snippet, /Updated body/);
  assert.equal(updated.opened.size, 1);

  const renamedId = 'summary-007';
  const renamedFrom = path.join(curDir, `${renamedId}:2,S`);
  const renamedName = `${renamedId}:2,`;
  const renamedTo = path.join(curDir, renamedName);
  await fs.rename(renamedFrom, renamedTo);
  const renamed = await measureOpens(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.deepEqual([...renamed.opened.keys()], [renamedName]);
  assert.equal(renamed.result.total, total);
  assert.equal(renamed.result.unread, 1);
  const renamedMessage = renamed.result.messages.find((entry) => entry.id === renamedId);
  assert.ok(renamedMessage);
  assert.equal(renamedMessage.unread, true);
  assert.equal(renamedMessage.subject, 'Summary message 7');

  const removedId = 'summary-008';
  await fs.rm(path.join(curDir, `${removedId}:2,S`));
  const removed = await measureOpens(() => mail.listMailboxPage(LOCAL, 'inbox', 1));
  assert.equal(removed.opened.size, 0);
  assert.equal(removed.result.total, total - 1);
  assert.equal(removed.result.unread, 1);
  assert.equal(removed.result.messages.some((entry) => entry.id === removedId), false);
  assert.equal(removed.result.messages.length, 299);
});

test('temporary validation read errors are retried and keep messages in totals and pages', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = Array.from(
    { length: total },
    (_, index) => `retry-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Retry message ${index}`,
          body: `Body for retry message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const targetName = `${ids[0]}:2,S`;
  const targetPath = path.join(curDir, targetName);
  let targetAttempts = 0;
  const originalOpen = fs.open;
  fs.open = async (filePath, ...args) => {
    if (String(filePath) === targetPath) {
      targetAttempts += 1;
      if (targetAttempts === 1) {
        const err = new Error('Temporary disk read error');
        err.code = 'EIO';
        throw err;
      }
    }
    return originalOpen.call(fs, filePath, ...args);
  };
  let page1;
  try {
    page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  assert.equal(targetAttempts, 2);
  assert.equal(page1.total, total);
  assert.equal(page1.unread, 0);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages.some((entry) => entry.id === ids[0]), false);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.total, total);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].id, ids[0]);
  assert.equal(page2.messages[0].subject, 'Retry message 0');
});

test('temporary validation errors on unopened pages retry on the next request', async () => {
  setLimits({ messageSize: '64K' });
  const total = 301;
  const baseTime = Date.UTC(2026, 4, 4, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = Array.from(
    { length: total },
    (_, index) => `recheck-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Recheck message ${index}`,
          body: `Body for recheck message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const targetPath = path.join(curDir, `${ids[0]}:2,S`);
  let targetAttempts = 0;
  let failTarget = true;
  const originalOpen = fs.open;
  fs.open = async (filePath, ...args) => {
    if (String(filePath) === targetPath) {
      targetAttempts += 1;
      if (failTarget) {
        const err = new Error('Temporary disk read error');
        err.code = 'EIO';
        throw err;
      }
    }
    return originalOpen.call(fs, filePath, ...args);
  };
  let page1;
  let retried;
  try {
    page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
    failTarget = false;
    retried = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    failTarget = false;
    fs.open = originalOpen;
  }

  assert.equal(targetAttempts, 4);
  assert.equal(page1.total, total);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages.some((entry) => entry.id === ids[0]), false);
  assert.equal(retried.total, total);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.total, total);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].id, ids[0]);
  assert.equal(page2.messages[0].subject, 'Recheck message 0');
});

test('a successful summary after a transient validation failure leaves the group for revalidation', async () => {
  setLimits({ messageSize: '64K' });
  const baseTime = Date.UTC(2026, 4, 5, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const targetName = 'revalidate-date:2,S';
  const otherName = 'other-date:2,S';
  const targetPath = path.join(curDir, targetName);
  const otherPath = path.join(curDir, otherName);
  await writeMessage(
    targetName,
    simpleMessage({
      subject: 'Revalidate date target',
      body: 'Target body',
      date: new Date(baseTime + 10 * minute).toUTCString()
    }),
    'cur'
  );
  await fs.utimes(targetPath, new Date(baseTime - 10 * minute), new Date(baseTime - 10 * minute));
  await writeMessage(
    otherName,
    simpleMessage({
      subject: 'Other date message',
      body: 'Other body',
      date: new Date(baseTime).toUTCString()
    }),
    'cur'
  );
  await fs.utimes(otherPath, new Date(baseTime + 10 * minute), new Date(baseTime + 10 * minute));

  let targetOpens = 0;
  const originalOpen = fs.open;
  fs.open = async (filePath, ...args) => {
    if (String(filePath) === targetPath) {
      targetOpens += 1;
      if (targetOpens <= 3) {
        const err = new Error('Temporary validation error');
        err.code = 'EIO';
        throw err;
      }
    }
    return originalOpen.call(fs, filePath, ...args);
  };
  let first;
  let second;
  let third;
  try {
    first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
    assert.equal(targetOpens, 4);
    second = await mail.listMailboxPage(LOCAL, 'inbox', 1);
    assert.equal(targetOpens, 5);
    third = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  assert.equal(first.total, 2);
  assert.deepEqual(
    first.messages.map((entry) => entry.id),
    ['other-date', 'revalidate-date']
  );
  assert.equal(
    first.messages.find((entry) => entry.id === 'revalidate-date')?.subject,
    'Revalidate date target'
  );

  assert.equal(second.total, 2);
  assert.deepEqual(
    second.messages.map((entry) => entry.id),
    ['revalidate-date', 'other-date']
  );

  assert.equal(third.total, 2);
  assert.deepEqual(
    third.messages.map((entry) => entry.id),
    ['revalidate-date', 'other-date']
  );
  assert.equal(targetOpens, 5);
});

test('temporary summary read errors retry without hiding messages', async () => {
  setLimits({ messageSize: '64K' });
  const curDir = path.join(root, LOCAL, 'cur');
  for (const [index, id] of ['summary-retry-a', 'summary-retry-b'].entries()) {
    const idName = `${id}:2,S`;
    const stamp = new Date(Date.UTC(2026, 4, 2, 12, index, 0));
    await writeMessage(
      idName,
      simpleMessage({
        subject: `Summary retry ${index}`,
        body: `Body for summary retry ${index}`,
        date: stamp.toUTCString()
      }),
      'cur'
    );
    await fs.utimes(path.join(curDir, idName), stamp, stamp);
  }

  const targetPath = path.join(curDir, 'summary-retry-a:2,S');
  let targetAttempts = 0;
  const originalOpen = fs.open;
  fs.open = async (filePath, ...args) => {
    if (String(filePath) === targetPath) {
      targetAttempts += 1;
      if (targetAttempts === 2) {
        const err = new Error('Temporary summary read error');
        err.code = 'EAGAIN';
        throw err;
      }
    }
    return originalOpen.call(fs, filePath, ...args);
  };
  let page;
  try {
    page = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  assert.equal(targetAttempts, 3);
  assert.equal(page.total, 2);
  assert.equal(page.messages.length, 2);
  const message = page.messages.find((entry) => entry.id === 'summary-retry-a');
  assert.ok(message);
  assert.equal(message.subject, 'Summary retry 0');
  assert.equal(page.messages.find((entry) => entry.id === 'summary-retry-b')?.subject, 'Summary retry 1');
});

test('persistent temporary read errors stay retryable and recover on a later load', async () => {
  setLimits({ messageSize: '64K' });
  const curDir = path.join(root, LOCAL, 'cur');
  for (const [index, id] of ['flaky-a', 'flaky-b'].entries()) {
    const idName = `${id}:2,S`;
    const stamp = new Date(Date.UTC(2026, 4, 3, 12, index, 0));
    await writeMessage(
      idName,
      simpleMessage({
        subject: `Flaky message ${index === 0 ? 'A' : 'B'}`,
        body: `Body for flaky message ${index}`,
        date: stamp.toUTCString()
      }),
      'cur'
    );
    await fs.utimes(path.join(curDir, idName), stamp, stamp);
  }

  const targetPath = path.join(curDir, 'flaky-a:2,S');
  let targetAttempts = 0;
  const originalOpen = fs.open;
  let failTarget = true;
  fs.open = async (filePath, ...args) => {
    if (failTarget && String(filePath) === targetPath) {
      targetAttempts += 1;
      const err = new Error('Temporary disk error');
      err.code = 'EBUSY';
      throw err;
    }
    return originalOpen.call(fs, filePath, ...args);
  };
  let first;
  try {
    first = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    failTarget = false;
    fs.open = originalOpen;
  }

  assert.ok(targetAttempts >= 3);
  assert.equal(first.total, 2);
  assert.equal(first.unread, 0);
  assert.equal(first.messages.length, 2);
  const placeholder = first.messages.find((entry) => entry.id === 'flaky-a');
  assert.ok(placeholder);
  assert.equal(placeholder.subject, '(message temporarily unavailable)');
  assert.equal(first.messages.find((entry) => entry.id === 'flaky-b')?.subject, 'Flaky message B');

  const recovered = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(recovered.total, 2);
  assert.equal(recovered.messages.length, 2);
  assert.equal(recovered.messages.find((entry) => entry.id === 'flaky-a')?.subject, 'Flaky message A');
});

test('mailbox counts skip oversized and broken files and keep older pages reachable', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const total = 350;
  const baseTime = Date.UTC(2026, 3, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');

  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `valid-${String(index).padStart(3, '0')}`;
      const timestamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Valid message ${index}`,
          body: `Body for valid message ${index}`,
          date: timestamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), timestamp, timestamp);
    })
  );

  const brokenTime = new Date(baseTime + (total + 1) * minute);
  await writeMessage(
    'broken',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'broken'), brokenTime, brokenTime);

  const oversizedTime = new Date(baseTime + (total + 2) * minute);
  await writeMessage(
    'oversized',
    Buffer.concat([
      Buffer.from(simpleMessage({ subject: 'Oversized' })),
      Buffer.alloc(70 * 1024, 0x78)
    ]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'oversized'), oversizedTime, oversizedTime);

  const page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);

  assert.equal(page1.total, total);
  assert.equal(page1.unread, 0);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.messages.length, 300);
  assert.equal(page2.total, total);
  assert.equal(page2.unread, 0);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 50);

  const ids = new Set(
    [...page1.messages, ...page2.messages].map((entry) => entry.id)
  );
  assert.equal(ids.size, total);
  assert.equal(ids.has('broken'), false);
  assert.equal(ids.has('oversized'), false);

  await delay(20);
  const addedTime = new Date(baseTime + (total + 3) * minute);
  await writeMessage(
    'added',
    simpleMessage({
      subject: 'Added message',
      body: 'Body for added message',
      date: addedTime.toUTCString()
    }),
    'new'
  );
  const refreshed = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(refreshed.total, total + 1);
  assert.equal(refreshed.unread, 1);
});

test('mailbox totals exclude broken files on unopened pages without reading all old bodies', async () => {
  setLimits({ messageSize: '64K', parts: '2' });
  const total = 350;
  const baseTime = Date.UTC(2026, 8, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const newDir = path.join(root, LOCAL, 'new');
  const ids = Array.from(
    { length: total },
    (_, index) => `unseen-valid-${String(index).padStart(3, '0')}`
  );
  const largeBody = 'x'.repeat(2000);
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Unseen valid message ${index}`,
          body: index === 0 ? largeBody : `Body for unseen valid message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const brokenStamp = new Date(baseTime + 10 * minute + 30000);
  await writeMessage(
    'unseen-broken:2,F',
    multipartMessage([textPart('first'), textPart('second'), textPart('third')]),
    'cur'
  );
  await fs.utimes(path.join(curDir, 'unseen-broken:2,F'), brokenStamp, brokenStamp);

  const oversizedStamp = new Date(baseTime - minute);
  await writeMessage(
    'unseen-oversized',
    Buffer.concat([
      Buffer.from(simpleMessage({ subject: 'Oversized' })),
      Buffer.alloc(70 * 1024, 0x78)
    ]),
    'new'
  );
  await fs.utimes(path.join(newDir, 'unseen-oversized'), oversizedStamp, oversizedStamp);

  const originalOpen = fs.open;
  const bytesRead = new Map();
  fs.open = async (filePath, ...args) => {
    const name = path.basename(String(filePath));
    const handle = await originalOpen.call(fs, filePath, ...args);
    return {
      stat: (...statArgs) => handle.stat(...statArgs),
      read: async (...readArgs) => {
        const result = await handle.read(...readArgs);
        bytesRead.set(name, (bytesRead.get(name) ?? 0) + result.bytesRead);
        return result;
      },
      close: (...closeArgs) => handle.close(...closeArgs)
    };
  };
  let page1;
  try {
    page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  const largeName = `${ids[0]}:2,S`;
  const largeSize = (await fs.stat(path.join(curDir, largeName))).size;
  const largeBytes = bytesRead.get(largeName) ?? 0;
  assert.ok(largeBytes > 0, 'older message headers should be checked');
  assert.ok(
    largeBytes < largeSize,
    `older message body should not be fully read (${largeBytes} of ${largeSize} bytes)`
  );

  assert.equal(page1.total, total);
  assert.equal(page1.unread, 0);
  assert.equal(page1.page, 1);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[349]);
  assert.equal(page1.messages[299].id, ids[50]);
  assert.equal(page1.messages.some((entry) => entry.id === 'unseen-broken'), false);
  assert.equal(page1.messages.some((entry) => entry.id === 'unseen-oversized'), false);

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.total, total);
  assert.equal(page2.unread, 0);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 50);
  assert.equal(page2.messages[0].id, ids[49]);
  assert.equal(page2.messages[49].id, ids[0]);
  assert.equal(page2.messages.some((entry) => entry.id === 'unseen-broken'), false);
  assert.equal(page2.messages.some((entry) => entry.id === 'unseen-oversized'), false);
});

test('multipart validation counts parts inside nested multipart messages', async () => {
  setLimits({ messageSize: '64K', parts: '4' });
  const curDir = path.join(root, LOCAL, 'cur');
  function nestedMessage(innerCount) {
    const innerLines = [];
    for (let index = 0; index < innerCount; index += 1) {
      const body =
        index === 0
          ? 'inner 0\r\n--nested-outer-extra\r\n--nested-inner--not-a-close'
          : `inner ${index}`;
      innerLines.push('--nested-inner', ...textPart(`inner ${index}`).headers, '', body);
    }
    innerLines.push('--nested-inner--', '');
    return multipartMessage(
      [
        {
          headers: ['Content-Type: multipart/mixed; boundary="nested-inner"'],
          body: innerLines.join('\r\n')
        },
        textPart('outer tail')
      ],
      'nested-outer'
    );
  }

  const validName = 'nested-valid:2,S';
  await writeMessage(validName, nestedMessage(2), 'cur');
  await fs.utimes(
    path.join(curDir, validName),
    new Date(Date.UTC(2026, 6, 2, 12, 0, 0)),
    new Date(Date.UTC(2026, 6, 2, 12, 0, 0))
  );
  const invalidName = 'nested-invalid:2,S';
  await writeMessage(invalidName, nestedMessage(3), 'cur');
  await fs.utimes(
    path.join(curDir, invalidName),
    new Date(Date.UTC(2026, 6, 2, 12, 1, 0)),
    new Date(Date.UTC(2026, 6, 2, 12, 1, 0))
  );

  const listed = await mail.listMessages(LOCAL, 'inbox');
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ['nested-valid']
  );
});

test('large multipart messages on unopened pages scan boundaries in chunks', async () => {
  setLimits({ messageSize: '128K', parts: '3' });
  const total = 350;
  const baseTime = Date.UTC(2026, 6, 1, 12, 0, 0);
  const minute = 60000;
  const curDir = path.join(root, LOCAL, 'cur');
  const ids = Array.from(
    { length: total },
    (_, index) => `large-valid-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    ids.map(async (id, index) => {
      const stamp = new Date(baseTime + index * minute);
      await writeMessage(
        `${id}:2,S`,
        simpleMessage({
          subject: `Large multipart valid message ${index}`,
          body: `Body for large multipart valid message ${index}`,
          date: stamp.toUTCString()
        }),
        'cur'
      );
      await fs.utimes(path.join(curDir, `${id}:2,S`), stamp, stamp);
    })
  );

  const validName = 'large-valid-multipart:2,S';
  const validStamp = new Date(baseTime - 2 * minute);
  await writeMessage(
    validName,
    multipartMessage(
      [textPart('v'.repeat(20 * 1024)), textPart('w'.repeat(20 * 1024))],
      'large-valid-boundary',
      validStamp.toUTCString()
    ),
    'cur'
  );
  await fs.utimes(path.join(curDir, validName), validStamp, validStamp);

  const invalidName = 'large-invalid-multipart:2,S';
  const invalidStamp = new Date(baseTime - minute);
  await writeMessage(
    invalidName,
    multipartMessage(
      [
        textPart('first'),
        textPart('second'),
        textPart('third'),
        textPart('z'.repeat(60 * 1024))
      ],
      'large-invalid-boundary',
      invalidStamp.toUTCString()
    ),
    'cur'
  );
  await fs.utimes(path.join(curDir, invalidName), invalidStamp, invalidStamp);

  const validSize = (await fs.stat(path.join(curDir, validName))).size;
  const invalidSize = (await fs.stat(path.join(curDir, invalidName))).size;
  assert.ok(validSize > 40 * 1024);
  assert.ok(invalidSize > 60 * 1024);

  const originalOpen = fs.open;
  const bytesRead = new Map();
  const maxReadRequest = new Map();
  fs.open = async (filePath, ...args) => {
    const name = path.basename(String(filePath));
    const handle = await originalOpen.call(fs, filePath, ...args);
    return {
      stat: (...statArgs) => handle.stat(...statArgs),
      read: async (...readArgs) => {
        const result = await handle.read(...readArgs);
        bytesRead.set(name, (bytesRead.get(name) ?? 0) + result.bytesRead);
        const requested = Number(readArgs[2] ?? 0);
        maxReadRequest.set(name, Math.max(maxReadRequest.get(name) ?? 0, requested));
        return result;
      },
      close: (...closeArgs) => handle.close(...closeArgs)
    };
  };
  let page1;
  try {
    page1 = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  } finally {
    fs.open = originalOpen;
  }

  assert.equal(page1.total, total + 1);
  assert.equal(page1.unread, 0);
  assert.equal(page1.page, 1);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.messages.length, 300);
  assert.equal(page1.messages[0].id, ids[349]);
  assert.equal(page1.messages[299].id, ids[50]);
  assert.equal(page1.messages.some((entry) => entry.id === 'large-invalid-multipart'), false);
  assert.equal(page1.messages.some((entry) => entry.id === 'large-valid-multipart'), false);

  const validRead = bytesRead.get(validName) ?? 0;
  const validMaxRead = maxReadRequest.get(validName) ?? 0;
  assert.ok(validRead > 0, 'large multipart headers should be checked');
  assert.ok(
    validMaxRead > 0 && validMaxRead < validSize,
    `multipart body should be scanned in chunks (${validMaxRead} of ${validSize} bytes per read)`
  );
  const invalidRead = bytesRead.get(invalidName) ?? 0;
  assert.ok(invalidRead > 0, 'large multipart headers should be checked');
  assert.ok(
    invalidRead < invalidSize / 2,
    `large trailing body should not be fully read (${invalidRead} of ${invalidSize} bytes)`
  );

  const page2 = await mail.listMailboxPage(LOCAL, 'inbox', 2);
  assert.equal(page2.total, total + 1);
  assert.equal(page2.unread, 0);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.messages.length, 51);
  assert.equal(page2.messages[0].id, ids[49]);
  assert.equal(page2.messages[49].id, ids[0]);
  assert.equal(page2.messages[50].id, 'large-valid-multipart');
  assert.equal(page2.messages.some((entry) => entry.id === 'large-invalid-multipart'), false);
});

test('mailbox validation and full parsing agree on multipart messages', async () => {
  setLimits({ messageSize: '256K', parts: '4', attachmentSize: '64K' });
  const curDir = path.join(root, LOCAL, 'cur');
  const baseTime = Date.UTC(2026, 5, 15, 12, 0, 0);
  const minute = 60000;
  function nestedMessage(innerCount) {
    const innerLines = [];
    for (let index = 0; index < innerCount; index += 1) {
      innerLines.push(
        '--agree-nested-inner',
        ...textPart(`inner ${index}`).headers,
        '',
        `inner ${index}`
      );
    }
    innerLines.push('--agree-nested-inner--', '');
    return multipartMessage(
      [
        {
          headers: ['Content-Type: multipart/mixed; boundary="agree-nested-inner"'],
          body: innerLines.join('\r\n')
        },
        textPart('outer tail')
      ],
      'agree-nested-outer'
    );
  }

  const unterminated = multipartMessage(
    [textPart('first'), textPart('second')],
    'agree-unterminated'
  ).replace(/\r\n--agree-unterminated--\r\n?$/, '');
  const outerClose = 'agree-outer-close';
  const innerClose = 'agree-inner-open';
  const outerCloseMessage = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Agreement outer close',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <agree-outer-close@example.com>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${outerClose}"`,
    '',
    `--${outerClose}`,
    `Content-Type: multipart/mixed; boundary="${innerClose}"`,
    '',
    `--${innerClose}`,
    ...textPart('inner before outer close').headers,
    '',
    'inner closes with outer boundary',
    `--${outerClose}`,
    ...textPart('outer tail').headers,
    '',
    'outer tail',
    `--${outerClose}--`,
    ''
  ].join('\r\n');
  const cases = [
    {
      id: 'agree-flat-valid',
      raw: multipartMessage([
        textPart('one'),
        textPart('two'),
        textPart('three'),
        textPart('four')
      ]),
      valid: true
    },
    {
      id: 'agree-flat-too-many',
      raw: multipartMessage([
        textPart('one'),
        textPart('two'),
        textPart('three'),
        textPart('four'),
        textPart('five')
      ]),
      valid: false,
      code: 'too_many_parts'
    },
    { id: 'agree-nested-valid', raw: nestedMessage(2), valid: true },
    {
      id: 'agree-nested-too-many',
      raw: nestedMessage(3),
      valid: false,
      code: 'too_many_parts'
    },
    { id: 'agree-unterminated-valid', raw: unterminated, valid: true },
    { id: 'agree-outer-close-in-nested', raw: outerCloseMessage, valid: true }
  ];

  await Promise.all(
    cases.map(async ({ id, raw }, index) => {
      const name = `${id}:2,S`;
      await writeMessage(name, raw, 'cur');
      const stamp = new Date(baseTime + index * minute);
      await fs.utimes(path.join(curDir, name), stamp, stamp);
    })
  );

  const listed = await mail.listMessages(LOCAL, 'inbox');
  const listedIds = new Set(listed.map((entry) => entry.id));
  const opened = new Map();
  for (const fixture of cases) {
    let parsed = null;
    let parseError = null;
    try {
      parsed = await mail.getMessage(LOCAL, 'inbox', fixture.id);
    } catch (err) {
      parseError = err;
    }
    opened.set(fixture.id, { parsed, parseError });

    assert.equal(
      listedIds.has(fixture.id),
      fixture.valid,
      `${fixture.id}: list validation result should match the fixture`
    );
    assert.equal(
      Boolean(parsed),
      fixture.valid,
      `${fixture.id}: full parsing should accept and reject the same messages as list validation`
    );
    if (fixture.valid) {
      assert.equal(parseError, null, `${fixture.id}: valid message should open`);
    } else {
      assert.ok(
        parseError instanceof mail.MailLimitError,
        `${fixture.id}: rejected message should throw MailLimitError`
      );
      assert.equal(parseError.code, fixture.code);
    }
  }

  assert.match(opened.get('agree-nested-valid').parsed.textBody, /inner 0/);
  assert.match(
    opened.get('agree-outer-close-in-nested').parsed.textBody,
    /inner closes with outer boundary/
  );
});

test('mailbox validation skips huge header blocks without reading them in full', async () => {
  setLimits({ messageSize: '64K' });
  const curDir = path.join(root, LOCAL, 'cur');
  const headerLines = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Huge header block',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8'
  ];
  for (let index = 0; index < 500; index += 1) {
    headerLines.push(`X-Padding-${index}: ${'p'.repeat(80)}`);
  }
  headerLines.push('', 'Body after a huge header block');

  const hugeName = 'huge-header:2,S';
  const hugeTime = new Date(Date.UTC(2026, 6, 3, 12, 0, 0));
  await writeMessage(hugeName, headerLines.join('\r\n'), 'cur');
  await fs.utimes(path.join(curDir, hugeName), hugeTime, hugeTime);

  const validName = 'small-header:2,S';
  const validTime = new Date(Date.UTC(2026, 6, 3, 11, 0, 0));
  await writeMessage(
    validName,
    simpleMessage({ subject: 'Small header', body: 'Visible message' }),
    'cur'
  );
  await fs.utimes(path.join(curDir, validName), validTime, validTime);

  const hugeSize = (await fs.stat(path.join(curDir, hugeName))).size;
  assert.ok(hugeSize > 32 * 1024, 'huge header should be larger than the limit');
  assert.ok(hugeSize < 64 * 1024, 'huge header should be below the message limit');

  const originalOpen = fs.open;
  let hugeBytes = 0;
  fs.open = async (filePath, ...args) => {
    const name = path.basename(String(filePath));
    const handle = await originalOpen.call(fs, filePath, ...args);
    return {
      stat: (...statArgs) => handle.stat(...statArgs),
      read: async (...readArgs) => {
        const result = await handle.read(...readArgs);
        if (name === hugeName) hugeBytes += result.bytesRead;
        return result;
      },
      close: (...closeArgs) => handle.close(...closeArgs)
    };
  };
  let listed;
  try {
    listed = await mail.listMessages(LOCAL, 'inbox');
  } finally {
    fs.open = originalOpen;
  }

  assert.ok(hugeBytes > 0, 'huge header should be checked');
  assert.ok(
    hugeBytes <= 32 * 1024,
    `header check should stop at the limit (${hugeBytes} of ${hugeSize} bytes)`
  );
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ['small-header']
  );
  await expectLimitError(
    mail.getMessage(LOCAL, 'inbox', 'huge-header'),
    'message_too_large',
    /header block is larger/
  );
});

test('mailbox validation skips multipart messages with overlong lines without newlines', async () => {
  setLimits({ messageSize: '128K', parts: '3' });
  const curDir = path.join(root, LOCAL, 'cur');
  const longName = 'long-line:2,S';
  const longTime = new Date(Date.UTC(2026, 6, 4, 12, 0, 0));
  await writeMessage(
    longName,
    multipartMessage([textPart('x'.repeat(96 * 1024))], 'long-line-boundary'),
    'cur'
  );
  await fs.utimes(path.join(curDir, longName), longTime, longTime);

  const validName = 'short-line:2,S';
  const validTime = new Date(Date.UTC(2026, 6, 4, 11, 0, 0));
  await writeMessage(
    validName,
    multipartMessage([textPart('short body')], 'short-line-boundary'),
    'cur'
  );
  await fs.utimes(path.join(curDir, validName), validTime, validTime);

  const longSize = (await fs.stat(path.join(curDir, longName))).size;
  assert.ok(longSize > 96 * 1024, 'long line message should exceed the line limit');

  const originalOpen = fs.open;
  let longBytes = 0;
  fs.open = async (filePath, ...args) => {
    const name = path.basename(String(filePath));
    const handle = await originalOpen.call(fs, filePath, ...args);
    return {
      stat: (...statArgs) => handle.stat(...statArgs),
      read: async (...readArgs) => {
        const result = await handle.read(...readArgs);
        if (name === longName) longBytes += result.bytesRead;
        return result;
      },
      close: (...closeArgs) => handle.close(...closeArgs)
    };
  };
  let listed;
  try {
    listed = await mail.listMessages(LOCAL, 'inbox');
  } finally {
    fs.open = originalOpen;
  }

  assert.ok(longBytes > 0, 'long line message should be checked');
  assert.ok(
    longBytes < longSize / 2,
    `line check should stop near the limit (${longBytes} of ${longSize} bytes)`
  );
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ['short-line']
  );
  await expectLimitError(
    mail.getMessage(LOCAL, 'inbox', 'long-line'),
    'message_too_large',
    /line is longer/
  );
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

test('moving a message does not overwrite a target that appears during the move', async () => {
  setLimits({ messageSize: '64K' });
  const junkCur = path.join(root, LOCAL, '.Junk', 'cur');
  const inboxCur = path.join(root, LOCAL, 'cur');
  await fs.mkdir(junkCur, { recursive: true });
  const stamp = new Date(Date.UTC(2026, 9, 3, 12, 0, 0));
  const raw = simpleMessage({
    subject: 'Moving flagged message',
    body: 'Message that moves to Inbox',
    date: stamp.toUTCString()
  });
  const racingRaw = simpleMessage({
    subject: 'Racing target message',
    body: 'Existing target must stay intact',
    date: stamp.toUTCString()
  });
  const sourcePath = path.join(junkCur, 'move-race:2,F');
  const targetPath = path.join(inboxCur, 'move-race:2,F');
  await fs.writeFile(sourcePath, raw, 'utf8');
  await fs.utimes(sourcePath, stamp, stamp);

  const linkedTargets = [];
  const originalLink = fs.link;
  fs.link = async (source, target) => {
    if (!linkedTargets.length && String(source) === sourcePath && String(target) === targetPath) {
      await fs.writeFile(targetPath, racingRaw, 'utf8');
      await fs.utimes(targetPath, stamp, stamp);
    }
    linkedTargets.push(String(target));
    return originalLink.call(fs, source, target);
  };
  let result;
  try {
    result = await mail.moveMessageToInbox(LOCAL, 'move-race');
  } finally {
    fs.link = originalLink;
  }

  assert.equal(result, 'moved');
  assert.equal(linkedTargets.length, 2);
  assert.equal(linkedTargets[0], targetPath);
  assert.notEqual(linkedTargets[1], targetPath);
  assert.ok(linkedTargets[1].endsWith(':2,F'));
  assert.equal(await fs.readFile(targetPath, 'utf8'), racingRaw);
  assert.equal(await fs.readFile(linkedTargets[1], 'utf8'), raw);
  await assert.rejects(fs.access(sourcePath), { code: 'ENOENT' });
});

test('marking a message read does not overwrite an existing file in cur', async () => {
  setLimits({ messageSize: '64K' });
  const curDir = path.join(root, LOCAL, 'cur');
  const newDir = path.join(root, LOCAL, 'new');
  const stamp = new Date(Date.UTC(2026, 9, 3, 12, 0, 0));
  const existing = simpleMessage({
    subject: 'Existing read copy',
    body: 'Existing cur copy must stay intact',
    date: stamp.toUTCString()
  });
  const unread = simpleMessage({
    subject: 'Unread copy with same base',
    body: 'Unread copy should stay in new',
    date: stamp.toUTCString()
  });
  await writeMessage('collision:2,S', existing, 'cur');
  await writeMessage('collision', unread, 'new');
  await fs.utimes(path.join(curDir, 'collision:2,S'), stamp, stamp);
  await fs.utimes(path.join(newDir, 'collision'), stamp, stamp);

  const opened = await mail.getMessage(LOCAL, 'inbox', 'collision');
  assert.ok(opened);
  assert.equal(opened.subject, 'Unread copy with same base');
  assert.equal(await fs.readFile(path.join(curDir, 'collision:2,S'), 'utf8'), existing);
  assert.equal(await fs.readFile(path.join(newDir, 'collision'), 'utf8'), unread);

  const normalRaw = simpleMessage({
    subject: 'Normal unread copy',
    body: 'Move to cur when read',
    date: stamp.toUTCString()
  });
  await writeMessage('normal-unread', normalRaw, 'new');
  const normalOpened = await mail.getMessage(LOCAL, 'inbox', 'normal-unread');
  assert.ok(normalOpened);
  assert.equal(await fs.readFile(path.join(curDir, 'normal-unread:2,S'), 'utf8'), normalRaw);
  await assert.rejects(fs.access(path.join(newDir, 'normal-unread')), { code: 'ENOENT' });

  const page = await mail.listMailboxPage(LOCAL, 'inbox', 1);
  assert.equal(page.total, 2);
  const collision = page.messages.find((entry) => entry.id === 'collision');
  assert.ok(collision);
  assert.equal(collision.unread, true);
  assert.equal(page.messages.find((entry) => entry.id === 'normal-unread')?.unread, false);
});

test('quoted MIME parameters keep semicolons and escaped quotes in filenames', async () => {
  setLimits({ messageSize: '64K', attachmentSize: '1K', parts: '10' });
  const boundary = 'quoted-params-boundary';
  const first = Buffer.from('first-file');
  const second = Buffer.from('second-file');
  const third = Buffer.from('third-file');
  const raw = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Quoted attachment names',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <quoted-params@example.com>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Message body',
    `--${boundary}`,
    'Content-Type: application/octet-stream; name="report; final.bin"; note="ignored; value"',
    'Content-Disposition: attachment; filename="report; final.bin"; size="10"',
    'Content-Transfer-Encoding: base64',
    '',
    first.toString('base64'),
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8; name="data; name.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    second.toString('base64'),
    `--${boundary}`,
    'Content-Type: application/octet-stream; name="quoted; \\"final\\".bin"',
    'Content-Disposition: attachment; filename="quoted; \\"final\\".bin"',
    'Content-Transfer-Encoding: base64',
    '',
    third.toString('base64'),
    `--${boundary}--`,
    ''
  ].join('\r\n');
  await writeMessage('quoted-params', raw, 'cur');

  const message = await mail.getMessage(LOCAL, 'inbox', 'quoted-params');
  assert.ok(message);
  assert.deepEqual(
    message.attachments.map((attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: attachment.size
    })),
    [
      { filename: 'report; final.bin', contentType: 'application/octet-stream', size: first.length },
      { filename: 'data; name.txt', contentType: 'text/plain', size: second.length },
      {
        filename: 'quoted; "final".bin',
        contentType: 'application/octet-stream',
        size: third.length
      }
    ]
  );

  const firstDownload = await mail.getAttachment(LOCAL, 'inbox', 'quoted-params', 0);
  assert.ok(firstDownload);
  assert.equal(firstDownload.filename, 'report; final.bin');
  assert.equal(firstDownload.data.toString('utf8'), 'first-file');
  const thirdDownload = await mail.getAttachment(LOCAL, 'inbox', 'quoted-params', 2);
  assert.ok(thirdDownload);
  assert.equal(thirdDownload.filename, 'quoted; "final".bin');
  assert.equal(thirdDownload.data.toString('utf8'), 'third-file');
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
