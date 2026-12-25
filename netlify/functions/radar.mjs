/* New-business radar — Command's endpoint.
   GET                    → { items, lastRun }   active leads (new + added), best first; ?all=1 includes dismissed/known
   GET  ?view=summary     → { lastRun, newCount, top[] }   what JARVIS's Monday heads-up reads
   POST { id, state }     → set a lead to new | added | dismissed   → { ok, item }
   POST { run: true }     → start a scan now (background worker)    → 202 { started }
   Auth: X-Dash-Key, like every Command call. See lib/radar-core.mjs for sources and settings. */
import { getStore } from '@netlify/blobs';
import { dashKeyDenied } from './lib/dash-key.mjs';
import { STORE, ITEMS_KEY, RUN_KEY, listView, summaryView } from './lib/radar-core.mjs';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const SETTABLE = new Set(['new', 'added', 'dismissed']);

export default async (req, context) => {
  const denied = dashKeyDenied(req);
  if (denied) return denied;
  const store = getStore({ name: STORE, consistency: 'strong' });
  const read = async k => { try { return await store.get(k, { type: 'json' }); } catch { return null; } };

  if (req.method === 'GET') {
    const u = new URL(req.url);
    const [doc, lastRun] = await Promise.all([read(ITEMS_KEY), read(RUN_KEY)]);
    if (u.searchParams.get('view') === 'summary') return json(summaryView(doc, lastRun));
    return json({ items: listView(doc, { all: u.searchParams.get('all') === '1' }), lastRun, scheduleOn: process.env.RADAR_ENABLED === '1' });
  }

  if (req.method === 'POST') {
    let body; try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
    if (body?.run) {
      const site = String(context?.site?.url || process.env.URL || '').replace(/\/$/, '');
      try {
        const r = await fetch(`${site}/.netlify/functions/radar-run-background?trigger=manual`, {
          method: 'POST', headers: { 'X-Dash-Key': process.env.DASH_KEY || '', 'content-type': 'application/json' }, body: '{}' });
        if (r.status !== 202 && !r.ok) throw new Error(`HTTP ${r.status}`);
      } catch (e) { return json({ error: `could not start the scan (${e.message})` }, 502); }
      return json({ started: true }, 202);
    }
    const id = String(body?.id || ''), state = String(body?.state || '');
    if (!id || !SETTABLE.has(state)) return json({ error: 'need id and state (new | added | dismissed)' }, 400);
    const doc = (await read(ITEMS_KEY)) || { items: [] };
    const item = doc.items.find(i => i.id === id);
    if (!item) return json({ error: 'not found' }, 404);
    item.state = state; item.stateAt = new Date().toISOString();
    try { await store.setJSON(ITEMS_KEY, doc); } catch { return json({ error: 'could not save, try again' }, 503); }
    return json({ ok: true, item });
  }
  return new Response('method not allowed', { status: 405 });
};
