import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  disabledReason,
  syncCloudflareDns
} from '../../docker/cloudflare-dns.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'docker/cloudflare-dns.mjs');

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function startMockCloudflare(initialRecords = []) {
  const records = initialRecords.map((record, index) => ({
    id: record.id || `rec-${index + 1}`,
    ...record
  }));
  let idCounter = records.length;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readRequestBody(req);
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== 'Bearer test-token') {
      send(403, { success: false, errors: [{ code: 1000, message: 'bad token' }] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/client/v4/zones') {
      send(200, {
        success: true,
        result: [{ id: 'zone-1', name: 'nano-cloud.cc' }],
        result_info: { page: 1, total_pages: 1 }
      });
      return;
    }
    if (url.pathname === '/client/v4/zones/zone-1/dns_records' && req.method === 'GET') {
      const type = (url.searchParams.get('type') || '').toUpperCase();
      const name = (url.searchParams.get('name') || '').toLowerCase();
      const result = records.filter(
        (record) => record.type === type && record.name.toLowerCase() === name
      );
      send(200, {
        success: true,
        result,
        result_info: { page: 1, total_pages: 1 }
      });
      return;
    }
    if (url.pathname === '/client/v4/zones/zone-1/dns_records' && req.method === 'POST') {
      const input = JSON.parse(body || '{}');
      idCounter += 1;
      const record = { id: `rec-${idCounter}`, ...input };
      records.push(record);
      send(200, { success: true, result: record });
      return;
    }
    const recordMatch = url.pathname.match(
      /^\/client\/v4\/zones\/zone-1\/dns_records\/([^/]+)$/
    );
    if (recordMatch && req.method === 'PATCH') {
      const index = records.findIndex((record) => record.id === recordMatch[1]);
      if (index < 0) {
        send(404, { success: false, errors: [{ code: 81044, message: 'record not found' }] });
        return;
      }
      records[index] = { ...records[index], ...JSON.parse(body || '{}') };
      send(200, { success: true, result: records[index] });
      return;
    }
    send(404, { success: false, errors: [{ code: 1000, message: 'not found' }] });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    apiBase: `http://127.0.0.1:${address.port}/client/v4`,
    records,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function silentLog() {}

test('Cloudflare DNS sync creates idempotent records for nano-cloud.cc', async () => {
  const mock = await startMockCloudflare();
  try {
    const dkim = 'v=DKIM1; k=rsa; p=TESTDKIMKEY';
    const env = {
      CLOUDFLARE_API_TOKEN: 'test-token',
      CLOUDFLARE_PUBLIC_IP: '203.0.113.10',
      CLOUDFLARE_DKIM_VALUE: dkim,
      CLOUDFLARE_API_BASE_URL: mock.apiBase
    };
    const first = await syncCloudflareDns({ env, log: silentLog });
    assert.deepEqual(first, { created: 5, updated: 0, unchanged: 0, total: 5 });
    assert.equal(mock.records.length, 5);
    const byName = new Map(mock.records.map((record) => [`${record.type}:${record.name}`, record]));
    const a = byName.get('A:mail.nano-cloud.cc');
    assert.equal(a.content, '203.0.113.10');
    assert.equal(a.proxied, false);
    const mx = byName.get('MX:nano-cloud.cc');
    assert.equal(mx.content, 'mail.nano-cloud.cc');
    assert.equal(mx.priority, 10);
    assert.equal(byName.get('TXT:nano-cloud.cc').content, 'v=spf1 mx -all');
    assert.equal(byName.get('TXT:mail._domainkey.nano-cloud.cc').content, dkim);
    assert.equal(
      byName.get('TXT:_dmarc.nano-cloud.cc').content,
      'v=DMARC1; p=quarantine; rua=mailto:postmaster@nano-cloud.cc'
    );

    const second = await syncCloudflareDns({ env, log: silentLog });
    assert.deepEqual(second, { created: 0, updated: 0, unchanged: 5, total: 5 });
    assert.equal(mock.records.length, 5);

    mock.records.push({
      id: 'verification',
      type: 'TXT',
      name: 'nano-cloud.cc',
      content: 'google-site-verification=keep-me',
      ttl: 300
    });
    const oldA = mock.records.find((record) => record.type === 'A');
    oldA.content = '198.51.100.9';
    const oldDkim = mock.records.find((record) => record.name === 'mail._domainkey.nano-cloud.cc');
    oldDkim.content = 'v=DKIM1; k=rsa; p=OLDKEY';
    const updated = await syncCloudflareDns({
      env: {
        ...env,
        CLOUDFLARE_PUBLIC_IP: '203.0.113.11',
        CLOUDFLARE_DKIM_VALUE: 'v=DKIM1; k=rsa; p=NEWKEY'
      },
      log: silentLog
    });
    assert.deepEqual(updated, { created: 0, updated: 2, unchanged: 3, total: 5 });
    assert.equal(mock.records.find((record) => record.type === 'A').content, '203.0.113.11');
    assert.equal(
      mock.records.find((record) => record.name === 'mail._domainkey.nano-cloud.cc').content,
      'v=DKIM1; k=rsa; p=NEWKEY'
    );
    assert.ok(
      mock.records.some((record) => record.content === 'google-site-verification=keep-me')
    );
    assert.ok(mock.requests.every((request) => request.path.startsWith('/client/v4/')));
  } finally {
    await mock.close();
  }
});

test('Cloudflare DNS sync updates existing records, adds optional AAAA, and keeps mail records DNS-only', async () => {
  const mock = await startMockCloudflare([
    {
      id: 'old-a',
      type: 'A',
      name: 'mail.nano-cloud.cc',
      content: '198.51.100.1',
      ttl: 120,
      proxied: true
    }
  ]);
  try {
    const result = await syncCloudflareDns({
      env: {
        CLOUDFLARE_API_TOKEN: 'test-token',
        MAIL_DOMAIN: 'nano-cloud.cc',
        MAIL_HOSTNAME: 'mail.nano-cloud.cc',
        CLOUDFLARE_PUBLIC_IP: '203.0.113.20',
        CLOUDFLARE_PUBLIC_IPV6: '2001:db8::20',
        CLOUDFLARE_DKIM_VALUE: 'v=DKIM1; k=rsa; p=KEY20',
        CLOUDFLARE_DMARC_POLICY: 'none',
        CLOUDFLARE_TTL: '600',
        CLOUDFLARE_ZONE_ID: 'zone-1',
        CLOUDFLARE_API_BASE_URL: mock.apiBase
      },
      log: silentLog
    });
    assert.deepEqual(result, { created: 5, updated: 1, unchanged: 0, total: 6 });
    const aRecords = mock.records.filter((record) => record.type === 'A');
    assert.equal(aRecords.length, 1);
    assert.equal(aRecords[0].content, '203.0.113.20');
    assert.equal(aRecords[0].proxied, false);
    assert.equal(aRecords[0].ttl, 600);
    const aaaa = mock.records.find((record) => record.type === 'AAAA');
    assert.equal(aaaa.content, '2001:db8::20');
    assert.equal(aaaa.proxied, false);
    assert.equal(
      mock.records.find((record) => record.name === '_dmarc.nano-cloud.cc').content,
      'v=DMARC1; p=none; rua=mailto:postmaster@nano-cloud.cc'
    );
    for (const type of ['MX', 'TXT']) {
      for (const record of mock.records.filter((item) => item.type === type)) {
        assert.notEqual(record.proxied, true);
      }
    }
  } finally {
    await mock.close();
  }
});

test('Cloudflare DNS automation is disabled without an API token', () => {
  assert.match(disabledReason({}), /CLOUDFLARE_API_TOKEN/);
  assert.match(
    disabledReason({ CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_DNS_ENABLED: 'false' }),
    /CLOUDFLARE_DNS_ENABLED/
  );
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_DNS_ENABLED: '' };
  const child = spawnSync(process.execPath, [SCRIPT_PATH, '--once'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });
  assert.equal(child.status, 0);
  assert.match(child.stdout, /disabled: CLOUDFLARE_API_TOKEN is not set/);
});
