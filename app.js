const APP_VERSION = '2.0.56-beta';
const STORAGE_KEY_CURRENT = 'nwow_wsp_monitor_v2_0_4'; // key value kept so existing ride data carries over
const STORAGE_KEY_V2_0_4 = STORAGE_KEY_CURRENT;
const STORAGE_KEY_V2_0_3 = 'nwow_wsp_monitor_v2_0_3';
const STORAGE_KEY_V2_0_2 = 'nwow_wsp_monitor_v2_0_2';
const STORAGE_KEY_V2_0_1 = 'nwow_wsp_monitor_v2_0_1';
const STORAGE_KEY_V2 = 'nwow_wsp_monitor_v2';
const STORAGE_KEY_V1 = 'nwow_wsp_monitor_v1';
const TILE_CACHE_NAME = 'nwow-wsp-map-tiles-v1';

const GEAR_SPEED_SPECS = {
  '1': { label: 'Speed 1', rangeText: '30–33 km/h', minCap: 30.0, maxCap: 33.0, defaultCruise: 31.5, sagLoadFactor: 0.85 },
  '2': { label: 'Speed 2', rangeText: '41–42 km/h', minCap: 41.0, maxCap: 42.0, defaultCruise: 41.5, sagLoadFactor: 1.05 },
  '3': { label: 'Speed 3', rangeText: '50–55 km/h', minCap: 50.0, maxCap: 55.0, defaultCruise: 52.5, sagLoadFactor: 1.32 }
};

const defaultState = {
  version: APP_VERSION,
  odometer: 400.00,
  trips: [],
  chargeClock: null,
  followGps: true,
  mapLayer: 'road',
  lastPos: { lat: 14.2118, lon: 121.1653 },
  routeWaypoints: [],
  roadGeometry: [],
  roadDistanceKm: 1.10,
  savedRoutes: [],
  lastChargeReminderLevel: 'none',
  mapHidden: false,
  activeTrip: null,
  lastSavedTripSig: null
};

let state = loadAndMigrateState();

let mapInstance = null;
let roadLayer = null;
let satelliteLayer = null;
let userMarker = null;
let waypointMarkers = [];
let roadPolyline = null;
let trackPolyline = null;
let trackLatLngs = [];
let backgroundWatchId = null;
let gpsTimerInterval = null;
let gpsActive = false;
let gpsPaused = false;
let gpsDistanceKm = 0;
let gpsElapsedSec = 0;
let lastCoords = null;
let clockTickInterval = null;

function fmt2(num, decimals = 2) {
  const n = parseFloat(num);
  if (isNaN(n)) return (0).toFixed(decimals);
  return n.toFixed(decimals);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function sanitizeTrip(t) {
  if (!t || typeof t !== 'object') return null;
  const num = (v, d = 0) => { const n = parseFloat(v); return isNaN(n) ? d : n; };
  const speedMode = ['1', '2', '3'].includes(String(t.speedMode)) ? String(t.speedMode) : '2';
  return {
    id: String(t.id ?? (Date.now() + Math.random())).replace(/[^\w.-]/g, ''),
    date: String(t.date ?? ''),
    startOdo: num(t.startOdo),
    distance: num(t.distance),
    endOdo: num(t.endOdo, num(t.startOdo) + num(t.distance)),
    beforeVolt: num(t.beforeVolt, 79),
    afterVolt: num(t.afterVolt, 75),
    voltState: String(t.voltState ?? 'Resting (Settled)'),
    speedMode,
    afterDateTime: String(t.afterDateTime ?? ''),
    notes: String(t.notes ?? '')
  };
}

function sanitizeTrips(list) {
  return (Array.isArray(list) ? list : []).map(sanitizeTrip).filter(Boolean);
}

function sanitizeChargeClock(c) {
  if (!c || typeof c !== 'object') return null;
  const ok = ['endTime', 'overchargeTime', 'startVolt', 'estHours', 'graceMins'].every((k) => Number.isFinite(Number(c[k])));
  if (!ok) return null;
  return {
    startVolt: Number(c.startVolt), estHours: Number(c.estHours), graceMins: Number(c.graceMins),
    endTime: Number(c.endTime), overchargeTime: Number(c.overchargeTime),
    alarmFired: Boolean(c.alarmFired), overchargeFired: Boolean(c.overchargeFired)
  };
}

function loadAndMigrateState() {
  try {
    for (const key of [
      STORAGE_KEY_V2_0_4,
      STORAGE_KEY_V2_0_3,
      STORAGE_KEY_V2_0_2,
      STORAGE_KEY_V2_0_1,
      STORAGE_KEY_V2,
      STORAGE_KEY_V1
    ]) {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') continue;
        const migrated = {
          ...defaultState,
          ...parsed,
          odometer: typeof parsed.odometer === 'number' ? parseFloat(parsed.odometer.toFixed(2)) : 400.00,
          trips: sanitizeTrips(parsed.trips),
          chargeClock: sanitizeChargeClock(parsed.chargeClock),
          routeWaypoints: Array.isArray(parsed.routeWaypoints) ? parsed.routeWaypoints : [],
          roadGeometry: Array.isArray(parsed.roadGeometry) ? parsed.roadGeometry : [],
          roadDistanceKm: typeof parsed.roadDistanceKm === 'number' ? parsed.roadDistanceKm : 1.10,
          savedRoutes: Array.isArray(parsed.savedRoutes) ? parsed.savedRoutes : [],
          lastChargeReminderLevel: parsed.lastChargeReminderLevel || 'none',
          mapHidden: Boolean(parsed.mapHidden),
          activeTrip: parsed.activeTrip && typeof parsed.activeTrip === 'object' ? parsed.activeTrip : null,
          lastSavedTripSig: parsed.lastSavedTripSig || null,
          version: APP_VERSION
        };
        try { localStorage.setItem(STORAGE_KEY_CURRENT, JSON.stringify(migrated)); } catch (e) {}
        return migrated;
      }
    }
  } catch (e) {
    console.warn('State load warning:', e);
  }
  return { ...defaultState, trips: [], routeWaypoints: [], roadGeometry: [], savedRoutes: [] };
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY_CURRENT, JSON.stringify(state));
  } catch (e) {
    console.warn('Could not save state:', e);
  }
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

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
  } catch (e) {}
}

async function sendAlertNotification(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = navigator.serviceWorker ? await navigator.serviceWorker.getRegistration() : null;
      if (reg && reg.active) {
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

function getCurrentBatteryContext() {
  const formVolt = parseFloat(document.getElementById('beforeVolt')?.value);
  const latestTrip = state.trips[0];
  const activeVolt = latestTrip ? parseFloat(latestTrip.afterVolt) : (!isNaN(formVolt) ? formVolt : 80.0);
  const socPct = estimateSlaPercentExact(activeVolt);

  // Voltage sag increases as battery % drops below 100%
  const depletionRatio = Math.max(0, Math.min(1, (100 - socPct) / 100));
  const sagFactor = 0.04 + depletionRatio * 0.24; // ~4% at 100% up to ~28% near 0%
  const estimatedSagVolts = parseFloat((depletionRatio * 4.8).toFixed(2));

  return {
    voltage: activeVolt,
    socPct,
    depletionRatio,
    sagFactor,
    estimatedSagVolts,
    hasTrips: Boolean(latestTrip)
  };
}

function getSagAdjustedSpeedRange(gearKey, socPct) {
  const spec = GEAR_SPEED_SPECS[String(gearKey)] || GEAR_SPEED_SPECS['2'];
  const depletion = Math.max(0, Math.min(1, (100 - socPct) / 100));
  const speedRetention = Math.max(0.72, 1.0 - depletion * 0.22 * spec.sagLoadFactor);
  const adjMin = parseFloat((spec.minCap * speedRetention).toFixed(1));
  const adjMax = parseFloat((spec.maxCap * speedRetention).toFixed(1));
  const adjCruise = parseFloat((((adjMin + adjMax) / 2)).toFixed(1));
  return {
    ...spec,
    adjMin,
    adjMax,
    adjCruise,
    speedRetention
  };
}

function getChargeReminderStatus(socPct, voltage) {
  if (socPct <= 25 || voltage <= 67.5) {
    return {
      level: 'urgent',
      badge: 'URGENT CHARGE REMINDER',
      title: `Charge Now (${fmt2(socPct)}% SLA • ${fmt2(voltage)}V)`,
      message: `Battery is low (${fmt2(socPct)}%) with heavy voltage sag & speed drop. Plug in the 72V 5A charger soon and avoid Speed 3.`
    };
  }
  if (socPct <= 50 || voltage <= 72.0) {
    return {
      level: 'warn',
      badge: 'CHARGE REMINDER',
      title: `Plan Charge Soon (${fmt2(socPct)}% SLA • ${fmt2(voltage)}V)`,
      message: `At or below 50% SLA (72.00V). Top speeds sag noticeably as voltage drops—schedule a charge before riding further.`
    };
  }
  return {
    level: 'ok',
    badge: 'BATTERY HEALTHY',
    title: `Healthy Pack (${fmt2(socPct)}% SLA • ${fmt2(voltage)}V)`,
    message: `Voltage sag is minimal. Speeds stay closer to rated caps (S1: 30–33, S2: 41–42, S3: 50–55 km/h).`
  };
}

function updateChargeRemindersEverywhere() {
  const ctx = getCurrentBatteryContext();
  const status = getChargeReminderStatus(ctx.socPct, ctx.voltage);

  const banner = document.getElementById('chargeReminderBanner');
  banner.classList.remove('hidden', 'reminder-ok', 'reminder-warn', 'reminder-urgent');
  banner.classList.add(`reminder-${status.level}`);
  document.getElementById('reminderTitle').textContent = `${status.badge} — ${status.title}`;
  document.getElementById('reminderMessage').textContent = status.message;

  const tabCard = document.getElementById('chargeClockReminderBox');
  if (tabCard) {
    document.getElementById('chargeClockReminderTitle').textContent = `${status.badge}: ${status.title}`;
    document.getElementById('chargeClockReminderBody').textContent = status.message;
  }

  const sagRemText = document.getElementById('sagChargeReminderText');
  if (sagRemText) {
    sagRemText.textContent = `${status.title} • Est. sag: ~${fmt2(ctx.estimatedSagVolts)}V`;
  }

  const s1 = getSagAdjustedSpeedRange('1', ctx.socPct);
  const s2 = getSagAdjustedSpeedRange('2', ctx.socPct);
  const s3 = getSagAdjustedSpeedRange('3', ctx.socPct);
  if (document.getElementById('sagSpeed1Info')) {
    document.getElementById('sagSpeed1Info').textContent =
      `Cap ${s1.rangeText} → Now ~${s1.adjMin}–${s1.adjMax} km/h`;
    document.getElementById('sagSpeed2Info').textContent =
      `Cap ${s2.rangeText} → Now ~${s2.adjMin}–${s2.adjMax} km/h`;
    document.getElementById('sagSpeed3Info').textContent =
      `Cap ${s3.rangeText} → Now ~${s3.adjMin}–${s3.adjMax} km/h`;
  }

  if (status.level !== 'ok' && state.lastChargeReminderLevel !== status.level) {
    state.lastChargeReminderLevel = status.level;
    saveState();
    sendAlertNotification(status.title, status.message);
  } else if (status.level === 'ok' && state.lastChargeReminderLevel !== 'none') {
    state.lastChargeReminderLevel = 'none';
    saveState();
  }
}

function estimateChargeHoursFromRestedVolt(restedVolt) {
  const v = parseFloat(restedVolt);
  if (isNaN(v)) return 8.50;
  if (v >= 80.0) return 0.50;
  if (Math.abs(v - 72.0) < 0.001) return 8.50;
  const hours = ((80.0 - v) / 8.0) * 8.50;
  return parseFloat(Math.min(12.00, Math.max(0.50, hours)).toFixed(2));
}

function estimateDistanceVoltageRange(distKm, gearMode = '2') {
  const d = Math.max(0, parseFloat(distKm) || 0);
  const spec = GEAR_SPEED_SPECS[String(gearMode)] || GEAR_SPEED_SPECS['2'];
  const gearScale = spec.sagLoadFactor || 1.05;
  // Calibrated so 20 km trip uses ~3.00–4.00 V (0.15 V/km to 0.20 V/km scaled gently by gear)
  const lowV = parseFloat((d * 0.15 * (0.9 + (gearScale - 1.05) * 0.35)).toFixed(2));
  const highV = parseFloat((d * 0.20 * (0.9 + (gearScale - 1.05) * 0.35)).toFixed(2));
  const midV = parseFloat(((lowV + highV) / 2).toFixed(2));
  return { lowV, highV, midV };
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
  if (effKm > 0) {
    const observed = totalDrop / effKm;
    return Math.max(0.15, Math.min(0.22, observed));
  }
  return 0.175;
}

function getSpeedFactorForMode(mode) {
  const spec = GEAR_SPEED_SPECS[String(mode)] || GEAR_SPEED_SPECS['2'];
  return spec.sagLoadFactor;
}

function populateDropdowns() {
  const beforeSelect = document.getElementById('beforeVolt');
  const afterSelect = document.getElementById('afterVolt');
  const restedChargeSelect = document.getElementById('restedChargeVolt');

  const voltOptions = [];
  for (let v = 84.0; v >= 63.0; v -= 0.5) {
    const tag = v > 80.0 ? ' (Unrested 80V+)' : '';
    voltOptions.push(`<option value="${v.toFixed(2)}">${v.toFixed(2)}V${tag}</option>`);
  }
  const voltHtml = voltOptions.join('');
  beforeSelect.innerHTML = voltHtml;
  afterSelect.innerHTML = voltHtml;

  const restedOptions = [];
  for (let v = 80.0; v >= 63.0; v -= 0.5) {
    const note = Math.abs(v - 72.0) < 0.01 ? ' (8.50h Full)' : '';
    restedOptions.push(`<option value="${v.toFixed(2)}">${v.toFixed(2)}V${note}</option>`);
  }
  restedChargeSelect.innerHTML = restedOptions.join('');

  beforeSelect.value = '79.00';
  afterSelect.value = '75.00';
  restedChargeSelect.value = '72.00';

  const distSelect = document.getElementById('distDropdown');
  let distHtml = `<option value="custom">Road Route / Exact 2-Decimal / GPS (km)</option>`;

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
    distHtml += `<option value="${w.toFixed(2)}">${w.toFixed(2)} km</option>`;
    for (let d = 1; d <= 9; d++) {
      const val = parseFloat((w + d / 10).toFixed(2));
      distHtml += `<option value="${val.toFixed(2)}">${val.toFixed(2)} km</option>`;
    }
  });

  distSelect.innerHTML = distHtml;
  distSelect.value = 'custom';
  document.getElementById('customDistInput').value = fmt2(state.roadDistanceKm || 1.10);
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

  const routeVoltEl = document.getElementById('routeStartVolt');
  if (document.activeElement !== routeVoltEl) {
    routeVoltEl.value = fmt2(bV);
  }
  updateRouteAdvisor();
  updateChargeRemindersEverywhere();
}

function updateRouteAdvisor(syncCruiseFromGear = false) {
  const distKm = Math.max(0, parseFloat(document.getElementById('routeTargetKm').value) || 0);
  const startV = parseFloat(document.getElementById('routeStartVolt').value) || 72.0;
  const startSoc = estimateSlaPercentExact(startV);
  const mode = document.getElementById('routeSpeedMode').value;
  const gearInfo = getSagAdjustedSpeedRange(mode, startSoc);

  const speedInputEl = document.getElementById('routeAvgSpeed');
  if (syncCruiseFromGear || document.activeElement !== speedInputEl) {
    speedInputEl.value = fmt2(gearInfo.adjCruise);
  }

  const speedKmh = Math.max(1, parseFloat(speedInputEl.value) || gearInfo.adjCruise);
  const hours = distKm / speedKmh;
  const mins = hours * 60;

  const voltRange = estimateDistanceVoltageRange(distKm, mode);
  const estDropV = voltRange.midV;
  const estArrivalV = startV - estDropV;

  document.getElementById('advGearCap').textContent =
    `Cap ${gearInfo.rangeText} • Sag-adj. ~${fmt2(gearInfo.adjMin, 1)}–${fmt2(gearInfo.adjMax, 1)} km/h`;
  document.getElementById('advRideTime').textContent =
    `${fmt2(distKm)} km • ${fmt2(hours)} hrs (${fmt2(mins)} mins) @ ${fmt2(speedKmh, 1)} km/h`;
  document.getElementById('advVoltDrop').textContent =
    `~${fmt2(voltRange.lowV)}–${fmt2(voltRange.highV)} V cost (${fmt2(estDropV)} V est.) → ~${fmt2(estArrivalV)} V`;

  const verdictEl = document.getElementById('advReachVerdict');
  if (estArrivalV < 63.0) {
    verdictEl.className = 'verdict-no';
    verdictEl.textContent = `NO — Below 63.00V cutoff (${fmt2(estArrivalV)} V). Charge first!`;
  } else if (estArrivalV < 72.0 || startSoc <= 50) {
    verdictEl.className = 'verdict-warn';
    verdictEl.textContent = `SAG & LOW CHARGE — Est. ${fmt2(estArrivalV)} V. Expect speed sag; charge soon.`;
  } else {
    verdictEl.className = 'verdict-ok';
    verdictEl.textContent = `YES — Enough voltage left (~${fmt2(estArrivalV)} V at arrival).`;
  }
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

function polylineLengthKm(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineKm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  }
  return total;
}

async function computeRoadRouteFromWaypoints(waypoints) {
  if (!waypoints || waypoints.length < 2) return;

  let geom = waypoints.map((p) => [p.lat, p.lon]);
  let distKm = polylineLengthKm(geom);

  try {
    const coordStr = waypoints.map((p) => `${p.lon},${p.lat}`).join(';');
    const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`;
    const resp = await fetch(url);
    if (resp.ok) {
      const data = await resp.json();
      if (data.code === 'Ok' && data.routes && data.routes[0]) {
        const r = data.routes[0];
        distKm = parseFloat((r.distance / 1000).toFixed(2));
        if (r.geometry && Array.isArray(r.geometry.coordinates)) {
          geom = r.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        }
        document.getElementById('routeStatusText').textContent =
          `Road route snapped (${fmt2(distKm)} km) • Saved for offline use`;
      }
    }
  } catch (e) {
    document.getElementById('routeStatusText').textContent =
      `Offline/saved route active (${fmt2(distKm)} km)`;
  }

  state.roadGeometry = geom;
  state.roadDistanceKm = parseFloat(Math.max(0.10, distKm).toFixed(2));
  saveState();

  if (mapInstance) mapInstance.setRoute(state.roadGeometry || []);

  syncRoadDistanceToInputs(state.roadDistanceKm);
}

function syncRoadDistanceToInputs(km) {
  const valStr = fmt2(km);
  document.getElementById('routeTargetKm').value = valStr;
  document.getElementById('distDropdown').value = 'custom';
  document.getElementById('customDistWrap').classList.remove('hidden');
  document.getElementById('customDistInput').value = valStr;
  updateLiveFormHints();
}

function renderWaypointMarkers() {
  if (mapInstance) mapInstance.setWaypoints(state.routeWaypoints || []);
}

async function addRoadWaypoint(lat, lon, resetRoute = false) {
  if (resetRoute || state.routeWaypoints.length >= 4) {
    const origin = state.lastPos || { lat, lon };
    state.routeWaypoints = [
      { lat: origin.lat, lon: origin.lon },
      { lat, lon }
    ];
  } else if (state.routeWaypoints.length === 0) {
    const origin = state.lastPos || { lat, lon };
    state.routeWaypoints = [
      { lat: origin.lat, lon: origin.lon },
      { lat, lon }
    ];
  } else {
    state.routeWaypoints.push({ lat, lon });
  }

  renderWaypointMarkers();
  await computeRoadRouteFromWaypoints(state.routeWaypoints);
  showToast(`Road route updated: ${fmt2(state.roadDistanceKm)} km`);
}

function parseGoogleMapsInput(rawText) {
  const text = (rawText || '').trim();
  if (!text) return null;

  const points = [];
  const pairRegex = /(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/g;
  let match;
  while ((match = pairRegex.exec(text)) !== null) {
    const lat = parseFloat(match[1]);
    const lon = parseFloat(match[2]);
    if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      points.push({ lat, lon });
    }
  }

  if (points.length >= 2) {
    return points;
  }
  if (points.length === 1 && state.lastPos) {
    return [{ lat: state.lastPos.lat, lon: state.lastPos.lon }, points[0]];
  }
  return null;
}

async function loadRouteFromGoogleMapsInput() {
  const inputVal = document.getElementById('gmapsRouteInput').value;
  const parsedPts = parseGoogleMapsInput(inputVal);
  if (!parsedPts || parsedPts.length < 2) {
    showToast('Paste a Google Maps link/coords with origin & destination (lat,lng)');
    return;
  }

  state.routeWaypoints = parsedPts;
  renderWaypointMarkers();
  await computeRoadRouteFromWaypoints(state.routeWaypoints);
  if (mapInstance && parsedPts[0]) mapInstance.panTo(parsedPts[0].lat, parsedPts[0].lon, 15);
  showToast(`Loaded ${parsedPts.length}-point road route (${fmt2(state.roadDistanceKm)} km)`);
}

function openGoogleMapsRoutePicker() {
  const origin = state.lastPos || { lat: 14.2118, lon: 121.1653 };
  const dest =
    state.routeWaypoints.length > 0
      ? state.routeWaypoints[state.routeWaypoints.length - 1]
      : origin;
  const url = `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lon}&destination=${dest.lat},${dest.lon}&travelmode=driving`;
  window.open(url, '_blank', 'noopener,noreferrer');
  showToast('Opened Google Maps—copy the route URL/coords and paste in "Load Route"');
}

function saveCurrentRouteOffline() {
  if (!state.roadGeometry || state.roadGeometry.length < 2) {
    showToast('Set a road route on the map first');
    return;
  }
  const routeObj = {
    id: Date.now().toString(),
    name: `Route ${state.savedRoutes.length + 1} (${fmt2(state.roadDistanceKm)} km)`,
    distanceKm: state.roadDistanceKm,
    waypoints: state.routeWaypoints,
    geometry: state.roadGeometry
  };
  state.savedRoutes.unshift(routeObj);
  saveState();
  showToast(`Saved "${routeObj.name}" for offline use`);
}

function exportRouteGpx() {
  const pts = state.roadGeometry && state.roadGeometry.length > 1
    ? state.roadGeometry.map(([lat, lon]) => ({ lat, lon }))
    : state.routeWaypoints;

  if (!pts || pts.length < 2) {
    showToast('No road route points to export');
    return;
  }

  const trkpts = pts
    .map((p) => `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"></trkpt>`)
    .join('\n');

  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="NWOW WSP Monitor v2.0.56-beta">
  <trk>
    <name>NWOW WSP Road Route (${fmt2(state.roadDistanceKm)} km)</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;

  downloadFile(gpx, `nwow-wsp-route-${fmt2(state.roadDistanceKm)}km.gpx`, 'application/gpx+xml');
}

async function handleRouteFileImport(file) {
  if (!file) return;
  const text = await file.text();
  if (file.name.toLowerCase().endsWith('.gpx') || text.includes('<trkpt')) {
    const parser = new DOMParser();
    const xml = parser.parseFromString(text, 'application/xml');
    const trkpts = Array.from(xml.querySelectorAll('trkpt'));
    const geom = trkpts
      .map((el) => [parseFloat(el.getAttribute('lat')), parseFloat(el.getAttribute('lon'))])
      .filter(([lat, lon]) => !isNaN(lat) && !isNaN(lon));

    if (geom.length >= 2) {
      state.roadGeometry = geom;
      state.routeWaypoints = [
        { lat: geom[0][0], lon: geom[0][1] },
        { lat: geom[geom.length - 1][0], lon: geom[geom.length - 1][1] }
      ];
      state.roadDistanceKm = parseFloat(polylineLengthKm(geom).toFixed(2));
      saveState();
      renderWaypointMarkers();
      if (mapInstance) mapInstance.setRoute(state.roadGeometry);
      syncRoadDistanceToInputs(state.roadDistanceKm);
      showToast(`Imported GPX road route: ${fmt2(state.roadDistanceKm)} km`);
      return;
    }
  }

  try {
    const parsed = JSON.parse(text);
    const geom = (Array.isArray(parsed && parsed.geometry) ? parsed.geometry : [])
      .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]))
      .map((p) => [+p[0], +p[1]]);
    if (geom.length >= 2) {
      state.roadGeometry = geom;
      state.routeWaypoints = Array.isArray(parsed.waypoints)
        ? parsed.waypoints.filter((w) => w && Number.isFinite(+w.lat) && Number.isFinite(+w.lon)).map((w) => ({ lat: +w.lat, lon: +w.lon }))
        : state.routeWaypoints;
      state.roadDistanceKm =
        typeof parsed.distanceKm === 'number' && parsed.distanceKm > 0
          ? parseFloat(parsed.distanceKm.toFixed(2))
          : parseFloat(polylineLengthKm(geom).toFixed(2));
      saveState();
      renderWaypointMarkers();
      if (mapInstance) mapInstance.setRoute(state.roadGeometry);
      syncRoadDistanceToInputs(state.roadDistanceKm);
      showToast(`Imported JSON road route: ${fmt2(state.roadDistanceKm)} km`);
      return;
    }
  } catch (e) {}

  showToast('Could not read GPX/JSON route file');
}

function initLeafletMap() {
  const canvas = document.getElementById('offlineMapCanvas');
  if (!canvas || mapInstance) return;
  mapInstance = new window.OfflineMapEngine(canvas, {
    lat: state.lastPos?.lat ?? 14.2118,
    lon: state.lastPos?.lon ?? 121.1653,
    onTap: (lat, lon) => addRoadWaypoint(lat, lon, false)
  });
  mapInstance.follow = Boolean(state.followGps);
  mapInstance.setRoute(state.roadGeometry || []);
  mapInstance.setWaypoints(state.routeWaypoints || []);
  if (state.lastPos) mapInstance.setPosition(state.lastPos.lat, state.lastPos.lon);
  const layerBtn = document.getElementById('btnMapLayerToggle');
  layerBtn.textContent = 'Layer: Road';
  layerBtn.disabled = true;
  document.getElementById('btnFollowToggle').textContent = `Follow: ${state.followGps ? 'ON' : 'OFF'}`;
  startContinuousFollowGps();
  if ('DeviceOrientationEvent' in window) {
    window.addEventListener('deviceorientationabsolute', onDeviceHeading, true);
    window.addEventListener('deviceorientation', onDeviceHeading, true);
  }
}

function onDeviceHeading(event) {
  let heading = Number.isFinite(event.webkitCompassHeading) ? event.webkitCompassHeading :
    Number.isFinite(event.alpha) ? (360 - event.alpha) % 360 : null;
  if (heading !== null && mapInstance) {
    mapInstance.setHeading(heading);
    const needle = document.querySelector('#mapCompass i');
    if (needle) needle.style.transform = `rotate(${heading}deg)`;
  }
}

function toggleMapLayer() {
  showToast('Road map style is active');
}

function toggleFollowMode() {
  state.followGps = !state.followGps;
  saveState();
  const btn = document.getElementById('btnFollowToggle');
  btn.textContent = `Follow: ${state.followGps ? 'ON' : 'OFF'}`;
  btn.classList.toggle('active-toggle', state.followGps);
  if (state.followGps && mapInstance && state.lastPos) mapInstance.panTo(state.lastPos.lat, state.lastPos.lon);
}

async function cacheVisibleMapTiles() {
  if (!mapInstance) return showToast('Map is not ready');
  const btn = document.getElementById('btnCacheAreaTiles');
  btn.disabled = true;
  btn.textContent = 'Caching…';
  try {
    const result = await mapInstance.cacheArea();
    showToast(`Saved ${result.done}/${result.total} available map tiles. Offline coverage depends on downloaded tiles.`);
  } catch (e) {
    showToast('Map tile cache unavailable on this device');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cache Tiles';
  }
}

function formatHMS(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

let lastGpsFixMs = 0;

function persistActiveTripSnapshot() {
  if (!gpsActive && !gpsPaused && gpsDistanceKm <= 0 && gpsElapsedSec <= 0) {
    state.activeTrip = null;
    saveState();
    return;
  }
  state.activeTrip = {
    active: gpsActive,
    paused: gpsPaused,
    distanceKm: parseFloat(gpsDistanceKm.toFixed(4)),
    elapsedSec: gpsElapsedSec,
    lastCoords,
    track: trackLatLngs.slice(-2000),
    savedAt: Date.now()
  };
  saveState();
}

function updateFullScreenHud(speedKmh = 0) {
  const hud = document.getElementById('fullTripHud');
  const box = document.getElementById('realMapContainer');
  const isFull = Boolean(gpsActive || gpsPaused);
  if (hud) hud.classList.toggle('hidden', !isFull);
  if (box) {
    box.classList.toggle('fullscreen-trip-map', isFull);
    box.classList.toggle('hidden', Boolean(state.mapHidden) && !isFull);
  }
  if (mapInstance) {
    setTimeout(() => mapInstance.invalidateSize(), 60);
  }
  if (!isFull) return;

  const startVolt = parseFloat(document.getElementById('beforeVolt')?.value || '79.00');
  const gearMode = document.getElementById('speedMode')?.value || '2';
  const vRange = estimateDistanceVoltageRange(gpsDistanceKm, gearMode);
  const estVoltLeft = Math.max(63.0, startVolt - vRange.midV);
  const liveOdo = parseFloat((state.odometer + gpsDistanceKm).toFixed(2));

  if (document.getElementById('hudStatusText')) {
    document.getElementById('hudStatusText').textContent = gpsPaused ? 'GPS Paused' : 'Live GPS Trip';
  }
  if (document.getElementById('hudDist')) {
    document.getElementById('hudDist').textContent = `${fmt2(gpsDistanceKm)} km`;
  }
  if (document.getElementById('hudSpeed')) {
    document.getElementById('hudSpeed').textContent = `${fmt2(speedKmh)} km/h`;
  }
  if (document.getElementById('hudVoltUsed')) {
    document.getElementById('hudVoltUsed').textContent = `~${fmt2(vRange.lowV)}–${fmt2(vRange.highV)} V`;
  }
  if (document.getElementById('hudVoltEst')) {
    document.getElementById('hudVoltEst').textContent = `~${fmt2(estVoltLeft)} V`;
  }
  if (document.getElementById('hudOdo')) {
    document.getElementById('hudOdo').textContent = `${fmt2(liveOdo)} km`;
  }
  if (document.getElementById('hudTime')) {
    document.getElementById('hudTime').textContent = formatHMS(gpsElapsedSec);
  }
  if (document.getElementById('btnHudPause')) {
    document.getElementById('btnHudPause').textContent = gpsPaused ? 'Resume' : 'Pause';
  }
}

function startContinuousFollowGps() {
  if (!('geolocation' in navigator) || backgroundWatchId !== null) return;
  backgroundWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy, speed } = pos.coords;
      const nowMs = Date.now();
      state.lastPos = { lat: latitude, lon: longitude };

      document.getElementById('gpsAccDisplay').textContent = `${fmt2(accuracy, 0)} m`;
      const speedKmh = speed !== null && speed >= 0 ? speed * 3.6 : 0;
      if (!gpsActive) {
        document.getElementById('gpsSpeedBadge').textContent = `${fmt2(speedKmh)} km/h`;
      }

      const course = Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0 ? pos.coords.heading : null;
      if (mapInstance) {
        mapInstance.setPosition(latitude, longitude, course, speed);
        if (course !== null) {
          const needle = document.querySelector('#mapCompass i');
          if (needle) needle.style.transform = `rotate(${course}deg)`;
        }
      }

      if (gpsActive && gpsPaused) {
        lastCoords = null;
        lastGpsFixMs = 0;
        updateFullScreenHud(0);
      } else if (gpsActive) {
        document.getElementById('gpsSpeedBadge').textContent = `${fmt2(speedKmh)} km/h`;
        const accLimit = 35;
        if (accuracy <= accLimit) {
          if (!lastCoords) {
            lastCoords = { lat: latitude, lon: longitude };
            lastGpsFixMs = nowMs;
            trackLatLngs.push([latitude, longitude]);
            persistActiveTripSnapshot();
          } else {
            const delta = haversineKm(lastCoords.lat, lastCoords.lon, latitude, longitude);
            const dtHours = Math.max(0.0005, (nowMs - (lastGpsFixMs || nowMs - 1000)) / 3600000);
            const impliedSpeed = delta / dtHours;
            // Filter out jitter (<2m) and wild GPS spikes (>110 km/h)
            if (delta >= 0.002 && impliedSpeed <= 110) {
              gpsDistanceKm += delta;
              lastCoords = { lat: latitude, lon: longitude };
              lastGpsFixMs = nowMs;
              trackLatLngs.push([latitude, longitude]);
              document.getElementById('gpsDistDisplay').textContent = `${fmt2(gpsDistanceKm)} km`;
              if (mapInstance) mapInstance.setTrack(trackLatLngs);
              persistActiveTripSnapshot();
            }
          }
        }
        updateFullScreenHud(speedKmh);
      } else {
        saveState();
      }
    },
    (err) => {
      if (!gpsActive) {
        navigator.geolocation.clearWatch(backgroundWatchId);
        backgroundWatchId = null;
      } else {
        document.getElementById('gpsStatus').textContent = `GPS Error: ${err.message}`;
      }
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 12000 }
  );
}

function startGpsTracking() {
  if (!('geolocation' in navigator)) {
    showToast('GPS is not supported in this browser.');
    return;
  }
  state.mapHidden = false;
  if (!gpsActive && !gpsPaused) {
    gpsDistanceKm = 0;
    gpsElapsedSec = 0;
    lastCoords = null;
    lastGpsFixMs = 0;
    trackLatLngs = [];
    document.getElementById('gpsDistDisplay').textContent = '0.00 km';
    document.getElementById('gpsTimerDisplay').textContent = '00:00:00';
    if (mapInstance) mapInstance.setTrack(trackLatLngs);
    setDefaultDates();
  }
  gpsActive = true;
  gpsPaused = false;
  persistActiveTripSnapshot();
  startContinuousFollowGps();
  document.getElementById('gpsStatus').textContent = 'Tracking GPS • Full-screen trip active';
  document.getElementById('btnStartGps').disabled = true;
  document.getElementById('btnPauseGps').disabled = false;
  document.getElementById('btnStopApplyGps').disabled = false;
  updateFullScreenHud(0);

  clearInterval(gpsTimerInterval);
  gpsTimerInterval = setInterval(() => {
    if (!gpsPaused) {
      gpsElapsedSec += 1;
      document.getElementById('gpsTimerDisplay').textContent = formatHMS(gpsElapsedSec);
      if (document.getElementById('hudTime')) {
        document.getElementById('hudTime').textContent = formatHMS(gpsElapsedSec);
      }
      if (gpsElapsedSec % 3 === 0) persistActiveTripSnapshot();
    }
  }, 1000);
}

function pauseGpsTracking() {
  gpsPaused = !gpsPaused;
  document.getElementById('btnPauseGps').textContent = gpsPaused ? 'Resume' : 'Pause';
  document.getElementById('gpsStatus').textContent = gpsPaused ? 'GPS Paused' : 'Tracking GPS...';
  persistActiveTripSnapshot();
  updateFullScreenHud(0);
}

function finishAndFillGps() {
  clearInterval(gpsTimerInterval);

  const exactGpsKm = parseFloat(gpsDistanceKm.toFixed(2));
  const roadKm = parseFloat(parseFloat(document.getElementById('routeTargetKm').value || '0').toFixed(2));
  const finalKm = exactGpsKm > 0 ? exactGpsKm : roadKm > 0 ? roadKm : 1.10;

  document.getElementById('distDropdown').value = 'custom';
  document.getElementById('customDistWrap').classList.remove('hidden');
  document.getElementById('customDistInput').value = fmt2(finalKm);

  const now = new Date();
  const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  document.getElementById('afterDateTime').value = isoLocal;

  // Automatically add completed trip distance to ODO and record trip safely without duplicates
  const startOdo = parseFloat(state.odometer.toFixed(2));
  const endOdo = parseFloat((startOdo + finalKm).toFixed(2));
  const beforeVolt = parseFloat(document.getElementById('beforeVolt').value) || 79.00;
  const vRange = estimateDistanceVoltageRange(finalKm, document.getElementById('speedMode').value || '2');
  const afterVolt = parseFloat(Math.max(63.0, beforeVolt - vRange.midV).toFixed(2));
  const dateStr = document.getElementById('tripDate').value || isoLocal.slice(0, 10);
  const sig = `${dateStr}|${fmt2(startOdo)}|${fmt2(finalKm)}|${fmt2(endOdo)}`;

  if (state.lastSavedTripSig !== sig) {
    state.trips.unshift({
      id: Date.now().toString(),
      date: dateStr,
      startOdo,
      distance: finalKm,
      endOdo,
      beforeVolt,
      afterVolt,
      voltState: document.getElementById('voltState').value,
      speedMode: document.getElementById('speedMode').value,
      afterDateTime: isoLocal,
      notes: (document.getElementById('tripNotes').value || '').trim()
    });
    state.odometer = endOdo;
    state.lastSavedTripSig = sig;
  }

  gpsActive = false;
  gpsPaused = false;
  state.activeTrip = null;
  saveState();
  renderAll();
  updateFullScreenHud(0);

  if (backgroundWatchId !== null && !mapInstance) {
    navigator.geolocation.clearWatch(backgroundWatchId);
    backgroundWatchId = null;
  }
  document.getElementById('btnStartGps').disabled = false;
  document.getElementById('btnPauseGps').disabled = true;
  document.getElementById('btnPauseGps').textContent = 'Pause';
  document.getElementById('btnStopApplyGps').disabled = true;
  document.getElementById('gpsStatus').textContent = `Trip finished (${fmt2(finalKm)} km) • ODO: ${fmt2(endOdo)} km`;

  updateLiveFormHints();
  showToast(`Trip finished! ODO updated to ${fmt2(endOdo)} km`);
}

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

function renderAll() {
  document.getElementById('headerOdo').textContent = `${fmt2(state.odometer)} km`;
  document.getElementById('manualOdoInput').value = fmt2(state.odometer);
  document.getElementById('currentOdo').value = fmt2(state.odometer);
  if (state.roadDistanceKm) {
    document.getElementById('routeTargetKm').value = fmt2(state.roadDistanceKm);
  }
  updateLiveFormHints();
  updateChargeEstimatePreview();
  renderBatteryTab();
  renderHistoryTab();
  tickChargeClock();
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

  const rem = getChargeReminderStatus(soc, v);
  let advice = `${rem.message} Recharge before dropping below 72.00V (50.00% SLA) for longer battery life.`;
  if (v > 80.0) {
    advice = `Unrested/surface voltage (${fmt2(v)}V) exceeds 80.00V. Let the pack rest before judging true resting state of charge.`;
  } else if (v <= 72.0) {
    advice = `${rem.message} At or below 72.00V (50.00% SLA), voltage sag is higher and full charge to 80.00V+ takes ~8.50 hrs (8½h).`;
  }
  document.getElementById('slaAdviceText').textContent = advice;

  let totalKm = 0;
  state.trips.forEach((t) => {
    totalKm += parseFloat(t.distance) || 0;
  });

  const vPerKm = getAvgVoltageDropPerKm();
  const usableVolts = Math.max(0, Math.min(v, 80.0) - 72.0);
  const estRange = vPerKm > 0 ? usableVolts / vPerKm : 0;

  const usableToCutoff = Math.max(0, v - 63.0);
  const maxEstKm = parseFloat((usableToCutoff / 0.175).toFixed(2));
  const safeKmTo72 = parseFloat((Math.max(0, v - 72.0) / 0.175).toFixed(2));
  const plannedKm = parseFloat(document.getElementById('routeTargetKm')?.value || state.roadDistanceKm || 20);
  const routeCost = estimateDistanceVoltageRange(plannedKm, document.getElementById('speedMode')?.value || '2');

  document.getElementById('statEfficiency').textContent = `${fmt2(vPerKm)} V/km (20km≈3-4V)`;
  document.getElementById('statEstRange').textContent = `${fmt2(safeKmTo72)} km (to 72V) / ${fmt2(maxEstKm)} km max`;

  if (document.getElementById('batRemainingDist')) {
    document.getElementById('batRemainingDist').textContent =
      `~${fmt2(safeKmTo72)} km to 72.00V (~${fmt2(maxEstKm)} km to 63.00V cutoff)`;
  }
  if (document.getElementById('batRouteVoltCost')) {
    document.getElementById('batRouteVoltCost').textContent =
      `${fmt2(plannedKm)} km ≈ ${fmt2(routeCost.lowV)}–${fmt2(routeCost.highV)} V (est. ${fmt2(routeCost.midV)} V)`;
  }
  if (document.getElementById('batSufficiencyAdvisory')) {
    const advEl = document.getElementById('batSufficiencyAdvisory');
    if (v - routeCost.highV < 63.0) {
      advEl.className = 'verdict-no';
      advEl.textContent = `Insufficient battery for ${fmt2(plannedKm)} km (~${fmt2(routeCost.lowV)}–${fmt2(routeCost.highV)} V needed). Charge first.`;
    } else if (v - routeCost.highV < 72.0 || soc <= 50) {
      advEl.className = 'verdict-warn';
      advEl.textContent = `Tight/sagging margin for ${fmt2(plannedKm)} km (~${fmt2(routeCost.lowV)}–${fmt2(routeCost.highV)} V). Ride gently or charge soon.`;
    } else {
      advEl.className = 'verdict-ok';
      advEl.textContent = `Sufficient estimated voltage for ${fmt2(plannedKm)} km (~${fmt2(routeCost.lowV)}–${fmt2(routeCost.highV)} V).`;
    }
  }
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
          <span class="history-date">${escapeHtml(t.date)} • +${fmt2(t.distance)} km</span>
          <button type="button" class="btn btn-danger" data-trip-id="${escapeHtml(t.id)}">Delete</button>
        </div>
        <div class="history-tags">
          <span class="tag">Odo: ${fmt2(t.startOdo)} km → ${fmt2(t.endOdo)} km</span>
          <span class="tag">${fmt2(t.beforeVolt)}V → ${fmt2(t.afterVolt)}V</span>
          <span class="tag">Speed ${escapeHtml(t.speedMode)} (${GEAR_SPEED_SPECS[String(t.speedMode)]?.rangeText || ''})</span>
        </div>
        <div class="history-meta">
          <div>State: ${escapeHtml(t.voltState)}</div>
          <div>After Date/Time: ${escapeHtml(t.afterDateTime.replace('T', ' '))}</div>
          ${t.notes ? `<div>Notes: ${escapeHtml(t.notes)}</div>` : ''}
        </div>
      </article>
    `
    )
    .join('');
}

function switchToTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  const targetBtn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
  const targetPanel = document.getElementById(tabId);
  if (targetBtn) targetBtn.classList.add('active');
  if (targetPanel) targetPanel.classList.add('active');
  if (tabId === 'tripTab' && mapInstance) {
    setTimeout(() => mapInstance.invalidateSize(), 100);
  }
}

window.deleteTrip = function (id) {
  state.trips = state.trips.filter((t) => t.id !== id);
  saveState();
  renderAll();
  showToast('Trip deleted');
};

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('historyList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-trip-id]');
    if (btn) window.deleteTrip(btn.dataset.tripId);
  });

  populateDropdowns();
  setDefaultDates();
  if (state.activeTrip && (state.activeTrip.active || state.activeTrip.paused || state.activeTrip.distanceKm > 0)) {
    gpsDistanceKm = Number(state.activeTrip.distanceKm) || 0;
    gpsElapsedSec = Number(state.activeTrip.elapsedSec) || 0;
    lastCoords = state.activeTrip.lastCoords || null;
    trackLatLngs = Array.isArray(state.activeTrip.track) ? state.activeTrip.track : [];
    gpsActive = Boolean(state.activeTrip.active);
    gpsPaused = Boolean(state.activeTrip.paused);
    document.getElementById('gpsDistDisplay').textContent = `${fmt2(gpsDistanceKm)} km`;
    document.getElementById('gpsTimerDisplay').textContent = formatHMS(gpsElapsedSec);
    document.getElementById('btnStartGps').disabled = gpsActive;
    document.getElementById('btnPauseGps').disabled = !gpsActive && !gpsPaused;
    document.getElementById('btnStopApplyGps').disabled = !gpsActive && !gpsPaused;
    if (gpsActive || gpsPaused) {
      clearInterval(gpsTimerInterval);
      gpsTimerInterval = setInterval(() => {
        if (!gpsPaused) {
          gpsElapsedSec += 1;
          document.getElementById('gpsTimerDisplay').textContent = formatHMS(gpsElapsedSec);
          if (document.getElementById('hudTime')) document.getElementById('hudTime').textContent = formatHMS(gpsElapsedSec);
          if (gpsElapsedSec % 3 === 0) persistActiveTripSnapshot();
        }
      }, 1000);
    }
  }
  renderAll();
  initLeafletMap();
  if (trackLatLngs.length && mapInstance) mapInstance.setTrack(trackLatLngs);
  updateFullScreenHud(0);

  clockTickInterval = setInterval(() => {
    tickChargeClock();
    updateChargeRemindersEverywhere();
  }, 1000);

  // v2.0.56-beta click/touch safety delegation for tabs and buttons
  document.addEventListener('click', (ev) => {
    const tabBtn = ev.target.closest('.tab-btn[data-tab]');
    if (tabBtn && tabBtn.dataset.tab) {
      switchToTab(tabBtn.dataset.tab);
    }
  }, true);


  document.getElementById('btnJumpToCharge').addEventListener('click', () => {
    const ctx = getCurrentBatteryContext();
    const restedSel = document.getElementById('restedChargeVolt');
    const clampedV = Math.max(63.0, Math.min(80.0, Math.round(ctx.voltage * 2) / 2)).toFixed(2);
    if (Array.from(restedSel.options).some((o) => o.value === clampedV)) {
      restedSel.value = clampedV;
      updateChargeEstimatePreview();
    }
    switchToTab('chargeTab');
  });

  document.getElementById('btnZoomIn')?.addEventListener('click', () => {
    if (mapInstance) { mapInstance.zoomIn(); showToast(`Zoom: ${mapInstance.zoom.toFixed(1)}x`); }
  });
  document.getElementById('btnZoomOut')?.addEventListener('click', () => {
    if (mapInstance) { mapInstance.zoomOut(); showToast(`Zoom: ${mapInstance.zoom.toFixed(1)}x`); }
  });
  document.getElementById('btnRotateL')?.addEventListener('click', () => {
    if (mapInstance) {
      mapInstance.rotateBy(-45);
      const arBtn = document.getElementById('btnAutoRotate');
      if (arBtn) { arBtn.textContent = 'GPS Face: OFF'; arBtn.classList.remove('active-toggle'); }
      showToast(`Map rotated to ${Math.round(mapInstance.heading)}°`);
    }
  });
  document.getElementById('btnRotateR')?.addEventListener('click', () => {
    if (mapInstance) {
      mapInstance.rotateBy(45);
      const arBtn = document.getElementById('btnAutoRotate');
      if (arBtn) { arBtn.textContent = 'GPS Face: OFF'; arBtn.classList.remove('active-toggle'); }
      showToast(`Map rotated to ${Math.round(mapInstance.heading)}°`);
    }
  });
  document.getElementById('btnAutoRotate')?.addEventListener('click', (e) => {
    if (!mapInstance) return;
    const next = !mapInstance.autoRotate;
    mapInstance.setAutoRotate(next);
    e.currentTarget.textContent = `GPS Face: ${next ? 'ON' : 'OFF'}`;
    e.currentTarget.classList.toggle('active-toggle', next);
    showToast(next ? 'Map set to face GPS heading' : 'Manual 360° rotation enabled');
  });
  document.getElementById('btnToggleMapVis')?.addEventListener('click', (e) => {
    state.mapHidden = !state.mapHidden;
    saveState();
    const box = document.getElementById('realMapContainer');
    if (box) box.classList.toggle('hidden', Boolean(state.mapHidden) && !gpsActive && !gpsPaused);
    e.currentTarget.textContent = state.mapHidden ? 'Show Map' : 'Hide Map';
    if (!state.mapHidden && mapInstance) setTimeout(() => mapInstance.invalidateSize(), 60);
  });
  document.getElementById('btnHudToggleControls')?.addEventListener('click', (e) => {
    const body = document.getElementById('hudCollapsibleBody');
    if (!body) return;
    const hidden = body.classList.toggle('hidden');
    e.currentTarget.textContent = hidden ? 'Show Controls' : 'Hide Controls';
  });
  document.getElementById('btnHudFinishTrip')?.addEventListener('click', finishAndFillGps);
  document.getElementById('btnHudZoomIn')?.addEventListener('click', () => mapInstance && mapInstance.zoomIn());
  document.getElementById('btnHudZoomOut')?.addEventListener('click', () => mapInstance && mapInstance.zoomOut());
  document.getElementById('btnHudRotL')?.addEventListener('click', () => {
    if (mapInstance) {
      mapInstance.rotateBy(-45);
      const arBtn = document.getElementById('btnAutoRotate');
      if (arBtn) { arBtn.textContent = 'GPS Face: OFF'; arBtn.classList.remove('active-toggle'); }
    }
  });
  document.getElementById('btnHudRotR')?.addEventListener('click', () => {
    if (mapInstance) {
      mapInstance.rotateBy(45);
      const arBtn = document.getElementById('btnAutoRotate');
      if (arBtn) { arBtn.textContent = 'GPS Face: OFF'; arBtn.classList.remove('active-toggle'); }
    }
  });
  document.getElementById('btnHudPause')?.addEventListener('click', pauseGpsTracking);
  document.getElementById('btnMapLayerToggle').addEventListener('click', toggleMapLayer);
  document.getElementById('btnFollowToggle').addEventListener('click', toggleFollowMode);
  document.getElementById('btnCacheAreaTiles').addEventListener('click', cacheVisibleMapTiles);
  document.getElementById('offlineTileFolder').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length || !mapInstance) return;
    try {
      const saved = await mapInstance.importTileFiles(files);
      showToast(saved ? `Imported ${saved} offline map tiles` : 'No tiles found. Select a folder structured as zoom/x/y.png');
    } catch (err) { showToast('Could not import offline map folder'); }
    e.target.value = '';
  });
  document.getElementById('btnOpenGmapsRoute').addEventListener('click', openGoogleMapsRoutePicker);
  document.getElementById('btnApplyGmapsRoute').addEventListener('click', loadRouteFromGoogleMapsInput);
  document.getElementById('btnSaveOfflineRoute').addEventListener('click', saveCurrentRouteOffline);
  document.getElementById('btnExportRouteGpx').addEventListener('click', exportRouteGpx);

  document.getElementById('importRouteFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) {
      try { await handleRouteFileImport(file); } catch (err) { showToast('Could not read GPX/JSON route file'); }
    }
    e.target.value = ''; // allow re-importing the same file
  });

  document.getElementById('btnLocateNow').addEventListener('click', () => {
    if (!('geolocation' in navigator)) return showToast('GPS unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.lastPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        saveState();
        if (mapInstance) mapInstance.panTo(pos.coords.latitude, pos.coords.longitude, 16);
        showToast('Centered on your GPS location');
      },
      () => showToast('Could not read GPS location')
    );
  });

  document.getElementById('routeSpeedMode').addEventListener('change', () => updateRouteAdvisor(true));
  ['routeTargetKm', 'routeStartVolt', 'routeAvgSpeed'].forEach((id) => {
    document.getElementById(id).addEventListener('input', () => updateRouteAdvisor(false));
    document.getElementById(id).addEventListener('change', () => updateRouteAdvisor(false));
  });

  document.querySelector('.odo-pill').addEventListener('click', () => {
    const inp = document.getElementById('manualOdoInput');
    inp.focus();
    inp.select();
  });

  document.getElementById('btnSaveManualOdo').addEventListener('click', () => {
    const val = parseFloat(document.getElementById('manualOdoInput').value);
    if (isNaN(val) || val < 0) return showToast('Enter a valid odometer number');
    state.odometer = parseFloat(val.toFixed(2));
    saveState();
    renderAll();
    showToast(`Odometer updated to ${fmt2(state.odometer)} km`);
  });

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

  document.getElementById('speedMode').addEventListener('change', (e) => {
    const routeGear = document.getElementById('routeSpeedMode');
    if (routeGear && routeGear.value !== e.target.value) {
      routeGear.value = e.target.value;
      updateRouteAdvisor(true);
    }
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

  document.getElementById('btnStartGps').addEventListener('click', startGpsTracking);
  document.getElementById('btnPauseGps').addEventListener('click', pauseGpsTracking);
  document.getElementById('btnStopApplyGps').addEventListener('click', finishAndFillGps);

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

    const sig = `${date}|${fmt2(startOdo)}|${fmt2(distance)}|${fmt2(endOdo)}`;
    if (state.lastSavedTripSig === sig) {
      showToast('Trip already recorded to prevent duplicate entry');
      return;
    }
    state.trips.unshift(trip);
    state.odometer = endOdo;
    state.lastSavedTripSig = sig;
    saveState();
    renderAll();
    document.getElementById('tripNotes').value = '';
    showToast(`Saved! Odometer updated to ${fmt2(endOdo)} km`);
  });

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
      'Speed Gear',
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
      `Speed ${t.speedMode} (${GEAR_SPEED_SPECS[String(t.speedMode)]?.rangeText || ''})`,
      t.afterDateTime,
      `"${(t.notes || '').replace(/"/g, '""')}"`
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    downloadFile(csv, `nwow-wsp-trips-v2.0.56-beta-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(
      JSON.stringify(state, null, 2),
      `nwow-wsp-backup-v2.0.56-beta-${new Date().toISOString().slice(0, 10)}.json`,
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
        if (imported && Number.isFinite(imported.odometer) && Array.isArray(imported.trips)) {
          state = {
            ...defaultState,
            ...imported,
            odometer: parseFloat(imported.odometer.toFixed(2)),
            trips: sanitizeTrips(imported.trips),
            chargeClock: sanitizeChargeClock(imported.chargeClock),
            routeWaypoints: Array.isArray(imported.routeWaypoints) ? imported.routeWaypoints : [],
            roadGeometry: Array.isArray(imported.roadGeometry) ? imported.roadGeometry : [],
            savedRoutes: Array.isArray(imported.savedRoutes) ? imported.savedRoutes : [],
            version: APP_VERSION
          };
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
    e.target.value = ''; // allow restoring the same file again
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
