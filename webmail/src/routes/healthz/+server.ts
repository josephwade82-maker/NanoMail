import { json } from '@sveltejs/kit';
import fs from 'node:fs/promises';
import net from 'node:net';
import { maildirRoot, rspamdUrl, smtpHost, smtpPort } from '#lib/server/config';
import type { RequestHandler } from './$types';

const TIMEOUT_MS = 2500;

function tcpCheck(
  host: string,
  port: number,
  payload: string | undefined,
  done: (data: string) => boolean
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let data = '';
    let finished = false;
    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('Timed out')), TIMEOUT_MS);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      if (payload) socket.write(payload);
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (done(data)) finish();
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (!finished) finish(done(data) ? undefined : new Error('Connection closed'));
    });
  });
}

async function checkWebmail(): Promise<string | null> {
  try {
    const port = process.env.PORT || '3000';
    const res = await fetch(`http://127.0.0.1:${port}/login`, {
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const html = await res.text();
    if (!res.ok || !html.includes('NanoMail')) {
      return `HTTP ${res.status}: login page check failed`;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'check failed';
  }
}

async function checkMaildir(): Promise<string | null> {
  try {
    const stat = await fs.stat(maildirRoot());
    if (!stat.isDirectory()) return 'not a directory';
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'not available';
  }
}

async function checkRedis(): Promise<string | null> {
  try {
    const reply = await tcpCheck('127.0.0.1', 6379, '*1\r\n$4\r\nPING\r\n', (data) => data.includes('\n'));
    if (!reply.startsWith('+PONG')) return `unexpected reply: ${reply.trim().slice(0, 60)}`;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'check failed';
  }
}

async function checkRspamd(): Promise<string | null> {
  try {
    const res = await fetch(`${rspamdUrl()}/ping`, {
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const text = (await res.text()).trim();
    if (!res.ok || !text.toLowerCase().includes('pong')) {
      return `HTTP ${res.status}: ${text.slice(0, 60)}`;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'check failed';
  }
}

async function checkSmtpd(): Promise<string | null> {
  try {
    const banner = await tcpCheck(smtpHost(), smtpPort(), undefined, (data) => data.includes('\n'));
    if (!/^220[ -]/.test(banner)) return `unexpected banner: ${banner.trim().slice(0, 60)}`;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'check failed';
  }
}

export const GET: RequestHandler = async () => {
  const [webmail, maildir, redis, rspamd, smtpd] = await Promise.all([
    checkWebmail(),
    checkMaildir(),
    checkRedis(),
    checkRspamd(),
    checkSmtpd()
  ]);
  const ok = !webmail && !maildir && !redis && !rspamd && !smtpd;
  return json(
    {
      status: ok ? 'ok' : 'error',
      checks: {
        webmail: webmail ?? 'ok',
        maildir: maildir ?? 'ok',
        redis: redis ?? 'ok',
        rspamd: rspamd ?? 'ok',
        smtpd: smtpd ?? 'ok'
      }
    },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } }
  );
};
