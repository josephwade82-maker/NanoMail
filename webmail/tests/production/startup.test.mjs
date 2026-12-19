import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SESSION_SECRET = 'production-smoke-test-session-secret-0123456789';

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
  'production server reads runtime env values on /login and /healthz',
  { timeout: 60000 },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-production-'));
    let serverProcess;

    try {
      await fs.access(path.join(WEBMAIL_ROOT, 'build/index.js'));
      const maildirRoot = path.join(root, 'maildir');
      const vusersFile = path.join(root, 'vusers');
      const ownerMapFile = path.join(root, 'forgejo-mailboxes.json');
      const senderListsDir = path.join(root, 'maps');
      await fs.mkdir(path.join(maildirRoot, 'alice', 'new'), { recursive: true });
      await fs.mkdir(path.join(maildirRoot, 'alice', 'cur'), { recursive: true });
      await fs.writeFile(vusersFile, 'alice@smoke.example.com\tvmail\n');
      await fs.writeFile(
        ownerMapFile,
        JSON.stringify({ version: 1, owners: { 1: 'alice' } })
      );
      await fs.mkdir(senderListsDir, { recursive: true });

      const appPort = await freePort();
      const baseUrl = `http://127.0.0.1:${appPort}`;

      let serverLog = '';
      let serverExited = false;
      serverProcess = spawn(process.execPath, ['build'], {
        cwd: WEBMAIL_ROOT,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: String(appPort),
          ORIGIN: baseUrl,
          MAIL_DOMAIN: 'smoke.example.com',
          MAIL_HOSTNAME: 'mail.smoke.example.com',
          MAIL_USERS: 'postmaster',
          MAIL_VUSERS_FILE: vusersFile,
          MAILDIR_ROOT: maildirRoot,
          FORGEJO_MAILBOX_MAP: ownerMapFile,
          SENDER_LISTS_DIR: senderListsDir,
          SESSION_SECRET,
          FORGEJO_URL: 'https://forgejo.smoke.example',
          FORGEJO_CLIENT_ID: 'smoke-client-id',
          FORGEJO_CLIENT_SECRET: 'smoke-client-secret',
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
          if (serverExited) {
            throw new Error('FATAL: production server exited before startup');
          }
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

      const loginResponse = await fetch(`${baseUrl}/login`);
      assert.equal(loginResponse.status, 200);
      const loginHtml = await loginResponse.text();
      assert.match(loginHtml, /Webmail for @smoke\.example\.com/);
      assert.match(loginHtml, /href="\/auth\/login"/);
      assert.match(loginHtml, /forgejo\.smoke\.example/);

      const healthResponse = await fetch(`${baseUrl}/healthz`);
      assert.ok(
        [200, 503].includes(healthResponse.status),
        `unexpected /healthz status: ${healthResponse.status}`
      );
      const health = await healthResponse.json();
      assert.equal(health.checks?.maildir, 'ok');
      assert.equal(typeof health.checks?.webmail, 'string');
      assert.equal(typeof health.checks?.redis, 'string');
      assert.equal(typeof health.checks?.rspamd, 'string');
      assert.equal(typeof health.checks?.smtpd, 'string');
    } finally {
      await stopProcess(serverProcess);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
