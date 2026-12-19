import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const WEBMAIL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let vite;
let variables;

function validate(name, value) {
  const schema = variables[name]?.schema;
  assert.ok(schema?.['~standard'], `${name} should have a standard schema`);
  return schema['~standard'].validate(value);
}

function parse(name, value) {
  const result = validate(name, value);
  assert.equal(
    result.issues,
    undefined,
    `${name} rejected ${JSON.stringify(value)}: ${result.issues?.[0]?.message}`
  );
  return result.value;
}

function expectIssue(name, value, pattern) {
  const result = validate(name, value);
  assert.ok(result.issues?.length, `expected ${name} to reject ${JSON.stringify(value)}`);
  assert.match(result.issues[0].message, pattern);
}

before(async () => {
  vite = await createServer({
    configFile: false,
    root: WEBMAIL_ROOT,
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true }
  });
  ({ variables } = await vite.ssrLoadModule('/src/env.ts'));
});

after(async () => {
  if (vite) await vite.close();
});

test('all webmail env variables are optional and accept empty values', () => {
  for (const name of Object.keys(variables)) {
    assert.equal(parse(name, undefined), '', name);
    assert.equal(parse(name, ''), '', name);
  }
});

test('ORIGIN requires a valid URL and HTTPS except for localhost', () => {
  assert.equal(parse('ORIGIN', 'https://webmail.nano-cloud.cc'), 'https://webmail.nano-cloud.cc');
  assert.equal(
    parse('ORIGIN', '  https://webmail.nano-cloud.cc  '),
    'https://webmail.nano-cloud.cc'
  );
  assert.equal(parse('ORIGIN', 'HTTPS://Webmail.Example.COM'), 'https://webmail.example.com');
  for (const value of [
    'http://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
    'https://localhost:3000'
  ]) {
    assert.equal(parse('ORIGIN', value), value);
  }
  expectIssue('ORIGIN', 'http://webmail.nano-cloud.cc', /HTTPS/);
  expectIssue('ORIGIN', 'http://192.168.1.10:3000', /HTTPS/);
  expectIssue('ORIGIN', 'http://localhost.evil.example', /HTTPS/);
  expectIssue('ORIGIN', 'not-a-url', /valid URL/);
  expectIssue('ORIGIN', 'ftp://webmail.nano-cloud.cc', /http:\/\/ or https:\/\//);
  for (const value of [
    'https://webmail.nano-cloud.cc/foo',
    'https://webmail.nano-cloud.cc?x=1',
    'https://webmail.nano-cloud.cc#frag',
    'https://user:pass@webmail.nano-cloud.cc'
  ]) {
    expectIssue('ORIGIN', value, /scheme, host and optional port/);
  }
});

test('URL and hostname values are validated', () => {
  assert.equal(parse('FORGEJO_URL', 'https://git.example.com'), 'https://git.example.com');
  assert.equal(parse('FORGEJO_URL', 'https://git.example.com/forgejo'), 'https://git.example.com/forgejo');
  assert.equal(parse('FORGEJO_URL', 'http://localhost:3000'), 'http://localhost:3000');
  expectIssue('FORGEJO_URL', 'not-a-url', /valid URL/);
  expectIssue('FORGEJO_URL', 'ftp://git.example.com', /http:\/\/ or https:\/\//);
  expectIssue('FORGEJO_URL', 'https://user:pass@git.example.com', /credentials, a query, or a fragment/);
  expectIssue('FORGEJO_URL', 'https://git.example.com?foo=1', /credentials, a query, or a fragment/);
  expectIssue('FORGEJO_URL', 'https://git.example.com#frag', /credentials, a query, or a fragment/);

  assert.equal(parse('RSPAMD_URL', 'http://127.0.0.1:11334'), 'http://127.0.0.1:11334');
  expectIssue('RSPAMD_URL', 'not-a-url', /valid URL/);
  expectIssue('RSPAMD_URL', 'http://127.0.0.1:11334?x=1', /credentials, a query, or a fragment/);

  assert.equal(parse('MAIL_DOMAIN', 'nano-cloud.cc'), 'nano-cloud.cc');
  assert.equal(parse('MAIL_DOMAIN', 'localhost'), 'localhost');
  expectIssue('MAIL_DOMAIN', 'bad domain', /valid hostname/);
  expectIssue('MAIL_DOMAIN', '-bad.example.com', /valid hostname/);

  assert.equal(parse('MAIL_HOSTNAME', 'mail.nano-cloud.cc'), 'mail.nano-cloud.cc');
  expectIssue('MAIL_HOSTNAME', 'bad_host.example.com', /valid hostname/);
});

test('SESSION_SECRET requires at least 32 characters when set', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  assert.equal(secret.length, 32);
  assert.equal(parse('SESSION_SECRET', secret), secret);
  expectIssue('SESSION_SECRET', 'too-short', /at least 32 characters/);
});

test('ports and resource limits are validated', () => {
  assert.equal(parse('SMTP_PORT', '587'), '587');
  expectIssue('SMTP_PORT', '0', /between 1 and 65535/);
  expectIssue('SMTP_PORT', '65536', /between 1 and 65535/);
  expectIssue('SMTP_PORT', 'abc', /between 1 and 65535/);

  assert.equal(parse('MAIL_STORAGE_SIZE', '5G'), '5G');
  assert.equal(parse('MAIL_STORAGE_SIZE', '1.5GiB'), '1.5GiB');
  expectIssue('MAIL_STORAGE_SIZE', '0', /greater than zero/);
  expectIssue('MAIL_STORAGE_SIZE', '0.5B', /greater than zero/);
  expectIssue('MAIL_STORAGE_SIZE', '999999999999999999999T', /too large/);
  expectIssue('MAIL_STORAGE_SIZE', '-1G', /valid size/);
  expectIssue('MAIL_STORAGE_SIZE', 'lots', /valid size/);
  expectIssue('MAIL_STORAGE_SIZE', '5ki', /valid size/);
  expectIssue('MAIL_STORAGE_SIZE', '5i', /valid size/);

  assert.equal(parse('WEBMAIL_MAX_MESSAGE_SIZE', '25M'), '25M');
  expectIssue('WEBMAIL_MAX_MESSAGE_SIZE', 'bogus', /valid size/);
  assert.equal(parse('WEBMAIL_MAX_ATTACHMENT_SIZE', '512B'), '512B');
  expectIssue('WEBMAIL_MAX_ATTACHMENT_SIZE', '0', /greater than zero/);

  assert.equal(parse('WEBMAIL_MAX_PARTS', '200'), '200');
  expectIssue('WEBMAIL_MAX_PARTS', '0', /positive integer/);
  expectIssue('WEBMAIL_MAX_PARTS', '1.5', /positive integer/);
  assert.equal(parse('WEBMAIL_MAX_CONCURRENCY', '4'), '4');
  expectIssue('WEBMAIL_MAX_CONCURRENCY', '-1', /positive integer/);

  assert.equal(parse('MAIL_LOW_SPACE_PERCENT', '10'), '10');
  expectIssue('MAIL_LOW_SPACE_PERCENT', '0', /between 1 and 99/);
  expectIssue('MAIL_LOW_SPACE_PERCENT', '100', /between 1 and 99/);
  expectIssue('MAIL_LOW_SPACE_PERCENT', 'ten', /between 1 and 99/);
});
