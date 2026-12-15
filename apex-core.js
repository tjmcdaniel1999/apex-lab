/* APEX LAB core: WHOOP 4.0 protocol + metrics. Faithful port of app/protocol.py and app/metrics.py.
   Works in the browser (window.ApexCore) and in Node (module.exports) for parity tests. Read-only by design. */
(function (root) {
'use strict';
// ======================= protocol =======================
const SUFFIX = '-8d6d-82b8-614a-1c8cb0f8dcc6';
const P = {
  SERVICE_UUID: '61080001' + SUFFIX, CMD_CHAR: '61080002' + SUFFIX,
  NOTIFY_CHARS: { resp: '61080003' + SUFFIX, event: '61080004' + SUFFIX, data: '61080005' + SUFFIX, diag: '61080007' + SUFFIX },
  SOF: 0xAA, PKT_COMMAND: 0x23, PKT_RESP: 0x24, PKT_HISTORY: 0x2F, PKT_EVENT: 0x30, PKT_META: 0x31, PKT_CONSOLE: 0x32,
  META_START: 1, META_END: 2, META_COMPLETE: 3, EVENT_BATTERY: 3,
  CMD_SET_CLOCK: 0x0A, CMD_BROADCAST_HR: 0x0E, CMD_HISTORICAL: 0x16, CMD_HISTORICAL_ACK: 0x17,
  MAX_FRAME: 4096,
};
const HARD_BLOCKED = Object.freeze([0x19, 0x1D]);                 // erase, reboot: never sendable
const ALLOWED = Object.freeze([0x0A, 0x0E, 0x16, 0x17]);          // read-only allow-list
function crc8(bytes) { let c = 0; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF; } return c; }
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (const b of bytes) c = CRC_T[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function encodeFrame(inner) {
  const n = inner.length + 4, out = new Uint8Array(4 + inner.length + 4);
  out[0] = P.SOF; out[1] = n & 0xFF; out[2] = (n >> 8) & 0xFF; out[3] = crc8([out[1], out[2]]);
  out.set(inner, 4); const c = crc32(inner); new DataView(out.buffer).setUint32(4 + inner.length, c, true); return out;
}
function buildCommand(cmd, seq, payload) {
  if (HARD_BLOCKED.includes(cmd)) throw new Error('command 0x' + cmd.toString(16) + ' is hard-blocked (destructive)');
  if (!ALLOWED.includes(cmd)) throw new Error('command 0x' + cmd.toString(16) + ' is not on the read-only allow-list');
  const inner = new Uint8Array(3 + (payload ? payload.length : 0)); inner[0] = P.PKT_COMMAND; inner[1] = seq & 0xFF; inner[2] = cmd;
  if (payload) inner.set(payload, 3);
  const f = encodeFrame(inner); if (HARD_BLOCKED.includes(f[6])) throw new Error('blocked byte in final frame'); return f;
}
const cmdSetClock = (seq, ts) => { const p = new Uint8Array(5); new DataView(p.buffer).setUint32(0, ts >>> 0, true); p[4] = 1; return buildCommand(P.CMD_SET_CLOCK, seq, p); };
const cmdHistorical = seq => buildCommand(P.CMD_HISTORICAL, seq, [0]);
const cmdBroadcastHR = (seq, on = true) => buildCommand(P.CMD_BROADCAST_HR, seq, [on ? 1 : 0]);
const cmdHistoricalAck = (seq, metaEnd) => { const tok = metaEnd.slice(17, 25); if (tok.length !== 8) throw new Error('META END too short'); const p = new Uint8Array(9); p[0] = 1; p.set(tok, 1); return buildCommand(P.CMD_HISTORICAL_ACK, seq, p); };
class Reassembler {
  constructor() { this.buf = new Uint8Array(0); this.good = 0; this.bad_header = 0; this.bad_crc32 = 0; this.skipped = 0; }
  feed(chunk) {
    const nb = new Uint8Array(this.buf.length + chunk.length); nb.set(this.buf); nb.set(chunk, this.buf.length); let b = nb; const out = [];
    while (true) {
      const i = b.indexOf(P.SOF);
      if (i < 0) { this.skipped += b.length; b = new Uint8Array(0); break; }
      if (i) { this.skipped += i; b = b.slice(i); }
      if (b.length < 4) break;
      if (crc8([b[1], b[2]]) !== b[3]) { this.bad_header++; b = b.slice(1); continue; }
      const n = b[1] | (b[2] << 8);
      if (n < 7 || n > P.MAX_FRAME) { this.bad_header++; b = b.slice(1); continue; }
      const total = 4 + n; if (b.length < total) break;
      const frame = b.slice(0, total), inner = frame.slice(4, total - 4);
      const got = new DataView(frame.buffer, frame.byteOffset).getUint32(total - 4, true);
      if (crc32(inner) !== got) { this.bad_crc32++; b = b.slice(1); continue; }
      b = b.slice(total); this.good++; out.push(frame);
    }
    this.buf = b; return out;
  }
}
function parseHistory(f) {
  if (f.length < 24 || f[4] !== P.PKT_HISTORY) return null;
  const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
  const ts = dv.getUint32(11, true), hr = f[21], n = f[22], rr = [];
  for (let k = 0; k < Math.min(n, 8); k++) { const off = 23 + 2 * k; if (off + 2 <= f.length - 4) { const v = dv.getUint16(off, true); if (v) rr.push(v); } }
  const accel = f.length >= 56 ? [dv.getFloat32(40, true), dv.getFloat32(44, true), dv.getFloat32(48, true)] : null;
  let temp = null; if (f.length >= 82) { const v = dv.getUint16(76, true) / 10; temp = (v >= 20 && v <= 42) ? v : null; }  // skin temp (beta)
  return { ts, hr, rr, accel, temp_c: temp };
}
function parseBatteryEvent(f) {
  if (f.length < 23 || f[4] !== P.PKT_EVENT || f[6] !== P.EVENT_BATTERY) return null;
  const dv = new DataView(f.buffer, f.byteOffset, f.byteLength); return { battery_pct: dv.getUint16(17, true) / 10, mv: dv.getUint16(21, true) };
}
function parseHRMeasurement(d) {
  if (!d || !d.length) return null; const flags = d[0], dv = new DataView(d.buffer, d.byteOffset, d.byteLength); let i, hr;
  if (flags & 1) { if (d.length < 3) return null; hr = dv.getUint16(1, true); i = 3; } else { if (d.length < 2) return null; hr = d[1]; i = 2; }
  if (flags & 8) i += 2; const rr = [];
  if (flags & 0x10) while (i + 1 < d.length) { rr.push(Math.round(dv.getUint16(i, true) * 1000 / 1024)); i += 2; }
  return { hr, rr };
}

// ======================= metrics (port of metrics.py) =======================
let WORN_MIN_SAMPLES = 20;
const pyRound = (x, nd = 0) => { // Python round(): half to even
  const m = Math.pow(10, nd), v = x * m, f = Math.floor(v), d = v - f;
  let r; if (Math.abs(d - 0.5) < 1e-9) r = (f % 2 === 0) ? f : f + 1; else r = Math.round(v);
  return nd ? r / m : r;
};
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const median = a => { const v = [...a].sort((x, y) => x - y), n = v.length; return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; };
const pstdev = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
function pct(vals, p) { if (!vals.length) return null; const v = [...vals].sort((a, b) => a - b), k = (v.length - 1) * p / 100, f = Math.floor(k), c = Math.min(f + 1, v.length - 1); return v[f] + (v[c] - v[f]) * (k - f); }
function cleanRR(rr) { const out = []; let prev = null; for (const x of rr) { if (!(x >= 300 && x <= 2000)) { prev = null; continue; } if (prev !== null && Math.abs(x - prev) > 0.2 * prev) { prev = x; continue; } out.push(x); prev = x; } return out; }
function rmssd(rr) { rr = cleanRR(rr); if (rr.length < 20) return null; let s = 0; for (let i = 0; i < rr.length - 1; i++) s += (rr[i + 1] - rr[i]) ** 2; return Math.sqrt(s / (rr.length - 1)); }
const localMidnight = ts => { const d = new Date(ts * 1000); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000); };
const nextMidnight = d0 => { const d = new Date(d0 * 1000 + 26 * 3600 * 1000); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000); };
const pad = n => String(n).padStart(2, '0');
const dateKey = ts => { const d = new Date(ts * 1000); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const dkMinus = (dk, n) => { const [y, m, d] = dk.split('-').map(Number); const t = new Date(y, m - 1, d - n); return t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function minuteTable(rows) { // rows: [ts, hr, rrArray|null, ax, ay, az, temp?]
  const acc = new Map();
  for (const r of rows) {
    const [ts, hr, rr, ax, ay, az] = r, temp = r.length > 6 ? r[6] : null, k = ts - ts % 60;
    let m = acc.get(k); if (!m) { m = { hr: [], rr: [], g: [], t: [] }; acc.set(k, m); }
    if (temp != null && hr) m.t.push(temp);
    if (hr) m.hr.push(hr);
    if (rr && rr.length) m.rr.push(...rr);
    if (ax != null && ay != null && az != null) m.g.push([ax, ay, az]);
  }
  const out = {};
  for (const [k, m] of acc) {
    let motion = null; if (m.g.length >= 5) motion = [0, 1, 2].reduce((s, i) => s + pstdev(m.g.map(v => v[i])), 0);
    out[k] = { hr: m.hr.length ? mean(m.hr) : null, hrmax: m.hr.length ? Math.max(...m.hr) : null, rr: m.rr, motion, worn: m.hr.length >= WORN_MIN_SAMPLES, temp: m.t.length ? median(m.t) : null };
  }
  return out;
}
function trimpMinute(hr, rhr, hrmax) { if (hr == null || rhr == null || hrmax <= rhr) return 0; let x = (hr - rhr) / (hrmax - rhr); if (x < 0.30) return 0; x = Math.min(x, 1); return x * 0.64 * Math.exp(1.92 * x); }
const trimpToStrain = (t, k) => pyRound(21 * (1 - Math.exp(-t / k)), 1);
function detectSleep(mins, d0) {
  const w0 = d0 - 6 * 3600, w1 = d0 + 14 * 3600, keys = [];
  for (let k = w0; k < w1; k += 60) if (has(mins, k) && mins[k].worn) keys.push(k);
  if (keys.length < 90) return null;
  const motions = keys.map(k => mins[k].motion).filter(v => v != null), hrs = keys.map(k => mins[k].hr).filter(v => v);
  if (!hrs.length) return null;
  const mThr = motions.length ? Math.max(0.01, Math.min(0.06, 2.5 * (pct(motions, 20) || 0.01))) : null, hrThr = pct(hrs, 55), cand = {};
  for (const k of keys) { const m = mins[k]; const still = mThr == null || (m.motion != null && m.motion <= mThr); cand[k] = still && m.hr != null && m.hr <= hrThr; }
  const blocks = []; let cur = null, gap = 0;
  for (let k = w0; k < w1; k += 60) {
    if (cand[k]) { if (!cur) cur = [k, k]; cur[1] = k; gap = 0; }
    else if (cur) { gap++; if (gap > 15) { blocks.push(cur); cur = null; gap = 0; } }
  }
  if (cur) blocks.push(cur);
  const bl = blocks.filter(b => b[1] - b[0] >= 90 * 60); if (!bl.length) return null;
  let best = bl[0]; for (const b of bl) if (b[1] - b[0] > best[1] - best[0]) best = b;
  return { start: best[0], end: best[1] + 60, m_thr: mThr };
}
function stageSleep(mins, sl) {
  const ks = []; for (let k = sl.start; k < sl.end; k += 60) ks.push(k);
  const hrs = ks.filter(k => has(mins, k) && mins[k].hr).map(k => mins[k].hr); if (!hrs.length) return [[], {}];
  const p30 = pct(hrs, 30), p60 = pct(hrs, 60), p90 = pct(hrs, 90), mThr = sl.m_thr || 0.02, n = ks.length, raw = [];
  ks.forEach((k, i) => {
    const m = mins[k]; if (!m || !m.worn || m.hr == null) { raw.push('awake'); return; }
    const win = []; for (let j = k - 300; j < k + 300; j += 60) if (has(mins, j) && mins[j].hr) win.push(mins[j].hr);
    const v = win.length > 2 ? pstdev(win) : 0, moving = m.motion != null && m.motion > mThr;
    if (moving || m.hr > p90) raw.push('awake'); else if (m.hr <= p30 && v < 2.5 && i < n * 0.66) raw.push('deep');
    else if (m.hr >= p60 && v >= 2.0 && i > 60) raw.push('rem'); else raw.push('light');
  });
  const sm = [];
  for (let i = 0; i < n; i++) {
    const w = raw.slice(Math.max(0, i - 2), i + 3); let bestS = null, bestK = null;
    for (const x of ['light', 'deep', 'rem', 'awake']) { const key = [w.filter(y => y === x).length, x === raw[i] ? 1 : 0]; if (bestK === null || key[0] > bestK[0] || (key[0] === bestK[0] && key[1] > bestK[1])) { bestK = key; bestS = x; } }
    sm.push(bestS);
  }
  const totals = {}, segs = [];
  sm.forEach((s, i) => { totals[s] = (totals[s] || 0) + 1; if (segs.length && segs[segs.length - 1][2] === s) segs[segs.length - 1][1] = ks[i] + 60; else segs.push([ks[i], ks[i] + 60, s]); });
  return [segs, totals];
}
const lin = (x, x0, x1) => x == null ? null : (x1 === x0 ? 100 : Math.max(0, Math.min(100, 100 * (x - x0) / (x1 - x0))));
function weighted(parts, W) { let num = 0, den = 0; for (const k of Object.keys(W)) { const v = parts[k]; if (v != null) { num += W[k] * v; den += W[k]; } } return den ? pyRound(num / den) : null; }
const SLEEP_W = { total: .35, efficiency: .10, restfulness: .10, rem: .15, deep: .15, latency: .05, timing: .10 };
const READY_W = { resting_hr: .15, hrv_balance: .20, recovery_index: .10, sleep: .20, sleep_balance: .15, previous_day: .10, activity_balance: .10, temperature: .10 };
const LABELS = { total: 'Total sleep', efficiency: 'Efficiency', restfulness: 'Restfulness', rem: 'REM sleep', deep: 'Deep sleep', latency: 'Fell asleep', timing: 'Timing', resting_hr: 'Resting heart rate', hrv_balance: 'HRV balance', recovery_index: 'Recovery index', sleep: "Last night's sleep", sleep_balance: 'Sleep balance', previous_day: 'Previous day activity', activity_balance: 'Activity balance', temperature: 'Body temperature' };
const readinessLabel = v => v == null ? null : v >= 85 ? 'Optimal' : v >= 70 ? 'Good' : v >= 60 ? 'Fair' : 'Pay attention';
const roundParts = parts => { const o = {}; for (const k of Object.keys(parts)) o[k] = parts[k] == null ? null : pyRound(parts[k]); return o; };
function sleepScore(sl, need) {
  if (!sl) return [null, {}];
  const asleep = sl.asleep_min, inbed = Math.max(1, sl.in_bed_min), stg = sl.stages;
  const parts = { total: lin(asleep / need, 0.5, 1.0), efficiency: lin(asleep / inbed, 0.70, 0.92), restfulness: lin((stg.awake || 0) / inbed, 0.20, 0.05), rem: lin((stg.rem || 0) / Math.max(asleep, 1), 0.05, 0.21), deep: lin((stg.deep || 0) / Math.max(asleep, 1), 0.04, 0.16) };
  const lat = sl.latency_min; parts.latency = lat == null ? null : (lat <= 20 ? 100 : lin(lat, 60, 20));
  const mid = new Date((sl.start + sl.end) / 2 * 1000); let mh = mid.getHours() + mid.getMinutes() / 60; if (mh > 14) mh -= 24;
  const off = (mh >= 1 && mh <= 4) ? 0 : Math.min(Math.abs(mh - 1), Math.abs(mh - 4)); parts.timing = Math.max(0, 100 - 25 * off);
  return [weighted(parts, SLEEP_W), roundParts(parts)];
}
function addSleepDetails(mins, s) {
  const first = (s.hypnogram || []).find(([a, b, st]) => st !== 'awake');
  s.latency_min = first ? Math.floor((first[0] - s.start) / 60) : null;
  let best = null, bestT = null;
  for (let w = s.start; w < s.end - 240; w += 60) { const v = []; for (let m = w; m < w + 300; m += 60) if (has(mins, m) && mins[m].hr) v.push(mins[m].hr); if (v.length >= 4) { const mv = mean(v); if (best === null || mv < best) { best = mv; bestT = w + 150; } } }
  s.lowest_hr = best === null ? null : pyRound(best); s.lowest_hr_at = bestT;
  s.lowest_hr_frac = bestT === null ? null : pyRound((bestT - s.start) / Math.max(1, s.end - s.start), 2);
}
function computeReadiness(merged, dk, need) {
  const rec = merged[dk], sl = rec.sleep, order = Object.keys(merged).sort(), i = order.indexOf(dk);
  const within = n => { const c = dkMinus(dk, n); return order.slice(0, i).filter(x => x >= c).map(x => merged[x]); };
  const prior60 = within(60), base = prior60.filter(p => p.rhr && p.hrv).slice(-30), parts = {};
  if (base.length >= 3 && rec.rhr) parts.resting_hr = Math.max(0, Math.min(100, 90 - 12 * (rec.rhr - mean(base.map(p => p.rhr)))));
  if (base.length >= 3 && rec.hrv) parts.hrv_balance = Math.max(0, Math.min(100, 90 + 200 * (rec.hrv / mean(base.map(p => p.hrv)) - 1)));
  if (sl && sl.lowest_hr_frac != null) parts.recovery_index = sl.lowest_hr_frac <= 0.5 ? 100 : lin(sl.lowest_hr_frac, 1.0, 0.5) * 0.7 + 30;
  parts.sleep = rec.sleep_score;
  const last14 = within(14).filter(p => p.sleep).concat(sl ? [rec] : []);
  if (last14.length >= 3) parts.sleep_balance = lin(mean(last14.map(p => p.sleep.asleep_min)) / need, 0.6, 0.95);
  const yday = merged[dkMinus(dk, 1)];
  if (yday && yday.strain != null && (yday.wear_min || 0) >= 360) { const s = yday.strain; parts.previous_day = (s >= 6 && s <= 15) ? 100 : (s < 6 ? 85 : lin(s, 21, 15) * 0.6 + 40); }
  const wk = within(7).filter(p => p.strain != null && (p.wear_min || 0) >= 360).map(p => p.strain), mo = within(28).filter(p => p.strain != null && (p.wear_min || 0) >= 360).map(p => p.strain);
  if (wk.length >= 3 && mo.length >= 7 && mean(mo) > 0) { const r = mean(wk) / mean(mo); parts.activity_balance = (r >= 0.8 && r <= 1.3) ? 100 : (r < 0.8 ? lin(r, 0.4, 0.8) : lin(r, 2.0, 1.3)); }
  const temp = { beta: true, tonight: null, baseline: null, deviation: null, baseline_nights: 0 };
  const tonight = (sl || {}).skin_temp, tbase = prior60.filter(p => p.sleep && p.sleep.skin_temp != null).map(p => p.sleep.skin_temp).slice(-30);
  temp.baseline_nights = tbase.length;
  if (tonight != null) { temp.tonight = tonight; if (tbase.length >= 3) { const b = mean(tbase), dev = pyRound(tonight - b, 2); temp.baseline = pyRound(b, 2); temp.deviation = dev; const d = dev < 0 ? Math.abs(dev) : dev * 1.25; parts.temperature = d <= 0.25 ? 100 : Math.max(20, 100 - 80 * (d - 0.25) / 0.85); } }
  const score = parts.sleep != null ? weighted(parts, READY_W) : null, got = roundParts(parts);
  const haveK = Object.keys(got).filter(k => got[k] != null), weakest = [...haveK].sort((a, b) => got[a] - got[b]).slice(0, 2);
  let strongest = null; for (const k of haveK) if (strongest === null || got[k] > got[strongest]) strongest = k;
  let msg = null;
  if (score != null) { const lab = readinessLabel(score), lo = weakest.filter(k => got[k] < 70).map(k => LABELS[k].toLowerCase());
    msg = (lab === 'Optimal' || lab === 'Good') ? `${lab} — you're ready to push today.` + (lo.length ? ` Watch your ${lo[0]}.` : '') : `${lab} — take it easier today; ` + (lo.length ? `held back by ${lo.join(' and ')}.` : 'prioritize recovery.'); }
  return { score, label: readinessLabel(score), contributors: got, weakest, strongest, message: msg, calibrating: base.length < 7, baseline_nights: base.length, temperature: temp };
}
function summarizeWindow(mins, s, e, rhr, hrmax, k) {
  const hr = [], mx = []; let t = 0;
  for (let m = s - s % 60; m < e; m += 60) if (has(mins, m)) { if (mins[m].hr) hr.push(mins[m].hr); if (mins[m].hrmax) mx.push(mins[m].hrmax); t += trimpMinute(mins[m].hr, rhr, hrmax); }
  const zones = [0, 0, 0, 0, 0]; for (const h of hr) { const x = (h - rhr) / Math.max(hrmax - rhr, 1); zones[x < 0.5 ? 0 : x < 0.6 ? 1 : x < 0.7 ? 2 : x < 0.8 ? 3 : 4]++; }
  return { avg_hr: hr.length ? pyRound(mean(hr)) : null, max_hr: mx.length ? Math.max(...mx) : null, strain: trimpToStrain(t, k), zone_min: zones };
}
function detectActivities(mins, baseRhr, hrmax, k, sleepMinutes, labels, nowSec) {
  const keys = Object.keys(mins).map(Number).sort((a, b) => a - b), bouts = []; let cur = null;
  for (const m of keys) { const r = mins[m]; const hot = r.worn && r.hr != null && !sleepMinutes.has(m) && (r.hr - baseRhr) / Math.max(hrmax - baseRhr, 1) >= 0.40;
    if (hot) { if (cur && m - cur[1] <= 240) cur[1] = m; else { if (cur) bouts.push(cur); cur = [m, m]; } } }
  if (cur) bouts.push(cur);
  labels = labels || {}; const tags = labels.auto || {}, manual = labels.manual || [], out = [];
  for (let [s, e] of bouts) { e += 60; if (e - s < 1200) continue;
    if (manual.some(mm => (mm.start || 0) <= s && (mm.end || nowSec) >= e)) continue;
    const id = 'auto-' + s, a = { id, start: s, end: e, auto: true, label: (tags[id] || {}).label || 'activity', note: (tags[id] || {}).note || '' };
    Object.assign(a, summarizeWindow(mins, s, e, baseRhr, hrmax, k)); out.push(a); }
  const lo = keys.length ? keys[0] : 0;
  for (const mm of manual) { const s = Math.floor(mm.start), e = Math.floor(mm.end || nowSec); if (e < lo) continue;
    const a = { id: mm.id, start: s, end: mm.end || null, auto: false, label: mm.label || 'activity', note: mm.note || '', running: !mm.end };
    Object.assign(a, summarizeWindow(mins, s, e, baseRhr, hrmax, k)); out.push(a); }
  out.sort((a, b) => b.start - a.start); return out.slice(0, 200);
}
function compute(rows, cfg, labels, prevDaily, now, prevActs, windowStart) {
  now = now || Date.now() / 1000; const hrmax = cfg.hr_max || 195, k = cfg.strain_k || 120, need = (cfg.sleep_need_h || 8) * 60;
  const mins = minuteTable(rows), mk = Object.keys(mins).map(Number);
  if (!mk.length) return { daily: prevDaily || [], activities: prevActs || [], recent: [] };
  const first = Math.min(...mk), last = Math.max(...mk), prevBy = {}; for (const r of prevDaily || []) prevBy[r.date] = r;
  const days = []; for (let d = localMidnight(windowStart == null ? first : Math.max(first, windowStart)); d <= last; d = nextMidnight(d)) days.push(d);
  const sleepMinutes = new Set(), daily = new Map();
  for (const d0 of days) {
    const d1 = nextMidnight(d0), dk = dateKey(d0); let worn = 0, any = false;
    for (let m = d0; m < d1; m += 60) if (has(mins, m)) { any = true; if (mins[m].worn) worn++; }
    if (!any) continue;
    const rec = { date: dk, wear_min: worn }, sl = detectSleep(mins, d0);
    if (sl) {
      const [segs, tot] = stageSleep(mins, sl); let asleep = 0; for (const s of Object.keys(tot)) if (s !== 'awake') asleep += tot[s];
      for (let m = sl.start; m < sl.end; m += 60) sleepMinutes.add(m);
      const shr = []; for (let m = sl.start; m < sl.end; m += 60) if (has(mins, m) && mins[m].hr) shr.push(mins[m].hr);
      const wins = []; for (let w = sl.start; w < sl.end; w += 300) { const rr = []; for (let m = w; m < w + 300; m += 60) if (has(mins, m)) rr.push(...mins[m].rr); const v = rmssd(rr); if (v) wins.push(v); }
      const five = []; for (let w = sl.start; w < sl.end - 240; w += 60) { const v = []; for (let m = w; m < w + 300; m += 60) if (has(mins, m) && mins[m].hr) v.push(mins[m].hr); if (v.length >= 4) five.push(mean(v)); }
      rec.sleep = { start: sl.start, end: sl.end, in_bed_min: Math.floor((sl.end - sl.start) / 60), asleep_min: asleep,
        stages: { awake: tot.awake || 0, light: tot.light || 0, deep: tot.deep || 0, rem: tot.rem || 0 }, hypnogram: segs,
        hr: shr.length ? pyRound(mean(shr), 1) : null, hrv: wins.length ? pyRound(median(wins), 1) : null, performance: pyRound(Math.min(1, asleep / need) * 100) };
      rec.rhr = five.length ? pyRound(pct(five, 10)) : null; rec.hrv = rec.sleep.hrv;
      const temps = []; for (let m = sl.start; m < sl.end; m += 60) if (has(mins, m) && mins[m].worn && mins[m].temp != null) temps.push(mins[m].temp);
      rec.sleep.skin_temp = temps.length >= 60 ? pyRound(median(temps), 2) : null;
      addSleepDetails(mins, rec.sleep); const [ss, sp] = sleepScore(rec.sleep, need); rec.sleep_score = ss; rec.sleep.score_parts = sp;
    } else {
      const five = [], ms = []; for (let m = d0; m < d1; m += 60) if (has(mins, m) && mins[m].hr) ms.push(m);
      for (const w of ms) { const v = []; for (let m = w; m < w + 300; m += 60) if (has(mins, m) && mins[m].hr) v.push(mins[m].hr); if (v.length >= 4) five.push(mean(v)); }
      rec.rhr = five.length ? pyRound(pct(five, 5)) : null; rec.hrv = null;
    }
    daily.set(d0, rec);
  }
  let rhrs = [...daily.values()].slice(-30).filter(r => r.rhr).map(r => r.rhr);
  if (!rhrs.length) rhrs = Object.values(prevBy).slice(-30).filter(r => r.rhr).map(r => r.rhr);
  const baseRhr = rhrs.length ? median(rhrs) : 60;
  for (const [d0, rec] of daily) {
    const d1 = nextMidnight(d0), rhr = rec.rhr || baseRhr; let t = 0; const hrs = [], mxs = [];
    for (let m = d0; m < d1; m += 60) if (has(mins, m)) { if (mins[m].worn && !sleepMinutes.has(m)) t += trimpMinute(mins[m].hr, rhr, hrmax); if (mins[m].hr) hrs.push(mins[m].hr); if (mins[m].hrmax) mxs.push(mins[m].hrmax); }
    rec.trimp = pyRound(t, 1); rec.strain = trimpToStrain(t, k); rec.hr_avg = hrs.length ? pyRound(mean(hrs)) : null; rec.hr_max = hrs.length ? pyRound(Math.max(...mxs)) : null;
  }
  const merged = Object.assign({}, prevBy); for (const r of daily.values()) merged[r.date] = r;
  const newDates = new Set([...daily.values()].map(r => r.date)), order = Object.keys(merged).sort();
  order.forEach((dk, i) => {
    if (!newDates.has(dk)) return; const rec = merged[dk], cutoff = dkMinus(dk, 60);
    const prior = order.slice(0, i).filter(x => x >= cutoff && merged[x].hrv && merged[x].rhr).map(x => merged[x]).slice(-30);
    rec.baseline_days = prior.length; rec.recovery_reliable = prior.length >= 14;
    if (prior.length < 4 || !rec.hrv || !rec.rhr) { rec.recovery = null; return; }
    const lh = prior.map(p => Math.log(p.hrv)), rh = prior.map(p => p.rhr);
    const zh = (Math.log(rec.hrv) - mean(lh)) / Math.max(pstdev(lh), 0.08), zr = (rec.rhr - mean(rh)) / Math.max(pstdev(rh), 1.5);
    const sp = ((rec.sleep || {}).performance ?? 70) / 100, c = 0.65 * zh - 0.35 * zr + 1.5 * (sp - 0.85);
    rec.recovery = pyRound(100 / (1 + Math.exp(-1.3 * (c + 0.25))));
  });
  for (const dk of [...newDates].sort()) merged[dk].readiness = computeReadiness(merged, dk, need);
  const ws = windowStart == null ? first : windowStart;
  const newActs = detectActivities(mins, baseRhr, hrmax, k, sleepMinutes, labels, now).filter(a => !(a.auto && a.start < ws));
  const newIds = new Set(newActs.map(a => a.id)), tags = (labels || {}).auto || {}, manualIds = new Set(((labels || {}).manual || []).map(m => m.id));
  let activities = [...newActs];
  for (let a of prevActs || []) {
    if (newIds.has(a.id) || a.start >= ws) continue; if (!a.auto && !manualIds.has(a.id)) continue;
    if (a.auto && tags[a.id]) a = Object.assign({}, a, { label: tags[a.id].label || a.label, note: tags[a.id].note || '' });
    if (!a.auto) { const m = labels.manual.find(x => x.id === a.id); a = Object.assign({}, a, { label: m.label || a.label, note: m.note || '' }); }
    activities.push(a);
  }
  activities.sort((a, b) => b.start - a.start); activities = activities.slice(0, 300);
  for (const r of daily.values()) r.activities = activities.filter(a => dateKey(a.start) === r.date).length;
  const outDaily = Object.keys(merged).sort().map(x => merged[x]).slice(-400);
  const recent = [], t1 = Math.floor(now) - Math.floor(now) % 300 + 300;
  for (let b = t1 - 86400; b < t1; b += 300) { const v = [], mx = []; for (let m = b; m < b + 300; m += 60) if (has(mins, m)) { if (mins[m].hr) v.push(mins[m].hr); if (mins[m].hrmax) mx.push(mins[m].hrmax); } recent.push([b, v.length ? pyRound(mean(v)) : null, mx.length ? Math.max(...mx) : null]); }
  return { daily: outDaily, activities, recent };
}

const ApexCore = { P, HARD_BLOCKED, ALLOWED, crc8, crc32, encodeFrame, buildCommand, cmdSetClock, cmdHistorical, cmdBroadcastHR, cmdHistoricalAck, Reassembler,
  parseHistory, parseBatteryEvent, parseHRMeasurement, compute, minuteTable, pyRound, localMidnight, dateKey,
  setWornMin: n => { WORN_MIN_SAMPLES = n; } };
if (typeof module !== 'undefined' && module.exports) module.exports = ApexCore; else root.ApexCore = ApexCore;
})(typeof self !== 'undefined' ? self : this);
