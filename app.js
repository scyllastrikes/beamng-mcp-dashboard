// ═══════════════════════════════════════════════════════════
//  BeamNG MCP Dashboard — app.js
//  Architecture:
//   • TELEMETRY QUEUE  — slow ~100ms, reads game state
//   • CONTROL QUEUE    — priority, fires immediately, bypasses telemetry
//  This ensures button presses are never delayed by a pending poll.
// ═══════════════════════════════════════════════════════════

const MCP_URL = '/mcp';
const TELEMETRY_INTERVAL = 50;
const ELECTRICS_INTERVAL = 100;
const CONTROL_TELEMETRY_COOLDOWN = 120;
const TELEMETRY_ERROR_BACKOFF = 1000;

// ── Damage calibration ─────────────────────────────────────
// BeamNG damage is in raw deformation energy units (joules-ish).
// ~0 = pristine, ~50_000_000 = totalled. We use a log scale.
const DMG_MAX_LOG = Math.log(50_000_000 + 1);
function damagePct(raw) {
  if (!raw || raw <= 0) return 0;
  return Math.min(100, Math.round((Math.log(raw + 1) / DMG_MAX_LOG) * 100));
}

// ── State ──────────────────────────────────────────────────
let playerVehicleId = null;
let speedUnit = 'km/h';
let isZeroGravity = false;
let maxGever = 0;
let currentPreset = 'freeroam';
let lastElectrics = null;

// Polling metrics
let pollTick = 0;
let pollHz = 0;
let lastHzTs = performance.now();

// Speed / G history
const HIST = 150;
const speedHistory = [];
const gTrail = []; const G_TRAIL = 60;

// ── Priority control queue ─────────────────────────────────
// Pending control calls accumulate while a telemetry poll is running.
// They flush immediately once the queue gets a turn.
let controlPending = [];   // [{event, value}]
let controlBusy = false;
let telemetryBusy = false;
let telemetryAbortController = null;
let telemetryTimer = null;
let lastPriorityCommandTs = 0;
let lastElectricsTs = 0;
let telemetryErrorStreak = 0;

// ── Util ────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
function toSpd(mps) { return mps * (speedUnit === 'km/h' ? 3.6 : 2.23694); }
function fmtTOD(t) {
  const m = Math.floor(t * 1440), h = Math.floor(m / 60), mn = m % 60;
  return `${(h%12||12)}:${String(mn).padStart(2,'0')} ${h>=12?'PM':'AM'}`;
}
function gearLbl(gi) { return gi === 0 ? 'N' : gi < 0 ? 'R' : String(gi); }

// ── MCP RPC ─────────────────────────────────────────────────
async function callMcp(tool, args = {}, options = {}) {
  const r = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    credentials: 'same-origin',
    signal: options.signal,
    body: JSON.stringify({ jsonrpc:'2.0', id: Date.now(), method:'tools/call', params:{ name:tool, arguments:args } })
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const d = await r.json();
  if (d.error) throw new Error(d.error.message);
  if (!d.result?.content?.[0]) return null;
  const txt = d.result.content[0].text;
  try { return JSON.parse(txt); } catch { return txt; }
}

function interruptTelemetry() {
  lastPriorityCommandTs = performance.now();
  if (telemetryAbortController) telemetryAbortController.abort();
}

function scheduleTelemetry(delay = TELEMETRY_INTERVAL) {
  clearTimeout(telemetryTimer);
  telemetryTimer = setTimeout(pollTelemetry, delay);
}

function priorityMcp(tool, args = {}) {
  interruptTelemetry();
  return callMcp(tool, args, { priority: 'high' });
}

// ── Control Queue (priority lane) ───────────────────────────
async function flushControls() {
  if (controlBusy || !controlPending.length || !playerVehicleId) return;
  controlBusy = true;
  interruptTelemetry();
  // Merge duplicates — keep last value per event
  const merged = {};
  for (const c of controlPending) merged[c.event] = c.value;
  controlPending = [];
  for (const [event, value] of Object.entries(merged)) {
    try {
      await callMcp('inject_input', { id: playerVehicleId, event, value: parseFloat(value), filter: 2 }, { priority: 'high' });
    } catch(e) { console.warn('ctrl err', e); }
  }
  controlBusy = false;
  // If more came in while we were flushing, go again
  if (controlPending.length) queueMicrotask(flushControls);
  scheduleTelemetry(0);
}

function inject(event, value) {
  controlPending.push({ event, value });
  // Non-blocking flush attempt
  flushControls();
}

// ── Connection UI ────────────────────────────────────────────
function setOnline(on) {
  const dot = $('conn-dot'), lbl = $('conn-lbl');
  dot.className = on ? 'conn-dot online' : 'conn-dot';
  lbl.className = on ? 'conn-lbl online' : 'conn-lbl';
  lbl.textContent = on ? 'ONLINE' : 'OFFLINE';
}
function showAlert(msg) { const s = $('alert-strip'); s.textContent = msg; s.classList.add('show'); }
function hideAlert() { $('alert-strip').classList.remove('show'); }

// ── Gauge helpers ─────────────────────────────────────────────
function setSpdRing(id, spd, maxSpd, totalLen) {
  const el = $(id); if (!el) return;
  const pct = Math.min(1, spd / maxSpd);
  el.style.strokeDashoffset = totalLen - pct * totalLen;
}
function setBar(id, pct) { const el = $(id); if (el) el.style.width = pct + '%'; }
function setText(id, txt) { const el = $(id); if (el) el.textContent = txt; }
function setHtml(id, html) { const el = $(id); if (el) el.innerHTML = html; }

function setRpmBar(barId, numId, redId, scaleIds, rpm, maxRpm) {
  const pct = Math.min(100, (rpm / (maxRpm || 7000)) * 100);
  const bar = $(barId);
  if (bar) {
    bar.style.width = pct + '%';
    // colour: green → orange → red
    if (pct < 70)      bar.style.background = 'linear-gradient(90deg, #22c060, #88ffaa)';
    else if (pct < 87) bar.style.background = 'linear-gradient(90deg, #e87722, #ffaa44)';
    else               bar.style.background = 'linear-gradient(90deg, #e83232, #ff7777)';
  }
  const num = $(numId);
  if (num) {
    num.textContent = Math.round(rpm).toLocaleString();
    num.style.color = pct >= 87 ? '#e83232' : pct >= 70 ? '#e87722' : '#e0e0e0';
  }
  // Redline marker position: covers top 13% (hardcoded redline at 87%)
  // Already positioned via CSS, nothing dynamic needed.
  if (scaleIds) {
    setText(scaleIds[0], Math.round(maxRpm / 2).toLocaleString());
    setText(scaleIds[1], Math.round(maxRpm).toLocaleString());
  }
}

function setSteering(barId, pctId, steer) {
  // steer: -1..1
  const bar = $(barId);
  if (bar) {
    const half = 50;
    if (steer >= 0) {
      bar.style.left  = half + '%';
      bar.style.width = (steer * half) + '%';
    } else {
      bar.style.left  = (half + steer * half) + '%';
      bar.style.width = (-steer * half) + '%';
    }
  }
  setText(pctId, steer.toFixed(2));
}

function setIndicator(id, on, cls) {
  const el = $(id); if (!el) return;
  el.className = on ? `ind ${cls}` : 'ind';
}

// ── G-Force Canvas ────────────────────────────────────────────
function drawGforceCanvas(canvasId, gLat, gLong) {
  const canvas = $(canvasId); if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const cx = W/2, cy = H/2, scale = (W/2) / 2.5;

  ctx.clearRect(0, 0, W, H);

  // Background rings
  [0.5, 1, 1.5, 2, 2.5].forEach(g => {
    ctx.beginPath();
    ctx.arc(cx, cy, g * scale, 0, Math.PI*2);
    ctx.strokeStyle = g === 1 ? 'rgba(232,119,34,0.25)' : 'rgba(255,255,255,0.06)';
    ctx.lineWidth = g === 1 ? 1.5 : 1;
    ctx.stroke();
  });
  // Crosshairs
  ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(W, cy); ctx.stroke();

  // Trail
  gTrail.push({ x: gLat, y: gLong });
  if (gTrail.length > G_TRAIL) gTrail.shift();

  for (let i = 1; i < gTrail.length; i++) {
    const a = i / gTrail.length;
    ctx.beginPath();
    ctx.strokeStyle = `rgba(232,119,34,${a * 0.55})`;
    ctx.lineWidth = 2;
    ctx.moveTo(cx + gTrail[i-1].x * scale, cy - gTrail[i-1].y * scale);
    ctx.lineTo(cx + gTrail[i].x   * scale, cy - gTrail[i].y   * scale);
    ctx.stroke();
  }

  // Current dot
  const dx = cx + gLat * scale, dy = cy - gLong * scale;
  ctx.beginPath(); ctx.arc(dx, dy, 6, 0, Math.PI*2);
  ctx.fillStyle = 'rgba(232,119,34,0.2)'; ctx.fill();
  ctx.beginPath(); ctx.arc(dx, dy, 3, 0, Math.PI*2);
  ctx.fillStyle = '#e87722';
  ctx.shadowBlur = 10; ctx.shadowColor = '#e87722';
  ctx.fill(); ctx.shadowBlur = 0;
}

// ── Speed Chart ───────────────────────────────────────────────
function drawSpeedChart(canvasId) {
  const canvas = $(canvasId); if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  if (canvas.width !== Math.floor(rect.width)) canvas.width = Math.floor(rect.width);
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (speedHistory.length < 2) return;

  const maxV = Math.max(...speedHistory, 10);
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, 'rgba(232,119,34,0.3)');
  grad.addColorStop(1, 'rgba(232,119,34,0)');

  ctx.beginPath();
  speedHistory.forEach((v, i) => {
    const x = (i / (HIST-1)) * W;
    const y = H - (v / maxV) * H * 0.9 - 2;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();

  ctx.beginPath();
  speedHistory.forEach((v, i) => {
    const x = (i / (HIST-1)) * W;
    const y = H - (v / maxV) * H * 0.9 - 2;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#e87722'; ctx.lineWidth = 2;
  ctx.shadowBlur = 5; ctx.shadowColor = '#e87722';
  ctx.stroke(); ctx.shadowBlur = 0;
}

// ── Update all preset panels with latest data ─────────────────
function updateAllPanels(status, elec) {
  if (!status?.vehicle) {
    showAlert('No vehicle detected — spawn a vehicle in BeamNG');
    playerVehicleId = null; setText('hdr-jbeam', '—');
    return;
  }
  hideAlert();
  const v = status.vehicle;
  playerVehicleId = v.id;

  const maxSpd = speedUnit === 'km/h' ? 260 : 160;
  const spd    = Math.round(toSpd(v.speed || 0));
  const lvl    = (status.level?.split('/').slice(-2,-1)[0] || '—').replace(/_/g,' ');

  // Header
  setText('hdr-jbeam', v.jbeam?.toUpperCase() || '—');
  setText('hdr-level', lvl.toUpperCase());

  // Speed rings (all presets)
  setSpdRing('speed-ring',   spd, maxSpd, 534);
  setSpdRing('speed-ring-r', spd, maxSpd, 534);
  setSpdRing('speed-ring-d', spd, maxSpd, 534);
  // Minimal (bigger ring, 785 total)
  setSpdRing('speed-ring-m', spd, maxSpd, 785);

  setText('speed-number', spd); setText('speed-unit-lbl', speedUnit);
  setText('speed-number-r', spd); setText('speed-unit-r', speedUnit);
  setText('speed-number-d', spd); setText('speed-unit-d', speedUnit);
  setText('speed-number-m', spd); setText('speed-unit-m', speedUnit);
  setText('spd-chaos', spd);

  speedHistory.push(spd);
  if (speedHistory.length > HIST) speedHistory.shift();
  ['speed-chart','speed-chart-r','speed-chart-d'].forEach(drawSpeedChart);

  // Physics buttons
  const running = status.sim?.physicsRunning;
  ['btn-phys-resume','btn-phys-resume-c'].forEach(id => {
    const el = $(id); if(el) el.className = running ? 'pbtn pbtn-on' : 'pbtn';
  });
  ['btn-phys-pause','btn-phys-pause-c'].forEach(id => {
    const el = $(id); if(el) el.className = !running ? 'pbtn pbtn-on' : 'pbtn';
  });

  // Electrics block
  if (!elec) return;
  lastElectrics = elec;

  // RPM (all instances)
  const rpm = elec.rpm || 0, maxRpm = elec.maxrpm || 7000;
  setRpmBar('rpm-bar','rpm-value','rpm-redline-marker',['dtacho-mid','dtacho-max'], rpm, maxRpm);
  setRpmBar('rpm-bar-r','rpm-value-r','rpm-redline-r', null, rpm, maxRpm);
  setRpmBar('rpm-bar-d','rpm-value-d','rpm-redline-d', null, rpm, maxRpm);
  setText('rpm-chaos', Math.round(rpm).toLocaleString());

  // Gear
  const gl = gearLbl(elec.gearIndex ?? 0);
  ['gear-display','gear-display-r','gear-display-m','gear-chaos'].forEach(id => setText(id, gl));

  // Boost (psi)
  const psi = ((elec.turboBoost || 0) * 0.145038).toFixed(1);
  setHtml('boost-display', `${psi} <span class="unit">psi</span>`);

  // Temps
  setHtml('oil-temp',   `${Math.round(elec.oiltemp || 0)} <span class="unit">°C</span>`);
  setHtml('water-temp', `${Math.round(elec.watertemp || 0)} <span class="unit">°C</span>`);

  // ODO
  const odo = ((elec.odometer || 0) / 1000).toFixed(1);
  setHtml('info-odo', `${odo} <span class="unit">km</span>`);

  // Alt
  setText('info-alt', `${Math.round(elec.altitude || 0)}m`);

  // Wheel / Air speed
  setText('whl-speed', Math.round(toSpd(elec.wheelspeed || 0)));
  setText('air-speed',  Math.round(toSpd(elec.airspeed  || 0)));

  // Engine status
  const engEl = $('eng-status');
  if (engEl) { engEl.textContent = elec.engineRunning ? 'RUNNING' : 'OFF'; engEl.className = 'estat-val ' + (elec.engineRunning ? 'eng-on' : 'eng-off'); }

  // Fuel
  const fuelPct = Math.round((elec.fuel || 0) * 100);
  setBar('bar-fuel', fuelPct); setText('pct-fuel', fuelPct + '%');
  setBar('bar-fuel-r', fuelPct); setText('pct-fuel-r', fuelPct + '%');

  // Damage (log scale)
  const dmgPct = damagePct(v.damage);
  setBar('bar-damage', dmgPct); setText('pct-damage', dmgPct + '%');
  setBar('bar-damage-r', dmgPct); setText('pct-damage-r', dmgPct + '%');
  setText('dmg-chaos', dmgPct + '%');

  // Input bars
  const thr = Math.round((elec.throttle || 0) * 100);
  const brk = Math.round((elec.brake    || 0) * 100);
  const clt = Math.round((1 - (elec.clutchRatio ?? 1)) * 100);
  const str = elec.steering || 0;

  ['bar-throttle','bar-throttle-r','bar-throttle-d','bar-throttle-m'].forEach(id => setBar(id, thr));
  ['pct-throttle','pct-throttle-r','pct-throttle-d'].forEach(id => setText(id, thr + '%'));
  ['bar-brake','bar-brake-r','bar-brake-d','bar-brake-m'].forEach(id => setBar(id, brk));
  ['pct-brake','pct-brake-r','pct-brake-d'].forEach(id => setText(id, brk + '%'));
  setBar('bar-clutch', clt); setText('pct-clutch', clt + '%');

  setSteering('bar-steering',   'pct-steering',   str);
  setSteering('bar-steering-d', 'pct-steering-d', str);

  // G-force
  const gLat  =  (elec.accYSmooth || 0) / 9.81;
  const gLong =  (elec.accXSmooth || 0) / 9.81;
  const gVert = ((elec.accZSmooth || 0) + 9.81) / 9.81;
  const gTot  = Math.sqrt(gLat*gLat + gLong*gLong + gVert*gVert);
  if (gTot > maxGever) maxGever = gTot;

  const gFmt = g => g.toFixed(2) + ' g';
  setText('g-lateral',    gFmt(gLat));  setText('g-lateral-r',  gFmt(gLat));  setText('g-lateral-d',  gFmt(gLat));
  setText('g-long',       gFmt(gLong)); setText('g-long-r',     gFmt(gLong)); setText('g-long-d',     gFmt(gLong));
  setText('g-vert',       gFmt(gVert));
  setText('g-max',        gFmt(maxGever)); setText('g-max-r', gFmt(maxGever)); setText('g-max-d', gFmt(maxGever));

  // G canvas
  drawGforceCanvas('gforce-canvas',   gLat, gLong);
  drawGforceCanvas('gforce-canvas-r', gLat, gLong);
  drawGforceCanvas('gforce-canvas-d', gLat, gLong);

  // Indicators
  const ind = (id, on, cls) => setIndicator(id, on, cls);
  const absA = !!elec.absActive, tcsA = !!elec.tcsActive, escA = !!elec.escActive;
  const ign = !!elec.ignition, pk = !!elec.parkingbrake, chk = !!elec.checkengine, rev = (elec.gearIndex||0) < 0;

  ['abs','abs-r','abs-d'].forEach(s => ind('ind-'+s, absA, 'warn'));
  ['tcs','tcs-r','tcs-d'].forEach(s => ind('ind-'+s, tcsA, 'warn'));
  ['esc','esc-r','esc-d'].forEach(s => ind('ind-'+s, escA, 'warn'));
  ind('ind-ign', ign, 'ok'); ind('ind-pk', pk, 'warn'); ind('ind-pk-r', pk, 'warn');
  ind('ind-chk', chk, 'danger'); ind('ind-rev', rev, 'ok'); ind('ind-rev-r', rev, 'ok');

  // Debug view
  if (currentPreset === 'debug') updateDebug(status, elec);
}

// ── Debug view ────────────────────────────────────────────────
function updateDebug(status, elec) {
  const tbody = $('debug-tbody');
  if (!tbody || !elec) return;
  const entries = Object.entries(elec);
  const half = Math.ceil(entries.length / 2);
  let html = '';
  for (let i = 0; i < half; i++) {
    const [k1,v1] = entries[i];
    const [k2,v2] = entries[i + half] || ['',''];
    const fmt = v => typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(4)) : String(v);
    html += `<tr><td class="k">${k1}</td><td class="v">${fmt(v1)}</td><td class="k">${k2}</td><td class="v">${k2?fmt(v2):''}</td></tr>`;
  }
  tbody.innerHTML = html;
  const pre = $('debug-status-pre');
  if (pre) pre.textContent = JSON.stringify(status, null, 2);
}

// ── Telemetry Poll (runs every ~80ms) ────────────────────────
async function pollTelemetry() {
  if (telemetryBusy) return;
  const sincePriority = performance.now() - lastPriorityCommandTs;
  if (sincePriority < CONTROL_TELEMETRY_COOLDOWN) {
    scheduleTelemetry(CONTROL_TELEMETRY_COOLDOWN - sincePriority);
    return;
  }
  telemetryBusy = true;
  telemetryAbortController = new AbortController();
  try {
    const telemetryNow = performance.now();
    const needElectrics = !!playerVehicleId && (telemetryNow - lastElectricsTs >= ELECTRICS_INTERVAL || !lastElectrics);
    const [status, elec] = await Promise.all([
      callMcp('get_status', {}, { signal: telemetryAbortController.signal }),
      needElectrics ? callMcp('get_electrics', { id: playerVehicleId }, { signal: telemetryAbortController.signal }) : Promise.resolve(lastElectrics)
    ]);
    telemetryErrorStreak = 0;
    if (needElectrics) lastElectricsTs = telemetryNow;
    setOnline(true);
    updateAllPanels(status, elec);

    // Hz counter
    pollTick++;
    const hzNow = performance.now();
    if (hzNow - lastHzTs >= 1000) {
      setText('poll-rate', pollTick);
      pollTick = 0; lastHzTs = hzNow;
    }
  } catch(e) {
    if (e?.name === 'AbortError') return;
    telemetryErrorStreak = Math.min(5, telemetryErrorStreak + 1);
    setOnline(false);
    showAlert('Connection lost — make sure BeamNG is running with the MCP mod');
    console.error('poll:', e);
  } finally {
    telemetryBusy = false;
    telemetryAbortController = null;
    const delay = telemetryErrorStreak ? TELEMETRY_ERROR_BACKOFF : TELEMETRY_INTERVAL;
    scheduleTelemetry(delay);
  }
}

// Start adaptive polling loop with a fast status cadence and slower electrics updates.
scheduleTelemetry(0);

// ── Preset Tabs ───────────────────────────────────────────────
document.querySelectorAll('.ptab').forEach(tab => {
  tab.addEventListener('click', () => {
    const preset = tab.dataset.preset;
    document.querySelectorAll('.ptab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.preset-view').forEach(v => v.classList.remove('active'));
    tab.classList.add('active');
    $(`view-${preset}`)?.classList.add('active');
    currentPreset = preset;
    maxGever = 0; // reset max-g per preset switch
  });
});

// ── Unit Toggle ───────────────────────────────────────────────
$('toggle-unit-btn').addEventListener('click', () => {
  speedUnit = speedUnit === 'km/h' ? 'mph' : 'km/h';
  $('toggle-unit-btn').textContent = speedUnit.toUpperCase();
});

// ── Keyboard Controls (WASD / Arrows) ────────────────────────
const keysHeld = {};
window.addEventListener('keydown', e => {
  if (['INPUT','SELECT','TEXTAREA'].includes(document.activeElement.tagName)) return;
  const k = e.key.toLowerCase();
  if (keysHeld[k]) return;
  keysHeld[k] = true;
  if (k === 'w' || k === 'arrowup')    { [$('ctrl-up'),$('ctrl-up-r')].forEach(b=>b?.classList.add('active'));    inject('throttle', 1.0); }
  if (k === 's' || k === 'arrowdown')  { [$('ctrl-down'),$('ctrl-down-r')].forEach(b=>b?.classList.add('active'));  inject('brake', 1.0); }
  if (k === 'a' || k === 'arrowleft')  { [$('ctrl-left'),$('ctrl-left-r')].forEach(b=>b?.classList.add('active'));  inject('steering', -1.0); }
  if (k === 'd' || k === 'arrowright') { [$('ctrl-right'),$('ctrl-right-r')].forEach(b=>b?.classList.add('active')); inject('steering', 1.0); }
});
window.addEventListener('keyup', e => {
  const k = e.key.toLowerCase();
  keysHeld[k] = false;
  if (k === 'w' || k === 'arrowup')    { [$('ctrl-up'),$('ctrl-up-r')].forEach(b=>b?.classList.remove('active'));    inject('throttle', 0); }
  if (k === 's' || k === 'arrowdown')  { [$('ctrl-down'),$('ctrl-down-r')].forEach(b=>b?.classList.remove('active'));  inject('brake', 0); }
  if (k === 'a' || k === 'arrowleft')  {
    [$('ctrl-left'),$('ctrl-left-r')].forEach(b=>b?.classList.remove('active'));
    if (!keysHeld['d'] && !keysHeld['arrowright']) inject('steering', 0);
  }
  if (k === 'd' || k === 'arrowright') {
    [$('ctrl-right'),$('ctrl-right-r')].forEach(b=>b?.classList.remove('active'));
    if (!keysHeld['a'] && !keysHeld['arrowleft']) inject('steering', 0);
  }
});

// ── Mouse Keypad ──────────────────────────────────────────────
function bindPad(ids, event, activeVal, idleVal) {
  ids.forEach(id => {
    const btn = $(id); if (!btn) return;
    const on  = () => { btn.classList.add('active');    inject(event, activeVal); };
    const off = () => { btn.classList.remove('active'); inject(event, idleVal); };
    btn.addEventListener('mousedown',  on);
    btn.addEventListener('mouseup',    off);
    btn.addEventListener('mouseleave', off);
    btn.addEventListener('touchstart', e => { e.preventDefault(); on(); });
    btn.addEventListener('touchend',   e => { e.preventDefault(); off(); });
  });
}
bindPad(['ctrl-up',   'ctrl-up-r'],    'throttle',  1.0, 0.0);
bindPad(['ctrl-down', 'ctrl-down-r'],  'brake',     1.0, 0.0);
bindPad(['ctrl-left', 'ctrl-left-r'],  'steering', -1.0, 0.0);
bindPad(['ctrl-right','ctrl-right-r'], 'steering',  1.0, 0.0);

// ── Sliders ───────────────────────────────────────────────────
function bindThrottleSlider(sliderId, lblId) {
  $(sliderId)?.addEventListener('input', e => {
    const v = parseFloat(e.target.value);
    setText(lblId, Math.round(v*100)+'%');
    inject('throttle', v);
  });
}
function bindSteerSlider(sliderId, lblId) {
  $(sliderId)?.addEventListener('input', e => {
    const v = parseFloat(e.target.value);
    setText(lblId, v.toFixed(2));
    inject('steering', v);
  });
}
bindThrottleSlider('slider-throttle',   'lbl-throttle');
bindThrottleSlider('slider-throttle-r', 'lbl-throttle-r');
bindSteerSlider('slider-steering',   'lbl-steering');
bindSteerSlider('slider-steering-r', 'lbl-steering-r');

// ── Actions ───────────────────────────────────────────────────
function bindAction(ids, fn) {
  ids.forEach(id => $(id)?.addEventListener('click', fn));
}
bindAction(['btn-handbrake'], async () => { inject('parkingbrake', 1); setTimeout(()=>inject('parkingbrake', 0), 200); });
bindAction(['btn-recover','btn-recover-c','btn-recover-d'], async () => { if(playerVehicleId) priorityMcp('recover_vehicle',{id:playerVehicleId}).catch(()=>{}); });
bindAction(['btn-repair','btn-repair-c'], async () => { if(playerVehicleId) priorityMcp('reset_vehicle',{id:playerVehicleId}).catch(()=>{}); });
bindAction(['btn-horn'], async () => { inject('horn', 1); setTimeout(()=>inject('horn', 0), 600); });
bindAction(['btn-handbrake-d'], async () => { inject('parkingbrake', 1); setTimeout(()=>inject('parkingbrake', 0), 200); });

bindAction(['btn-estop','btn-estop-r','btn-estop-c'], async () => {
  try {
    await priorityMcp('set_ai', { mode: 'disabled', id: playerVehicleId });
    inject('throttle', 0); inject('brake', 1); inject('parkingbrake', 1); inject('steering', 0);
    await priorityMcp('pause_physics');
    ['slider-throttle','slider-throttle-r'].forEach(id => { const el=$(id); if(el) el.value=0; });
    ['lbl-throttle','lbl-throttle-r'].forEach(id => setText(id,'0%'));
  } catch(e) { console.error(e); }
});

// ── AI ────────────────────────────────────────────────────────
$('btn-apply-ai')?.addEventListener('click', async () => {
  const mode = $('ai-mode')?.value, spd = parseFloat($('ai-speed')?.value||80)/3.6;
  const agg  = parseFloat($('ai-aggression')?.value||0.8), tid = parseInt($('ai-target')?.value)||null;
  const args = { id: playerVehicleId, mode };
  if (mode !== 'disabled') { args.targetSpeed = spd; args.speedMode = 'set'; args.aggression = agg; if(tid) args.targetObjectID = tid; }
  priorityMcp('set_ai', args).catch(console.error);
});
$('ai-aggression')?.addEventListener('input', e => setText('lbl-aggression', parseFloat(e.target.value).toFixed(2)));

// ── Physics ───────────────────────────────────────────────────
bindAction(['btn-phys-pause','btn-phys-pause-c'],   async () => priorityMcp('pause_physics').catch(()=>{}));
bindAction(['btn-phys-resume','btn-phys-resume-c'], async () => priorityMcp('resume_physics').catch(()=>{}));

function bindTimescale(sliderId, lblId, resetId) {
  $(sliderId)?.addEventListener('input', e => {
    const s = parseFloat(e.target.value);
    setText(lblId, s.toFixed(2)+'×');
    priorityMcp('set_simulation_speed', { scale: s }).catch(()=>{});
  });
  $(resetId)?.addEventListener('click', () => {
    const el = $(sliderId); if(el) el.value = 1;
    setText(lblId, '1.00×');
    priorityMcp('set_simulation_speed', { scale: 1 }).catch(()=>{});
  });
}
bindTimescale('slider-timescale','lbl-timescale','btn-reset-timescale');
bindTimescale('slider-timescale-c','lbl-timescale-c','btn-reset-timescale-c');

$('slider-timeofday')?.addEventListener('input', e => {
  const t = parseFloat(e.target.value);
  setText('lbl-timeofday', fmtTOD(t));
  priorityMcp('set_time_of_day', { time: t }).catch(()=>{});
});
document.querySelectorAll('.tod-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const t = parseFloat(btn.dataset.time);
    const sl = $('slider-timeofday'); if(sl) sl.value = t;
    setText('lbl-timeofday', fmtTOD(t));
    priorityMcp('set_time_of_day', { time: t }).catch(()=>{});
  });
});

// ── Chaos Engine ──────────────────────────────────────────────
$('btn-superjump')?.addEventListener('click', async () => {
  try {
    const p = await callMcp('get_position', { id: playerVehicleId });
    if (p?.pos) {
      await callMcp('set_position', { id: playerVehicleId, pos:{x:p.pos.x,y:p.pos.y,z:p.pos.z+20}, rot:p.rot });
      callMcp('run_lua', { code: `local v=be:getObjectByID(${playerVehicleId});if v then v:setLinearVelocity(v:getLinearVelocity()+vec3(0,0,25))end` });
    }
  } catch(e) {}
});
$('btn-tornado')?.addEventListener('click', () => {
  callMcp('run_lua', { code:`local v=be:getObjectByID(${playerVehicleId});if v then v:setAngularVelocity(vec3(0,0,30))end` }).catch(()=>{});
});
$('btn-explosion')?.addEventListener('click', () => {
  callMcp('run_lua', { code:`local v=be:getObjectByID(${playerVehicleId});if v then v:setLinearVelocity(v:getLinearVelocity()+vec3(math.random(-18,18),math.random(-18,18),42))end` }).catch(()=>{});
});
$('btn-flip')?.addEventListener('click', () => {
  callMcp('run_lua', { code:`local v=be:getObjectByID(${playerVehicleId});if v then v:setAngularVelocity(vec3(22,0,0))end` }).catch(()=>{});
});
$('btn-anvil')?.addEventListener('click', () => {
  const code=`local p=be:getObjectByID(${playerVehicleId});if p then local pos=p:getPosition();pos.z=pos.z+18;core_vehicles.spawnNewVehicle("pickup",{pos=pos,rot=p:getRotation()})end`;
  callMcp('run_lua', { code }).catch(()=>{});
});
$('btn-lowgrav')?.addEventListener('click', function() {
  isZeroGravity = !isZeroGravity;
  callMcp('run_lua', { code:`core_environment.setGravity(${isZeroGravity?0.5:-9.81})` }).catch(()=>{});
  this.style.borderColor = isZeroGravity ? '#22a0e8' : '';
});
