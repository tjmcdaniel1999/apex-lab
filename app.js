/* APEX LAB phone app: reads the WHOOP 4.0 directly over Web Bluetooth (Bluefy on iPhone), stores everything
   on the phone (IndexedDB), computes metrics with apex-core.js. Read-only: only SET_CLOCK, BROADCAST_HR,
   HISTORICAL and HISTORICAL_ACK can be sent (enforced in apex-core buildCommand). */
(function () {
'use strict';
const C = window.ApexCore, P = C.P;
const CFG = { hr_max: 195, strain_k: 120, sleep_need_h: 8, drainEveryS: 900, drainIdleS: 20, ioTimeoutS: 15, windowDays: 3 };

// ---------------- storage (IndexedDB) ----------------
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open('apexlab', 1);
    r.onupgradeneeded = () => { const d = r.result;
      d.createObjectStore('raw', { autoIncrement: true });          // every frame as received (source of truth)
      d.createObjectStore('samples', { keyPath: 'ts' });             // decoded history records
      d.createObjectStore('kv'); };                                  // exports, labels, status
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(stores, mode, fn) {
  const d = await db(); return new Promise((res, rej) => {
    const t = d.transaction(stores, mode); let out; Promise.resolve(fn(t)).then(v => { out = v; });
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('aborted'));
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const kvGet = (k, dflt) => tx(['kv'], 'readonly', t => req(t.objectStore('kv').get(k))).then(v => v === undefined ? dflt : v);
const kvSet = (k, v) => tx(['kv'], 'readwrite', t => { t.objectStore('kv').put(v, k); });
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}

// pending frames are written in one transaction; the promise resolves only when it is COMMITTED (durable before ack)
let pendingRaw = [], pendingSamples = [];
async function flush() {
  if (!pendingRaw.length && !pendingSamples.length) return;
  const raw = pendingRaw, smp = pendingSamples; pendingRaw = []; pendingSamples = [];
  await tx(['raw', 'samples'], 'readwrite', t => { const r = t.objectStore('raw'), s = t.objectStore('samples'); for (const x of raw) r.add(x); for (const x of smp) s.put(x); });
}
const hex = u => Array.from(u, b => b.toString(16).padStart(2, '0')).join('');

// ---------------- state ----------------
const S = { state: 'disconnected', live: {}, battery: null, last_sync: null, last_end_reason: null, minNewTs: null };
let dev = null, chars = {}, seq = 0, asm = {}, drainQ = null, draining = false, lastDrainActivity = 0, lastRx = 0, writeFailed = false, drainTimer = null;
const statusUI = () => { const el = document.getElementById('strapState'); if (!el) return;
  const txt = { disconnected: 'Not connected', connecting: 'Connecting…', draining: 'Syncing history…', live: 'Connected · live', unsupported: 'Open this page in the Bluefy browser to connect' }[S.state] || S.state;
  el.textContent = txt; const b = document.getElementById('strapBtn'); if (b) { b.textContent = S.state === 'disconnected' || S.state === 'unsupported' ? 'Connect strap' : 'Sync now'; b.disabled = S.state === 'connecting' || S.state === 'draining' || S.state === 'unsupported'; }
  const n = document.getElementById('strapNote'); if (n && S.last_end_reason && S.state === 'disconnected') n.textContent = 'Last: ' + S.last_end_reason; };
const setState = s => { S.state = s; statusUI(); if (window.APEX_refresh) window.APEX_refresh(); };
const withTimeout = (p, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + what)), CFG.ioTimeoutS * 1000))]);

async function send(builder, ...args) {
  seq = (seq + 1) & 0xFF; const f = builder(seq, ...args);
  if (C.HARD_BLOCKED.includes(f[6])) throw new Error('blocked');
  const c = chars.cmd; await withTimeout(c.writeValueWithResponse ? c.writeValueWithResponse(f) : c.writeValue(f), 'write 0x' + f[6].toString(16));
}

function onFrame(ch, f) {
  const now = Date.now() / 1000, t = f[4]; lastRx = now;
  if (t === P.PKT_CONSOLE) return;
  if (t === P.PKT_HISTORY || t === P.PKT_META || t === P.PKT_EVENT || t === P.PKT_RESP) pendingRaw.push({ rx: now, ch, f: hex(f) });
  if (t === P.PKT_HISTORY) { const h = C.parseHistory(f); lastDrainActivity = now;
    if (h && h.ts > 1577836800 && h.ts < now + 86400) { pendingSamples.push({ ts: h.ts, hr: h.hr, rr: h.rr.length ? h.rr : null, a: h.accel, t: h.temp_c }); if (S.minNewTs === null || h.ts < S.minNewTs) S.minNewTs = h.ts; } }
  else if (t === P.PKT_META) { if (f[6] !== P.META_END) lastDrainActivity = now; if (draining && drainQ) drainQ.push(f); }
  else if (t === P.PKT_EVENT) { const b = C.parseBatteryEvent(f); if (b) S.battery = b.battery_pct; }
}

async function drain() {
  draining = true; drainQ = []; setState('draining');
  const start = Date.now() / 1000; lastDrainActivity = start; const acked = new Map(); const A = asm.data;
  const errs = () => A.bad_header + ',' + A.bad_crc32 + ',' + A.skipped; let batchErrs = errs(), complete = false, got = 0;
  try {
    await send(C.cmdHistorical);
    while (true) {
      if (!dev || !dev.gatt.connected) throw new Error('disconnected during drain');
      const now = Date.now() / 1000; if (now - lastDrainActivity > CFG.drainIdleS || now - start > 1800) break;
      const f = drainQ.shift(); if (!f) { await new Promise(r => setTimeout(r, 100)); continue; }
      const kind = f[6];
      if (kind === P.META_START) batchErrs = errs();
      else if (kind === P.META_END) {
        const tok = hex(f.slice(17, 25)), seen = acked.get(tok);
        if (seen) { if (Date.now() / 1000 - seen.at > 3 && seen.n < 3) { seen.at = Date.now() / 1000; seen.n++; await send(C.cmdHistoricalAck, f); } continue; }
        lastDrainActivity = Date.now() / 1000;
        await flush();                                    // committed to IndexedDB BEFORE the strap may delete the batch
        if (!dev.gatt.connected) throw new Error('disconnected during drain');
        if (errs() !== batchErrs) throw new Error('corrupt frame in batch; not acking (strap keeps it)');
        batchErrs = errs(); acked.set(tok, { at: Date.now() / 1000, n: 1 }); await send(C.cmdHistoricalAck, f); got++;
      } else if (kind === P.META_COMPLETE) { complete = true; break; }
    }
  } finally { await flush().catch(() => {}); draining = false; }
  S.last_sync = Date.now() / 1000; await kvSet('status', { last_sync: S.last_sync, battery: S.battery });
  setState('live'); build().catch(e => console.error('build', e));
  return { batches: got, complete };
}

async function connect(fromGesture) {
  if (!navigator.bluetooth) { setState('unsupported'); return; }
  if (S.state !== 'disconnected') { if (S.state === 'live' && !draining) drain().catch(fail); return; }
  setState('connecting');
  try {
    if (!dev) {
      let known = [];
      try { known = navigator.bluetooth.getDevices ? await navigator.bluetooth.getDevices() : []; } catch (e) {}
      dev = known.find(d => (d.name || '').toUpperCase().startsWith('WHOOP')) || null;
      if (!dev) { if (!fromGesture) { setState('disconnected'); return; }
        dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [P.SERVICE_UUID] }, { namePrefix: 'WHOOP' }], optionalServices: [P.SERVICE_UUID, 'heart_rate', 'battery_service'] }); }
      dev.addEventListener('gattserverdisconnected', () => { fail(new Error('strap disconnected')); });
    }
    const gatt = await withTimeout(dev.gatt.connect(), 'connect');
    const svc = await withTimeout(gatt.getPrimaryService(P.SERVICE_UUID), 'service');
    chars.cmd = await svc.getCharacteristic(P.CMD_CHAR); asm = {};
    for (const [ch, uuid] of Object.entries(P.NOTIFY_CHARS)) {
      try { const c = await svc.getCharacteristic(uuid); asm[ch] = new C.Reassembler();
        c.addEventListener('characteristicvaluechanged', e => { const v = e.target.value; for (const f of asm[ch].feed(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))) onFrame(ch, f); });
        await withTimeout(c.startNotifications(), 'notify ' + ch); } catch (e) { if (ch === 'data' || ch === 'resp') throw e; }
    }
    try { const hrs = await gatt.getPrimaryService('heart_rate'); const c = await hrs.getCharacteristic('heart_rate_measurement');
      c.addEventListener('characteristicvaluechanged', e => { const v = e.target.value, m = C.parseHRMeasurement(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)); if (m && m.hr > 0) { lastRx = Date.now() / 1000; S.live = { hr: m.hr, rr: m.rr, ts: lastRx, battery: S.battery, rssi: null }; } });
      await withTimeout(c.startNotifications(), 'notify hr'); } catch (e) { console.warn('hr', e); }
    try { const bs = await gatt.getPrimaryService('battery_service'); const v = await withTimeout((await bs.getCharacteristic('battery_level')).readValue(), 'battery'); S.battery = v.getUint8(0); } catch (e) {}
    await send(C.cmdSetClock, Math.floor(Date.now() / 1000));     // strap won't store history with an invalid clock
    await send(C.cmdBroadcastHR, true);
    await drain();
    clearInterval(drainTimer); drainTimer = setInterval(() => { if (S.state === 'live' && !draining) drain().catch(fail); }, CFG.drainEveryS * 1000);
  } catch (e) { fail(e); }
}
function fail(e) {
  const msg = (e && e.message) || String(e); if (/User cancelled|cancel/i.test(msg)) { setState('disconnected'); return; }
  S.last_end_reason = msg; console.warn('session ended:', msg); clearInterval(drainTimer); draining = false;
  try { if (dev && dev.gatt.connected) dev.gatt.disconnect(); } catch (x) {}
  setState('disconnected');
  if (!document.hidden && dev) setTimeout(() => { if (S.state === 'disconnected') connect(false); }, 8000);   // auto-retry while open
}

// ---------------- metrics ----------------
let building = false;
async function build() {
  if (building) return; building = true;
  try {
    const now = Date.now() / 1000, prevD = await kvGet('daily', []), prevA = await kvGet('activities', []), labels = await kvGet('labels', { manual: [], auto: {} });
    let since = now - CFG.windowDays * 86400; if (S.minNewTs) since = Math.min(since, S.minNewTs); since = C.localMidnight(since);
    const rows = await tx(['samples'], 'readonly', t => req(t.objectStore('samples').getAll(IDBKeyRange.lowerBound(since - 8 * 3600))));
    const out = C.compute(rows.map(s => [s.ts, s.hr, s.rr, s.a ? s.a[0] : null, s.a ? s.a[1] : null, s.a ? s.a[2] : null, s.t]), CFG, labels, prevD, now, prevA, since);
    await kvSet('daily', out.daily); await kvSet('activities', out.activities);
    await kvSet('recent', { bins: out.recent, last_sample: rows.length ? rows[rows.length - 1].ts : null });
    S.minNewTs = null; if (window.APEX_refresh) window.APEX_refresh();
  } finally { building = false; }
}

// ---------------- dashboard data API (same shapes the Mac server returned) ----------------
async function api(p) {
  const now = Date.now() / 1000;
  if (p === 'live') { const v = Object.assign({}, S.live); v.age = v.ts ? now - v.ts : null; v.battery = S.battery; return v; }
  if (p === 'daily') return kvGet('daily', []);
  if (p === 'recent') return kvGet('recent', {});
  if (p === 'activities') return kvGet('activities', []);
  if (p === 'status') { const st = await kvGet('status', {}); return { state: S.state, last_sync: S.last_sync || st.last_sync, battery: S.battery != null ? S.battery : st.battery,
    heartbeat_age: (S.state === 'live' || S.state === 'draining') ? 0 : null, server_time: now, last_end_reason: S.last_end_reason, hr_max: CFG.hr_max }; }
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
  await kvSet('labels', lb); S.minNewTs = Math.min(S.minNewTs || Infinity, (m.start || Date.now() / 1000) - 3600); await build(); return m;
}

// ---------------- backup export ----------------
async function exportBackup() {
  const [samples, labels, daily] = await Promise.all([tx(['samples'], 'readonly', t => req(t.objectStore('samples').getAll())), kvGet('labels', {}), kvGet('daily', [])]);
  const blob = new Blob([JSON.stringify({ app: 'APEX LAB', exported: new Date().toISOString(), samples, labels, daily })], { type: 'application/json' });
  const file = new File([blob], 'apexlab-backup-' + C.dateKey(Date.now() / 1000) + '.json', { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'APEX LAB backup' }); return; } catch (e) {} }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
}

window.ApexPhone = { api, post, connect, exportBackup, build, state: S };
document.addEventListener('DOMContentLoaded', () => {
  const b = document.getElementById('strapBtn'); if (b) b.addEventListener('click', () => connect(true));
  const x = document.getElementById('exportBtn'); if (x) x.addEventListener('click', exportBackup);
  if (!navigator.bluetooth) setState('unsupported'); else { statusUI(); connect(false); }   // auto-reconnect to a remembered strap
  kvGet('status', {}).then(st => { if (st.last_sync) S.last_sync = st.last_sync; if (st.battery != null && S.battery == null) S.battery = st.battery; });
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.state === 'disconnected' && dev) connect(false); });
})();
