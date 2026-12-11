import net from 'node:net';
import tls from 'node:tls';
import { forms, type FormType } from '@/lib/forms';

/**
 * Emails each website form submission to the company inbox.
 *
 * Sends through the company's own Hostinger mailbox over SMTP (no extra package or service).
 * Settings (Vercel → Project → Settings → Environment Variables):
 *   SMTP_PASS       password of the sending mailbox (required; email is off without it)
 *   SMTP_USER       sending mailbox, default info@genmindedtech.com
 *   SMTP_HOST       default smtp.hostinger.com
 *   SMTP_PORT       default 465 (SSL)
 *   LEAD_NOTIFY_TO  where enquiries are sent, default info@genmindedtech.com (comma-separate several)
 * "Reply" in the inbox answers the visitor directly (Reply-To is their email).
 */

type Lead = { type: FormType; variant: string; data: Record<string, string>; page?: string; submittedAt: string };

export function emailConfigured() {
  return Boolean(process.env.SMTP_PASS);
}

function config() {
  const user = process.env.SMTP_USER || 'info@genmindedtech.com';
  return {
    host: process.env.SMTP_HOST || 'smtp.hostinger.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: (process.env.SMTP_SECURE ?? 'true') !== 'false',
    user,
    pass: process.env.SMTP_PASS || '',
    from: user,
    to: (process.env.LEAD_NOTIFY_TO || 'info@genmindedtech.com').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** Removes line breaks so visitor text can never add email headers. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const EMAIL_RE = /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]{2,}$/;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const encodedWord = (s: string) => `=?UTF-8?B?${b64(s)}?=`;

function label(type: FormType, key: string) {
  return forms[type]?.fields.find((f) => f.name === key)?.label ?? key;
}

function valueLabel(type: FormType, key: string, value: string) {
  const opt = forms[type]?.fields.find((f) => f.name === key)?.options?.find((o) => o.value === value);
  return opt ? opt.label : value;
}

export function buildLeadMessage(lead: Lead, from: string, to: string[]) {
  const title = forms[lead.type]?.title ?? lead.type;
  const who = oneLine(lead.data.name || 'Website visitor').slice(0, 80);
  const subject = `New website enquiry: ${title} – ${who}`;
  const when = new Date(lead.submittedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

  const lines = [`New "${title}" form from the GenMind website.`, ''];
  for (const [k, v] of Object.entries(lead.data)) {
    if (!v) continue;
    lines.push(`${label(lead.type, k)}: ${valueLabel(lead.type, k, v)}`);
  }
  lines.push('', `Sent from page: ${lead.page || '(unknown)'}`, `Received: ${when} IST`, '', 'Reply to this email to answer the visitor directly.');
  const text = lines.join('\r\n');

  const replyTo = EMAIL_RE.test(lead.data.email || '') ? oneLine(lead.data.email) : '';
  const domain = from.split('@')[1] || 'localhost';
  const headers = [
    `From: ${encodedWord('GenMind Website')} <${from}>`,
    `To: ${to.join(', ')}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodedWord(subject)}`,
    `Date: ${new Date(lead.submittedAt).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = (b64(text).match(/.{1,76}/g) ?? []).join('\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

/** A minimal SMTP client: implicit TLS (465) or plain (for local tests), AUTH LOGIN, one message. */
async function smtpSend(opts: { host: string; port: number; secure: boolean; user: string; pass: string; from: string; to: string[]; message: string }) {
  const socket: net.Socket = opts.secure
    ? tls.connect({ host: opts.host, port: opts.port, servername: opts.host })
    : net.connect({ host: opts.host, port: opts.port });
  socket.setEncoding('utf8');
  socket.setTimeout(15000);

  let buffer = '';
  const waiters: ((line: { code: number; text: string }) => void)[] = [];
  const queue: { code: number; text: string }[] = [];
  let failure: Error | null = null;
  const fail = (e: Error) => { failure = failure ?? e; while (waiters.length) waiters.shift()!({ code: 0, text: e.message }); };

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let i: number;
    let current = '';
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
      current += line + '\n';
      // Multi-line replies use "250-..." until the last line "250 ...".
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: current.trim() };
        current = '';
        const w = waiters.shift();
        if (w) w(reply); else queue.push(reply);
      }
    }
  });
  socket.on('timeout', () => { fail(new Error('SMTP timeout')); socket.destroy(); });
  socket.on('error', (e) => fail(e));
  socket.on('close', () => fail(new Error('SMTP connection closed')));

  const read = () => new Promise<{ code: number; text: string }>((resolve) => {
    if (queue.length) return resolve(queue.shift()!);
    if (failure) return resolve({ code: 0, text: failure.message });
    waiters.push(resolve);
  });
  const expect = async (codes: number[], step: string) => {
    const r = await read();
    if (!codes.includes(r.code)) throw new Error(`SMTP ${step} failed: ${r.text}`);
    return r;
  };
  const cmd = async (line: string, codes: number[], step: string) => { socket.write(line + '\r\n'); return expect(codes, step); };

  try {
    await expect([220], 'greeting');
    await cmd(`EHLO ${opts.from.split('@')[1] || 'localhost'}`, [250], 'EHLO');
    await cmd('AUTH LOGIN', [334], 'AUTH');
    await cmd(b64(opts.user), [334], 'AUTH user');
    await cmd(b64(opts.pass), [235], 'AUTH password');
    await cmd(`MAIL FROM:<${opts.from}>`, [250], 'MAIL FROM');
    for (const r of opts.to) await cmd(`RCPT TO:<${r}>`, [250, 251], 'RCPT TO');
    await cmd('DATA', [354], 'DATA');
    // Dot-stuffing (lines starting with "."), then the end-of-data marker.
    const data = opts.message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    socket.write(data.endsWith('\r\n') ? data : data + '\r\n');
    await cmd('.', [250], 'send');
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}

export async function sendLeadEmail(lead: Lead) {
  const c = config();
  const message = buildLeadMessage(lead, c.from, c.to);
  await smtpSend({ ...c, message });
}
