// Snap on Cloudflare Workers (free plan works).
//   - The Recorder Durable Object does the work: it wakes every ~2 s during
//     games and stores prices, plays, model readings and paper trades.
//   - A once-a-minute cron makes sure the recorder is always awake.
//   - fetch() serves the API the Snap app reads.
// Secrets (Worker → Settings → Variables and Secrets):
//   ADMIN_TOKEN   the password the Snap app uses to read your recorder
// Real-money trading is not built yet; when it is, it will also use
//   KALSHI_KEY_ID and KALSHI_PRIVATE_KEY, and stay locked behind the unlock password.

import { DurableObject } from 'cloudflare:workers';
import { RecorderCore } from './recorder.js';

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
};

export class Recorder extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = (q, ...p) => ctx.storage.sql.exec(q, ...p).toArray();
    this.core = new RecorderCore({ sql, api: env.KALSHI_API || undefined });
  }

  async wake() {
    const at = await this.ctx.storage.getAlarm();
    if (!at || at < Date.now() - 30000) await this.ctx.storage.setAlarm(Date.now() + 500);
    return true;
  }

  async alarm() {
    let next = 5000;
    try { next = await this.core.tick(); } catch (e) { this.core.note(e); }
    await this.ctx.storage.setAlarm(Date.now() + next);
  }

  async api(method, path, search, body) {
    await this.wake();
    return this.core.handle(method, path, new URLSearchParams(search), body);
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...CORS } });

export default {
  async scheduled(_event, env) {
    await env.RECORDER.get(env.RECORDER.idFromName('main')).wake();
  },

  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === '/' || path === '/health') return json({ app: 'snap', ok: true });

    const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token');
    if (!env.ADMIN_TOKEN) return json({ error: 'Set the ADMIN_TOKEN secret on this Worker first.' }, 500);
    if (token !== env.ADMIN_TOKEN) return json({ error: 'Wrong token' }, 401);

    let body = null;
    if (request.method === 'POST') { try { body = await request.json(); } catch { body = {}; } }
    const stub = env.RECORDER.get(env.RECORDER.idFromName('main'));
    try {
      const r = await stub.api(request.method, path, url.search, body);
      if (r && typeof r.status === 'number' && 'json' in r) return json(r.json, r.status);
      return json(r);
    } catch (e) {
      return json({ error: String(e?.message || e) }, 500);
    }
  },
};
