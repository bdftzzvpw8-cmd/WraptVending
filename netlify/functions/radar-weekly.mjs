/* New-business radar — the Monday schedule. Netlify cron is UTC: "0 12 * * 1" = Monday 6:00am CST / 7:00am CDT.
   Does nothing until RADAR_ENABLED=1 is set on the site (sir switches it on). Kicks the background worker so the
   30-second scheduled-function limit never matters. Scheduled functions can't be hit by URL: use Command's
   "Scan now" or the Netlify UI's Run now. */
export default async (req, context) => {
  if (process.env.RADAR_ENABLED !== '1') { console.log('[radar] RADAR_ENABLED is not 1 — weekly scan skipped'); return; }
  const site = String(context?.site?.url || process.env.URL || '').replace(/\/$/, '');
  try {
    const r = await fetch(`${site}/.netlify/functions/radar-run-background?trigger=weekly`, {
      method: 'POST', headers: { 'X-Dash-Key': process.env.DASH_KEY || '', 'content-type': 'application/json' }, body: '{}' });
    console.log(`[radar] weekly → worker kicked (HTTP ${r.status})`);
  } catch (e) { console.warn(`[radar] weekly kick failed: ${e.message}`); }
};

export const config = { schedule: '0 12 * * 1' };
