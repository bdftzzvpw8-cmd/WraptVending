// New-business radar: scoring, parsing, de-duplication and the run, with fake sources (no network, no Claude calls).
// Run: node --test tests/radar.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from './helpers.mjs';
import {
  normName, leadKey, classify, scoreLead, parseLicenseTable, licenseLeads, prospectNamesFromHtml, knownMatcher,
  parseJsonArray, safeUrl, milesBetween, homeBase, runRadar, listView, summaryView, webSource, normStatus,
  ITEMS_KEY, RUN_KEY, LOCK_KEY,
} from '../netlify/functions/lib/radar-core.mjs';

const ENV = { RADAR_HOME_LAT: '35.7512', RADAR_HOME_LNG: '-86.9300', RADAR_RADIUS_MI: '30' };

test('names normalise so the same business matches across sources', () => {
  assert.equal(normName('The Home2 Suites, LLC'), normName('home2 suites'));
  assert.equal(leadKey('Medacta USA Inc.', 'Spring Hill, TN'), leadKey('MEDACTA USA', 'spring hill'));
});

test('types: hotels, plants, gyms, apartments are recognised; first match wins', () => {
  assert.equal(classify('Home2 Suites by Hilton').type, 'Hotel');
  assert.equal(classify('new U.S. headquarters and manufacturing hub').type, 'Corporate campus');
  assert.equal(classify('HUSTL Athletic Club gym').type, 'Gym / fitness');
  assert.equal(classify('Cantara apartments').type, 'Apartment community');
  assert.equal(classify('a bakery'), null);
});

test('scoring: closer ranks higher, garden-style and big chains drop', () => {
  const base = { name: 'Tru by Hilton', type: 'hotel', why: '', size: '98 rooms', status: 'open' };
  assert.ok(scoreLead({ ...base, miles: 2 }).score > scoreLead({ ...base, miles: 18 }).score);
  const apt = { name: 'Oak Flats', type: 'apartments', size: '300 units', status: 'opening' };
  assert.ok(scoreLead({ ...apt, why: 'garden-style walk-up', miles: 3 }).fit < scoreLead({ ...apt, why: '4-story elevator building', miles: 3 }).fit);
  assert.ok(scoreLead({ name: 'Walmart Distribution Center', type: 'warehouse', status: 'open', miles: 3 }).fit
    < scoreLead({ name: 'Acme Distribution Center', type: 'warehouse', status: 'open', miles: 3 }).fit);
});

test('status words map to the four states', () => {
  assert.equal(normStatus('Grand opening held'), 'open');
  assert.equal(normStatus('now pre-leasing'), 'opening');
  assert.equal(normStatus('site plan approved'), 'permit');
  assert.equal(normStatus('announced Jul 31'), 'announced');
});

test('license table: header-mapped columns, trades and online shops left out', () => {
  const html = `<table><tr><th>Business Name</th><th>Type</th><th>City</th><th>Date</th></tr>
    <tr><td>Oak &amp; Stone Paving LLC</td><td>Paving</td><td>Columbia</td><td>11/18/2026</td></tr>
    <tr><td>Iron Den Fitness</td><td>Gym</td><td>Spring Hill</td><td>12/02/2026</td></tr>
    <tr><td>Viral Visionary</td><td>Online Business</td><td>Columbia</td><td>12/17/2026</td></tr>
    <tr><td>Duck River Suites</td><td>Hotel</td><td>Columbia, TN</td><td>12/20/2026</td></tr></table>`;
  const rows = parseLicenseTable(html);
  assert.equal(rows.length, 4);
  const leads = licenseLeads(rows, 'https://example.org/post');
  assert.deepEqual(leads.map(l => l.name), ['Iron Den Fitness', 'Duck River Suites']);
  assert.equal(leads[1].city, 'Columbia');
  assert.equal(leads[0].source.url, 'https://example.org/post');
});

test('known prospects come from Command\'s seeded list and renames', () => {
  const html = `const PROSPECTS=[ {id:'pros-h01',company:'Hampton Inn Spring Hill',city:'Spring Hill'}, {id:'pros-x',company:'Joe\\'s Gym'} ];
    const RENAMES={'pros-a35':['Camden Gulch','Harlowe Apartments']};`;
  const names = prospectNamesFromHtml(html);
  assert.ok(names.includes('Hampton Inn Spring Hill') && names.includes("Joe's Gym") && names.includes('Harlowe Apartments'));
  const isKnown = knownMatcher(names);
  assert.ok(isKnown('Hampton Inn Spring Hill TN'));
  assert.equal(isKnown('Tru by Hilton Spring Hill'), '');
});

test('model answer parsing and link safety', () => {
  assert.deepEqual(parseJsonArray('Here:\n```json\n[{"name":"A"}]\n```'), [{ name: 'A' }]);
  assert.deepEqual(parseJsonArray('no json'), []);
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('https://x.org/a'), 'https://x.org/a');
});

test('home base comes from env, never the repo; distance maths is sane', () => {
  assert.deepEqual(homeBase({}), [35.7512, -86.93]);
  assert.deepEqual(homeBase(ENV), [35.7512, -86.93]);
  const sh = [35.7512, -86.93], franklin = [35.9251, -86.8689];
  const d = milesBetween(sh, franklin);
  assert.ok(d > 11 && d < 14, `Spring Hill→Franklin ${d}`);
});

function fakeFetch({ commandHtml = '' } = {}) {
  return async (url) => {
    url = String(url);
    if (url.includes('geocoding.geo.census.gov')) {
      const coords = url.includes('Market%20Creek') ? { x: -86.92, y: 35.76 } : null;
      return new Response(JSON.stringify({ result: { addressMatches: coords ? [{ coordinates: coords }] : [] } }), { status: 200 });
    }
    if (url.endsWith('/command.html')) return new Response(commandHtml, { status: 200 });
    return new Response('not found', { status: 404 });
  };
}

test('a run stores new leads once, marks known prospects, drops far ones, ranks closest first', async () => {
  const store = memoryStore(), ops = memoryStore();
  await ops.setJSON('prospects', { items: [{ company: 'Iron Den Fitness' }] });
  const leads = [
    { name: 'Home2 Suites Spring Hill', type: 'hotel', address: '2014 Market Creek Dr', city: 'Spring Hill', status: 'open', date: '2025-12', size: '', why: 'New hotel', source: { label: 'web', url: 'https://x.org/1' } },
    { name: 'Medacta USA', type: 'headquarters and plant', address: '', city: 'Spring Hill', status: 'announced', date: '2026-07-31', size: '200+ jobs', why: 'New HQ', source: { label: 'web', url: 'https://x.org/2' } },
    { name: 'Hampton Inn Spring Hill', type: 'hotel', address: '', city: 'Spring Hill', status: 'open', date: '', size: '', why: '', source: { label: 'web', url: '' } },
    { name: 'Iron Den Fitness', type: 'gym', address: '', city: 'Columbia', status: 'permit', date: '', size: '', why: '', source: { label: 'Maury County licenses', url: '' } },
    { name: 'Cool Springs Tower Hotel', type: 'hotel', address: '', city: 'Franklin', status: 'opening', date: '', size: '', why: '', source: { label: 'web', url: '' } },
  ];
  const r = await runRadar({ store, opsStore: ops, site: 'https://site.test', env: ENV, fetchImpl: fakeFetch({ commandHtml: "{id:'pros-h1',company:'Hampton Inn Spring Hill'}" }),
    sources: [async () => ({ leads, note: 'fake: 5' })], now: new Date('2026-12-28T12:00:00Z') });
  assert.equal(r.ok, true);
  assert.equal(r.fresh, 5);
  const doc = store.json(ITEMS_KEY);
  const by = n => doc.items.find(i => i.name === n);
  assert.equal(by('Home2 Suites Spring Hill').geoApprox, false);
  assert.equal(by('Medacta USA').geoApprox, true);
  assert.equal(by('Hampton Inn Spring Hill').state, 'known');
  assert.equal(by('Iron Den Fitness').state, 'known');
  assert.ok(!store.data.has(LOCK_KEY), 'lock released');
  const list = listView(doc);
  assert.ok(list.every(i => i.state === 'new'));
  assert.equal(list[list.length - 1].name, 'Cool Springs Tower Hotel', 'the farthest one (Franklin, ~12 mi) ranks last');
  const sum = summaryView(doc, store.json(RUN_KEY));
  assert.equal(sum.newCount, 3);
  assert.equal(sum.top[0].name.startsWith('Home2') || sum.top[0].name === 'Medacta USA', true);

  // the same leads next week: nothing new, summary empty
  const r2 = await runRadar({ store, opsStore: ops, site: 'https://site.test', env: ENV, fetchImpl: fakeFetch(),
    sources: [async () => ({ leads, note: 'fake: 5' })], now: new Date('2027-01-04T12:00:00Z') });
  assert.equal(r2.fresh, 0);
  assert.equal(summaryView(store.json(ITEMS_KEY), store.json(RUN_KEY)).newCount, 0);
});

test('leads beyond the radius are dropped', async () => {
  const store = memoryStore();
  const r = await runRadar({ store, env: { ...ENV, RADAR_RADIUS_MI: '10' }, fetchImpl: fakeFetch(),
    sources: [async () => ({ leads: [{ name: 'Far Hotel', type: 'hotel', address: '', city: 'Murfreesboro', status: 'open', source: { label: 'web', url: '' } }], note: '' })] });
  assert.equal(r.tooFar, 1);
  assert.equal(store.json(ITEMS_KEY).items.length, 0);
});

test('a running scan blocks a second one', async () => {
  const store = memoryStore();
  await store.setJSON(LOCK_KEY, { at: new Date().toISOString() });
  const r = await runRadar({ store, env: ENV, fetchImpl: fakeFetch(), sources: [] });
  assert.equal(r.ok, false);
});

test('web source: skipped without a key; follows pause_turn; sends the fallback beta; cleans fields', async () => {
  assert.equal((await webSource({ env: {}, today: '2026-12-28', known: [] })).leads.length, 0);
  const calls = [];
  const call = async (body, opts) => {
    calls.push({ body: JSON.parse(JSON.stringify(body)), opts });
    if (calls.length === 1) return { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: '[{"name":"Tru by Hilton","type":"hotel","city":"Spring Hill","status":"open","source_url":"javascript:x","why":"<b>new</b>"}]' }] };
  };
  const r = await webSource({ env: { ANTHROPIC_API_KEY: 'k' }, today: '2026-12-28', known: ['Hampton Inn'], call });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages.length, 2, 'paused turn sent back');
  assert.equal(calls[0].opts.beta, 'server-side-fallback-2026-07-01');
  assert.equal(calls[0].body.tools[0].type, 'web_search_20260318');
  assert.match(calls[0].body.messages[0].content, /Hampton Inn/);
  assert.equal(r.leads.length, 1);
  assert.equal(r.leads[0].source.url, '', 'non-http link dropped');
  assert.equal(r.leads[0].why, '<b>new</b>', 'kept as text; Command escapes it');
  assert.equal((await webSource({ env: { ANTHROPIC_API_KEY: 'k', RADAR_AI: 'off' }, today: 'x', known: [], call })).leads.length, 0);
});
