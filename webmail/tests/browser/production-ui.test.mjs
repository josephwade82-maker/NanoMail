import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { freePort, stopProcess, waitFor } from '../process-helpers.mjs';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SESSION_SECRET = 'browser-ui-test-session-secret-0123456789';

let root;
let maildirRoot;
let senderListsDir;
let baseUrl;
let serverProcess;
let browser;
let forgejoServer;
let forgejoUrl;
let lastForgejoRequest;

function createSessionToken(user) {
  const payload = {
    user,
    exp: Math.floor(Date.now() / 1000) + 3600
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${signature}`;
}

const SESSION_TOKEN = createSessionToken({
  forgejoUserId: '1',
  login: 'alice',
  name: 'Alice Example',
  email: 'alice@example.com',
  local: 'alice',
  address: 'alice@example.com',
  avatar: ''
});

async function newPage({
  authenticated = false,
  viewport = { width: 1280, height: 900 },
  storedTheme,
  hasTouch = false,
  isMobile = false
} = {}) {
  const context = await browser.newContext({ viewport, hasTouch, isMobile });
  if (storedTheme) {
    await context.addInitScript((value) => {
      window.localStorage.setItem('nanomail-theme', value);
    }, storedTheme);
  }
  if (authenticated) {
    await context.addCookies([
      {
        name: 'nanomail_session',
        value: SESSION_TOKEN,
        url: baseUrl,
        httpOnly: true,
        sameSite: 'Lax'
      }
    ]);
  }
  return { context, page: await context.newPage() };
}

async function touchSwipe(context, page, {
  startX,
  startY,
  endX = startX,
  endY,
  steps = 10
}) {
  const session = await context.newCDPSession(page);
  try {
    const point = (x, y) => ({ x, y });
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [point(startX, startY)]
    });
    for (let step = 1; step <= steps; step += 1) {
      const x = Math.round(startX + ((endX - startX) * step) / steps);
      const y = Math.round(startY + ((endY - startY) * step) / steps);
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [point(x, y)]
      });
      await page.waitForTimeout(16);
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

function rawMessage({ from, to, subject, date, messageId, body }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    ''
  ].join('\r\n');
}

async function writeSenderLists() {
  await fs.mkdir(senderListsDir, { recursive: true });
  await fs.writeFile(
    path.join(senderListsDir, 'user-blacklist.map'),
    'alice@example.com|spam@example.com\n'
  );
  await fs.writeFile(
    path.join(senderListsDir, 'user-greylist.map'),
    'alice@example.com|slow@example.com\n'
  );
  await fs.writeFile(
    path.join(senderListsDir, 'user-whitelist.map'),
    'alice@example.com|friend@example.com\nbob@example.com|other@example.com\n'
  );
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-browser-ui-'));
  maildirRoot = path.join(root, 'maildir');
  const inboxRoot = path.join(maildirRoot, 'alice');
  for (const dir of [
    path.join(inboxRoot, 'new'),
    path.join(inboxRoot, 'cur'),
    path.join(inboxRoot, 'tmp')
  ]) {
    await fs.mkdir(dir, { recursive: true });
  }
  for (const box of ['.Sent', '.Junk']) {
    for (const sub of ['tmp', 'new', 'cur']) {
      await fs.mkdir(path.join(inboxRoot, box, sub), { recursive: true });
    }
  }
  await fs.writeFile(
    path.join(inboxRoot, 'new', 'message-unread'),
    rawMessage({
      from: 'Bob Example <bob@example.com>',
      to: 'Alice <alice@example.com>',
      subject: 'Lunch tomorrow?',
      date: 'Fri, 18 Dec 2026 12:00:00 +0000',
      messageId: 'unread@example.com',
      body: "Let's meet at noon near the office."
    }),
    'utf8'
  );
  await fs.writeFile(
    path.join(inboxRoot, 'cur', 'message-read:2,S'),
    rawMessage({
      from: 'Carol Example <carol@example.com>',
      to: 'Alice <alice@example.com>',
      subject: 'Project update',
      date: 'Thu, 17 Dec 2026 09:30:00 +0000',
      messageId: 'read@example.com',
      body: 'Here is the latest project update for you.'
    }),
    'utf8'
  );

  const vusersFile = path.join(root, 'vusers');
  await fs.writeFile(vusersFile, 'alice@example.com\tvmail\n');
  const ownerMapFile = path.join(root, 'forgejo-mailboxes.json');
  await fs.writeFile(ownerMapFile, JSON.stringify({ version: 1, owners: { 1: 'alice' } }));
  senderListsDir = path.join(root, 'maps');
  await writeSenderLists();

  await fs.access(path.join(WEBMAIL_ROOT, 'build/index.js'));
  forgejoServer = http.createServer((req, res) => {
    lastForgejoRequest = { method: req.method, url: req.url };
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Forgejo</title><p>Sign in to Forgejo</p>');
  });
  await new Promise((resolve, reject) => {
    forgejoServer.once('error', reject);
    forgejoServer.listen(0, '127.0.0.1', resolve);
  });
  const forgejoAddress = forgejoServer.address();
  const forgejoPort =
    typeof forgejoAddress === 'object' && forgejoAddress ? forgejoAddress.port : 0;
  forgejoUrl = `http://127.0.0.1:${forgejoPort}`;
  const appPort = await freePort();
  baseUrl = `http://127.0.0.1:${appPort}`;

  let serverLog = '';
  let serverExited = false;
  serverProcess = spawn(process.execPath, ['build'], {
    cwd: WEBMAIL_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(appPort),
      ORIGIN: baseUrl,
      MAIL_DOMAIN: 'example.com',
      MAIL_HOSTNAME: 'mail.example.com',
      MAIL_USERS: 'postmaster',
      MAIL_VUSERS_FILE: vusersFile,
      MAILDIR_ROOT: maildirRoot,
      WEBMAIL_MAX_MESSAGE_SIZE: '64K',
      FORGEJO_MAILBOX_MAP: ownerMapFile,
      SENDER_LISTS_DIR: senderListsDir,
      SESSION_SECRET,
      FORGEJO_URL: forgejoUrl,
      FORGEJO_CLIENT_ID: 'browser-client-id',
      FORGEJO_CLIENT_SECRET: 'browser-client-secret',
      FORGEJO_ADMIN_TOKEN: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      RSPAMD_URL: 'http://127.0.0.1:1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stdout.on('data', (chunk) => {
    serverLog = `${serverLog}${chunk}`.slice(-12000);
  });
  serverProcess.stderr.on('data', (chunk) => {
    serverLog = `${serverLog}${chunk}`.slice(-12000);
  });
  serverProcess.on('exit', (code, signal) => {
    serverExited = true;
    serverLog += `\n[server exited code=${code} signal=${signal}]`;
  });

  await waitFor(
    async () => {
      if (serverExited) throw new Error('FATAL: production server exited before startup');
      try {
        const response = await fetch(`${baseUrl}/login`, {
          signal: AbortSignal.timeout(1000)
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    30000,
    'production server',
    () => serverLog
  );

  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close().catch(() => undefined);
  await stopProcess(serverProcess);
  if (forgejoServer) {
    forgejoServer.closeAllConnections?.();
    await new Promise((resolve) => forgejoServer.close(resolve));
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test('production login page shows sign-in details and links to Forgejo', { timeout: 45000 }, async () => {
  const { context, page } = await newPage();
  try {
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    await page.getByText('Webmail for @example.com').waitFor();
    const heading = (await page.locator('.login-copy h1').innerText()).replace(/\s+/g, ' ');
    assert.equal(heading, 'Your mail, calm and clear.');
    const signIn = page.getByRole('link', { name: 'Sign in with Forgejo' });
    await signIn.waitFor();
    assert.equal(await signIn.getAttribute('href'), '/auth/login');
    assert.ok((await page.locator('.hint').innerText()).includes(forgejoUrl));

    await page.goto(`${baseUrl}/login?error=denied`, { waitUntil: 'networkidle' });
    await page.getByText('Access was denied on Forgejo.').waitFor();
  } finally {
    await context.close();
  }
});

test('production login page redirects to Forgejo with OAuth cookies', { timeout: 45000 }, async () => {
  lastForgejoRequest = null;
  const { context, page } = await newPage();
  try {
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.getByRole('link', { name: 'Sign in with Forgejo' }).click();
    await page.getByText('Sign in to Forgejo').waitFor();

    assert.ok(lastForgejoRequest, 'expected a request to the Forgejo authorize endpoint');
    const authorize = new URL(lastForgejoRequest.url, forgejoUrl);
    assert.equal(authorize.origin, forgejoUrl);
    assert.equal(authorize.pathname, '/login/oauth/authorize');
    assert.equal(authorize.searchParams.get('client_id'), 'browser-client-id');
    assert.equal(authorize.searchParams.get('redirect_uri'), `${baseUrl}/auth/callback`);
    assert.equal(authorize.searchParams.get('response_type'), 'code');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorize.searchParams.get('state'));
    assert.ok(authorize.searchParams.get('code_challenge'));

    const cookies = await context.cookies(baseUrl);
    const stateCookie = cookies.find((cookie) => cookie.name === 'oauth_state');
    const verifierCookie = cookies.find((cookie) => cookie.name === 'oauth_verifier');
    assert.ok(stateCookie, 'expected an oauth_state cookie');
    assert.ok(verifierCookie, 'expected an oauth_verifier cookie');
    assert.equal(stateCookie.value, authorize.searchParams.get('state'));
    assert.equal(stateCookie.httpOnly, true);
    assert.equal(stateCookie.sameSite, 'Lax');
    assert.equal(verifierCookie.httpOnly, true);
    assert.equal(verifierCookie.sameSite, 'Lax');
  } finally {
    await context.close();
  }
});

test('production inbox lists messages and unread count', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '2 messages' }).waitFor();
    await page.getByText('1 unread', { exact: true }).waitFor();
    await page.getByText('Lunch tomorrow?', { exact: true }).waitFor();
    await page.getByText('Project update', { exact: true }).waitFor();
    await page.getByText("Let's meet at noon near the office.", { exact: true }).waitFor();

    const unreadRow = page.getByRole('link', {
      name: /Unread message from Bob Example: Lunch tomorrow\?/
    });
    await unreadRow.waitFor();
    assert.equal(await unreadRow.getAttribute('href'), '/mail/message-unread?folder=inbox');
    assert.equal(
      await page.getByRole('link', { name: 'Inbox', exact: true }).getAttribute('aria-current'),
      'page'
    );
    assert.equal(
      await page.getByRole('progressbar', { name: 'Mail storage used' }).count(),
      1
    );
  } finally {
    await context.close();
  }
});

test('production inbox pages past the 300-message cap and keeps the real total', { timeout: 60000 }, async () => {
  const bulkDir = path.join(maildirRoot, 'alice', 'cur');
  const bulkCount = 350;
  const baseTime = Date.UTC(2020, 0, 1, 12, 0, 0);
  const bulkIds = Array.from(
    { length: bulkCount },
    (_, index) => `bulk-${String(index).padStart(3, '0')}`
  );
  await Promise.all(
    bulkIds.map(async (id, index) => {
      const filePath = path.join(bulkDir, id);
      const stamp = new Date(baseTime + index * 60000);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Bulk Sender ${index} <bulk${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Bulk message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Bulk body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );
  const brokenPath = path.join(bulkDir, 'bulk-broken');
  const brokenStamp = new Date(baseTime + bulkCount * 60000);
  await fs.writeFile(
    brokenPath,
    `${rawMessage({
      from: 'Broken Sender <broken@example.com>',
      to: 'Alice <alice@example.com>',
      subject: 'Broken oversized message',
      date: brokenStamp.toUTCString(),
      messageId: 'bulk-broken@example.com',
      body: 'This message is too large to open.'
    })}${'x'.repeat(70 * 1024)}`,
    'utf8'
  );
  await fs.utimes(brokenPath, brokenStamp, brokenStamp);

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '352 messages' }).waitFor();
    await page.getByText('351 unread', { exact: true }).waitFor();
    await page.getByText('Showing 1–300 of 352', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    assert.equal(await page.getByText('Bulk message 0', { exact: true }).count(), 0);

    await page.getByRole('link', { name: 'Load older', exact: true }).click();
    await page.waitForURL(/\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/);
    await page.locator('.topbar .count', { hasText: '352 messages' }).waitFor();
    await page.getByText('Showing 301–352 of 352', { exact: true }).waitFor();
    await page.getByText('Bulk message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 52);
    assert.equal(
      await page.getByRole('link', { name: 'Newer', exact: true }).getAttribute('href'),
      '/inbox'
    );
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);
  } finally {
    await context.close();
    await fs.rm(brokenPath, { force: true });
    await Promise.all(bulkIds.map((id) => fs.rm(path.join(bulkDir, id), { force: true })));
  }
});

test('production empty Junk and Sent folders show empty states without a pager', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true });
  try {
    for (const empty of [
      { path: '/junk', heading: 'Junk', emptyTitle: 'No junk mail' },
      { path: '/sent', heading: 'Sent', emptyTitle: 'Nothing sent yet' }
    ]) {
      await page.goto(`${baseUrl}${empty.path}`, { waitUntil: 'networkidle' });
      await page.getByRole('heading', { name: empty.heading, exact: true }).waitFor();
      await page.locator('.topbar .count', { hasText: '0 messages' }).waitFor();
      await page.getByText(empty.emptyTitle, { exact: true }).waitFor();
      assert.equal(await page.locator('.list .row').count(), 0);
      assert.equal(await page.locator('.pager').count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);
    }
  } finally {
    await context.close();
  }
});

test('production inbox hides the pager at exactly 300 messages and shows it at 301', { timeout: 60000 }, async () => {
  const curDir = path.join(maildirRoot, 'alice', 'cur');
  const baseTime = Date.UTC(2021, 0, 1, 12, 0, 0);
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 298 }, async (_, index) => {
      const id = `boundary-${String(index).padStart(3, '0')}`;
      const stamp = new Date(baseTime + index * 60000);
      const filePath = path.join(curDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Boundary Sender ${index} <boundary${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Boundary message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Boundary body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const oldestSubject = 'Oldest boundary message';
  const oldestPath = path.join(curDir, 'boundary-oldest:2,S');
  const oldestStamp = new Date(baseTime - 60000);
  createdFiles.push(oldestPath);

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '300 messages' }).waitFor();
    await page.getByText('1 unread', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    assert.equal(await page.locator('.pager').count(), 0);
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);

    await fs.writeFile(
      oldestPath,
      rawMessage({
        from: 'Oldest Sender <oldest@example.com>',
        to: 'Alice <alice@example.com>',
        subject: oldestSubject,
        date: oldestStamp.toUTCString(),
        messageId: 'boundary-oldest@example.com',
        body: 'This message belongs on page two.'
      }),
      'utf8'
    );
    await fs.utimes(oldestPath, oldestStamp, oldestStamp);

    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('1 unread', { exact: true }).waitFor();
    await page.getByText('Showing 1–300 of 301', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    const older = page.getByRole('link', { name: 'Load older', exact: true });
    const olderHref = await older.getAttribute('href');
    assert.match(
      olderHref ?? '',
      /^\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await older.click();
    await page.waitForURL(/\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/);
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('Showing 301–301 of 301', { exact: true }).waitFor();
    await page.getByText(oldestSubject, { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 1);
    assert.equal(
      await page.getByRole('link', { name: 'Newer', exact: true }).getAttribute('href'),
      '/inbox'
    );
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);

    await fs.rm(path.join(curDir, 'boundary-000:2,S'), { force: true });
    await page.goto(`${baseUrl}${olderHref}`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '300 messages' }).waitFor();
    await page.getByText('Showing 300–300 of 300', { exact: true }).waitFor();
    await page.getByText(oldestSubject, { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 1);
    assert.equal(
      await page.getByRole('link', { name: 'Newer', exact: true }).getAttribute('href'),
      '/inbox'
    );
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});

test('production Junk and Sent folders page past 300 messages with mixed read state', { timeout: 60000 }, async () => {
  const total = 301;
  const junkDir = path.join(maildirRoot, 'alice', '.Junk');
  const sentDir = path.join(maildirRoot, 'alice', '.Sent');
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `junk-${String(index).padStart(3, '0')}`;
      const stamp = new Date(Date.UTC(2021, 1, 1, 12, 0, 0) + index * 60000);
      const unread = index % 2 === 0;
      const inNew = unread && index % 4 === 0;
      const sub = unread ? (inNew ? 'new' : 'cur') : 'cur';
      const name = unread ? (inNew ? id : `${id}:2,F`) : `${id}:2,S`;
      const filePath = path.join(junkDir, sub, name);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Spam Sender ${index} <spam${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Junk message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Junk body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );
  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const id = `sent-${String(index).padStart(3, '0')}`;
      const stamp = new Date(Date.UTC(2021, 1, 2, 12, 0, 0) + index * 60000);
      const filePath = path.join(sentDir, 'cur', `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: 'Alice <alice@example.com>',
          to: `Recipient ${index} <recipient${index}@example.com>`,
          subject: `Sent message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Sent body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/junk`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Junk', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('151 unread', { exact: true }).waitFor();
    await page.getByText('Showing 1–300 of 301', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    assert.equal(await page.locator('.row.unread').count(), 150);
    const junkOlder = page.getByRole('link', { name: 'Load older', exact: true });
    assert.match(
      (await junkOlder.getAttribute('href')) ?? '',
      /^\/junk\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await junkOlder.click();
    await page.waitForURL(/\/junk\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/);
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('Showing 301–301 of 301', { exact: true }).waitFor();
    await page.getByText('Junk message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 1);
    assert.equal(await page.locator('.row.unread').count(), 1);
    assert.equal(
      await page.getByRole('link', { name: 'Newer', exact: true }).getAttribute('href'),
      '/junk'
    );
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);

    await page.goto(`${baseUrl}/sent`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Sent', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    assert.equal(await page.locator('.topbar .count-unread').count(), 0);
    await page.getByText('Showing 1–300 of 301', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    assert.equal(await page.locator('.row.unread').count(), 0);
    const sentOlder = page.getByRole('link', { name: 'Load older', exact: true });
    assert.match(
      (await sentOlder.getAttribute('href')) ?? '',
      /^\/sent\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await sentOlder.click();
    await page.waitForURL(/\/sent\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/);
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('Showing 301–301 of 301', { exact: true }).waitFor();
    await page.getByText('Sent message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 1);
    assert.equal(await page.locator('.row.unread').count(), 0);
    assert.equal(
      await page.getByRole('link', { name: 'Newer', exact: true }).getAttribute('href'),
      '/sent'
    );
    assert.equal(await page.getByRole('link', { name: 'Load older', exact: true }).count(), 0);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});

test('production paging keeps page two stable when new mail arrives', { timeout: 60000 }, async () => {
  const curDir = path.join(maildirRoot, 'alice', 'cur');
  const baseTime = Date.UTC(2021, 4, 1, 12, 0, 0);
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 300 }, async (_, index) => {
      const id = `stable-${String(index).padStart(3, '0')}`;
      const stamp = new Date(baseTime + index * 60000);
      const filePath = path.join(curDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Stable Sender ${index} <stable${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Stable message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Stable body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const newSubject = 'New mail during paging';
  const newPath = path.join(curDir, 'stable-new:2,S');
  const newStamp = new Date(Date.now() + 86400000);
  createdFiles.push(newPath);

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '302 messages' }).waitFor();
    await page.getByText('Showing 1–300 of 302', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);

    await fs.writeFile(
      newPath,
      rawMessage({
        from: 'New Sender <new@example.com>',
        to: 'Alice <alice@example.com>',
        subject: newSubject,
        date: newStamp.toUTCString(),
        messageId: 'stable-new@example.com',
        body: 'This message arrived after page one loaded.'
      }),
      'utf8'
    );
    await fs.utimes(newPath, newStamp, newStamp);

    const older = page.getByRole('link', { name: 'Load older', exact: true });
    assert.match(
      (await older.getAttribute('href')) ?? '',
      /^\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await older.click();
    await page.waitForURL(/\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/);
    await page.locator('.topbar .count', { hasText: '302 messages' }).waitFor();
    await page.getByText('Showing 301–302 of 302', { exact: true }).waitFor();
    await page.getByText('Stable message 1', { exact: true }).waitFor();
    await page.getByText('Stable message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 2);
    assert.equal(await page.getByText('Stable message 2', { exact: true }).count(), 0);
    assert.equal(await page.getByText(newSubject, { exact: true }).count(), 0);

    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '303 messages' }).waitFor();
    await page.getByText('Showing 1–300 of 303', { exact: true }).waitFor();
    await page.getByText(newSubject, { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});

test('production paging keeps later pages stable when an earlier message is deleted', { timeout: 60000 }, async () => {
  const curDir = path.join(maildirRoot, 'alice', 'cur');
  const baseTime = Date.UTC(2021, 5, 1, 12, 0, 0);
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 300 }, async (_, index) => {
      const id = `marker-${String(index).padStart(3, '0')}`;
      const stamp = new Date(baseTime + index * 60000);
      const filePath = path.join(curDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Marker Sender ${index} <marker${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Marker message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Marker body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.locator('.topbar .count', { hasText: '302 messages' }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);

    const older = page.getByRole('link', { name: 'Load older', exact: true });
    const firstOlderHref = await older.getAttribute('href');
    assert.match(
      firstOlderHref ?? '',
      /^\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );

    const deletedId = 'marker-150';
    await fs.rm(path.join(curDir, `${deletedId}:2,S`), { force: true });
    await older.click();
    await page.waitForURL(
      /\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('Showing 300–301 of 301', { exact: true }).waitFor();
    await page.getByText('Marker message 1', { exact: true }).waitFor();
    await page.getByText('Marker message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 2);
    assert.equal(await page.getByText('Marker message 2', { exact: true }).count(), 0);

    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    await page.getByText('Marker message 1', { exact: true }).waitFor();
    const refreshedOlder = page.getByRole('link', { name: 'Load older', exact: true });
    const refreshedHref = await refreshedOlder.getAttribute('href');
    assert.match(
      refreshedHref ?? '',
      /^\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    assert.notEqual(refreshedHref, firstOlderHref);
    await refreshedOlder.click();
    await page.waitForURL(
      /\/inbox\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );
    await page.locator('.topbar .count', { hasText: '301 messages' }).waitFor();
    await page.getByText('Showing 301–301 of 301', { exact: true }).waitFor();
    await page.getByText('Marker message 0', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 1);
    assert.equal(await page.getByText('Marker message 1', { exact: true }).count(), 0);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});

test('production anchored page shows the correct range after a junk message moves to Inbox', { timeout: 60000 }, async () => {
  const junkDir = path.join(maildirRoot, 'alice', '.Junk', 'cur');
  const inboxCurDir = path.join(maildirRoot, 'alice', 'cur');
  const baseTime = Date.UTC(2021, 6, 1, 12, 0, 0);
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 650 }, async (_, index) => {
      const id = `range-move-${String(index).padStart(3, '0')}`;
      const stamp = new Date(baseTime + index * 60000);
      const filePath = path.join(junkDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Range Sender ${index} <range${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Range move message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Range body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/junk`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '650 messages' }).waitFor();
    await page.getByText('Showing 1–300 of 650', { exact: true }).waitFor();
    const older = page.getByRole('link', { name: 'Load older', exact: true });
    const olderHref = await older.getAttribute('href');
    assert.match(
      olderHref ?? '',
      /^\/junk\?page=2&snapshot=[A-Za-z0-9_-]+&olderThan=[A-Za-z0-9_-]+$/
    );

    await page.locator('.list .row').first().getByRole('button', { name: 'Move to Inbox' }).click();
    await page.waitForURL(/\/junk$/);
    await page.locator('.topbar .count', { hasText: '649 messages' }).waitFor();
    await page.getByText('Showing 1–300 of 649', { exact: true }).waitFor();

    await page.goto(`${baseUrl}${olderHref}`, { waitUntil: 'networkidle' });
    await page.locator('.topbar .count', { hasText: '649 messages' }).waitFor();
    await page.getByText('Showing 300–599 of 649', { exact: true }).waitFor();
    await page.getByText('Range move message 349', { exact: true }).waitFor();
    await page.getByText('Range move message 50', { exact: true }).waitFor();
    assert.equal(await page.locator('.list .row').count(), 300);
    assert.equal(await page.getByText('Range move message 350', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Range move message 49', { exact: true }).count(), 0);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
    await fs.rm(path.join(inboxCurDir, 'range-move-649:2,S'), { force: true });
  }
});

test('production compose form keeps values and shows validation errors', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/compose?to=friend%40example.org&subject=Hello%20there`, {
      waitUntil: 'networkidle'
    });
    await page.locator('.main h1', { hasText: 'New message' }).waitFor();
    assert.equal(await page.getByLabel('To', { exact: true }).inputValue(), 'friend@example.org');
    assert.equal(await page.getByLabel('Subject', { exact: true }).inputValue(), 'Hello there');
    await page.getByText('Sending as alice@example.com').waitFor();

    await page.getByLabel('Cc').fill('copy@example.org');
    await page.getByLabel('Message').fill('Hello from the production browser test.');
    await page.getByLabel('To', { exact: true }).fill('');
    await page.getByRole('button', { name: 'Send message' }).click();

    await page.getByText('Add at least one recipient.').waitFor();
    assert.equal(await page.getByLabel('Subject', { exact: true }).inputValue(), 'Hello there');
    assert.equal(await page.getByLabel('Cc').inputValue(), 'copy@example.org');
    assert.equal(
      await page.getByLabel('Message').inputValue(),
      'Hello from the production browser test.'
    );
  } finally {
    await context.close();
  }
});

test('production sender lists show mailbox entries and add an address', { timeout: 45000 }, async () => {
  await writeSenderLists();
  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/lists`, { waitUntil: 'networkidle' });
    await page.locator('.topbar h1', { hasText: 'Sender lists' }).waitFor();
    await page.getByText('3 addresses', { exact: true }).waitFor();
    await page
      .getByText('Mail from these addresses goes straight to Junk.')
      .waitFor();
    for (const address of ['spam@example.com', 'slow@example.com', 'friend@example.com']) {
      await page.getByText(address, { exact: true }).waitFor();
    }
    assert.equal(await page.getByText('other@example.com', { exact: true }).count(), 0);

    const addForm = page.locator('form.sender-add');
    await addForm.getByLabel('Address').fill('newfriend@example.com');
    await addForm.getByLabel('List').selectOption('whitelist');
    await addForm.getByRole('button', { name: 'Add', exact: true }).click();

    await page
      .getByText('Added newfriend@example.com to the whitelist.', { exact: true })
      .waitFor();
    await page.getByText('4 addresses', { exact: true }).waitFor();
    const whitelist = page
      .locator('section.sender-section')
      .filter({ has: page.locator('h2', { hasText: 'Whitelist' }) });
    await whitelist.getByText('newfriend@example.com', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
});

test('mobile layout fits the screen and stacks the inbox and login pages', { timeout: 60000 }, async () => {
  const mobileViewport = { width: 390, height: 844 };
  const inbox = await newPage({ authenticated: true, viewport: mobileViewport });
  try {
    await inbox.page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await inbox.page.getByText('Lunch tomorrow?', { exact: true }).waitFor();
    const layout = await inbox.page.evaluate(() => {
      const css = (selector) => getComputedStyle(document.querySelector(selector));
      return {
        sidebarPosition: css('.sidebar').position,
        shellColumns: css('.shell').gridTemplateColumns,
        navDirection: css('.nav').flexDirection,
        userMetaDisplay: css('.user-meta').display,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      };
    });
    assert.equal(layout.sidebarPosition, 'static');
    assert.equal(layout.navDirection, 'row');
    assert.equal(layout.userMetaDisplay, 'none');
    assert.equal(layout.shellColumns.trim().split(/\s+/).length, 1);
    assert.ok(
      layout.scrollWidth <= layout.innerWidth + 1,
      `inbox overflows horizontally: ${layout.scrollWidth} > ${layout.innerWidth}`
    );

    const composeBox = await inbox.page.locator('.sidebar > .btn-compose').boundingBox();
    assert.ok(composeBox && composeBox.width > 300, 'compose button should span the mobile width');
    const navBoxes = await inbox.page.locator('.nav a').evaluateAll((links) =>
      links.map((link) => link.getBoundingClientRect().top)
    );
    assert.ok(navBoxes.length > 1);
    assert.ok(
      Math.max(...navBoxes) - Math.min(...navBoxes) < 2,
      'folder links should sit in one horizontal row'
    );
    const fromBox = await inbox.page.locator('.row-from').first().boundingBox();
    const subjectBox = await inbox.page.locator('.row-subject').first().boundingBox();
    assert.ok(fromBox && subjectBox && subjectBox.y > fromBox.y, 'message subject should sit below sender');
  } finally {
    await inbox.context.close();
  }

  const login = await newPage({ viewport: mobileViewport });
  try {
    await login.page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await login.page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    const layout = await login.page.evaluate(() => {
      const css = (selector) => getComputedStyle(document.querySelector(selector));
      return {
        shellColumns: css('.login-shell').gridTemplateColumns,
        footerDisplay: css('.login-hero-footer').display,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      };
    });
    assert.equal(layout.shellColumns.trim().split(/\s+/).length, 1);
    assert.equal(layout.footerDisplay, 'none');
    assert.ok(
      layout.scrollWidth <= layout.innerWidth + 1,
      `login overflows horizontally: ${layout.scrollWidth} > ${layout.innerWidth}`
    );
  } finally {
    await login.context.close();
  }
});

test('theme picker restores a saved theme on load', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true, storedTheme: 'aero' });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.waitForFunction(
      () => document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === '#061426'
    );
    const restored = await page.evaluate(() => {
      const root = document.documentElement;
      const style = getComputedStyle(root);
      return {
        theme: root.dataset.theme ?? '',
        background: style.getPropertyValue('--bg').trim().toLowerCase(),
        colorScheme: style.colorScheme,
        stored: localStorage.getItem('nanomail-theme')
      };
    });
    assert.equal(restored.theme, 'aero');
    assert.equal(restored.background, '#061426');
    assert.match(restored.colorScheme, /dark/);
    assert.equal(restored.stored, 'aero');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('dialog', { name: 'Settings' }).waitFor();
    const aero = page.locator('.theme-option').filter({ hasText: 'Dark Aero Glass' });
    assert.equal(await aero.locator('input[type="radio"]').isChecked(), true);
    await aero.getByText('Current', { exact: true }).waitFor();
  } finally {
    await context.close();
  }

  const signedOut = await newPage({ storedTheme: 'aero' });
  try {
    await signedOut.page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await signedOut.page.waitForFunction(
      () => document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === '#061426'
    );
    assert.equal(
      await signedOut.page.evaluate(() => document.documentElement.dataset.theme),
      'aero'
    );
  } finally {
    await signedOut.context.close();
  }
});

test('theme picker saves the chosen theme after reload', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.hasAttribute('data-theme')),
      false
    );

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const candy = page.locator('.theme-option').filter({ hasText: 'CandyCrush Gloss' });
    await candy.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'candy');
    assert.equal(await page.evaluate(() => localStorage.getItem('nanomail-theme')), 'candy');
    assert.equal(await candy.locator('input[type="radio"]').isChecked(), true);
    await candy.getByText('Current', { exact: true }).waitFor();
    assert.equal(
      await page.locator('meta[name="theme-color"]').getAttribute('content'),
      '#34105e'
    );

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    await page.waitForFunction(
      () => document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === '#34105e'
    );
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'candy');
    assert.equal(await page.evaluate(() => localStorage.getItem('nanomail-theme')), 'candy');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const candyAfterReload = page.locator('.theme-option').filter({ hasText: 'CandyCrush Gloss' });
    assert.equal(await candyAfterReload.locator('input[type="radio"]').isChecked(), true);
    await candyAfterReload.getByText('Current', { exact: true }).waitFor();

    await page.locator('.theme-option').filter({ hasText: 'Classic Light' }).click();
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-theme'));
    assert.equal(await page.evaluate(() => localStorage.getItem('nanomail-theme')), 'light');
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.hasAttribute('data-theme')),
      false
    );
    assert.equal(
      await page.locator('meta[name="theme-color"]').getAttribute('content'),
      '#123b39'
    );
  } finally {
    await context.close();
  }
});

test('theme picker fits as a bottom sheet on mobile', { timeout: 60000 }, async () => {
  const viewport = { width: 390, height: 844 };
  const { context, page } = await newPage({ authenticated: true, viewport });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const panel = page.locator('.settings-panel');
    await panel.waitFor();
    const layout = await page.evaluate(() => {
      const panelEl = document.querySelector('.settings-panel');
      const panelRect = panelEl.getBoundingClientRect();
      const css = getComputedStyle(panelEl);
      const options = [...document.querySelectorAll('.theme-option')].map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height
        };
      });
      return {
        position: css.position,
        bottom: css.bottom,
        left: css.left,
        right: css.right,
        panel: {
          left: panelRect.left,
          right: panelRect.right,
          top: panelRect.top,
          bottom: panelRect.bottom,
          width: panelRect.width,
          height: panelRect.height
        },
        options,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight
      };
    });

    assert.equal(layout.position, 'fixed');
    assert.equal(layout.bottom, '12px');
    assert.equal(layout.left, '12px');
    assert.equal(layout.right, '12px');
    assert.ok(Math.abs(layout.panel.left - 12) <= 1);
    assert.ok(Math.abs(layout.panel.right - (layout.innerWidth - 12)) <= 1);
    assert.ok(Math.abs(layout.panel.bottom - (layout.innerHeight - 12)) <= 1);
    assert.ok(layout.panel.top >= 0);
    assert.equal(layout.options.length, 4);
    for (const option of layout.options) {
      assert.ok(option.width > 250, `theme option is too narrow: ${option.width}`);
      assert.ok(option.height > 30, `theme option is too short: ${option.height}`);
      assert.ok(option.left >= layout.panel.left && option.right <= layout.panel.right + 1);
      assert.ok(option.top >= layout.panel.top && option.bottom <= layout.panel.bottom + 1);
    }
    assert.ok(
      layout.scrollWidth <= layout.innerWidth + 1,
      `theme picker overflows horizontally: ${layout.scrollWidth} > ${layout.innerWidth}`
    );

    await page.locator('.theme-option').filter({ hasText: 'Dark Adwaita Glass' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'adwaita');
    const panelAfter = await panel.boundingBox();
    assert.ok(panelAfter && panelAfter.x >= 0);
    assert.ok(panelAfter.x + panelAfter.width <= viewport.width + 1);
    assert.ok(panelAfter.y + panelAfter.height <= viewport.height + 1);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true
    );
  } finally {
    await context.close();
  }
});

test('theme picker works with keyboard and keeps focus inside the dialog', { timeout: 45000 }, async () => {
  const { context, page } = await newPage({ authenticated: true });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    const gear = page.locator('button[aria-label="Settings"]');
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await gear.focus();
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Settings'
    );

    await page.keyboard.press('Enter');
    await dialog.waitFor();
    assert.equal(await gear.getAttribute('aria-expanded'), 'true');
    await page.waitForFunction(() => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement && active.type === 'radio' && active.value === 'light';
    });

    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'aero');
    assert.equal(await page.evaluate(() => localStorage.getItem('nanomail-theme')), 'aero');
    assert.equal(
      await page.evaluate(() => {
        const active = document.activeElement;
        return active instanceof HTMLInputElement ? active.value : '';
      }),
      'aero'
    );
    await page.locator('.theme-option').filter({ hasText: 'Dark Aero Glass' }).getByText('Current', { exact: true }).waitFor();

    await page.keyboard.press('Tab');
    await page.waitForFunction(() =>
      document.activeElement?.classList.contains('settings-close')
    );
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement && active.type === 'radio' && active.value === 'aero';
    });

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await gear.getAttribute('aria-expanded'), 'false');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'Settings'
    );

    await page.keyboard.press('Space');
    await dialog.waitFor();
    await page.waitForFunction(() => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement && active.type === 'radio' && active.value === 'aero';
    });
    await page.keyboard.press('Shift+Tab');
    await page.waitForFunction(() =>
      document.activeElement?.classList.contains('settings-close')
    );
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await gear.getAttribute('aria-expanded'), 'false');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'Settings'
    );
  } finally {
    await context.close();
  }
});

test('settings dialog locks scrolling without losing position and hides the page from screen readers', { timeout: 60000 }, async () => {
  const viewport = { width: 1280, height: 600 };
  const curDir = path.join(maildirRoot, 'alice', 'cur');
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const id = `settings-scroll-${String(index).padStart(2, '0')}`;
      const stamp = new Date(Date.UTC(2021, 2, 1, 12, 0, 0) + index * 60000);
      const filePath = path.join(curDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Scroll Sender ${index} <scroll${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Scroll message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Scroll body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const { context, page } = await newPage({ authenticated: true, viewport });
  try {
    const modalState = () =>
      page.evaluate(() => ({
        overflow: document.documentElement.style.overflow,
        sidebarInert: document.querySelector('.sidebar')?.inert,
        mainInert: document.querySelector('.main')?.inert,
        sidebarHidden: document.querySelector('.sidebar')?.getAttribute('aria-hidden'),
        mainHidden: document.querySelector('.main')?.getAttribute('aria-hidden')
      }));

    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    const dimensions = await page.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight
    }));
    assert.ok(
      dimensions.scrollHeight > dimensions.innerHeight + 100,
      'page should be scrollable before opening settings'
    );
    await page.evaluate(() => window.scrollTo(0, 300));
    const yBeforeOpen = await page.evaluate(() => window.scrollY);
    assert.ok(yBeforeOpen > 0);
    assert.equal(await page.getByRole('navigation', { name: 'Mail folders' }).count(), 1);
    assert.equal(await page.getByRole('heading', { name: 'Inbox', exact: true }).count(), 1);

    const gear = page.getByRole('button', { name: 'Settings', exact: true });
    await gear.click();
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await dialog.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'radio');
    assert.equal(await page.evaluate(() => window.scrollY), yBeforeOpen);

    assert.deepEqual(await modalState(), {
      overflow: 'hidden',
      sidebarInert: true,
      mainInert: true,
      sidebarHidden: 'true',
      mainHidden: 'true'
    });
    assert.equal(await page.getByRole('heading', { name: 'Inbox', exact: true }).count(), 0);
    assert.equal(await page.getByRole('navigation', { name: 'Mail folders' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Close settings', exact: true }).count(), 1);
    assert.equal(await dialog.getByRole('radio').count(), 4);

    const yBeforeWheel = await page.evaluate(() => window.scrollY);
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 300);
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.scrollY), yBeforeWheel);

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await modalState(), {
      overflow: '',
      sidebarInert: false,
      mainInert: false,
      sidebarHidden: null,
      mainHidden: null
    });
    assert.equal(await page.getByRole('heading', { name: 'Inbox', exact: true }).count(), 1);
    assert.equal(await page.getByRole('navigation', { name: 'Mail folders' }).count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => window.scrollY), yBeforeOpen);

    const yAfterClose = await page.evaluate(() => window.scrollY);
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction((before) => window.scrollY > before, yAfterClose);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});

test('mobile settings dialog keeps background scrolling locked on touch input', { timeout: 60000 }, async () => {
  const viewport = { width: 390, height: 844 };
  const curDir = path.join(maildirRoot, 'alice', 'cur');
  const createdFiles = [];
  await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const id = `settings-touch-${String(index).padStart(2, '0')}`;
      const stamp = new Date(Date.UTC(2021, 2, 2, 12, 0, 0) + index * 60000);
      const filePath = path.join(curDir, `${id}:2,S`);
      createdFiles.push(filePath);
      await fs.writeFile(
        filePath,
        rawMessage({
          from: `Touch Sender ${index} <touch${index}@example.com>`,
          to: 'Alice <alice@example.com>',
          subject: `Touch message ${index}`,
          date: stamp.toUTCString(),
          messageId: `${id}@example.com`,
          body: `Touch body ${index}`
        }),
        'utf8'
      );
      await fs.utimes(filePath, stamp, stamp);
    })
  );

  const { context, page } = await newPage({
    authenticated: true,
    viewport,
    hasTouch: true,
    isMobile: true
  });
  try {
    await page.goto(`${baseUrl}/inbox`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Inbox', exact: true }).waitFor();
    const dimensions = await page.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight
    }));
    assert.ok(
      dimensions.scrollHeight > dimensions.innerHeight + 100,
      'page should be scrollable before opening settings'
    );

    await touchSwipe(context, page, { startX: 195, startY: 600, endY: 200 });
    await page.waitForFunction(() => window.scrollY > 0);
    await page.evaluate(() => window.scrollTo(0, 0));

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await dialog.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'radio');
    const yBeforeOpen = await page.evaluate(() => window.scrollY);
    assert.equal(yBeforeOpen, 0);
    assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

    const panelBox = await page.locator('.settings-panel').boundingBox();
    assert.ok(panelBox && panelBox.height > 100, 'settings panel should be visible');
    const panelCenterX = Math.round(panelBox.x + panelBox.width / 2);
    const panelTop = Math.round(panelBox.y);

    await touchSwipe(context, page, { startX: 195, startY: 300, endY: 80 });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.scrollY), yBeforeOpen);

    await touchSwipe(context, page, {
      startX: panelCenterX,
      startY: panelTop + 20,
      endY: panelTop - 100
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.scrollY), yBeforeOpen);

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

    const yAfterClose = await page.evaluate(() => window.scrollY);
    await touchSwipe(context, page, { startX: 195, startY: 600, endY: 200 });
    await page.waitForFunction((before) => window.scrollY > before, yAfterClose);
  } finally {
    await context.close();
    await Promise.all(createdFiles.map((filePath) => fs.rm(filePath, { force: true })));
  }
});
