/* New-business radar — the worker. Background function (15-minute limit, replies 202 at once): the web-search pass
   can take a few minutes. Kicked by radar-weekly (Monday schedule) and by radar.mjs (Command's "Scan now").
   Auth: the same X-Dash-Key header Command sends; an unauthorised kick is ignored. */
import { getStore } from '@netlify/blobs';
import { dashKeyCheck } from './lib/dash-key.mjs';
import { STORE, runRadar } from './lib/radar-core.mjs';

export default async (req, context) => {
  if (!dashKeyCheck(req).ok) { console.warn('[radar] worker: unauthorized kick ignored'); return; }
  const site = String(context?.site?.url || process.env.URL || '').replace(/\/$/, '');
  const trigger = new URL(req.url).searchParams.get('trigger') || 'manual';
  const r = await runRadar({ store: getStore({ name: STORE, consistency: 'strong' }), opsStore: getStore('wrapt-ops'), site });
  console.log(`[radar] ${trigger}: ${r.skipped || `${r.fresh} new, ${r.seenAgain} seen before, ${r.tooFar} too far — ${r.notes.join(' | ')} — ${r.ms}ms`}`);
};

export const config = { background: true };
