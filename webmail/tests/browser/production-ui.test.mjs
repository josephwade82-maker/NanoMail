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

async function newPage({ authenticated = false, viewport = { width: 1280, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport });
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
