/* =====================================================================
   WRAPT — new-business radar
   ---------------------------------------------------------------------
   Once a week it looks for businesses near home base that just opened, are
   about to open, or were announced/permitted, and that fit a smart cooler
   (hotels, offices/HQs, plants, gyms, dealerships, medical, mid-rise
   apartments, venues). Each lead is scored by fit and by distance from home
   base (closer ranks higher), checked against Command's prospects, and kept
   in Blobs ("wrapt-radar") so a lead shows once, not every week.

   Sources
     • web    — one Claude call with the web search tool (needs ANTHROPIC_API_KEY;
                RADAR_AI=off turns it off). Counts against AGENT_DAILY_LLM_MAX.
     • maury  — Maury County Source's new-business-license posts (WordPress REST);
                only rows whose type fits a cooler are kept (no trades, no online shops).

   Settings (Netlify env; none are required)
     RADAR_ENABLED      "1" lets the Monday schedule run. Off by default: "Scan now" in
                        Command still works on a tap.
     RADAR_HOME_LAT/LNG home base for distances. Unset = Spring Hill city centre.
                        Kept in env on purpose: this repo is public, so no home address here.
     RADAR_RADIUS_MI    leads farther than this are dropped (default 30)
     RADAR_MODEL        model for the web pass (default claude-opus-5-6)
     RADAR_AI           "off" skips the web pass

   Everything a lead says came from the web: it is shown as text, never as HTML,
   and only http(s) source links are kept.
   ===================================================================== */
import { createHash } from 'node:crypto';
import { claudeCall, textOf } from './claude.mjs';

export const STORE = 'wrapt-radar';
export const ITEMS_KEY = 'items';
export const RUN_KEY = 'runs/latest';
export const LOCK_KEY = 'runs/lock';
const MAX_ITEMS = 600;
const SPRING_HILL = [35.7512, -86.9300];

// Approximate city centres, for leads without a geocodable street address (marked geoApprox).
export const CITY_CENTERS = {
  'spring hill': [35.7512, -86.9300], 'thompsons station': [35.8095, -86.9114], 'columbia': [35.6151, -87.0353],
  'franklin': [35.9251, -86.8689], 'brentwood': [36.0331, -86.7828], 'nolensville': [35.9523, -86.6694],
  'mount pleasant': [35.5342, -87.2072], 'lewisburg': [35.4492, -86.7889], 'chapel hill': [35.6262, -86.6933],
  'culleoka': [35.4687, -86.9875], 'santa fe': [35.7409, -87.1428], 'hampshire': [35.6081, -87.3083],
  'williamsport': [35.6895, -87.2181], 'arrington': [35.8584, -86.6739], 'college grove': [35.7834, -86.6764],
  'fairview': [35.9820, -87.1214], 'nashville': [36.1627, -86.7816], 'murfreesboro': [35.8456, -86.3903],
  'smyrna': [35.9828, -86.5186], 'la vergne': [36.0156, -86.5819], 'cool springs': [35.9400, -86.8200],
};

/* ---------- small helpers ---------- */
export const clean = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
export function normName(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|llc|inc|co|company|corp|corporation|pllc|ltd)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
export const normCity = s => String(s || '').toLowerCase().replace(/[’'.]/g, '').replace(/,.*$/, '').replace(/\s+tn$/, '').replace(/\s+/g, ' ').trim();
export const leadKey = (name, city) => `${normName(name)}|${normCity(city)}`;
export const idOf = key => 'rdr-' + createHash('sha1').update(key).digest('hex').slice(0, 12);
export function safeUrl(u) {
  try { const x = new URL(String(u || '').trim()); return /^https?:$/.test(x.protocol) ? x.href.slice(0, 500) : ''; } catch { return ''; }
}
export function milesBetween(a, b) {
  const R = 3958.8, rad = d => d * Math.PI / 180;
  const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
export function homeBase(env = process.env) {
  const lat = +env.RADAR_HOME_LAT, lng = +env.RADAR_HOME_LNG;
  return Number.isFinite(lat) && Number.isFinite(lng) && lat && lng ? [lat, lng] : SPRING_HILL;
}
const radiusMi = (env = process.env) => Math.max(5, +(env.RADAR_RADIUS_MI || 30));

/* ---------- what fits a cooler ---------- */
// [Command venue_type, test, base fit]. First match wins, so the specific ones come first.
export const TYPES = [
  ['Hotel', /\b(hotel|motel|inn|suites|lodge|lodging|resort|hilton|marriott|hyatt|ihg|wyndham|choice hotels)\b/i, 34],
  ['Medical / hospital', /\b(hospital|surgery center|surgical|surgery|orthopa\w*|urgent care|medical (office|center|campus|building)|emergency room|\ber\b|rehab\w*|physical therapy|imaging)\b/i, 24],
  ['Corporate campus', /\b(headquarters|hq|corporate|campus|manufactur\w*|plant|factory|warehouse|distribution|fulfillment|logistics center)\b/i, 30],
  ['Office / coworking', /\b(office|coworking|co-working|call center|business center)\b/i, 26],
  ['Gym / fitness', /\b(gym|fitness|athletic club|crossfit|pilates|yoga studio|recreation center|rec center|boxing|martial arts|climbing)\b/i, 28],
  ['Dealership service', /\b(dealership|dealer|motors|auto sales|toyota|ford|honda|chevrolet|chevy|nissan|hyundai|kia|subaru|lexus|mazda|bmw|mercedes|jeep|dodge|gmc|buick|volkswagen|audi)\b/i, 28],
  ['Senior living', /\b(senior living|assisted living|memory care|retirement community)\b/i, 22],
  ['Apartment community', /\b(apartment|apartments|residences|lofts|multifamily|multi-family|flats)\b/i, 18],
  ['Entertainment venue', /\b(entertainment|bowling|trampoline|arcade|venue|sports complex|golf|topgolf|pickleball|skating|theater|cinema)\b/i, 22],
  ['College', /\b(college|university|technical school|tcat)\b/i, 18],
  ['Health clinic', /\b(clinic|dental|dentist|pediatric|dermatology|veterinary|animal hospital)\b/i, 14],
  ['Auto repair', /\b(tire|auto repair|oil change|collision|car service)\b/i, 12],
];
// license rows that never fit (trades, home services, online-only)
const NOT_A_HOST = /\b(construct\w*|contract\w*|plumb\w*|electric(al|ian)?|roof\w*|paving|landscap\w*|lawn|clean(ing|er)?|junk|remodel\w*|handyman|handiwork|septic|excavat\w*|hvac|duct|pest|paint(ing|er)|flooring|cabinet|mobile|online|consult\w*|courier|freight|transport|trucking|hauling|wallpaper|millwork|photograph\w*|coaching|design build|builder|repair llc|crawlspace|pressure wash|window clean\w*|food truck|trailer|vending|apparel|gifts?|artwork|handcrafted|virtual|digital)\b/i;
// chains that run their own break rooms/vending and almost never take a third-party cooler
const NO_CHANCE = /\b(walmart|target|costco|sams club|kroger|publix|home depot|lowes|amazon|mcdonalds|chick fil a|starbucks|dollar general)\b/i;

export function classify(text) {
  for (const [type, re, base] of TYPES) if (re.test(text)) return { type, base };
  return null;
}
function sizeBonus(size) {
  const n = +(String(size || '').replace(/,/g, '').match(/(\d+)/)?.[1] || 0);
  if (!n) return 0;
  if (/job|employ|staff|worker|people/i.test(size)) return n >= 200 ? 18 : n >= 75 ? 12 : n >= 25 ? 6 : 0;
  if (/room|key/i.test(size)) return n >= 100 ? 14 : n >= 60 ? 8 : 4;
  if (/unit|home|resident|apartment/i.test(size)) return n >= 300 ? 12 : n >= 200 ? 8 : 0;
  if (/sq|square|ft/i.test(size)) return n >= 40000 ? 12 : n >= 15000 ? 6 : 0;
  if (/bed/i.test(size)) return n >= 50 ? 14 : 6;
  return 0;
}
const STATUS_BONUS = { open: 14, opening: 16, permit: 8, announced: 6 };
export function normStatus(s) {
  s = String(s || '').toLowerCase();
  if (/ribbon|grand opening (held|ceremony|celebrat)|\bopened\b|now open|\bis open\b|open since/.test(s)) return 'open';
  if (/coming|soon|opening|construction|leasing|pre-?leas|will open/.test(s)) return 'opening';
  if (/permit|license|approved|site plan|zoning/.test(s)) return 'permit';
  if (/announc|plan|propos/.test(s)) return 'announced';
  if (/\bopen\b/.test(s)) return 'open';
  return 'announced';
}

/* fit 0–100 and the ranking score (fit minus a distance penalty: closer is better, sir 2026-12-24) */
export function scoreLead(l) {
  const c = classify(`${l.type} ${l.name} ${l.why}`) || { type: l.type || 'Other', base: 10 };
  let fit = c.base + sizeBonus(l.size) + (STATUS_BONUS[l.status] || 0);
  if (c.type === 'Apartment community' && /garden|walk-?up|townhome|cottage/i.test(`${l.why} ${l.size}`)) fit -= 20; // garden-style is out
  if (c.type === 'Apartment community' && /mid-?rise|elevator|interior corridor|[4-9]-stor(y|ies)/i.test(`${l.why} ${l.size}`)) fit += 10;
  if (NO_CHANCE.test(normName(l.name))) fit -= 30;
  fit = Math.max(0, Math.min(100, fit + 20));
  const miles = Number.isFinite(l.miles) ? l.miles : 15;
  const score = Math.round(fit - miles * 1.5);
  return { venue_type: c.type, fit, score };
}

/* ---------- geocoding (US Census geocoder: free, no key). Falls back to the city centre. ---------- */
export async function geocode(address, city, { fetchImpl = fetch } = {}) {
  const centre = CITY_CENTERS[normCity(city)] || null;
  if (address && /\d/.test(address)) {
    const one = /tn\b|tennessee/i.test(address) ? address : `${address}, ${city || ''}, TN`;
    try {
      const u = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(one);
      const r = await fetchImpl(u, { signal: AbortSignal.timeout(8000) });
      const m = r.ok ? (await r.json())?.result?.addressMatches?.[0]?.coordinates : null;
      if (m && Number.isFinite(m.y) && Number.isFinite(m.x)) return { lat: m.y, lng: m.x, approx: false };
    } catch { /* fall through to the centre */ }
  }
  return centre ? { lat: centre[0], lng: centre[1], approx: true } : null;
}

/* ---------- known prospects: Command's seeded list + field prospects ---------- */
export function prospectNamesFromHtml(html) {
  const names = [];
  for (const m of String(html || '').matchAll(/company:'((?:[^'\\]|\\.)*)'/g)) names.push(m[1].replace(/\\'/g, "'"));
  for (const m of String(html || '').matchAll(/'pros-[a-z0-9]+':\['((?:[^'\\]|\\.)*)','((?:[^'\\]|\\.)*)'\]/g)) names.push(m[1], m[2]);
  return names;
}
export function knownMatcher(names) {
  const list = [...new Set(names.map(normName).filter(n => n.length >= 4))];
  const set = new Set(list);
  return name => {
    const n = normName(name);
    if (!n) return '';
    if (set.has(n)) return n;
    if (n.length >= 8) for (const k of list) if (k.length >= 8 && (k.includes(n) || n.includes(k))) return k;
    return '';
  };
}
async function loadKnown({ site, opsStore, fetchImpl = fetch }) {
  const names = [];
  if (site) {
    try { const r = await fetchImpl(`${site}/command.html`, { signal: AbortSignal.timeout(10000) }); if (r.ok) names.push(...prospectNamesFromHtml(await r.text())); }
    catch { /* no list → nothing is marked known; the card still has "Already a prospect?" via Command's own check */ }
  }
  if (opsStore) {
    try { const f = await opsStore.get('prospects', { type: 'json' }); for (const it of f?.items || []) if (it?.company) names.push(it.company); } catch { /* ignore */ }
  }
  return names;
}

/* ---------- source: the web (Claude + web search) ---------- */
export const WEB_SYSTEM = `You research new local businesses for Wrapt, a company that places self-checkout smart coolers (cold drinks and snacks) inside businesses at no upfront cost to the host. You return facts you found on the web, with the page you found each one on. Never invent a business, an address, a date or a link. If you are not sure something is real and current, leave it out.`;

export function webPrompt({ today, radius, known }) {
  return `Today is ${today}. Find businesses within about ${radius} miles of Spring Hill, Tennessee (Spring Hill, Thompson's Station, Columbia, Franklin, Brentwood, Nolensville, Mount Pleasant and nearby) that either opened in the last 60 days, or will open, were permitted, or were announced for the next 12 months.

Only kinds of places where many people work, wait or live, which fit a smart cooler:
hotels; company offices and headquarters; manufacturing plants and warehouses with staff; gyms and fitness clubs; car dealerships (service waiting rooms); hospitals, surgery centers and large medical offices; apartment communities with 200+ units that are mid-rise or interior-corridor (not garden-style walk-ups); senior living; entertainment venues; colleges.
Skip restaurants, small shops, trades, home services, online businesses, and big chains that run their own break rooms (Walmart, Target, Costco, Amazon and the like).

Good places to look: local news (Columbia Daily Herald, Williamson Herald, Maury County Source, Williamson Source, Spring Hill Home Page), chamber ribbon cuttings, city planning commission agendas, Tennessee economic development announcements, hotel development news, apartment leasing sites.

Leave out anything already in this list (they are known): ${known.slice(0, 150).join('; ') || 'none'}.

Answer with ONLY a JSON array (no prose), up to 15 items, best first, each:
{"name": "...", "type": "hotel|office|plant|gym|dealership|medical|apartments|senior living|venue|college", "address": "street address or empty", "city": "...", "status": "open|opening|permit|announced", "date": "YYYY-MM-DD or short text like 'spring 2027'", "size": "e.g. '120 rooms', '200+ jobs', '350 units, 4 stories', '57,000 sq ft' or empty", "why": "one short sentence on why it fits a cooler", "source_url": "the page you read it on"}`;
}

export function parseJsonArray(text) {
  const t = String(text || '');
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : t;
  const a = body.indexOf('['), b = body.lastIndexOf(']');
  if (a < 0 || b <= a) return [];
  try { const v = JSON.parse(body.slice(a, b + 1)); return Array.isArray(v) ? v : []; } catch { return []; }
}

export async function webSource({ env = process.env, today, known, call = claudeCall } = {}) {
  if (!env.ANTHROPIC_API_KEY) return { leads: [], note: 'web: ANTHROPIC_API_KEY not set — skipped' };
  if (String(env.RADAR_AI || '').toLowerCase() === 'off') return { leads: [], note: 'web: RADAR_AI=off — skipped' };
  const body = {
    model: env.RADAR_MODEL || 'claude-opus-5-6',
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    fallbacks: 'default',
    system: WEB_SYSTEM,
    tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 12,
      user_location: { type: 'approximate', city: 'Spring Hill', region: 'Tennessee', country: 'US', timezone: 'America/Chicago' } }],
    messages: [{ role: 'user', content: webPrompt({ today, radius: radiusMi(env), known }) }],
  };
  let j;
  for (let turn = 0; turn < 4; turn++) { // server tools can pause a long turn: send it back to carry on
    j = await call(body, { apiKey: env.ANTHROPIC_API_KEY, timeoutMs: 600000, beta: 'server-side-fallback-2026-07-01' });
    if (j?.stop_reason !== 'pause_turn') break;
    body.messages = [...body.messages, { role: 'assistant', content: j.content }];
  }
  const raw = parseJsonArray(textOf(j));
  const leads = raw.map(x => ({
    name: clean(x?.name, 120), type: clean(x?.type, 40), address: clean(x?.address, 160), city: clean(x?.city, 60),
    status: normStatus(x?.status), date: clean(x?.date, 40), size: clean(x?.size, 80), why: clean(x?.why, 240),
    source: { label: 'web', url: safeUrl(x?.source_url) },
  })).filter(l => l.name && l.city);
  return { leads, note: `web: ${leads.length} found` };
}

/* ---------- source: Maury County new business licenses ---------- */
const MAURY_POSTS = 'https://maurycountysource.com/wp-json/wp/v2/posts?search=new%20business%20licenses&per_page=2&_fields=date,link,title,content';
const strip = h => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, "'").replace(/&#038;/g, '&').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

/* table rows → {name, type, city, date}; columns found by their header words */
export function parseLicenseTable(html) {
  const rows = [...String(html || '').matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(m => [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(c => strip(c[1])));
  if (!rows.length) return [];
  const head = rows[0].map(h => h.toLowerCase());
  const col = re => head.findIndex(h => re.test(h));
  const iName = col(/business|name|dba/), iType = col(/type|description|nature|activity/), iCity = col(/city|location|address/), iDate = col(/date|issued/);
  if (iName < 0) return [];
  return rows.slice(1).map(r => ({ name: r[iName] || '', type: iType >= 0 ? r[iType] || '' : '', city: iCity >= 0 ? r[iCity] || '' : '', date: iDate >= 0 ? r[iDate] || '' : '' }))
    .filter(r => r.name);
}
export function licenseLeads(rows, link) {
  return rows.filter(r => !NOT_A_HOST.test(`${r.name} ${r.type}`) && classify(`${r.type} ${r.name}`))
    .map(r => ({ name: clean(r.name, 120), type: clean(r.type, 60), address: '', city: clean(r.city.replace(/,?\s*TN.*$/i, ''), 60) || 'Columbia',
      status: 'permit', date: clean(r.date, 40), size: '', why: `New Maury County business license (${clean(r.type, 60) || 'type not listed'}).`, source: { label: 'Maury County licenses', url: safeUrl(link) } }));
}
export async function mauryLicenseSource({ fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(MAURY_POSTS, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json' } });
    if (!r.ok) return { leads: [], note: `maury: HTTP ${r.status}` };
    const posts = await r.json();
    const leads = (Array.isArray(posts) ? posts : []).flatMap(p => licenseLeads(parseLicenseTable(p?.content?.rendered), p?.link));
    return { leads, note: `maury: ${leads.length} fitting rows` };
  } catch (e) { return { leads: [], note: `maury: ${e.message}` }; }
}

/* ---------- the run ---------- */
export async function runRadar({ store, opsStore, site, env = process.env, now = new Date(), fetchImpl = fetch, call = claudeCall, sources } = {}) {
  const t0 = Date.now();
  const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const lock = await store.get(LOCK_KEY, { type: 'json' }).catch(() => null);
  if (lock?.at && Date.now() - Date.parse(lock.at) < 20 * 60000) return { ok: false, skipped: 'a scan is already running' };
  await store.setJSON(LOCK_KEY, { at: new Date().toISOString() });
  try {
    const doc = (await store.get(ITEMS_KEY, { type: 'json' }).catch(() => null)) || { items: [] };
    const byKey = new Map(doc.items.map(i => [i.key, i]));
    const knownNames = await loadKnown({ site, opsStore, fetchImpl });
    const isKnown = knownMatcher(knownNames);
    const notes = [];
    const run = sources || [
      () => webSource({ env, today, known: [...new Set([...knownNames.slice(-80), ...doc.items.map(i => i.name)])], call }),
      () => mauryLicenseSource({ fetchImpl }),
    ];
    const found = [];
    for (const s of run) { try { const r = await s(); found.push(...r.leads); notes.push(r.note); } catch (e) { notes.push(`source failed: ${e.message}`); } }

    const home = homeBase(env), radius = radiusMi(env), runAt = now.toISOString();
    let fresh = 0, seenAgain = 0, tooFar = 0;
    for (const l of found) {
      const key = leadKey(l.name, l.city);
      const prev = byKey.get(key);
      if (prev) { prev.lastSeen = runAt; seenAgain++; continue; }
      const g = await geocode(l.address, l.city, { fetchImpl });
      const miles = g ? Math.round(milesBetween(home, [g.lat, g.lng]) * 10) / 10 : null;
      if (miles != null && miles > radius) { tooFar++; continue; }
      const knownAs = isKnown(l.name);
      const s = scoreLead({ ...l, miles: miles ?? undefined });
      byKey.set(key, { id: idOf(key), key, ...l, venue_type: s.venue_type, fit: s.fit, score: s.score,
        lat: g?.lat ?? null, lng: g?.lng ?? null, geoApprox: g ? g.approx : true, miles,
        known: !!knownAs, state: knownAs ? 'known' : 'new', firstSeen: runAt, lastSeen: runAt });
      fresh++;
    }
    // keep everything still being worked; drop the oldest dismissed/known leads past the cap
    let items = [...byKey.values()].sort((a, b) => String(b.firstSeen).localeCompare(String(a.firstSeen)));
    if (items.length > MAX_ITEMS) {
      const keep = items.filter(i => i.state === 'new' || i.state === 'added');
      const rest = items.filter(i => !(i.state === 'new' || i.state === 'added')).slice(0, Math.max(0, MAX_ITEMS - keep.length));
      items = [...keep, ...rest];
    }
    await store.setJSON(ITEMS_KEY, { items, updated: runAt });
    const summary = { at: runAt, day: today, found: found.length, fresh, seenAgain, tooFar, notes, ms: Date.now() - t0,
      home: env.RADAR_HOME_LAT ? 'home base (env)' : 'Spring Hill centre', radius };
    await store.setJSON(RUN_KEY, summary);
    return { ok: true, ...summary };
  } finally {
    try { await store.delete(LOCK_KEY); } catch { /* the lock also expires after 20 minutes */ }
  }
}

/* the list Command shows: active leads best first (closest strong fits on top) */
export function listView(doc, { all = false } = {}) {
  const items = (doc?.items || []).filter(i => all || i.state === 'new' || i.state === 'added');
  return items.sort((a, b) => (a.state === 'added') - (b.state === 'added') || b.score - a.score);
}
/* JARVIS's Monday heads-up: leads first seen in the latest run that are still new */
export function summaryView(doc, lastRun, { top = 5 } = {}) {
  const fresh = (doc?.items || []).filter(i => lastRun && i.firstSeen === lastRun.at && i.state === 'new').sort((a, b) => b.score - a.score);
  return {
    lastRun: lastRun || null,
    newCount: fresh.length,
    top: fresh.slice(0, top).map(i => ({ name: i.name, venue_type: i.venue_type, city: i.city, miles: i.miles, geoApprox: i.geoApprox, status: i.status, date: i.date, size: i.size })),
  };
}
export const STATES = ['new', 'added', 'dismissed', 'known'];
