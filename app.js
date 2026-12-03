// NWOW WSP E-Bike Telemetry, GPS & SLA Charging Monitor (v2.0.0)
// Specs: 1500W Motor | 72V 32Ah Lead-Acid (SLA) | 80V Full Charge | 72V ~50% SLA | 5A Charger (6-8h)

const APP_VERSION = '2.0.0';
const STORAGE_KEY_V2 = 'nwow_wsp_monitor_v2';
const STORAGE_KEY_V1 = 'nwow_wsp_monitor_v1';

const defaultState = {
  version: APP_VERSION,
  odometer: 400.0,
  trips: [],
  chargeClock: null // { startVolt, endTime, overchargeTime, graceMins, alarmFired, overchargeFired }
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
let clockTickInterval = null;

// --- Storage & Migration (v1 -> v2) ---
function loadAndMigrateState() {
  try {
    const v2Raw = localStorage.getItem(STORAGE_KEY_V2);
    if (v2Raw) {
      const parsed = JSON.parse(v2Raw);
      return { ...defaultState, ...parsed, version: APP_VERSION };
    }
    const v1Raw = localStorage.getItem(STORAGE_KEY_V1);
    if (v1Raw) {
      const v1 = JSON.parse(v1Raw);
      const migrated = {
        ...defaultState,
        odometer: typeof v1.odometer === 'number' ? v1.odometer : 400.0,
        trips: Array.isArray(v1.trips) ? v1.trips : [],
        version: APP_VERSION
      };
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(migrated));
      return migrated;
    }
  } catch (e) {
    console.warn('State load warning:', e);
  }
  return { ...defaultState };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(state));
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

// --- SLA 72V Voltage Curve (80.0V = 100%, 72.0V = 50%, 63.0V = 0%) ---
function estimateSlaPercent(voltage) {
  const v = parseFloat(voltage);
  if (isNaN(v)) return 0;
  if (v >= 80.0) return 100;
  if (v <= 63.0) return 0;
  if (v >= 72.0) {
    return Math.round(50 + ((v - 72.0) / 8.0) * 50);
  }
  return Math.round(((v - 63.0) / 9.0) * 50);
}

// Estimate full-charge hours on 72V 32Ah SLA with 5A charger (typical 6-8h window)
function estimateChargeHoursFromRestedVolt(restedVolt) {
  const v = parseFloat(restedVolt);
  if (isNaN(v) || v >= 80.0) return 0.5; // top-up / settle check
  const soc = estimateSlaPercent(v); // 0 to 100
  const missingFraction = Math.max(0.1, (100 - soc) / 100);
  // 32Ah * missingFraction / 5A * ~1.12 SLA charge factor -> clamped to realistic 1.5h - 8.0h
  const rawHours = ((32 * missingFraction) / 5.0) * 1.12;
  return Math.min(8.0, Math.max(1.5, parseFloat(rawHours.toFixed(1))));
}

// --- Populate Dropdowns ---
function populateDropdowns() {
  const beforeSelect = document.getElementById('beforeVolt');
  const afterSelect = document.getElementById('afterVolt');
  const restedChargeSelect = document.getElementById('restedChargeVolt');

  // Standard & unrested reference options (83.5V down to 63.0V in 0.5V steps)
  const voltOptions = [];
  for (let v = 83.5; v >= 63.0; v -= 0.5) {
    const fixed = Number.isInteger(v) ? `${v}v` : `${v.toFixed(1)}v`;
    voltOptions.push(`<option value="${v.toFixed(1)}">${fixed}</option>`);
  }
  const voltHtml = voltOptions.join('');
  beforeSelect.innerHTML = voltHtml;
  afterSelect.innerHTML = voltHtml;

  // Rested input options capped at 80.0v (since >80v indicates unrested/surface charge)
  const restedOptions = [];
  for (let v = 80.0; v >= 63.0; v -= 0.5) {
    const fixed = Number.isInteger(v) ? `${v}v` : `${v.toFixed(1)}v`;
    restedOptions.push(`<option value="${v.toFixed(1)}">${fixed}</option>`);
  }
  restedChargeSelect.innerHTML = restedOptions.join('');

  beforeSelect.value = '79.0';
  afterSelect.value = '75.0';
  restedChargeSelect.value = '72.0';

  // Distance dropdown including 1.1km and exact decimal presets + Custom/GPS input
  const distSelect = document.getElementById('distDropdown');
  const presetDistances = [
    0.5, 1.0, 1.1, 1.2, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 4.6,
    5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 12.0, 15.0, 20.0, 25.0, 30.0
  ];
  let distHtml = `<option value="custom">Exact / Custom / GPS (km)</option>`;
  presetDistances.forEach((d) => {
    distHtml += `<option value="${d}">${d}km</option>`;
  });
  distSelect.innerHTML = distHtml;
  distSelect.value = '1.1';
}

function getSelectedDistance() {
  const sel = document.getElementById('distDropdown').value;
  if (sel === 'custom') {
    const val = parseFloat(document.getElementById('customDistInput').value);
    return isNaN(val) ? 0 : val;
  }
  return parseFloat(sel) || 0;
}

function updateLiveFormHints() {
  const bV = parseFloat(document.getElementById('beforeVolt').value);
  const aV = parseFloat(document.getElementById('afterVolt').value);
  const odo = parseFloat(document.getElementById('currentOdo').value) || 0;
  const dist = getSelectedDistance();

  document.getElementById('beforeSocHint').textContent = `SLA Est: ${estimateSlaPercent(bV)}%${bV > 80 ? ' (Unrested 80v+)' : ''}`;
  document.getElementById('afterSocHint').textContent = `SLA Est: ${estimateSlaPercent(aV)}%${aV > 80 ? ' (Unrested 80v+)' : ''}`;
  document.getElementById('newOdoPreview').textContent = `Updated Odometer after trip: ${(odo + dist).toFixed(2)} km`;
}

function updateChargeEstimatePreview() {
  const restedV = parseFloat(document.getElementById('restedChargeVolt').value);
  const graceMins = parseInt(document.getElementById('excessGraceMins').value, 10) || 15;
  const estHours = estimateChargeHoursFromRestedVolt(restedV);
  document.getElementById('estChargeDuration').textContent = `~${estHours} hrs (5A SLA)`;
  document.getElementById('overchargeTriggerText').textContent = `+${graceMins} mins excess → Overcharge warning`;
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
    setDefaultDates();
  }
  gpsActive = true;
  gpsPaused = false;
  document.getElementById('gpsStatus').textContent = 'Tracking GPS • Measuring exact km';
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
      document.getElementById('gpsAccDisplay').textContent = `${Math.round(accuracy)} m`;
      const speedKmh = speed !== null && speed >= 0 ? (speed * 3.6).toFixed(1) : '0.0';
      document.getElementById('gpsSpeedBadge').textContent = `${speedKmh} km/h`;

      if (accuracy <= 40 && lastCoords) {
        const delta = haversineKm(lastCoords.lat, lastCoords.lon, latitude, longitude);
        if (delta >= 0.002) {
          gpsDistanceKm += delta;
          document.getElementById('gpsDistDisplay').textContent = `${gpsDistanceKm.toFixed(2)} km`;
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
  document.getElementById('distDropdown').value = 'custom';
  document.getElementById('customDistWrap').classList.remove('hidden');
  document.getElementById('customDistInput').value = exactKm > 0 ? exactKm : '1.1';

  const now = new Date();
  const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  document.getElementById('afterDateTime').value = isoLocal;

  gpsActive = false;
  gpsPaused = false;
  document.getElementById('btnStartGps').disabled = false;
  document.getElementById('btnPauseGps').disabled = true;
  document.getElementById('btnPauseGps').textContent = 'Pause';
  document.getElementById('btnStopApplyGps').disabled = true;
  document.getElementById('gpsStatus').textContent = `Captured ${exactKm.toFixed(2)} km • Review & Save Trip`;

  updateLiveFormHints();
  showToast(`Filled ${exactKm.toFixed(2)} km from GPS!`);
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
  showToast(`Charging clock started (~${estHours}h + ${graceMins}m excess window)`);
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
    detail.textContent = `Started at ${c.startVolt}v rested • Alarm at ${new Date(c.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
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
  document.getElementById('headerOdo').textContent = `${state.odometer.toFixed(1)} km`;
  document.getElementById('manualOdoInput').value = state.odometer.toFixed(1);
  document.getElementById('currentOdo').value = state.odometer.toFixed(1);
  updateLiveFormHints();
  updateChargeEstimatePreview();
  renderBatteryTab();
  renderHistoryTab();
  tickChargeClock();
}

function renderBatteryTab() {
  const latest = state.trips[0];
  const v = latest ? parseFloat(latest.afterVolt) : 80.0;
  const soc = estimateSlaPercent(v);

  document.getElementById('latestVoltLabel').textContent = latest
    ? `Latest After-Use: ${v}v (${latest.voltState})`
    : 'Default Full Pack: 80v';
  document.getElementById('latestSocLabel').textContent = `${soc}%`;

  const bar = document.getElementById('socBarFill');
  bar.style.width = `${soc}%`;
  bar.style.background = soc > 50 ? 'var(--accent)' : soc > 25 ? 'var(--warn)' : 'var(--danger)';

  let advice = 'Healthy SLA range. Recharge before dropping below 72V (50% SLA) for longer battery life.';
  if (v > 80.0) {
    advice = `Unrested/surface voltage (${v}v) is above 80V. Let the pack rest before judging true resting state of charge.`;
  } else if (v <= 72.0) {
    advice = 'At or below 72V (50% SLA). Charge with your 5A charger (6–8h typical window) to avoid sulfation.';
  }
  document.getElementById('slaAdviceText').textContent = advice;

  let totalKm = 0;
  let totalDrop = 0;
  let effKm = 0;
  state.trips.forEach((t) => {
    totalKm += t.distance;
    const drop = t.beforeVolt - t.afterVolt;
    if (t.distance > 0 && drop > 0) {
      totalDrop += drop;
      effKm += t.distance;
    }
  });

  const vPerKm = effKm > 0 ? totalDrop / effKm : 0.22;
  const usableVolts = Math.max(0, Math.min(v, 80.0) - 72.0);
  const estRange = vPerKm > 0 ? usableVolts / vPerKm : 0;

  document.getElementById('statEfficiency').textContent = `${vPerKm.toFixed(2)} V/km`;
  document.getElementById('statEstRange').textContent = `${estRange.toFixed(1)} km (to 72v)`;
  document.getElementById('statTotalKm').textContent = `${totalKm.toFixed(1)} km`;

  const kmSinceService = state.odometer % 500;
  document.getElementById('statMaint').textContent =
    kmSinceService > 450 ? 'Check Brakes/Tires' : `${(500 - kmSinceService).toFixed(0)} km left`;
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
          <span class="history-date">${t.date} • +${t.distance}km</span>
          <button type="button" class="btn btn-danger" onclick="deleteTrip('${t.id}')">Delete</button>
        </div>
        <div class="history-tags">
          <span class="tag">Odo: ${t.startOdo}km → ${t.endOdo}km</span>
          <span class="tag">${t.beforeVolt}v → ${t.afterVolt}v</span>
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
    });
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
    showToast(`Odometer updated to ${state.odometer.toFixed(1)}km`);
  });

  // Distance dropdown toggle
  document.getElementById('distDropdown').addEventListener('change', (e) => {
    const wrap = document.getElementById('customDistWrap');
    if (e.target.value === 'custom') {
      wrap.classList.remove('hidden');
    } else {
      wrap.classList.add('hidden');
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
    document.getElementById('currentOdo').value = state.odometer.toFixed(1);
    document.getElementById('tripNotes').value = '';
    updateLiveFormHints();
  });

  // GPS buttons
  document.getElementById('btnStartGps').addEventListener('click', startGpsTracking);
  document.getElementById('btnPauseGps').addEventListener('click', pauseGpsTracking);
  document.getElementById('btnStopApplyGps').addEventListener('click', finishAndFillGps);

  // Save Trip Form (respects user-edited odometer)
  document.getElementById('tripForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const date = document.getElementById('tripDate').value;
    const startOdo = parseFloat(document.getElementById('currentOdo').value);
    if (isNaN(startOdo) || startOdo < 0) return showToast('Enter a valid odometer');
    const beforeVolt = parseFloat(document.getElementById('beforeVolt').value);
    const distance = getSelectedDistance();
    const afterVolt = parseFloat(document.getElementById('afterVolt').value);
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
    showToast(`Saved! Odometer updated to ${endOdo}km`);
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
      t.startOdo,
      t.distance,
      t.endOdo,
      t.beforeVolt,
      t.afterVolt,
      `"${t.voltState}"`,
      `Speed ${t.speedMode}`,
      t.afterDateTime,
      `"${(t.notes || '').replace(/"/g, '""')}"`
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    downloadFile(csv, `nwow-wsp-trips-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
  });

  // JSON Backup & Restore
  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(
      JSON.stringify(state, null, 2),
      `nwow-wsp-backup-v2-${new Date().toISOString().slice(0, 10)}.json`,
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
