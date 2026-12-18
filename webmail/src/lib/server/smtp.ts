import net from 'node:net';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { mailHostname, smtpHost, smtpPort } from './config';

export interface OutgoingMail {
  fromName: string;
  fromAddress: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
}

export interface SentMail {
  raw: string;
  messageId: string;
}

const EMAIL_RE =
  /^[^\s@<>()",;:\\\x00-\x1f\x7f]+@[^\s@<>()",;:\\\x00-\x1f\x7f]+\.[^\s@<>()",;:\\\x00-\x1f\x7f]+$/;

export function parseAddressList(input: string, field = 'recipient'): string[] {
  const cleaned = input.trim();
  if (!cleaned) return [];
  const out: string[] = [];
  for (const part of cleaned.split(/[,;]+/)) {
    const item = part.trim();
    if (!item) continue;
    const angle = /<([^<>]+)>\s*$/.exec(item);
    const addr = (angle ? angle[1] : item).trim().replace(/^mailto:/i, '');
    if (!EMAIL_RE.test(addr)) {
      throw new Error(`Invalid ${field} address: ${item}`);
    }
    out.push(addr);
  }
  return out;
}

function encodeWord(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function formatMailbox(name: string, address: string): string {
  if (!name) return `<${address}>`;
  if (/^[\x20-\x7e]*$/.test(name)) {
    const safe = name.replace(/["\\\r\n]/g, ' ').trim();
    return safe ? `"${safe}" <${address}>` : `<${address}>`;
  }
  return `${encodeWord(name)} <${address}>`;
}

function wrapBase64(base64: string): string {
  return base64.replace(/.{1,76}/g, '$&\r\n');
}

function buildMessage(mail: OutgoingMail): SentMail {
  const messageId = `<${Date.now()}.${randomBytes(8).toString('hex')}@${mailHostname()}>`;
  const date = new Date().toUTCString().replace(/GMT$/, '+0000');
  const headers = [
    `From: ${formatMailbox(mail.fromName, mail.fromAddress)}`,
    `To: ${mail.to.join(', ')}`,
    ...(mail.cc.length ? [`Cc: ${mail.cc.join(', ')}`] : []),
    `Subject: ${encodeWord(mail.subject || '(no subject)')}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`
  ];
  const body = wrapBase64(Buffer.from(mail.text, 'utf8').toString('base64'));
  const raw = headers.join('\r\n') + '\r\n\r\n' + body;
  return { raw, messageId };
}

function dotStuff(raw: string): string {
  const normalized = raw.replace(/\r?\n/g, '\r\n');
  return normalized.replace(/^\./gm, '..');
}

async function submitToOpenSMTPD(raw: string, from: string, recipients: string[]): Promise<void> {
  const host = smtpHost();
  const port = smtpPort();

  const stuffed = dotStuff(raw);
  const dataCmd = stuffed.endsWith('\r\n') ? `${stuffed}.` : `${stuffed}\r\n.`;

  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buffer = '';
    let finished = false;
    let index = 0;
    let current: { cmd?: string; codes: number[] } | null = null;

    const steps: { cmd?: string; codes: number[] }[] = [
      { codes: [220] },
      { cmd: `EHLO ${os.hostname() || 'nanomail-webmail'}`, codes: [250] },
      { cmd: `MAIL FROM:<${from}>`, codes: [250] },
      ...recipients.map((rcpt) => ({ cmd: `RCPT TO:<${rcpt}>`, codes: [250, 251] })),
      { cmd: 'DATA', codes: [354] },
      { cmd: dataCmd, codes: [250] },
      { cmd: 'QUIT', codes: [221] }
    ];

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      socket.end();
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };

    const sendNext = () => {
      const step = steps[index++];
      if (!step) return;
      current = step;
      if (step.cmd !== undefined) socket.write(step.cmd + '\r\n');
    };

    socket.setTimeout(20000, () => finish(new Error('SMTP server timed out')));
    socket.on('connect', () => sendNext());
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        const match = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!match) continue;
        if (match[2] === '-') continue; // continuation of a multiline reply
        const code = Number(match[1]);
        const expected = current?.codes ?? [];
        if (!expected.includes(code)) {
          finish(new Error(`SMTP server rejected the message: ${line}`));
          return;
        }
        if (index >= steps.length) {
          finish();
          return;
        }
        sendNext();
      }
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (!finished) finish(new Error('SMTP connection closed unexpectedly'));
    });
  });
}

export async function sendMail(mail: OutgoingMail): Promise<SentMail> {
  if (!mail.to.length) throw new Error('At least one recipient is required');
  const recipients = [...mail.to, ...mail.cc];
  if (recipients.length > 50) throw new Error('Too many recipients');
  const built = buildMessage(mail);
  await submitToOpenSMTPD(built.raw, mail.fromAddress, recipients);
  return built;
}
