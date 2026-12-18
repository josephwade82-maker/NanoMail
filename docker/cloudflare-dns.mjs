#!/usr/bin/env node
// Keeps Cloudflare DNS records for NanoMail and the webmail host up to date.
// Run inside the mailserver container by supervisord, or with --once by hand.
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_DOMAIN = 'nano-cloud.cc';
const DEFAULT_TTL = 300;
const DEFAULT_INTERVAL = 300;
const DEFAULT_DKIM_FILE = '/var/lib/rspamd/dkim/dkim-value.txt';
const DEFAULT_API_BASE = 'https://api.cloudflare.com/client/v4';
const REQUEST_TIMEOUT_MS = 15000;
const PROXYABLE_TYPES = new Set(['A', 'AAAA', 'CNAME']);
const DMARC_POLICIES = new Set(['none', 'quarantine', 'reject']);

function envValue(env, name, fallback = '') {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : fallback;
}

function logMessage(message) {
  console.log(`[cloudflare-dns] ${new Date().toISOString()} ${message}`);
}

export function normalizeDomain(value) {
  const domain = String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
  const labels = domain.split('.');
  if (!domain || domain.length > 253 || labels.length < 2) return null;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  return domain;
}

function normalizeDnsName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\.$/, '');
}

function parseTtl(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_TTL;
  const ttl = Number(raw);
  if (ttl === 1 || (ttl >= 60 && ttl <= 86400)) return ttl;
  return DEFAULT_TTL;
}

function parseInterval(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_INTERVAL;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : DEFAULT_INTERVAL;
}

function validateDkimValue(value) {
  const dkim = String(value ?? '').trim();
  if (!/^v=DKIM1\s*;/i.test(dkim) || !/\bp=\S+/i.test(dkim)) {
    throw new Error('DKIM value must be a v=DKIM1 TXT record with a public key');
  }
  return dkim;
}

export function buildDesiredRecords({
  domain,
  hostname,
  ipv4,
  ipv6 = '',
  dkimValue,
  dmarcPolicy = 'quarantine',
  ttl = DEFAULT_TTL
}) {
  const normalizedDomain = normalizeDomain(domain);
  if (!normalizedDomain) throw new Error(`invalid mail domain: ${JSON.stringify(domain)}`);
  const normalizedHostname = normalizeDomain(hostname);
  if (!normalizedHostname) throw new Error(`invalid mail hostname: ${JSON.stringify(hostname)}`);
  if (
    normalizedHostname !== normalizedDomain &&
    !normalizedHostname.endsWith(`.${normalizedDomain}`)
  ) {
    throw new Error(
      `mail hostname (${normalizedHostname}) must be inside Cloudflare zone ${normalizedDomain}`
    );
  }
  if (isIP(String(ipv4 ?? '')) !== 4) {
    throw new Error(`invalid public IPv4 address: ${JSON.stringify(ipv4)}`);
  }
  const policy = String(dmarcPolicy ?? '').trim().toLowerCase() || 'quarantine';
  if (!DMARC_POLICIES.has(policy)) {
    throw new Error(`invalid CLOUDFLARE_DMARC_POLICY: ${JSON.stringify(dmarcPolicy)}`);
  }
  const normalizedTtl = parseTtl(ttl);

  const records = [
    {
      type: 'A',
      name: normalizedHostname,
      content: String(ipv4),
      ttl: normalizedTtl,
      proxied: false
    }
  ];
  if (ipv6) {
    const normalizedIpv6 = String(ipv6).trim().replace(/^\[|\]$/g, '');
    if (isIP(normalizedIpv6) !== 6) {
      throw new Error(`invalid public IPv6 address: ${JSON.stringify(ipv6)}`);
    }
    records.push({
      type: 'AAAA',
      name: normalizedHostname,
      content: normalizedIpv6,
      ttl: normalizedTtl,
      proxied: false
    });
  }
  records.push(
    {
      type: 'MX',
      name: normalizedDomain,
      content: normalizedHostname,
      priority: 10,
      ttl: normalizedTtl
    },
    {
      type: 'TXT',
      name: normalizedDomain,
      content: 'v=spf1 mx -all',
      ttl: normalizedTtl
    },
    {
      type: 'TXT',
      name: `mail._domainkey.${normalizedDomain}`,
      content: validateDkimValue(dkimValue),
      ttl: normalizedTtl
    },
    {
      type: 'TXT',
      name: `_dmarc.${normalizedDomain}`,
      content: `v=DMARC1; p=${policy}; rua=mailto:postmaster@${normalizedDomain}`,
      ttl: normalizedTtl
    }
  );
  return records;
}

export function findExistingRecord(desired, records, domain) {
  const candidates = records.filter(
    (record) =>
      String(record?.type ?? '').toUpperCase() === desired.type &&
      normalizeDnsName(record?.name) === desired.name
  );
  if (candidates.length === 0) return null;
  if (desired.type !== 'TXT') return candidates[0];

  const contentOf = (record) => String(record?.content ?? '').trim();
  if (desired.name === domain) {
    return (
      candidates.find((record) => /^v=spf1(?:\s|$)/i.test(contentOf(record))) || null
    );
  }
  if (desired.name === `_dmarc.${domain}`) {
    return (
      candidates.find((record) => /^v=dmarc1(?:\s|;)/i.test(contentOf(record))) ||
      candidates[0]
    );
  }
  return (
    candidates.find((record) => /^v=dkim1(?:\s|;)/i.test(contentOf(record))) ||
    candidates[0]
  );
}

function needsUpdate(desired, existing) {
  if (String(existing.content ?? '').trim() !== String(desired.content).trim()) return true;
  if (desired.priority !== undefined && Number(existing.priority) !== desired.priority) {
    return true;
  }
  if (desired.proxied !== undefined && Boolean(existing.proxied) !== desired.proxied) {
    return true;
  }
  if (desired.ttl !== undefined && Number(existing.ttl) !== desired.ttl) return true;
  return false;
}

function recordPayload(desired) {
  const payload = {
    type: desired.type,
    name: desired.name,
    content: desired.content,
    ttl: desired.ttl
  };
  if (desired.priority !== undefined) payload.priority = desired.priority;
  if (desired.proxied !== undefined && PROXYABLE_TYPES.has(desired.type)) {
    payload.proxied = desired.proxied;
  }
  return payload;
}

async function fetchWithTimeout(fetchImpl, url, init = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available; Node.js 18 or newer is required');
  }
  const timeout =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      : null;
  return fetchImpl(url, timeout ? { ...init, signal: timeout } : init);
}

async function cfRequest(
  fetchImpl,
  { apiBase, token, method = 'GET', path: apiPath, body }
) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json'
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetchWithTimeout(fetchImpl, `${apiBase}${apiPath}`, init);
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `Cloudflare API ${method} ${apiPath} returned invalid JSON (HTTP ${response.status})`
    );
  }
  if (!response.ok || payload?.success === false) {
    const errors =
      Array.isArray(payload?.errors) && payload.errors.length > 0
        ? payload.errors
            .map((error) => `${error?.code ?? 'error'}: ${error?.message ?? 'unknown error'}`)
            .join('; ')
        : response.statusText || 'request failed';
    throw new Error(
      `Cloudflare API ${method} ${apiPath} failed (HTTP ${response.status}): ${errors}`
    );
  }
  return payload;
}

function extractIpv4(text) {
  const trimmed = String(text ?? '').trim();
  if (isIP(trimmed) === 4) return trimmed;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('ip=')) {
      const value = line.slice(3).trim();
      if (isIP(value) === 4) return value;
    }
  }
  return '';
}

async function detectPublicIpv4(env, fetchImpl) {
  const override = envValue(env, 'CLOUDFLARE_PUBLIC_IP');
  if (override) {
    if (isIP(override) !== 4) {
      throw new Error(`CLOUDFLARE_PUBLIC_IP must be an IPv4 address: ${override}`);
    }
    return override;
  }

  const candidates = [];
  const customUrl = envValue(env, 'CLOUDFLARE_PUBLIC_IP_URL');
  if (customUrl) candidates.push(customUrl);
  candidates.push(
    'https://www.cloudflare.com/cdn-cgi/trace',
    'https://api.ipify.org',
    'https://ipv4.icanhazip.com'
  );

  const failures = [];
  for (const url of candidates) {
    try {
      const response = await fetchWithTimeout(fetchImpl, url, {
        headers: { accept: 'text/plain' }
      });
      if (!response.ok) {
        failures.push(`${url}: HTTP ${response.status}`);
        continue;
      }
      const ip = extractIpv4(await response.text());
      if (ip) return ip;
      failures.push(`${url}: response did not contain an IPv4 address`);
    } catch (err) {
      failures.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `Could not detect the public IPv4 address (${failures.join('; ')}). Set CLOUDFLARE_PUBLIC_IP.`
  );
}

async function readDkimValue(env, readFileImpl) {
  const inline = envValue(env, 'CLOUDFLARE_DKIM_VALUE') || envValue(env, 'DKIM_VALUE');
  if (inline) return validateDkimValue(inline);
  const file =
    envValue(env, 'CLOUDFLARE_DKIM_FILE') ||
    envValue(env, 'DKIM_VALUE_FILE') ||
    DEFAULT_DKIM_FILE;
  let raw;
  try {
    raw = await readFileImpl(file, 'utf8');
  } catch (err) {
    throw new Error(
      `Could not read DKIM value file ${file}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return validateDkimValue(raw);
}

async function resolveZoneId({ env, fetchImpl, apiBase, token, domain }) {
  const explicit = envValue(env, 'CLOUDFLARE_ZONE_ID');
  if (explicit) return explicit;
  const payload = await cfRequest(fetchImpl, {
    apiBase,
    token,
    path: `/zones?name=${encodeURIComponent(domain)}&per_page=50`
  });
  const zones = Array.isArray(payload.result) ? payload.result : [];
  const zone = zones.find((item) => normalizeDnsName(item?.name) === domain);
  if (!zone?.id) throw new Error(`Cloudflare zone not found for ${domain}`);
  return String(zone.id);
}

async function listDnsRecords({ fetchImpl, apiBase, token, zoneId, desired }) {
  const records = [];
  let page = 1;
  let totalPages = 1;
  do {
    const query = new URLSearchParams({
      name: desired.name,
      type: desired.type,
      per_page: '100',
      page: String(page)
    });
    const payload = await cfRequest(fetchImpl, {
      apiBase,
      token,
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records?${query.toString()}`
    });
    if (!Array.isArray(payload.result)) {
      throw new Error('Cloudflare API returned an invalid DNS record list');
    }
    records.push(...payload.result);
    const declared = Number(payload.result_info?.total_pages);
    if (Number.isInteger(declared) && declared > 0) {
      totalPages = declared;
    } else {
      totalPages = payload.result.length < 100 ? page : page + 1;
    }
    page += 1;
  } while (page <= totalPages);
  return records;
}

async function upsertRecord({
  desired,
  domain,
  fetchImpl,
  apiBase,
  token,
  zoneId,
  log
}) {
  const existingRecords = await listDnsRecords({
    fetchImpl,
    apiBase,
    token,
    zoneId,
    desired
  });
  const existing = findExistingRecord(desired, existingRecords, domain);
  const label = `${desired.type} ${desired.name}`;
  if (!existing) {
    await cfRequest(fetchImpl, {
      apiBase,
      token,
      method: 'POST',
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      body: recordPayload(desired)
    });
    log(`created ${label} -> ${desired.content}`);
    return 'created';
  }
  if (!needsUpdate(desired, existing)) {
    log(`unchanged ${label}`);
    return 'unchanged';
  }
  if (!existing.id) throw new Error(`Cloudflare record ${label} has no id`);
  await cfRequest(fetchImpl, {
    apiBase,
    token,
    method: 'PATCH',
    path: `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(existing.id)}`,
    body: recordPayload(desired)
  });
  log(`updated ${label} -> ${desired.content}`);
  return 'updated';
}

export async function syncCloudflareDns({
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFileImpl = readFile,
  log = logMessage
} = {}) {
  const token = envValue(env, 'CLOUDFLARE_API_TOKEN');
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN is not set');

  const domainRaw =
    envValue(env, 'CLOUDFLARE_DOMAIN') || envValue(env, 'MAIL_DOMAIN') || DEFAULT_DOMAIN;
  const domain = normalizeDomain(domainRaw);
  if (!domain) throw new Error(`invalid mail domain: ${JSON.stringify(domainRaw)}`);
  const mailDomainRaw = envValue(env, 'MAIL_DOMAIN') || domain;
  const mailDomain = normalizeDomain(mailDomainRaw);
  if (!mailDomain) throw new Error(`invalid MAIL_DOMAIN: ${JSON.stringify(mailDomainRaw)}`);
  if (mailDomain !== domain) {
    throw new Error(
      `MAIL_DOMAIN (${mailDomain}) must match CLOUDFLARE_DOMAIN (${domain})`
    );
  }

  const hostnameRaw = envValue(env, 'MAIL_HOSTNAME') || `mail.${domain}`;
  const hostname = normalizeDomain(hostnameRaw);
  if (!hostname) throw new Error(`invalid MAIL_HOSTNAME: ${JSON.stringify(hostnameRaw)}`);
  if (hostname !== domain && !hostname.endsWith(`.${domain}`)) {
    throw new Error(`MAIL_HOSTNAME (${hostname}) must be in Cloudflare zone ${domain}`);
  }

  const ttl = parseTtl(envValue(env, 'CLOUDFLARE_TTL', String(DEFAULT_TTL)));
  const dmarcPolicy =
    envValue(env, 'CLOUDFLARE_DMARC_POLICY', 'quarantine').toLowerCase() || 'quarantine';
  if (!DMARC_POLICIES.has(dmarcPolicy)) {
    throw new Error(`invalid CLOUDFLARE_DMARC_POLICY: ${JSON.stringify(dmarcPolicy)}`);
  }

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const ipv4 = await detectPublicIpv4(env, doFetch);
  const ipv6Raw = envValue(env, 'CLOUDFLARE_PUBLIC_IPV6');
  let ipv6 = '';
  if (ipv6Raw) {
    ipv6 = ipv6Raw.replace(/^\[|\]$/g, '');
    if (isIP(ipv6) !== 6) {
      throw new Error(`CLOUDFLARE_PUBLIC_IPV6 must be an IPv6 address: ${ipv6Raw}`);
    }
  }
  const dkimValue = await readDkimValue(env, readFileImpl);
  const desiredRecords = buildDesiredRecords({
    domain,
    hostname,
    ipv4,
    ipv6,
    dkimValue,
    dmarcPolicy,
    ttl
  });

  const apiBase = (
    envValue(env, 'CLOUDFLARE_API_BASE_URL') ||
    envValue(env, 'CLOUDFLARE_API_URL') ||
    DEFAULT_API_BASE
  ).replace(/\/+$/, '');
  const zoneId = await resolveZoneId({
    env,
    fetchImpl: doFetch,
    apiBase,
    token,
    domain
  });

  const summary = { created: 0, updated: 0, unchanged: 0, total: desiredRecords.length };
  for (const desired of desiredRecords) {
    const action = await upsertRecord({
      desired,
      domain,
      fetchImpl: doFetch,
      apiBase,
      token,
      zoneId,
      log
    });
    summary[action] += 1;
  }
  return summary;
}

export function disabledReason(env = process.env) {
  const enabled = envValue(env, 'CLOUDFLARE_DNS_ENABLED').toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(enabled)) {
    return 'CLOUDFLARE_DNS_ENABLED is false';
  }
  if (!envValue(env, 'CLOUDFLARE_API_TOKEN')) {
    return 'CLOUDFLARE_API_TOKEN is not set';
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const env = process.env;
  const reason = disabledReason(env);
  if (reason) {
    logMessage(`disabled: ${reason}`);
    return 0;
  }
  const runOnce = process.argv.includes('--once');
  if (runOnce) {
    try {
      const result = await syncCloudflareDns({ env });
      logMessage(
        `one-time sync finished: ${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged`
      );
      return 0;
    } catch (err) {
      logMessage(`sync failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const intervalSeconds = parseInterval(envValue(env, 'CLOUDFLARE_DNS_INTERVAL'));
  const domain =
    envValue(env, 'CLOUDFLARE_DOMAIN') || envValue(env, 'MAIL_DOMAIN') || DEFAULT_DOMAIN;
  logMessage(`starting Cloudflare DNS sync for ${domain} every ${intervalSeconds}s`);
  while (true) {
    try {
      const result = await syncCloudflareDns({ env });
      logMessage(
        `sync finished: ${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged`
      );
    } catch (err) {
      logMessage(
        `sync failed: ${err instanceof Error ? err.message : String(err)}; keeping current DNS records`
      );
    }
    await sleep(intervalSeconds * 1000);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main()
    .then((code) => {
      if (code !== undefined) process.exit(code);
    })
    .catch((err) => {
      logMessage(`fatal: ${err instanceof Error ? err.stack || err.message : err}`);
      process.exit(1);
    });
}
