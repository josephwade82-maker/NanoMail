import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE_BIN = path.join(WEBMAIL_ROOT, 'node_modules/vite/bin/vite.js');
const SESSION_SECRET = 'browser-test-session-secret-0123456789';
const MESSAGE_ID = 'browser-remote-image-test';
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check, timeoutMs, label, getLog = () => '') {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (lastError.startsWith('FATAL: ')) break;
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${lastError}` : ''}${getLog() ? `\n${getLog()}` : ''}`
  );
}

function createSessionToken(user) {
  const payload = {
    user,
    exp: Math.floor(Date.now() / 1000) + 3600
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${signature}`;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(1000)]);
  }
}

test(
  'blocked mail document makes no remote image request until Show remote images is clicked',
  { timeout: 60000 },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-browser-'));
    let viteProcess;
    let browser;
    let trackerServer;

    try {
      const maildirRoot = path.join(root, 'maildir');
      const inboxRoot = path.join(maildirRoot, 'alice');
      await fs.mkdir(path.join(inboxRoot, 'new'), { recursive: true });
      await fs.mkdir(path.join(inboxRoot, 'cur'), { recursive: true });
      await fs.mkdir(path.join(inboxRoot, 'tmp'), { recursive: true });
      for (const box of ['.Sent', '.Junk']) {
        for (const sub of ['tmp', 'new', 'cur']) {
          await fs.mkdir(path.join(inboxRoot, box, sub), { recursive: true });
        }
      }
      const vusersFile = path.join(root, 'vusers');
      await fs.writeFile(vusersFile, 'alice@example.com\tvmail\n');
      const ownerMapFile = path.join(root, 'forgejo-mailboxes.json');
      await fs.writeFile(
        ownerMapFile,
        JSON.stringify({ version: 1, owners: { 1: 'alice' } })
      );
      const senderListsDir = path.join(root, 'maps');
      await fs.mkdir(senderListsDir, { recursive: true });

      let resolveFirstPixelRequest;
      const firstPixelRequest = new Promise((resolve) => {
        resolveFirstPixelRequest = resolve;
      });
      let firstPixelRequested = false;
      const trackerRequests = [];
      trackerServer = http.createServer((req, res) => {
        trackerRequests.push({ method: req.method, url: req.url });
        if (req.url?.startsWith('/pixel.png')) {
          if (!firstPixelRequested) {
            firstPixelRequested = true;
            resolveFirstPixelRequest(req.url);
          }
          res.writeHead(200, {
            'content-type': 'image/gif',
            'content-length': PIXEL.length,
            'cache-control': 'no-store'
          });
          res.end(PIXEL);
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      });
      await new Promise((resolve, reject) => {
        trackerServer.once('error', reject);
        trackerServer.listen(0, '127.0.0.1', resolve);
      });
      const trackerAddress = trackerServer.address();
      const trackerPort = typeof trackerAddress === 'object' && trackerAddress ? trackerAddress.port : 0;
      const pixelUrl = `http://127.0.0.1:${trackerPort}/pixel.png`;

      const rawMessage = [
        'From: Tracker <tracker@example.com>',
        'To: Alice <alice@example.com>',
        'Subject: Browser remote image test',
        'Date: Fri, 18 Dec 2026 12:00:00 +0000',
        'Message-ID: <browser-remote-image@example.com>',
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=utf-8',
        '',
        `<!doctype html><html><body><p>Blocked document test</p><img src="${pixelUrl}" alt="tracking pixel" width="1" height="1"></body></html>`,
        ''
      ].join('\r\n');
      await fs.writeFile(path.join(inboxRoot, 'new', MESSAGE_ID), rawMessage, 'utf8');

      const appPort = await freePort();
      const baseUrl = `http://127.0.0.1:${appPort}`;
      const token = createSessionToken({
        forgejoUserId: '1',
        login: 'alice',
        name: 'Alice',
        email: 'alice@example.com',
        local: 'alice',
        address: 'alice@example.com',
        avatar: ''
      });

      let viteLog = '';
      let viteExited = false;
      viteProcess = spawn(
        process.execPath,
        [VITE_BIN, 'dev', '--host', '127.0.0.1', '--port', String(appPort), '--strictPort'],
        {
          cwd: WEBMAIL_ROOT,
          env: {
            ...process.env,
            MAIL_DOMAIN: 'example.com',
            MAIL_HOSTNAME: 'mail.example.com',
            MAIL_USERS: 'postmaster',
            MAIL_VUSERS_FILE: vusersFile,
            MAILDIR_ROOT: maildirRoot,
            FORGEJO_MAILBOX_MAP: ownerMapFile,
            SENDER_LISTS_DIR: senderListsDir,
            SESSION_SECRET,
            ORIGIN: baseUrl,
            FORGEJO_URL: 'https://forgejo.test',
            FORGEJO_CLIENT_ID: '',
            FORGEJO_CLIENT_SECRET: '',
            FORGEJO_ADMIN_TOKEN: '',
            RSPAMD_URL: 'http://127.0.0.1:1'
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );
      viteProcess.stdout.on('data', (chunk) => {
        viteLog = `${viteLog}${chunk}`.slice(-12000);
      });
      viteProcess.stderr.on('data', (chunk) => {
        viteLog = `${viteLog}${chunk}`.slice(-12000);
      });
      viteProcess.on('exit', (code, signal) => {
        viteExited = true;
        viteLog += `\n[Vite exited code=${code} signal=${signal}]`;
      });

      await waitFor(
        async () => {
          if (viteExited) throw new Error(`FATAL: Vite dev server exited before startup`);
          try {
            const response = await fetch(`${baseUrl}/login`, {
              signal: AbortSignal.timeout(1000)
            });
            return response.ok;
          } catch {
            return false;
          }
        },
        45000,
        'Vite dev server',
        () => viteLog
      );

      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: 'nanomail_session',
          value: token,
          url: baseUrl,
          httpOnly: true,
          sameSite: 'Lax'
        }
      ]);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/mail/${MESSAGE_ID}?folder=inbox`, {
        waitUntil: 'networkidle',
        timeout: 30000
      });

      const showButton = page.getByRole('button', { name: 'Show remote images' });
      await showButton.waitFor({ state: 'visible', timeout: 15000 });
      await page
        .getByText('Remote images are blocked to protect your privacy.')
        .waitFor({ state: 'visible' });
      const frame = page.frameLocator('iframe.mail-html');
      await frame
        .locator('p')
        .filter({ hasText: 'Blocked document test' })
        .waitFor({ state: 'visible', timeout: 15000 });
      await frame.locator('img').waitFor({ state: 'visible' });

      await page.waitForTimeout(750);
      assert.equal(
        trackerRequests.length,
        0,
        `Blocked document made a remote request: ${JSON.stringify(trackerRequests)}`
      );

      await showButton.click();
      await page.getByRole('button', { name: 'Block remote images' }).waitFor({
        state: 'visible',
        timeout: 10000
      });
      await page
        .getByText('Remote images are shown for this message.')
        .waitFor({ state: 'visible' });

      await Promise.race([
        firstPixelRequest,
        sleep(10000).then(() => {
          throw new Error('Image was not requested after Show remote images was clicked');
        })
      ]);
      assert.ok(
        trackerRequests.some((request) => request.url?.startsWith('/pixel.png')),
        `Missing tracker request after Show remote images: ${JSON.stringify(trackerRequests)}`
      );
      await waitFor(
        async () => {
          try {
            return await frame
              .locator('img')
              .evaluate((img) => img.complete && img.naturalWidth > 0);
          } catch {
            return false;
          }
        },
        10000,
        'unblocked image to load'
      );
    } finally {
      if (browser) await browser.close().catch(() => undefined);
      if (trackerServer) {
        trackerServer.closeAllConnections?.();
        await new Promise((resolve) => trackerServer.close(resolve));
      }
      await stopProcess(viteProcess);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
