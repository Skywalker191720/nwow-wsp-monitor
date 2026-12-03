// NWOW WSP E-Bike Telemetry, GPS & SLA Charging Monitor (v2.0.1)
// Specs: 1500W Motor | 72V 32Ah Lead-Acid (SLA) | 80.00V Full Charge | 72.00V ~50% SLA | 8.50h (8½h) from 72V to 80V+

const APP_VERSION = '2.0.1';
const STORAGE_KEY_V2_0_1 = 'nwow_wsp_monitor_v2_0_1';
const STORAGE_KEY_V2 = 'nwow_wsp_monitor_v2';
const STORAGE_KEY_V1 = 'nwow_wsp_monitor_v1';

const defaultState = {
  version: APP_VERSION,
  odometer: 400.00,
  trips: [],
  chargeClock: null,
  mapPin: { xRatio: 0.72, yRatio: 0.34, lat: null, lon: null }
};

let state = loadAndMigrateState();

// GPS State
let gpsWatchId = null;
let gpsTimerInterval = null;
let gpsActive = false;
let gpsPaused = false;
let gpsDistanceKm = 0;
let gpsElapsedSec = 0;
let lastCoords = null;
let currentCoords = null;
let trackPoints = [];
let clockTickInterval = null;

function fmt2(num, decimals = 2) {
  const n = parseFloat(num);
  if (isNaN(n)) return (0).toFixed(decimals);
  return n.toFixed(decimals);
}

// --- Storage & Migration (v1 / v2 -> v2.0.1) ---
function loadAndMigrateState() {
  try {
    const v201Raw = localStorage.getItem(STORAGE_KEY_V2_0_1);
    if (v201Raw) {
      const parsed = JSON.parse(v201Raw);
      return {
        ...defaultState,
        ...parsed,
        odometer: typeof parsed.odometer === 'number' ? parseFloat(parsed.odometer.toFixed(2)) : 400.00,
        version: APP_VERSION
      };
    }
    const v2Raw = localStorage.getItem(STORAGE_KEY_V2);
    if (v2Raw) {
      const v2 = JSON.parse(v2Raw);
      const migrated = {
        ...defaultState,
        odometer: typeof v2.odometer === 'number' ? parseFloat(v2.odometer.toFixed(2)) : 400.00,
        trips: Array.isArray(v2.trips) ? v2.trips : [],
        chargeClock: v2.chargeClock || null,
        version: APP_VERSION
      };
      localStorage.setItem(STORAGE_KEY_V2_0_1, JSON.stringify(migrated));
      return migrated;
    }
    const v1Raw = localStorage.getItem(STORAGE_KEY_V1);
    if (v1Raw) {
      const v1 = JSON.parse(v1Raw);
      const migrated = {
        ...defaultState,
        odometer: typeof v1.odometer === 'number' ? parseFloat(v1.odometer.toFixed(2)) : 400.00,
        trips: Array.isArray(v1.trips) ? v1.trips : [],
        version: APP_VERSION
      };
      localStorage.setItem(STORAGE_KEY_V2_0_1, JSON.stringify(migrated));
      return migrated;
    }
  } catch (e) {
    console.warn('State load warning:', e);
  }
  return { ...defaultState };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY_V2_0_1, JSON.stringify(state));
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

// --- Sound Alarm via Web Audio API ---
function playAlarmTone(urgent = false) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = urgent ? 'sawtooth' : 'triangle';
    osc.frequency.setValueAtTime(urgent ? 980 : 740, ctx.currentTime);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (urgent ? 0.9 : 0.6));
  } catch (e) {
    // Ignore audio errors if blocked
  }
}

async function sendAlertNotification(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        const reg = await navigator.serviceWorker.ready;
        await reg.showNotification(title, {
          body,
          icon: './icons/icon-192.png',
          vibrate: [250, 120, 250]
        });
        return;
      }
      new Notification(title, { body, icon: './icons/icon-192.png' });
    } catch (e) {
      showToast(`${title}: ${body}`);
    }
  } else {
    showToast(`${title}: ${body}`);
  }
}

// --- SLA 72V Voltage Curve (80.00V = 100.00%, 72.00V = 50.00%, 63.00V = 0.00%) ---
function estimateSlaPercentExact(voltage) {
  const v = parseFloat(voltage);
  if (isNaN(v)) return 0;
  if (v >= 80.0) return 100;
  if (v <= 63.0) return 0;
  if (v >= 72.0) {
    return 50 + ((v - 72.0) / 8.0) * 50;
  }
  return ((v - 63.0) / 9.0) * 50;
}

// 8.50 hrs (8½ hrs) benchmark from 72.00V to full charge (80.00V+)
function estimateChargeHoursFromRestedVolt(restedVolt) {
  const v = parseFloat(restedVolt);
  if (isNaN(v)) return 8.50;
  if (v >= 80.0) return 0.50;
  if (Math.abs(v - 72.0) < 0.001) return 8.50;
  // Linearized around 8.50h at 72.00V toward 80.00V (8.00V span -> 8.50h / 8.00V = 1.0625 h/V)
  const hours = ((80.0 - v) / 8.0) * 8.50;
  return parseFloat(Math.min(12.00, Math.max(0.50, hours)).toFixed(2));
}

function getAvgVoltageDropPerKm() {
  let totalDrop = 0;
  let effKm = 0;
  state.trips.forEach((t) => {
    const drop = parseFloat(t.beforeVolt) - parseFloat(t.afterVolt);
    const dist = parseFloat(t.distance);
    if (dist > 0 && drop > 0) {
      totalDrop += drop;
      effKm += dist;
    }
  });
  return effKm > 0 ? totalDrop / effKm : 0.22;
}

function getSpeedFactorForMode(mode) {
  if (String(mode) === '1') return 0.85;
  if (String(mode) === '3') return 1.22;
  return 1.00;
}

// --- Populate Dropdowns ---
function populateDropdowns() {
  const beforeSelect = document.getElementById('beforeVolt');
  const afterSelect = document.getElementById('afterVolt');
  const restedChargeSelect = document.getElementById('restedChargeVolt');

  // Unrested (80.00V–84.00V+) and standard SLA voltages in 0.50V steps
  const voltOptions = [];
  for (let v = 84.0; v >= 63.0; v -= 0.5) {
    const tag = v > 80.0 ? ' (Unrested 80V+)' : '';
    voltOptions.push(`<option value="${v.toFixed(2)}">${v.toFixed(2)}V${tag}</option>`);
  }
  const voltHtml = voltOptions.join('');
  beforeSelect.innerHTML = voltHtml;
  afterSelect.innerHTML = voltHtml;

  // Rested charge input options (63.00V to 80.00V, with 72.00V = 8.50h benchmark)
  const restedOptions = [];
  for (let v = 80.0; v >= 63.0; v -= 0.5) {
    const note = Math.abs(v - 72.0) < 0.01 ? ' (8.50h Full)' : '';
    restedOptions.push(`<option value="${v.toFixed(2)}">${v.toFixed(2)}V${note}</option>`);
  }
  restedChargeSelect.innerHTML = restedOptions.join('');

  beforeSelect.value = '79.00';
  afterSelect.value = '75.00';
  restedChargeSelect.value = '72.00';

  // Distance dropdown covering 0.10 to 0.90, 1.10 to 1.90 ... up to 100.10 to 100.90 + whole km
  const distSelect = document.getElementById('distDropdown');
  let distHtml = `<option value="custom">Exact 2-Decimal / GPS (km)</option>`;

  const addRange = (startWhole, endWhole) => {
    for (let w = startWhole; w <= endWhole; w++) {
      if (w > 0) {
        distHtml += `<option value="${w.toFixed(2)}">${w.toFixed(2)} km</option>`;
      }
      for (let d = 1; d <= 9; d++) {
        const val = parseFloat((w + d / 10).toFixed(2));
        distHtml += `<option value="${val.toFixed(2)}">${val.toFixed(2)} km</option>`;
      }
    }
  };

  addRange(0, 10);
  [15, 20, 25, 30, 40, 50, 75, 100].forEach((w) => {
    for (let d = 1; d <= 9; d++) {
      const val = parseFloat((w + d / 10).toFixed(2));
      distHtml += `<option value="${val.toFixed(2)}">${val.toFixed(2)} km</option>`;
    }
  });

  distSelect.innerHTML = distHtml;
  distSelect.value = '1.10';
  document.getElementById('customDistInput').value = '1.10';
}

function getSelectedDistance() {
  const sel = document.getElementById('distDropdown').value;
  if (sel === 'custom') {
    const val = parseFloat(document.getElementById('customDistInput').value);
    return isNaN(val) ? 0 : parseFloat(val.toFixed(2));
  }
  return parseFloat(parseFloat(sel).toFixed(2)) || 0;
}

function updateLiveFormHints() {
  const bV = parseFloat(document.getElementById('beforeVolt').value);
  const aV = parseFloat(document.getElementById('afterVolt').value);
  const odo = parseFloat(document.getElementById('currentOdo').value) || 0;
  const dist = getSelectedDistance();

  document.getElementById('beforeSocHint').textContent =
    `SLA Est: ${fmt2(estimateSlaPercentExact(bV))}%${bV > 80 ? ' (Unrested 80.00V+)' : ''}`;
  document.getElementById('afterSocHint').textContent =
    `SLA Est: ${fmt2(estimateSlaPercentExact(aV))}%${aV > 80 ? ' (Unrested 80.00V+)' : ''}`;
  document.getElementById('newOdoPreview').textContent =
    `Updated Odometer after trip: ${fmt2(odo + dist)} km`;

  // Sync route advisor starting voltage with beforeVolt
  const routeVoltEl = document.getElementById('routeStartVolt');
  if (document.activeElement !== routeVoltEl) {
    routeVoltEl.value = fmt2(bV);
  }
  updateRouteAdvisor();
}

function updateRouteAdvisor() {
  const distKm = Math.max(0, parseFloat(document.getElementById('routeTargetKm').value) || 0);
  const startV = parseFloat(document.getElementById('routeStartVolt').value) || 72.0;
  const speedKmh = Math.max(1, parseFloat(document.getElementById('routeAvgSpeed').value) || 25.0);
  const mode = document.getElementById('routeSpeedMode').value;

  const hours = distKm / speedKmh;
  const mins = hours * 60;

  const baseDropPerKm = getAvgVoltageDropPerKm();
  const estDropV = distKm * baseDropPerKm * getSpeedFactorForMode(mode);
  const estArrivalV = startV - estDropV;

  document.getElementById('advRideTime').textContent = `${fmt2(hours)} hrs (${fmt2(mins)} mins)`;
  document.getElementById('advVoltDrop').textContent =
    `${fmt2(estDropV)} V drop → Est. ${fmt2(estArrivalV)} V`;

  const verdictEl = document.getElementById('advReachVerdict');
  if (estArrivalV < 63.0) {
    verdictEl.className = 'verdict-no';
    verdictEl.textContent = `NO — Below 63.00V cutoff (${fmt2(estArrivalV)} V). Charge first!`;
  } else if (estArrivalV < 72.0) {
    verdictEl.className = 'verdict-warn';
    verdictEl.textContent = `POSSIBLE BUT LOW — Drops past 72.00V to ${fmt2(estArrivalV)} V.`;
  } else {
    verdictEl.className = 'verdict-ok';
    verdictEl.textContent = `YES — Enough voltage left (~${fmt2(estArrivalV)} V at arrival).`;
  }

  drawOfflineMap();
}

function updateChargeEstimatePreview() {
  const restedV = parseFloat(document.getElementById('restedChargeVolt').value);
  const graceMins = parseInt(document.getElementById('excessGraceMins').value, 10) || 15;
  const estHours = estimateChargeHoursFromRestedVolt(restedV);
  const mins = Math.round(estHours * 60);
  document.getElementById('estChargeDuration').textContent = `${fmt2(estHours)} hrs (${mins} mins)`;
  document.getElementById('overchargeTriggerText').textContent =
    `+${fmt2(graceMins)} mins excess → Overcharge warning`;
}

function setDefaultDates() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');

  document.getElementById('tripDate').value = `${yyyy}-${mm}-${dd}`;
  document.getElementById('afterDateTime').value = `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

// --- Offline Canvas Map Renderer ---
function drawOfflineMap() {
  const canvas = document.getElementById('offlineMapCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0d172a';
  ctx.fillRect(0, 0, w, h);

  // Grid blocks
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= w; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y <= h; y += 40) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Stylized road corridors
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.20)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(20, h * 0.72);
  ctx.lineTo(w * 0.45, h * 0.50);
  ctx.lineTo(w * 0.85, h * 0.30);
  ctx.stroke();

  const startX = w * 0.22;
  const startY = h * 0.68;
  const pinX = (state.mapPin?.xRatio ?? 0.72) * w;
  const pinY = (state.mapPin?.yRatio ?? 0.34) * h;
  const distKm = Math.max(0, parseFloat(document.getElementById('routeTargetKm').value) || 1.10);

  // Route line
  ctx.strokeStyle = '#38bdf8';
  ctx.setLineDash([6, 5]);
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.lineTo(pinX, pinY);
  ctx.stroke();
  ctx.setLineDash([]);

  // Start point
  ctx.fillStyle = '#10b981';
  ctx.beginPath();
  ctx.arc(startX, startY, 7, 0, Math.PI * 2);
  ctx.fill();

  // Destination pin
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.arc(pinX, pinY, 8, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f1f5f9';
  ctx.font = 'bold 12px sans-serif';
  ctx.fillText('START', startX - 18, startY + 20);
  ctx.fillText(`DEST (${fmt2(distKm)} km)`, Math.min(w - 115, Math.max(10, pinX - 28)), Math.max(16, pinY - 12));
}

// --- GPS Distance (Haversine) ---
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function formatHMS(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function startGpsTracking() {
  if (!('geolocation' in navigator)) {
    showToast('GPS is not supported in this browser.');
    return;
  }
  if (!gpsActive) {
    gpsDistanceKm = 0;
    gpsElapsedSec = 0;
    lastCoords = null;
    trackPoints = [];
    setDefaultDates();
  }
  gpsActive = true;
  gpsPaused = false;
  document.getElementById('gpsStatus').textContent = 'Tracking GPS • Measuring exact 0.01 km';
  document.getElementById('btnStartGps').disabled = true;
  document.getElementById('btnPauseGps').disabled = false;
  document.getElementById('btnStopApplyGps').disabled = false;

  gpsTimerInterval = setInterval(() => {
    if (!gpsPaused) {
      gpsElapsedSec += 1;
      document.getElementById('gpsTimerDisplay').textContent = formatHMS(gpsElapsedSec);
    }
  }, 1000);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (gpsPaused) return;
      const { latitude, longitude, accuracy, speed } = pos.coords;
      currentCoords = { lat: latitude, lon: longitude };
      trackPoints.push({ lat: latitude, lon: longitude });

      document.getElementById('gpsAccDisplay').textContent = `${fmt2(accuracy, 0)} m`;
      const speedKmh = speed !== null && speed >= 0 ? (speed * 3.6) : 0;
      document.getElementById('gpsSpeedBadge').textContent = `${fmt2(speedKmh)} km/h`;

      if (accuracy <= 40 && lastCoords) {
        const delta = haversineKm(lastCoords.lat, lastCoords.lon, latitude, longitude);
        if (delta >= 0.002) {
          gpsDistanceKm += delta;
          document.getElementById('gpsDistDisplay').textContent = `${fmt2(gpsDistanceKm)} km`;
        }
      }
      lastCoords = { lat: latitude, lon: longitude };
    },
    (err) => {
      document.getElementById('gpsStatus').textContent = `GPS Error: ${err.message}`;
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
  );
}

function pauseGpsTracking() {
  gpsPaused = !gpsPaused;
  document.getElementById('btnPauseGps').textContent = gpsPaused ? 'Resume' : 'Pause';
  document.getElementById('gpsStatus').textContent = gpsPaused ? 'GPS Paused' : 'Tracking GPS...';
}

function finishAndFillGps() {
  if (gpsWatchId !== null) navigator.geolocation.clearWatch(gpsWatchId);
  clearInterval(gpsTimerInterval);

  const exactKm = parseFloat(gpsDistanceKm.toFixed(2));
  const finalKm = exactKm > 0 ? exactKm : parseFloat(parseFloat(document.getElementById('routeTargetKm').value || '1.10').toFixed(2));

  document.getElementById('distDropdown').value = 'custom';
  document.getElementById('customDistWrap').classList.remove('hidden');
  document.getElementById('customDistInput').value = fmt2(finalKm);

  const now = new Date();
  const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  document.getElementById('afterDateTime').value = isoLocal;

  gpsActive = false;
  gpsPaused = false;
  document.getElementById('btnStartGps').disabled = false;
  document.getElementById('btnPauseGps').disabled = true;
  document.getElementById('btnPauseGps').textContent = 'Pause';
  document.getElementById('btnStopApplyGps').disabled = true;
  document.getElementById('gpsStatus').textContent = `Captured ${fmt2(finalKm)} km • Review & Save Trip`;

  updateLiveFormHints();
  showToast(`Filled ${fmt2(finalKm)} km from GPS!`);
}

// --- Charging Clock & Overcharge Alarm Loop ---
function startChargingClock() {
  const startVolt = parseFloat(document.getElementById('restedChargeVolt').value);
  const graceMins = parseInt(document.getElementById('excessGraceMins').value, 10) || 15;
  const estHours = estimateChargeHoursFromRestedVolt(startVolt);
  const now = Date.now();
  const endTime = now + estHours * 3600 * 1000;
  const overchargeTime = endTime + graceMins * 60 * 1000;

  state.chargeClock = {
    startVolt,
    estHours,
    graceMins,
    endTime,
    overchargeTime,
    alarmFired: false,
    overchargeFired: false
  };
  saveState();
  tickChargeClock();
  showToast(`Charging clock started (${fmt2(estHours)}h + ${graceMins}m excess window)`);
}

function stopChargingClock() {
  state.chargeClock = null;
  saveState();
  tickChargeClock();
  showToast('Charging clock stopped.');
}

function tickChargeClock() {
  const badge = document.getElementById('clockPhaseBadge');
  const display = document.getElementById('clockCountdown');
  const detail = document.getElementById('clockDetailText');
  const startBtn = document.getElementById('btnStartChargeClock');
  const stopBtn = document.getElementById('btnStopChargeClock');

  if (!state.chargeClock) {
    badge.className = 'phase-badge phase-idle';
    badge.textContent = 'STANDBY';
    display.textContent = '00:00:00';
    detail.textContent = 'Enter rested voltage and tap Start Charging clock.';
    startBtn.disabled = false;
    stopBtn.disabled = true;
    return;
  }

  startBtn.disabled = true;
  stopBtn.disabled = false;
  const now = Date.now();
  const c = state.chargeClock;

  if (now < c.endTime) {
    const remSec = Math.ceil((c.endTime - now) / 1000);
    badge.className = 'phase-badge phase-charging';
    badge.textContent = 'CHARGING IN PROGRESS';
    display.textContent = formatHMS(remSec);
    detail.textContent = `Started at ${fmt2(c.startVolt)}V rested (${fmt2(c.estHours)}h est.) • Alarm at ${new Date(c.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } else if (now >= c.endTime && now < c.overchargeTime) {
    if (!c.alarmFired) {
      c.alarmFired = true;
      saveState();
      playAlarmTone(false);
      sendAlertNotification(
        'NWOW WSP Charge Timer Finished',
        `Target charge time reached. Unplug soon or within ${c.graceMins}-min excess window.`
      );
    }
    const excessElapsedSec = Math.floor((now - c.endTime) / 1000);
    const excessLeftSec = Math.max(0, Math.ceil((c.overchargeTime - now) / 1000));
    badge.className = 'phase-badge phase-alarm';
    badge.textContent = `ALARM • +${formatHMS(excessElapsedSec)} EXCESS`;
    display.textContent = formatHMS(excessLeftSec);
    detail.textContent = `Timer ended! ${c.graceMins}-min grace left before Overcharge warning.`;
  } else {
    if (!c.overchargeFired) {
      c.overchargeFired = true;
      saveState();
      playAlarmTone(true);
      sendAlertNotification(
        'Overcharge warning',
        `SLA 72V 32Ah charger exceeded target time by ${c.graceMins}+ minutes. Disconnect charger to protect battery.`
      );
    }
    const overSec = Math.floor((now - c.overchargeTime) / 1000);
    badge.className = 'phase-badge phase-overcharge';
    badge.textContent = 'OVERCHARGE WARNING';
    display.textContent = `+${formatHMS(overSec)}`;
    detail.textContent = `Overcharge warning: Exceeded ${c.graceMins}-minute post-timer excess window!`;
  }
}

// --- Render All Views ---
function renderAll() {
  document.getElementById('headerOdo').textContent = `${fmt2(state.odometer)} km`;
  document.getElementById('manualOdoInput').value = fmt2(state.odometer);
  document.getElementById('currentOdo').value = fmt2(state.odometer);
  updateLiveFormHints();
  updateChargeEstimatePreview();
  renderBatteryTab();
  renderHistoryTab();
  tickChargeClock();
  drawOfflineMap();
}

function renderBatteryTab() {
  const latest = state.trips[0];
  const v = latest ? parseFloat(latest.afterVolt) : 80.0;
  const soc = estimateSlaPercentExact(v);

  document.getElementById('latestVoltLabel').textContent = latest
    ? `Latest After-Use: ${fmt2(v)}V (${latest.voltState})`
    : 'Default Full Pack: 80.00V';
  document.getElementById('latestSocLabel').textContent = `${fmt2(soc)}%`;

  const bar = document.getElementById('socBarFill');
  bar.style.width = `${Math.min(100, Math.max(0, soc))}%`;
  bar.style.background = soc > 50 ? 'var(--accent)' : soc > 25 ? 'var(--warn)' : 'var(--danger)';

  let advice = 'Healthy SLA range. Recharge before dropping below 72.00V (50.00% SLA) for longer battery life.';
  if (v > 80.0) {
    advice = `Unrested/surface voltage (${fmt2(v)}V) exceeds 80.00V. Let the pack rest before judging true resting state of charge.`;
  } else if (v <= 72.0) {
    advice = 'At or below 72.00V (50.00% SLA). Typical full charge to 80.00V+ takes ~8.50 hrs (8½h).';
  }
  document.getElementById('slaAdviceText').textContent = advice;

  let totalKm = 0;
  state.trips.forEach((t) => {
    totalKm += parseFloat(t.distance) || 0;
  });

  const vPerKm = getAvgVoltageDropPerKm();
  const usableVolts = Math.max(0, Math.min(v, 80.0) - 72.0);
  const estRange = vPerKm > 0 ? usableVolts / vPerKm : 0;

  document.getElementById('statEfficiency').textContent = `${fmt2(vPerKm)} V/km`;
  document.getElementById('statEstRange').textContent = `${fmt2(estRange)} km (to 72.00V)`;
  document.getElementById('statTotalKm').textContent = `${fmt2(totalKm)} km`;

  const kmSinceService = state.odometer % 500;
  document.getElementById('statMaint').textContent =
    kmSinceService > 450 ? 'Check Brakes/Tires' : `${fmt2(500 - kmSinceService)} km left`;
}

function renderHistoryTab() {
  const list = document.getElementById('historyList');
  if (!state.trips.length) {
    list.innerHTML = `<p class="empty-state">No trips logged yet. Record your first ride in Log &amp; GPS.</p>`;
    return;
  }

  list.innerHTML = state.trips
    .map(
      (t) => `
      <article class="history-item">
        <div class="history-top">
          <span class="history-date">${t.date} • +${fmt2(t.distance)} km</span>
          <button type="button" class="btn btn-danger" onclick="deleteTrip('${t.id}')">Delete</button>
        </div>
        <div class="history-tags">
          <span class="tag">Odo: ${fmt2(t.startOdo)} km → ${fmt2(t.endOdo)} km</span>
          <span class="tag">${fmt2(t.beforeVolt)}V → ${fmt2(t.afterVolt)}V</span>
          <span class="tag">Speed ${t.speedMode}</span>
        </div>
        <div class="history-meta">
          <div>State: ${t.voltState}</div>
          <div>After Date/Time: ${t.afterDateTime.replace('T', ' ')}</div>
          ${t.notes ? `<div>Notes: ${t.notes}</div>` : ''}
        </div>
      </article>
    `
    )
    .join('');
}

window.deleteTrip = function (id) {
  state.trips = state.trips.filter((t) => t.id !== id);
  saveState();
  renderAll();
  showToast('Trip deleted');
};

// --- Event Listeners ---
document.addEventListener('DOMContentLoaded', () => {
  populateDropdowns();
  setDefaultDates();
  renderAll();

  clockTickInterval = setInterval(tickChargeClock, 1000);

  // Tab switching
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
      if (btn.dataset.tab === 'tripTab') drawOfflineMap();
    });
  });

  // Offline Map Canvas click to place destination pin & compute distance
  const canvas = document.getElementById('offlineMapCanvas');
  canvas.addEventListener('click', (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const px = (e.clientX - rect.left) * scaleX;
    const py = (e.clientY - rect.top) * scaleY;

    const xRatio = Math.min(0.95, Math.max(0.05, px / canvas.width));
    const yRatio = Math.min(0.92, Math.max(0.08, py / canvas.height));

    const startX = canvas.width * 0.22;
    const startY = canvas.height * 0.68;

    let distKm;
    if (currentCoords && state.mapPin?.lat !== null) {
      // Scale pixel distance to realistic short-to-mid km if real GPS pin exists
      const dx = (px - startX) / canvas.width;
      const dy = (py - startY) / canvas.height;
      distKm = parseFloat(Math.max(0.10, Math.hypot(dx, dy) * 8.0).toFixed(2));
    } else {
      const dx = (px - startX) / canvas.width;
      const dy = (py - startY) / canvas.height;
      distKm = parseFloat(Math.max(0.10, Math.hypot(dx, dy) * 8.0).toFixed(2));
    }

    state.mapPin = { xRatio, yRatio, lat: currentCoords?.lat ?? null, lon: currentCoords?.lon ?? null };
    saveState();

    document.getElementById('routeTargetKm').value = fmt2(distKm);
    document.getElementById('distDropdown').value = 'custom';
    document.getElementById('customDistWrap').classList.remove('hidden');
    document.getElementById('customDistInput').value = fmt2(distKm);

    updateRouteAdvisor();
    updateLiveFormHints();
    showToast(`Destination set: ${fmt2(distKm)} km`);
  });

  document.getElementById('btnUseCurrentLoc').addEventListener('click', () => {
    if (!('geolocation' in navigator)) return showToast('Geolocation unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        currentCoords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        state.mapPin = { xRatio: 0.72, yRatio: 0.34, lat: currentCoords.lat, lon: currentCoords.lon };
        saveState();
        drawOfflineMap();
        showToast(`GPS pinned (${fmt2(currentCoords.lat, 4)}, ${fmt2(currentCoords.lon, 4)})`);
      },
      () => showToast('Could not read GPS fix')
    );
  });

  ['routeTargetKm', 'routeStartVolt', 'routeAvgSpeed', 'routeSpeedMode'].forEach((id) => {
    document.getElementById(id).addEventListener('input', updateRouteAdvisor);
    document.getElementById(id).addEventListener('change', updateRouteAdvisor);
  });

  // Top ODO pill focuses manual odometer input
  document.querySelector('.odo-pill').addEventListener('click', () => {
    const inp = document.getElementById('manualOdoInput');
    inp.focus();
    inp.select();
  });

  // Direct manual odometer save
  document.getElementById('btnSaveManualOdo').addEventListener('click', () => {
    const val = parseFloat(document.getElementById('manualOdoInput').value);
    if (isNaN(val) || val < 0) return showToast('Enter a valid odometer number');
    state.odometer = parseFloat(val.toFixed(2));
    saveState();
    renderAll();
    showToast(`Odometer updated to ${fmt2(state.odometer)} km`);
  });

  // Distance dropdown toggle
  document.getElementById('distDropdown').addEventListener('change', (e) => {
    const wrap = document.getElementById('customDistWrap');
    if (e.target.value === 'custom') {
      wrap.classList.remove('hidden');
    } else {
      wrap.classList.add('hidden');
      document.getElementById('customDistInput').value = fmt2(parseFloat(e.target.value));
      document.getElementById('routeTargetKm').value = fmt2(parseFloat(e.target.value));
    }
    updateLiveFormHints();
  });

  ['beforeVolt', 'afterVolt', 'currentOdo', 'customDistInput'].forEach((id) => {
    document.getElementById(id).addEventListener('input', updateLiveFormHints);
  });

  ['restedChargeVolt', 'excessGraceMins'].forEach((id) => {
    document.getElementById(id).addEventListener('change', updateChargeEstimatePreview);
  });

  document.getElementById('btnEnableNotif').addEventListener('click', async () => {
    if (!('Notification' in window)) return showToast('Notifications not supported here');
    const perm = await Notification.requestPermission();
    showToast(perm === 'granted' ? 'Notifications enabled!' : 'Notification permission not granted');
  });

  document.getElementById('btnStartChargeClock').addEventListener('click', startChargingClock);
  document.getElementById('btnStopChargeClock').addEventListener('click', stopChargingClock);

  document.getElementById('btnNowAfter').addEventListener('click', () => {
    const now = new Date();
    const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.getElementById('afterDateTime').value = isoLocal;
  });

  document.getElementById('btnResetForm').addEventListener('click', () => {
    setDefaultDates();
    document.getElementById('currentOdo').value = fmt2(state.odometer);
    document.getElementById('tripNotes').value = '';
    updateLiveFormHints();
  });

  // GPS buttons
  document.getElementById('btnStartGps').addEventListener('click', startGpsTracking);
  document.getElementById('btnPauseGps').addEventListener('click', pauseGpsTracking);
  document.getElementById('btnStopApplyGps').addEventListener('click', finishAndFillGps);

  // Save Trip Form
  document.getElementById('tripForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const date = document.getElementById('tripDate').value;
    const startOdo = parseFloat(parseFloat(document.getElementById('currentOdo').value).toFixed(2));
    if (isNaN(startOdo) || startOdo < 0) return showToast('Enter a valid odometer');
    const beforeVolt = parseFloat(parseFloat(document.getElementById('beforeVolt').value).toFixed(2));
    const distance = getSelectedDistance();
    const afterVolt = parseFloat(parseFloat(document.getElementById('afterVolt').value).toFixed(2));
    const voltState = document.getElementById('voltState').value;
    const speedMode = document.getElementById('speedMode').value;
    const afterDateTime = document.getElementById('afterDateTime').value;
    const notes = document.getElementById('tripNotes').value.trim();

    const endOdo = parseFloat((startOdo + distance).toFixed(2));

    const trip = {
      id: Date.now().toString(),
      date,
      startOdo,
      distance,
      endOdo,
      beforeVolt,
      afterVolt,
      voltState,
      speedMode,
      afterDateTime,
      notes
    };

    state.trips.unshift(trip);
    state.odometer = endOdo;
    saveState();
    renderAll();
    document.getElementById('tripNotes').value = '';
    showToast(`Saved! Odometer updated to ${fmt2(endOdo)} km`);
  });

  // CSV Export
  document.getElementById('btnExportCsv').addEventListener('click', () => {
    if (!state.trips.length) return showToast('No trips to export');
    const headers = [
      'Date',
      'Start Odometer (km)',
      'Distance (km)',
      'End Odometer (km)',
      'Before Voltage (V)',
      'After Voltage (V)',
      'After Voltage State',
      'Speed Mode',
      'After Date & Time',
      'Notes'
    ];
    const rows = state.trips.map((t) => [
      t.date,
      fmt2(t.startOdo),
      fmt2(t.distance),
      fmt2(t.endOdo),
      fmt2(t.beforeVolt),
      fmt2(t.afterVolt),
      `"${t.voltState}"`,
      `Speed ${t.speedMode}`,
      t.afterDateTime,
      `"${(t.notes || '').replace(/"/g, '""')}"`
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    downloadFile(csv, `nwow-wsp-trips-v2.0.1-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
  });

  // JSON Backup & Restore
  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(
      JSON.stringify(state, null, 2),
      `nwow-wsp-backup-v2.0.1-${new Date().toISOString().slice(0, 10)}.json`,
      'application/json'
    );
  });

  document.getElementById('importJsonInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const imported = JSON.parse(ev.target.result);
        if (typeof imported.odometer === 'number' && Array.isArray(imported.trips)) {
          state = { ...defaultState, ...imported, version: APP_VERSION };
          saveState();
          renderAll();
          showToast('Backup restored!');
        } else {
          showToast('Invalid backup file');
        }
      } catch (err) {
        showToast('Failed to read backup');
      }
    };
    reader.readAsText(file);
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
});

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
