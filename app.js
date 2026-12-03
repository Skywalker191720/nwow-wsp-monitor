// NWOW WSP E-Bike Telemetry & SLA Monitor (v1.0.0)
// Specs: 1500W Motor | 72V 32Ah Lead-Acid (SLA) | 80V Full Charge | 72V ~50% SLA | 5A Charger

const STORAGE_KEY = 'nwow_wsp_monitor_v1';

const defaultState = {
  version: '1.0.0',
  odometer: 400.0,
  trips: [],
  chargeSession: null
};

let state = loadState();

// GPS State
let gpsWatchId = null;
let gpsTimerInterval = null;
let gpsActive = false;
let gpsPaused = false;
let gpsDistanceKm = 0;
let gpsElapsedSec = 0;
let lastCoords = null;

// --- Storage Helpers ---
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...defaultState };
    return { ...defaultState, ...JSON.parse(raw) };
  } catch (e) {
    return { ...defaultState };
  }
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

// --- SLA 72V Voltage to Percentage Curve (80.0V = 100%, 72.0V = 50%, 63.0V = 0%) ---
function estimateSlaPercent(voltage) {
  const v = parseFloat(voltage);
  if (isNaN(v)) return 0;
  if (v >= 80.0) return 100;
  if (v <= 63.0) return 0;
  if (v >= 72.0) {
    // 72V -> 50%, 80V -> 100%
    return Math.round(50 + ((v - 72.0) / 8.0) * 50);
  }
  // 63V -> 0%, 72V -> 50%
  return Math.round(((v - 63.0) / 9.0) * 50);
}

// --- Populate Dropdowns ---
function populateDropdowns() {
  const beforeSelect = document.getElementById('beforeVolt');
  const afterSelect = document.getElementById('afterVolt');
  const chargeSelect = document.getElementById('chargeStartVolt');

  // Voltage options from 81.0V down to 63.0V in 0.5V steps
  const voltOptions = [];
  for (let v = 81.0; v >= 63.0; v -= 0.5) {
    const fixed = Number.isInteger(v) ? `${v}v` : `${v.toFixed(1)}v`;
    voltOptions.push(`<option value="${v.toFixed(1)}">${fixed}</option>`);
  }
  const voltHtml = voltOptions.join('');
  beforeSelect.innerHTML = voltHtml;
  afterSelect.innerHTML = voltHtml;
  chargeSelect.innerHTML = voltHtml;

  beforeSelect.value = '79.0';
  afterSelect.value = '75.0';
  chargeSelect.value = '72.0';

  // Distance Travelled Dropdown (0.5km to 50.0km + Custom / GPS option)
  const distSelect = document.getElementById('distDropdown');
  let distHtml = `<option value="custom">Custom / GPS Value (enter km)</option>`;
  const presetDistances = [
    0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 4.6, 5.0,
    6.0, 7.0, 8.0, 9.0, 10.0, 12.0, 15.0, 18.0, 20.0, 25.0, 30.0, 35.0, 40.0, 50.0
  ];
  presetDistances.forEach(d => {
    distHtml += `<option value="${d}">${d}km</option>`;
  });
  distSelect.innerHTML = distHtml;
  distSelect.value = '4.6';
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

  document.getElementById('beforeSocHint').textContent = `SLA Est: ${estimateSlaPercent(bV)}%`;
  document.getElementById('afterSocHint').textContent = `SLA Est: ${estimateSlaPercent(aV)}%`;
  document.getElementById('newOdoPreview').textContent = `Updated Odometer after trip: ${(odo + dist).toFixed(1)} km`;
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

// --- Haversine Formula for GPS Distance (km) ---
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

function formatTimer(sec) {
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
  document.getElementById('gpsStatus').textContent = 'Tracking GPS • Keep screen awake or app active';
  document.getElementById('btnStartGps').disabled = true;
  document.getElementById('btnPauseGps').disabled = false;
  document.getElementById('btnStopApplyGps').disabled = false;

  gpsTimerInterval = setInterval(() => {
    if (!gpsPaused) {
      gpsElapsedSec += 1;
      document.getElementById('gpsTimerDisplay').textContent = formatTimer(gpsElapsedSec);
    }
  }, 1000);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (gpsPaused) return;
      const { latitude, longitude, accuracy, speed } = pos.coords;
      document.getElementById('gpsAccDisplay').textContent = `${Math.round(accuracy)} m`;

      const speedKmh = speed !== null && speed >= 0 ? (speed * 3.6).toFixed(1) : '0.0';
      document.getElementById('gpsSpeedBadge').textContent = `${speedKmh} km/h`;

      // Ignore noisy jumps > 40m accuracy
      if (accuracy <= 40) {
        if (lastCoords) {
          const delta = haversineKm(lastCoords.lat, lastCoords.lon, latitude, longitude);
          // Filter GPS drift (< 3 meters)
          if (delta >= 0.003) {
            gpsDistanceKm += delta;
            document.getElementById('gpsDistDisplay').textContent = `${gpsDistanceKm.toFixed(2)} km`;
          }
        }
        lastCoords = { lat: latitude, lon: longitude };
      }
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

  const recordedKm = parseFloat(gpsDistanceKm.toFixed(1));
  const distSelect = document.getElementById('distDropdown');
  const customWrap = document.getElementById('customDistWrap');
  const customInput = document.getElementById('customDistInput');

  distSelect.value = 'custom';
  customWrap.classList.remove('hidden');
  customInput.value = recordedKm > 0 ? recordedKm : '0.1';

  // Auto-set Date & Time After Use to Now
  const now = new Date();
  const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  document.getElementById('afterDateTime').value = isoLocal;

  gpsActive = false;
  gpsPaused = false;
  document.getElementById('btnStartGps').disabled = false;
  document.getElementById('btnPauseGps').disabled = true;
  document.getElementById('btnPauseGps').textContent = 'Pause';
  document.getElementById('btnStopApplyGps').disabled = true;
  document.getElementById('gpsStatus').textContent = `GPS Ride Captured (${recordedKm} km) • Enter After Voltage & Save`;

  updateLiveFormHints();
  showToast(`Filled ${recordedKm}km from GPS!`);
}

// --- Render UI & Analytics ---
function renderAll() {
  document.getElementById('headerOdo').textContent = `${state.odometer.toFixed(1)} km`;
  document.getElementById('currentOdo').value = state.odometer.toFixed(1);
  updateLiveFormHints();
  renderBatteryTab();
  renderHistoryTab();
  renderChargeStatus();
}

function renderBatteryTab() {
  const latestTrip = state.trips[0];
  const latestV = latestTrip ? parseFloat(latestTrip.afterVolt) : 80.0;
  const soc = estimateSlaPercent(latestV);

  document.getElementById('latestVoltLabel').textContent = latestTrip
    ? `Latest After-Use: ${latestV}v (${latestTrip.voltState.includes('Resting') ? 'Resting' : 'Load'})`
    : 'Default Full Pack: 80v';
  document.getElementById('latestSocLabel').textContent = `${soc}%`;

  const bar = document.getElementById('socBarFill');
  bar.style.width = `${soc}%`;
  bar.style.background = soc > 50 ? 'var(--accent)' : soc > 25 ? 'var(--warn)' : 'var(--danger)';

  let advice = 'Healthy SLA range. For maximum battery lifespan, recharge before dropping below 72V (50% SLA).';
  if (latestV <= 72.0) {
    advice = 'At or below 72V (50% SLA). Plug in your 5A LED charger for 6–8 hours soon to prevent lead-acid sulfation.';
  } else if (latestV >= 79.5) {
    advice = 'Fully charged (~80V). Allow 15–20 mins rest after unplugging before heavy Speed 3 acceleration.';
  }
  document.getElementById('slaAdviceText').textContent = advice;

  // Efficiency & Range stats
  let totalKm = 0;
  let totalVoltDrop = 0;
  let validEfficiencyTrips = 0;

  state.trips.forEach((t) => {
    totalKm += t.distance;
    const drop = t.beforeVolt - t.afterVolt;
    if (t.distance > 0 && drop > 0) {
      totalVoltDrop += drop;
      validEfficiencyTrips += t.distance;
    }
  });

  const vPerKm = validEfficiencyTrips > 0 ? totalVoltDrop / validEfficiencyTrips : 0.22; // fallback ~0.22V/km for 72V 32Ah 1500W
  const usableVoltsLeft = Math.max(0, latestV - 72.0); // safe 50% SLA floor
  const estRangeTo50 = vPerKm > 0 ? usableVoltsLeft / vPerKm : 0;

  document.getElementById('statEfficiency').textContent = `${vPerKm.toFixed(2)} V/km`;
  document.getElementById('statEstRange').textContent = `${estRangeTo50.toFixed(1)} km (to 72v)`;
  document.getElementById('statTotalKm').textContent = `${totalKm.toFixed(1)} km`;

  // Maintenance reminder every 500 km
  const kmSinceService = state.odometer % 500;
  document.getElementById('statMaint').textContent =
    kmSinceService > 450 ? 'Check Brakes/Tires' : `${(500 - kmSinceService).toFixed(0)} km left`;
}

function renderHistoryTab() {
  const list = document.getElementById('historyList');
  if (!state.trips.length) {
    list.innerHTML = `<p class="empty-state">No trips logged yet. Record your first ride in the Log &amp; GPS tab.</p>`;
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
          <div>After State: ${t.voltState}</div>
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

// --- 5A Charger Tracker ---
function renderChargeStatus() {
  const stateEl = document.getElementById('chargeStateText');
  const endEl = document.getElementById('chargeEndTimeText');
  const startBtn = document.getElementById('btnStartCharge');
  const stopBtn = document.getElementById('btnStopCharge');

  if (!state.chargeSession) {
    stateEl.textContent = 'Idle (Not Charging)';
    endEl.textContent = '--:--';
    startBtn.disabled = false;
    stopBtn.disabled = true;
    return;
  }

  const endDate = new Date(state.chargeSession.endTime);
  stateEl.textContent = `Charging from ${state.chargeSession.startVolt}v (${state.chargeSession.hours}h)`;
  endEl.textContent = endDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  startBtn.disabled = true;
  stopBtn.disabled = false;
}

// --- Event Listeners ---
document.addEventListener('DOMContentLoaded', () => {
  populateDropdowns();
  setDefaultDates();
  renderAll();

  // Tab switching
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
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

  // GPS Buttons
  document.getElementById('btnStartGps').addEventListener('click', startGpsTracking);
  document.getElementById('btnPauseGps').addEventListener('click', pauseGpsTracking);
  document.getElementById('btnStopApplyGps').addEventListener('click', finishAndFillGps);

  // Save Trip Form
  document.getElementById('tripForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const date = document.getElementById('tripDate').value;
    const startOdo = parseFloat(document.getElementById('currentOdo').value) || 0;
    const beforeVolt = parseFloat(document.getElementById('beforeVolt').value);
    const distance = getSelectedDistance();
    const afterVolt = parseFloat(document.getElementById('afterVolt').value);
    const voltState = document.getElementById('voltState').value;
    const speedMode = document.getElementById('speedMode').value;
    const afterDateTime = document.getElementById('afterDateTime').value;
    const notes = document.getElementById('tripNotes').value.trim();

    const endOdo = parseFloat((startOdo + distance).toFixed(1));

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

  // Charger Buttons
  document.getElementById('btnStartCharge').addEventListener('click', () => {
    const startVolt = document.getElementById('chargeStartVolt').value;
    const hours = parseFloat(document.getElementById('chargeTargetHours').value);
    const endTime = Date.now() + hours * 3600 * 1000;
    state.chargeSession = { startVolt, hours, endTime };
    saveState();
    renderChargeStatus();
    showToast(`5A Charge timer started (${hours} hrs)`);
  });

  document.getElementById('btnStopCharge').addEventListener('click', () => {
    state.chargeSession = null;
    saveState();
    renderChargeStatus();
    showToast('Charge complete! Ready at ~80V full charge.');
  });

  // Export CSV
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

  // Export JSON Backup
  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(
      JSON.stringify(state, null, 2),
      `nwow-wsp-backup-${new Date().toISOString().slice(0, 10)}.json`,
      'application/json'
    );
  });

  // Restore JSON Backup
  document.getElementById('importJsonInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const imported = JSON.parse(ev.target.result);
        if (typeof imported.odometer === 'number' && Array.isArray(imported.trips)) {
          state = imported;
          saveState();
          renderAll();
          showToast('Backup restored successfully!');
        } else {
          showToast('Invalid backup file format');
        }
      } catch (err) {
        showToast('Failed to read backup file');
      }
    };
    reader.readAsText(file);
  });

  // Register Service Worker for Offline PWA Support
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
