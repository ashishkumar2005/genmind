import type { NextRequest } from 'next/server';

/**
 * Shows the internal apps under paths of this site: the Office Dashboard (office.genmindedtech.com/office)
 * at /office and the LMS (lms.genmindedtech.com/lms) at /lms. src/middleware.ts rewrites those paths here. A hand-written proxy instead of a next.config rewrite,
 * because the hosting's compressed responses sometimes arrived empty through the rewrite: here the
 * app is always asked for an uncompressed response, and the body is passed on as-is.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Each internal app lives on its own subdomain and is shown here under a path.
const APPS: Record<string, string> = {
  office: (process.env.OFFICE_APP_URL || 'https://office.genmindedtech.com').replace(/\/$/, ''),
  lms: (process.env.LMS_APP_URL || 'https://lms.genmindedtech.com').replace(/\/$/, ''),
};
// Responses bigger than this (videos, large PDFs) are streamed through instead of held in memory.
const BUFFER_LIMIT = 4 * 1024 * 1024;
const DROP_REQ = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'keep-alive', 'transfer-encoding', 'upgrade', 'expect']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);

async function proxy(req: NextRequest) {
  const sp = new URLSearchParams(req.nextUrl.search);
  let path = sp.get('__p');
  sp.delete('__p');
  if (path === null) path = req.nextUrl.pathname;
  const app = path.split('/')[1] ?? '';
  const origin = APPS[app];
  if (!origin || path.split('/').some((s) => s === '..')) return new Response('Not found', { status: 404 });
  const q = sp.toString();
  const url = `${origin}${path}${q ? `?${q}` : ''}`;

  const headers = new Headers();
  req.headers.forEach((v, k) => {
    if (!DROP_REQ.has(k.toLowerCase())) headers.set(k, v);
  });
  headers.set('accept-encoding', 'identity');
  // Only the address the hosting's front server saw (the last entry it appended) is trusted; anything a
  // visitor put in X-Forwarded-For themselves is dropped, so the apps' per-address limits can't be dodged.
  const chain = (req.headers.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const client = chain[chain.length - 1] || req.headers.get('x-real-ip') || '';
  if (client) headers.set('x-forwarded-for', client);
  else headers.delete('x-forwarded-for');
  headers.delete('x-real-ip');
  headers.delete('forwarded');
  headers.set('x-forwarded-host', req.headers.get('host') || 'www.genmindedtech.com');

  const read = req.method === 'GET' || req.method === 'HEAD';
  const body = read ? undefined : await req.arrayBuffer();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const up = await fetch(url, { method: req.method, headers, body, redirect: 'manual', cache: 'no-store' });
      const out = new Headers();
      up.headers.forEach((v, k) => {
        // x-middleware-* are the app's own internal routing notes; passed on, Next.js here would act on them.
        if (!DROP_RES.has(k.toLowerCase()) && !k.toLowerCase().startsWith('x-middleware-')) out.set(k, v);
      });
      for (const c of up.headers.getSetCookie()) out.append('set-cookie', c);
      // Keep redirects on this site (the app may answer with its own address).
      const loc = up.headers.get('location');
      if (loc && loc.startsWith(origin)) out.set('location', loc.slice(origin.length) || '/');
      if (req.method === 'HEAD' || up.status === 204 || up.status === 304) {
        return new Response(null, { status: up.status, statusText: up.statusText, headers: out });
      }
      const size = Number(up.headers.get('content-length') ?? NaN);
      const type = up.headers.get('content-type') || '';
      if ((Number.isFinite(size) && size > BUFFER_LIMIT) || /^(video|audio)\//.test(type) || up.status === 206) {
        if (Number.isFinite(size)) out.set('content-length', String(size));
        return new Response(up.body, { status: up.status, statusText: up.statusText, headers: out });
      }
      const data = await up.arrayBuffer();
      // A page, script or JSON answer is never empty: if it is, it was lost on the way, so ask again (reads only).
      if (read && attempt === 0 && up.status === 200 && data && data.byteLength === 0) continue;
      return new Response(data, { status: up.status, statusText: up.statusText, headers: out });
    } catch (e: any) {
      if (!read || attempt === 1) {
        console.error('[app proxy] failed:', e?.message);
        break;
      }
    }
  }
  return new Response('This app is not reachable right now. Please try again in a minute.', { status: 502 });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE, proxy as HEAD };
