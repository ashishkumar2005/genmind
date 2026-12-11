import { NextResponse } from 'next/server';
import { forms, validate, type FormType } from '@/lib/forms';
import { clientIp, rateLimit } from '@/lib/rateLimit';
import { recordSync } from '@/lib/syncStatus';
import { saveLead, leadStoreKind } from '@/lib/leadStore';
import { emailConfigured, sendLeadEmail } from '@/lib/leadEmail';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs'; // needs TCP sockets (email) and the file system (built-in lead storage)

const TYPES = Object.keys(forms) as FormType[];
const MAX_BODY = 16_000;

/**
 * Receives every website form.
 * Security: same-origin check, body size limit, honeypot, minimum fill time,
 * rate limiting (5 per 10 min per IP), server-side validation, field allow-list.
 * Delivery, in order (the visitor sees success if at least one works, so a lead is never silently lost):
 *  1. Emailed to the company inbox (info@genmindedtech.com) when SMTP_PASS is set — see src/lib/leadEmail.ts.
 *  2. Forwarded to LEAD_WEBHOOK_URL (CRM / automation) when it is set.
 *  3. Saved by the built-in store (src/lib/leadStore.ts, listed at /internal/leads) when Redis is connected,
 *     or as a fallback when nothing above worked.
 * Only if every route fails is the visitor asked to email or call.
 */
export async function POST(req: Request) {
  const origin = req.headers.get('origin');
  const host = req.headers.get('host');
  if (origin && host) {
    // A browser sends "null" from sandboxed frames and file:// pages; any unparsable origin is refused, never a crash.
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { /* refused below */ }
    if (originHost !== host) {
      return NextResponse.json({ ok: false, message: 'Invalid request origin.' }, { status: 403 });
    }
  }

  const rl = rateLimit(`lead:${clientIp(req.headers)}`, 5, 10 * 60 * 1000);
  if (!rl.ok) {
    return NextResponse.json(
      { ok: false, message: `Too many submissions. Please wait ${Math.ceil(rl.retryAfter / 60)} minute(s) and try again, or call us.` },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } },
    );
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ ok: false, message: 'Your message is too long.' }, { status: 413 });

  let body: { type?: string; variant?: string; data?: Record<string, unknown>; elapsedMs?: number; page?: string };
  try { body = JSON.parse(raw); } catch { return NextResponse.json({ ok: false, message: 'Invalid request.' }, { status: 400 }); }

  const type = body.type as FormType;
  if (!TYPES.includes(type) || !body.data || typeof body.data !== 'object') {
    return NextResponse.json({ ok: false, message: 'Invalid request.' }, { status: 400 });
  }

  // Bots: honeypot filled or form submitted in under 2 seconds. Pretend success so bots don't adapt.
  if (body.data.website || (typeof body.elapsedMs === 'number' && body.elapsedMs < 2000)) {
    return NextResponse.json({ ok: true });
  }

  // Allow-list: keep only defined fields (+ lead-magnet context), as trimmed strings.
  const allowed = new Set([...forms[type].fields.map((f) => f.name), 'resource']);
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(body.data)) {
    if (allowed.has(k) && typeof v === 'string') data[k] = v.trim().slice(0, 2000);
  }

  const variant = body.variant === 'short' ? 'short' : 'full';
  const errors = validate(type, data, variant);
  if (Object.keys(errors).length) {
    return NextResponse.json({ ok: false, errors, message: 'Please check the highlighted fields.' }, { status: 422 });
  }

  const lead = {
    type,
    variant,
    data,
    page: typeof body.page === 'string' ? body.page.slice(0, 200) : undefined,
    submittedAt: new Date().toISOString(),
  };

  // LEAD_DRY_RUN=true is for CI/staging only: accepts and logs without forwarding.
  if (process.env.LEAD_DRY_RUN === 'true') {
    console.info(JSON.stringify({ evt: 'crm_sync', ok: true, dryRun: true, type }));
    recordSync(true, 'dry run');
    return NextResponse.json({ ok: true });
  }

  const done: string[] = [];
  const failed: string[] = [];

  // 1. Email to the company inbox.
  if (emailConfigured()) {
    try {
      await sendLeadEmail(lead);
      done.push('email');
    } catch (err) {
      failed.push(`email: ${String(err)}`);
    }
  }

  // 2. CRM / automation webhook.
  const webhook = process.env.LEAD_WEBHOOK_URL;
  if (webhook) {
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.LEAD_WEBHOOK_SECRET ? { Authorization: `Bearer ${process.env.LEAD_WEBHOOK_SECRET}` } : {}),
        },
        body: JSON.stringify(lead),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Webhook responded ${res.status}`);
      done.push('webhook');
    } catch (err) {
      failed.push(`webhook: ${String(err)}`);
    }
  }

  // 3. Built-in store: always when Redis is connected (keeps a record), otherwise only as a last resort.
  if (leadStoreKind() === 'redis' || done.length === 0) {
    try {
      await saveLead({ ...lead, delivery: failed.length ? 'stored-webhook-failed' : 'stored' });
      done.push('store');
    } catch (err) {
      failed.push(`store: ${String(err)}`);
    }
  }

  const ok = done.length > 0;
  recordSync(ok && failed.length === 0, [done.length ? `delivered: ${done.join(', ')}` : '', ...failed].filter(Boolean).join(' | '));
  console[ok ? 'info' : 'error'](JSON.stringify({ evt: 'crm_sync', ok, type, delivered: done, failed }));

  if (ok) return NextResponse.json({ ok: true });
  return NextResponse.json(
    { ok: false, message: 'We could not send your details just now. Please try again in a minute, or email or call us.' },
    { status: 502 },
  );
}
