import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, stopProcess, waitFor } from '../process-helpers.mjs';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SESSION_SECRET = 'production-smoke-test-session-secret-0123456789';

test('production server rejects invalid runtime env at startup', { timeout: 30000 }, async () => {
  await fs.access(path.join(WEBMAIL_ROOT, 'build/index.js'));
  const result = spawnSync(process.execPath, ['build'], {
    cwd: WEBMAIL_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(await freePort()),
      ORIGIN: 'http://webmail.smoke.example',
      MAIL_DOMAIN: 'smoke.example.com',
      MAILDIR_ROOT: os.tmpdir()
    },
    encoding: 'utf8',
    timeout: 10000
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.error, undefined, `startup check failed: ${result.error?.message}\n${output}`);
  assert.notEqual(result.status, 0, `expected invalid ORIGIN to stop startup:\n${output}`);
  assert.match(output, /ORIGIN must use HTTPS/);
});

test(
  'production server reads runtime env values on /login and /healthz',
  { timeout: 60000 },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-production-'));
    let serverProcess;

    try {
      await fs.access(path.join(WEBMAIL_ROOT, 'build/index.js'));
      const maildirRoot = path.join(root, 'maildir');
      await fs.mkdir(path.join(maildirRoot, 'alice', 'new'), { recursive: true });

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
          MAILDIR_ROOT: maildirRoot,
          SESSION_SECRET,
          FORGEJO_URL: 'https://forgejo.smoke.example',
          FORGEJO_CLIENT_ID: 'smoke-client-id',
          FORGEJO_CLIENT_SECRET: 'smoke-client-secret'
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
      const health = await healthResponse.json();
      assert.equal(health.checks?.webmail, 'ok');
      assert.equal(health.checks?.maildir, 'ok');
      const allOk = Object.values(health.checks ?? {}).every((check) => check === 'ok');
      assert.equal(health.status, allOk ? 'ok' : 'error');
      assert.equal(healthResponse.status, allOk ? 200 : 503);
    } finally {
      await stopProcess(serverProcess);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
