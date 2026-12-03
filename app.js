const APP_VERSION = '2.0.53-alpha';
const STORAGE_KEY_V2_0_4 = 'nwow_wsp_monitor_v2_0_4';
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
  lastChargeReminderLevel: 'none'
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
        const migrated = {
          ...defaultState,
          ...parsed,
          odometer: typeof parsed.odometer === 'number' ? parseFloat(parsed.odometer.toFixed(2)) : 400.00,
          trips: Array.isArray(parsed.trips) ? parsed.trips : [],
          routeWaypoints: Array.isArray(parsed.routeWaypoints) ? parsed.routeWaypoints : [],
          roadGeometry: Array.isArray(parsed.roadGeometry) ? parsed.roadGeometry : [],
          roadDistanceKm: typeof parsed.roadDistanceKm === 'number' ? parsed.roadDistanceKm : 1.10,
          savedRoutes: Array.isArray(parsed.savedRoutes) ? parsed.savedRoutes : [],
          lastChargeReminderLevel: parsed.lastChargeReminderLevel || 'none',
          version: APP_VERSION
        };
        localStorage.setItem(STORAGE_KEY_V2_0_4, JSON.stringify(migrated));
        return migrated;
      }
    }
  } catch (e) {
    console.warn('State load warning:', e);
  }
  return { ...defaultState };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY_V2_0_4, JSON.stringify(state));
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
  if (routeVoltEl && document.activeElement !== routeVoltEl) {
    routeVoltEl.value = fmt2(bV);
  }
  if (document.getElementById('routeTargetKm')) {
    updateRouteAdvisor();
  }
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

  const baseDropPerKm = getAvgVoltageDropPerKm();
  const estDropV = distKm * baseDropPerKm * getSpeedFactorForMode(mode);
  const estArrivalV = startV - estDropV;

  document.getElementById('advGearCap').textContent =
    `Cap ${gearInfo.rangeText} • Sag-adj. ~${fmt2(gearInfo.adjMin, 1)}–${fmt2(gearInfo.adjMax, 1)} km/h`;
  document.getElementById('advRideTime').textContent =
    `${fmt2(distKm)} km • ${fmt2(hours)} hrs (${fmt2(mins)} mins) @ ${fmt2(speedKmh, 1)} km/h`;
  document.getElementById('advVoltDrop').textContent =
    `${fmt2(estDropV)} V drop → Est. ${fmt2(estArrivalV)} V`;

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











function formatHMS(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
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
  const routeKmEl = document.getElementById('routeTargetKm');
  if (routeKmEl && state.roadDistanceKm) {
    routeKmEl.value = fmt2(state.roadDistanceKm);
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
          <span class="tag">Speed ${t.speedMode} (${GEAR_SPEED_SPECS[String(t.speedMode)]?.rangeText || ''})</span>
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

function switchToTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  const targetBtn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
  const targetPanel = document.getElementById(tabId);
  if (targetBtn) targetBtn.classList.add('active');
  if (targetPanel) targetPanel.classList.add('active');
}

window.deleteTrip = function (id) {
  state.trips = state.trips.filter((t) => t.id !== id);
  saveState();
  renderAll();
  showToast('Trip deleted');
};

document.addEventListener('DOMContentLoaded', () => {
  populateDropdowns();
  setDefaultDates();
  renderAll();

  clockTickInterval = setInterval(() => {
    tickChargeClock();
    updateChargeRemindersEverywhere();
  }, 1000);

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchToTab(btn.dataset.tab));
  });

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
  });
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
      const routeKmEl = document.getElementById('routeTargetKm');
      if (routeKmEl) routeKmEl.value = fmt2(parseFloat(e.target.value));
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
      if (document.getElementById('routeTargetKm')) updateRouteAdvisor(true);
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
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('
');
    downloadFile(csv, `nwow-wsp-trips-v2.0.4-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    downloadFile(
      JSON.stringify(state, null, 2),
      `nwow-wsp-backup-v2.0.4-${new Date().toISOString().slice(0, 10)}.json`,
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
