import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_KEYS = [
  'SESSION_SECRET',
  'MAIL_DOMAIN',
  'MAIL_USERS',
  'MAIL_VUSERS_FILE',
  'MAILDIR_ROOT',
  'FORGEJO_MAILBOX_MAP',
  'FORGEJO_URL',
  'FORGEJO_CLIENT_ID',
  'FORGEJO_CLIENT_SECRET',
  'ORIGIN'
];

const env = {};
let vite;
let sessionModule;
let hooksModule;
let callbackModule;
let root;
let vusersFile;
let mapFile;
let maildirRoot;

function sessionUser(overrides = {}) {
  return {
    forgejoUserId: '1',
    login: 'alice',
    name: 'Alice',
    email: 'alice@example.com',
    local: 'alice',
    address: 'alice@example.com',
    avatar: '',
    ...overrides
  };
}

async function setOwners(owners) {
  await fs.writeFile(mapFile, JSON.stringify({ version: 1, owners }));
}

async function addMailbox(local) {
  await fs.mkdir(path.join(maildirRoot, local, 'new'), { recursive: true });
  const current = await fs.readFile(vusersFile, 'utf8').catch(() => '');
  await fs.writeFile(vusersFile, `${current}${local}@example.com\tvmail\n`);
}

async function runHook(token) {
  const event = {
    cookies: {
      get(name) {
        return name === sessionModule.SESSION_COOKIE ? token : undefined;
      }
    },
    locals: {}
  };
  let observed = null;
  const response = await hooksModule.handle({
    event,
    resolve: async () => {
      observed = event.locals.user;
      return new Response('ok');
    }
  });
  return { user: observed, response };
}

async function runCallback(forgejoUser) {
  const originalFetch = globalThis.fetch;
  const cookieStore = new Map([
    ['oauth_state', 'state-1'],
    ['oauth_verifier', 'verifier-1']
  ]);
  const setCookies = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://forgejo.test/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'token-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url === 'http://forgejo.test/api/v1/user') {
      return new Response(JSON.stringify(forgejoUser), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const cookies = {
    get: (name) => cookieStore.get(name),
    delete: (name) => cookieStore.delete(name),
    set: (name, value, options) => setCookies.push({ name, value, options })
  };
  let redirect;
  try {
    await callbackModule.GET({
      url: new URL('http://localhost:3000/auth/callback?code=code-1&state=state-1'),
      cookies
    });
  } catch (err) {
    redirect = err;
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { setCookies, redirect };
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-session-owner-'));
  vusersFile = path.join(root, 'vusers');
  mapFile = path.join(root, 'forgejo-mailboxes.json');
  maildirRoot = path.join(root, 'maildir');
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
            return [
              'const target = globalThis.__nanomailTestEnv;',
              ...ENV_KEYS.map((key) => `export let ${key} = target.${key};`),
              ...ENV_KEYS.map(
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
  sessionModule = await vite.ssrLoadModule('/src/lib/server/session.ts');
  hooksModule = await vite.ssrLoadModule('/src/hooks.server.ts');
  callbackModule = await vite.ssrLoadModule('/src/routes/auth/callback/+server.ts');
});

after(async () => {
  if (vite) await vite.close();
  delete globalThis.__nanomailTestEnv;
  if (root) await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const key of ENV_KEYS) env[key] = undefined;
  env.SESSION_SECRET = 'session-owner-test-secret';
  env.MAIL_DOMAIN = 'example.com';
  env.MAIL_USERS = 'postmaster';
  env.MAIL_VUSERS_FILE = vusersFile;
  env.MAILDIR_ROOT = maildirRoot;
  env.FORGEJO_MAILBOX_MAP = mapFile;
  env.FORGEJO_URL = 'http://forgejo.test';
  env.FORGEJO_CLIENT_ID = 'client-id';
  env.FORGEJO_CLIENT_SECRET = 'client-secret';
  env.ORIGIN = 'http://localhost:3000';
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(path.join(maildirRoot, 'alice', 'new'), { recursive: true });
  await fs.writeFile(vusersFile, 'alice@example.com\tvmail\n');
  await setOwners({ 1: 'alice' });
});

test('pre-upgrade session tokens without a Forgejo user ID are rejected', async () => {
  const legacyUser = sessionUser();
  delete legacyUser.forgejoUserId;
  const token = sessionModule.createSessionToken(legacyUser);
  assert.equal(sessionModule.verifySessionToken(token), null);
  const { user } = await runHook(token);
  assert.equal(user, null);
});

test('active sessions stay valid only while the Forgejo user ID owns the mapped mailbox', async () => {
  const token = sessionModule.createSessionToken(sessionUser());
  const verified = sessionModule.verifySessionToken(token);
  assert.equal(verified?.forgejoUserId, '1');
  assert.equal(verified?.local, 'alice');
  const allowed = await runHook(token);
  assert.equal(allowed.user?.forgejoUserId, '1');
  assert.equal(allowed.user?.local, 'alice');

  await setOwners({ 2: 'alice' });
  const oldOwner = await runHook(token);
  assert.equal(oldOwner.user, null);

  const newOwnerToken = sessionModule.createSessionToken(
    sessionUser({ forgejoUserId: '2', login: 'new-owner', email: 'new@example.com' })
  );
  const newOwner = await runHook(newOwnerToken);
  assert.equal(newOwner.user?.forgejoUserId, '2');
  assert.equal(newOwner.user?.local, 'alice');
});

test('active sessions are rejected when the mapped local part differs from the session local part', async () => {
  await addMailbox('bob');
  await setOwners({ 1: 'bob' });
  const token = sessionModule.createSessionToken(sessionUser({ local: 'alice' }));
  const { user } = await runHook(token);
  assert.equal(user, null);
});

test('active sessions are rejected when the owner map is missing', async () => {
  await fs.rm(mapFile);
  const token = sessionModule.createSessionToken(sessionUser());
  const { user } = await runHook(token);
  assert.equal(user, null);
});

test('OAuth callback stores the Forgejo user ID in the session after login and email changes', async () => {
  await setOwners({ 7: 'alice' });
  const { setCookies, redirect } = await runCallback({
    id: 7,
    login: 'renamed-user',
    email: 'renamed@example.com'
  });
  assert.equal(redirect?.status, 303);
  assert.equal(redirect?.location, '/inbox');
  const sessionCookie = setCookies.find((cookie) => cookie.name === sessionModule.SESSION_COOKIE);
  assert.ok(sessionCookie);
  const user = sessionModule.verifySessionToken(sessionCookie.value);
  assert.equal(user?.forgejoUserId, '7');
  assert.equal(user?.local, 'alice');
});
