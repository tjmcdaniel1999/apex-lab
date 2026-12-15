/* APEX LAB iPhone app glue: the native Swift engine talks to the strap and stores data;
   this computes metrics with apex-core.js and serves the dashboard's api()/post() calls. */
(function () {
'use strict';
const C = window.ApexCore;
const CFG = { hr_max: 195, strain_k: 120, sleep_need_h: 8, windowDays: 3 };
const H = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.apex;
const B = (cmd, args) => H ? H.postMessage(Object.assign({ cmd }, args || {})) : Promise.reject(new Error('native bridge missing'));
const kvGet = async (k, d) => { const s = await B('kvGet', { key: k }); if (s == null) return d; try { return JSON.parse(s); } catch (e) { return d; } };
const kvSet = (k, v) => B('kvSet', { key: k, value: JSON.stringify(v) });

let st = { state: 'starting' }, building = false, lastSyncBuilt = null;
const LABEL = { starting: 'Starting…', scanning: 'Looking for your strap…', connecting: 'Connecting…', connected: 'Connected',
  syncing: 'Syncing history…', live: 'Connected · live', waiting: 'Waiting for strap — reconnects automatically',
  off: 'Bluetooth is off', unauthorized: 'Allow Bluetooth: Settings → APEX LAB', unsupported: 'Bluetooth not available on this device' };
function statusUI() {
  const el = document.getElementById('strapState'); if (el) el.textContent = LABEL[st.state] || st.state;
  const n = document.getElementById('strapNote');
  if (n) n.textContent = (st.state === 'waiting' && st.last_end_reason) ? 'Last: ' + st.last_end_reason : 'Syncs on its own in the background whenever your strap is in range.';
  const b = document.getElementById('strapBtn'); if (b) { b.textContent = 'Sync now'; b.disabled = st.state === 'syncing'; }
}
async function refresh() {
  try { st = await B('status'); } catch (e) { st = { state: 'unsupported', last_end_reason: String(e.message || e) }; }
  statusUI();
  if (st.last_sync && st.last_sync !== lastSyncBuilt && st.state !== 'syncing') { lastSyncBuilt = st.last_sync; build().catch(e => console.error(e)); }
}

function parseCSV(csv) {
  const rows = [];
  for (const line of csv.split('\n')) {
    if (!line) continue; const c = line.split(',');
    const num = s => (s === '' || s === undefined) ? null : Number(s);
    rows.push([Number(c[0]), Number(c[1]), c[2] ? c[2].split('|').map(Number) : null, num(c[3]), num(c[4]), num(c[5]), num(c[6])]);
  }
  rows.sort((a, b) => a[0] - b[0]); return rows;
}
async function build() {
  if (building) return; building = true;
  try {
    const now = Date.now() / 1000, minNew = st.min_new_ts || 0;
    let since = now - CFG.windowDays * 86400; if (minNew) since = Math.min(since, minNew); since = C.localMidnight(since);
    const [prevD, prevA, labels, csv] = await Promise.all([kvGet('daily', []), kvGet('activities', []), kvGet('labels', { manual: [], auto: {} }), B('samples', { since: since - 8 * 3600 })]);
    const rows = parseCSV(csv);
    const out = C.compute(rows, CFG, labels, prevD, now, prevA, since);
    await Promise.all([kvSet('daily', out.daily), kvSet('activities', out.activities),
      kvSet('recent', { bins: out.recent, last_sample: rows.length ? rows[rows.length - 1][0] : null })]);
    if (minNew) await B('clearMinNew', { upto: minNew });
    if (window.APEX_refresh) window.APEX_refresh();
  } finally { building = false; }
}

async function api(p) {
  const now = Date.now() / 1000;
  if (p === 'live') return { hr: st.hr, rr: st.rr || [], ts: st.hr_ts || null, age: st.hr_ts ? now - st.hr_ts : null, battery: st.battery, rssi: null };
  if (p === 'daily') return kvGet('daily', []);
  if (p === 'recent') return kvGet('recent', {});
  if (p === 'activities') return kvGet('activities', []);
  if (p === 'status') return { state: st.state === 'syncing' ? 'draining' : st.state, last_sync: st.last_sync, battery: st.battery,
    heartbeat_age: ['live', 'syncing', 'connected'].includes(st.state) ? 0 : null, server_time: now, last_end_reason: st.last_end_reason, hr_max: CFG.hr_max };
  return {};
}
async function post(name, body) {
  body = body || {}; const lb = await kvGet('labels', { manual: [], auto: {} }); lb.manual = lb.manual || []; lb.auto = lb.auto || {};
  const label = String(body.label || 'activity').slice(0, 40), note = body.note == null ? null : String(body.note).slice(0, 300); let m;
  if (name === 'start') { if (lb.manual.some(x => !x.end)) return { error: 'an activity is already running' };
    m = { id: 'm-' + Math.random().toString(16).slice(2, 12), start: Math.floor(Date.now() / 1000), end: null, label, note: note || '' }; lb.manual.push(m); }
  else if (name === 'stop') { const run = lb.manual.filter(x => !x.end); if (!run.length) return { error: 'nothing running' }; m = run[run.length - 1]; m.end = Math.floor(Date.now() / 1000); }
  else if (name === 'label' || name === 'edit') { const id = String(body.id || ''); m = lb.manual.find(x => x.id === id);
    if (m) { m.label = label; if (note != null) m.note = note; }
    else if (id.startsWith('auto-')) { const prev = lb.auto[id] || {}; lb.auto[id] = { label, note: note == null ? (prev.note || '') : note }; m = Object.assign({ id }, lb.auto[id]); }
    else return { error: 'no such activity' }; }
  else return { error: 'unknown' };
  await kvSet('labels', lb); await build(); return m;
}

window.ApexPhone = { api, post, build };
window.APEX_native = ev => { refresh(); };
document.addEventListener('DOMContentLoaded', () => {
  const b = document.getElementById('strapBtn'); if (b) b.addEventListener('click', () => B('sync').then(refresh));
  const x = document.getElementById('exportBtn'); if (x) x.addEventListener('click', () => B('export'));
  refresh(); setInterval(refresh, 1000);
  build().catch(e => console.error(e));
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); build().catch(() => {}); } });
})();
