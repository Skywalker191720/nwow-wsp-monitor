// External Non-Blocking Map & Route Handoff Module for NWOW WSP Monitor v2.0.5 Beta
(function () {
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
  let lastPersistedPosTime = 0;
  let lastPanTime = 0;

  let deps = null;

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

  function syncRoadDistanceToInputs(km) {
    const valStr = deps.fmt2(km);
    const targetInput = document.getElementById('routeTargetKm');
    const distSelect = document.getElementById('distDropdown');
    const customWrap = document.getElementById('customDistWrap');
    const customInput = document.getElementById('customDistInput');

    if (targetInput) targetInput.value = valStr;
    if (distSelect) distSelect.value = 'custom';
    if (customWrap) customWrap.classList.remove('hidden');
    if (customInput) customInput.value = valStr;

    deps.onRouteDistanceUpdated(parseFloat(km));
  }

  function renderWaypointMarkers() {
    if (!mapInstance || !window.L) return;
    waypointMarkers.forEach((m) => {
      try {
        mapInstance.removeLayer(m);
      } catch (e) {}
    });
    waypointMarkers = [];

    const waypoints = deps.getState().routeWaypoints || [];
    waypoints.forEach((pt, idx) => {
      const label =
        idx === 0
          ? 'Start'
          : idx === waypoints.length - 1
          ? 'End'
          : `Stop ${idx}`;
      const mk = L.marker([pt.lat, pt.lon])
        .addTo(mapInstance)
        .bindPopup(`${label} (${pt.lat.toFixed(4)}, ${pt.lon.toFixed(4)})`);
      waypointMarkers.push(mk);
    });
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
          const statusEl = document.getElementById('routeStatusText');
          if (statusEl) {
            statusEl.textContent = `Road route snapped (${deps.fmt2(distKm)} km) • Saved for offline use`;
          }
        }
      }
    } catch (e) {
      const statusEl = document.getElementById('routeStatusText');
      if (statusEl) {
        statusEl.textContent = `Offline/saved route active (${deps.fmt2(distKm)} km)`;
      }
    }

    const st = deps.getState();
    st.roadGeometry = geom;
    st.roadDistanceKm = parseFloat(Math.max(0.1, distKm).toFixed(2));
    deps.saveState();

    if (roadPolyline) {
      roadPolyline.setLatLngs(st.roadGeometry);
    }

    syncRoadDistanceToInputs(st.roadDistanceKm);
  }

  async function addRoadWaypoint(lat, lon) {
    const st = deps.getState();
    if (!Array.isArray(st.routeWaypoints)) st.routeWaypoints = [];

    if (st.routeWaypoints.length >= 4 || st.routeWaypoints.length === 0) {
      const origin = st.lastPos || { lat, lon };
      st.routeWaypoints = [
        { lat: origin.lat, lon: origin.lon },
        { lat, lon }
      ];
    } else {
      st.routeWaypoints.push({ lat, lon });
    }

    renderWaypointMarkers();
    await computeRoadRouteFromWaypoints(st.routeWaypoints);
    deps.showToast(`Road route updated: ${deps.fmt2(st.roadDistanceKm)} km`);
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

    const st = deps.getState();
    if (points.length >= 2) return points;
    if (points.length === 1 && st.lastPos) {
      return [{ lat: st.lastPos.lat, lon: st.lastPos.lon }, points[0]];
    }
    return null;
  }

  async function loadRouteFromGoogleMapsInput() {
    const inputEl = document.getElementById('gmapsRouteInput');
    const parsedPts = parseGoogleMapsInput(inputEl ? inputEl.value : '');
    if (!parsedPts || parsedPts.length < 2) {
      deps.showToast('Paste a Google Maps link/coords with origin & destination (lat,lng)');
      return;
    }

    const st = deps.getState();
    st.routeWaypoints = parsedPts;
    renderWaypointMarkers();
    await computeRoadRouteFromWaypoints(st.routeWaypoints);
    if (mapInstance && parsedPts[0]) {
      mapInstance.setView([parsedPts[0].lat, parsedPts[0].lon], 15, { animate: false });
    }
    deps.showToast(`Loaded ${parsedPts.length}-point road route (${deps.fmt2(st.roadDistanceKm)} km)`);
  }

  function openGoogleMapsRoutePicker() {
    const st = deps.getState();
    const origin = st.lastPos || { lat: 14.2118, lon: 121.1653 };
    const dest =
      st.routeWaypoints && st.routeWaypoints.length > 0
        ? st.routeWaypoints[st.routeWaypoints.length - 1]
        : origin;
    const url = `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lon}&destination=${dest.lat},${dest.lon}&travelmode=driving`;
    window.open(url, '_blank', 'noopener,noreferrer');
    deps.showToast('Opened Google Maps—paste the route link/coords and tap "Load Route"');
  }

  function saveCurrentRouteOffline() {
    const st = deps.getState();
    if (!st.roadGeometry || st.roadGeometry.length < 2) {
      deps.showToast('Set a road route on the map or paste coordinates first');
      return;
    }
    const routeObj = {
      id: Date.now().toString(),
      name: `Route ${(st.savedRoutes?.length || 0) + 1} (${deps.fmt2(st.roadDistanceKm)} km)`,
      distanceKm: st.roadDistanceKm,
      waypoints: st.routeWaypoints,
      geometry: st.roadGeometry
    };
    st.savedRoutes = st.savedRoutes || [];
    st.savedRoutes.unshift(routeObj);
    deps.saveState();
    deps.showToast(`Saved "${routeObj.name}" for offline use`);
  }

  function exportRouteGpx() {
    const st = deps.getState();
    const pts =
      st.roadGeometry && st.roadGeometry.length > 1
        ? st.roadGeometry.map(([lat, lon]) => ({ lat, lon }))
        : st.routeWaypoints;

    if (!pts || pts.length < 2) {
      deps.showToast('No road route points to export');
      return;
    }

    const trkpts = pts
      .map((p) => `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"></trkpt>`)
      .join('
');

    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="NWOW WSP Monitor v2.0.5 Beta">
  <trk>
    <name>NWOW WSP Road Route (${deps.fmt2(st.roadDistanceKm)} km)</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;

    deps.downloadFile(gpx, `nwow-wsp-route-${deps.fmt2(st.roadDistanceKm)}km.gpx`, 'application/gpx+xml');
  }

  async function handleRouteFileImport(file) {
    if (!file) return;
    const text = await file.text();
    const st = deps.getState();

    if (file.name.toLowerCase().endsWith('.gpx') || text.includes('<trkpt')) {
      const parser = new DOMParser();
      const xml = parser.parseFromString(text, 'application/xml');
      const trkpts = Array.from(xml.querySelectorAll('trkpt'));
      const geom = trkpts
        .map((el) => [parseFloat(el.getAttribute('lat')), parseFloat(el.getAttribute('lon'))])
        .filter(([lat, lon]) => !isNaN(lat) && !isNaN(lon));

      if (geom.length >= 2) {
        st.roadGeometry = geom;
        st.routeWaypoints = [
          { lat: geom[0][0], lon: geom[0][1] },
          { lat: geom[geom.length - 1][0], lon: geom[geom.length - 1][1] }
        ];
        st.roadDistanceKm = parseFloat(polylineLengthKm(geom).toFixed(2));
        deps.saveState();
        renderWaypointMarkers();
        if (roadPolyline) roadPolyline.setLatLngs(st.roadGeometry);
        syncRoadDistanceToInputs(st.roadDistanceKm);
        deps.showToast(`Imported GPX road route: ${deps.fmt2(st.roadDistanceKm)} km`);
        return;
      }
    }

    try {
      const parsed = JSON.parse(text);
      const geom = Array.isArray(parsed.geometry) ? parsed.geometry : [];
      if (geom.length >= 2) {
        st.roadGeometry = geom;
        st.routeWaypoints = Array.isArray(parsed.waypoints) ? parsed.waypoints : st.routeWaypoints;
        st.roadDistanceKm =
          typeof parsed.distanceKm === 'number'
            ? parseFloat(parsed.distanceKm.toFixed(2))
            : parseFloat(polylineLengthKm(geom).toFixed(2));
        deps.saveState();
        renderWaypointMarkers();
        if (roadPolyline) roadPolyline.setLatLngs(st.roadGeometry);
        syncRoadDistanceToInputs(st.roadDistanceKm);
        deps.showToast(`Imported JSON road route: ${deps.fmt2(st.roadDistanceKm)} km`);
        return;
      }
    } catch (e) {}

    deps.showToast('Could not read GPX/JSON route file');
  }

  function toggleMapLayer() {
    if (!mapInstance) return;
    const st = deps.getState();
    const btn = document.getElementById('btnMapLayerToggle');
    if (st.mapLayer === 'road') {
      if (roadLayer) mapInstance.removeLayer(roadLayer);
      if (satelliteLayer) satelliteLayer.addTo(mapInstance);
      st.mapLayer = 'satellite';
      if (btn) btn.textContent = 'Layer: Satellite';
    } else {
      if (satelliteLayer) mapInstance.removeLayer(satelliteLayer);
      if (roadLayer) roadLayer.addTo(mapInstance);
      st.mapLayer = 'road';
      if (btn) btn.textContent = 'Layer: Road';
    }
    deps.saveState();
  }

  function toggleFollowMode() {
    const st = deps.getState();
    st.followGps = !st.followGps;
    deps.saveState();
    syncFollowButtonState();
    if (st.followGps) {
      startContinuousFollowGps();
      if (mapInstance && st.lastPos) {
        mapInstance.setView([st.lastPos.lat, st.lastPos.lon], mapInstance.getZoom(), { animate: false });
      }
    } else if (backgroundWatchId !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(backgroundWatchId);
      backgroundWatchId = null;
    }
  }

  async function cacheVisibleMapTiles() {
    if (!('caches' in window) || !mapInstance) {
      deps.showToast('Tile cache unavailable or map not yet rendered');
      return;
    }
    const zoom = mapInstance.getZoom();
    const center = mapInstance.getCenter();
    const lat2tile = (lat, z) =>
      Math.floor(
        ((1 -
          Math.log(
            Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)
          ) /
            Math.PI) /
          2) *
          Math.pow(2, z)
      );
    const lon2tile = (lon, z) => Math.floor(((lon + 180) / 360) * Math.pow(2, z));

    const cx = lon2tile(center.lng, zoom);
    const cy = lat2tile(center.lat, zoom);
    const urls = [];

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const x = cx + dx;
        const y = cy + dy;
        urls.push(`https://a.tile.openstreetmap.org/${zoom}/${x}/${y}.png`);
        urls.push(
          `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${y}/${x}`
        );
      }
    }

    try {
      const cache = await caches.open(deps.TILE_CACHE_NAME);
      let saved = 0;
      for (const u of urls) {
        try {
          const resp = await fetch(u, { mode: 'cors' });
          if (resp.ok) {
            await cache.put(u, resp);
            saved++;
          }
        } catch (e) {}
      }
      deps.showToast(`Cached ${saved} map tiles for offline fallback`);
    } catch (e) {
      deps.showToast('Could not cache map tiles');
    }
  }

  function startContinuousFollowGps() {
    if (!('geolocation' in navigator) || backgroundWatchId !== null) return;
    backgroundWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy, speed } = pos.coords;
        const nowTs = Date.now();
        const st = deps.getState();

        const accEl = document.getElementById('gpsAccDisplay');
        if (accEl) accEl.textContent = `${deps.fmt2(accuracy, 0)} m`;

        const speedKmh = speed !== null && speed >= 0 ? speed * 3.6 : 0;
        if (!gpsActive) {
          const spdEl = document.getElementById('gpsSpeedBadge');
          if (spdEl) spdEl.textContent = `${deps.fmt2(speedKmh)} km/h`;
        }

        if (!st.lastPos || nowTs - lastPersistedPosTime >= 10000) {
          st.lastPos = { lat: latitude, lon: longitude };
          lastPersistedPosTime = nowTs;
          deps.saveState();
        } else {
          st.lastPos = { lat: latitude, lon: longitude };
        }

        if (mapInstance && userMarker) {
          userMarker.setLatLng([latitude, longitude]);
          if (st.followGps && nowTs - lastPanTime >= 1500) {
            lastPanTime = nowTs;
            mapInstance.setView([latitude, longitude], mapInstance.getZoom(), { animate: false });
          }
        }

        if (gpsActive && !gpsPaused) {
          const spdEl = document.getElementById('gpsSpeedBadge');
          if (spdEl) spdEl.textContent = `${deps.fmt2(speedKmh)} km/h`;

          trackLatLngs.push([latitude, longitude]);
          if (trackPolyline) trackPolyline.setLatLngs(trackLatLngs);

          if (accuracy <= 45 && lastCoords) {
            const delta = haversineKm(lastCoords.lat, lastCoords.lon, latitude, longitude);
            if (delta >= 0.002) {
              gpsDistanceKm += delta;
              const distEl = document.getElementById('gpsDistDisplay');
              if (distEl) distEl.textContent = `${deps.fmt2(gpsDistanceKm)} km`;
            }
          }
          lastCoords = { lat: latitude, lon: longitude };
        }
      },
      (err) => {
        if (gpsActive) {
          const statusEl = document.getElementById('gpsStatus');
          if (statusEl) statusEl.textContent = `GPS Error: ${err.message}`;
        }
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 12000 }
    );
  }

  function startGpsTracking() {
    if (!('geolocation' in navigator)) {
      deps.showToast('GPS is not supported in this browser.');
      return;
    }
    const st = deps.getState();
    if (!gpsActive) {
      gpsDistanceKm = 0;
      gpsElapsedSec = 0;
      lastCoords = st.lastPos ? { ...st.lastPos } : null;
      trackLatLngs = st.lastPos ? [[st.lastPos.lat, st.lastPos.lon]] : [];
      if (trackPolyline) trackPolyline.setLatLngs(trackLatLngs);
      deps.setDefaultDates();
    }
    gpsActive = true;
    gpsPaused = false;
    startContinuousFollowGps();

    const statusEl = document.getElementById('gpsStatus');
    if (statusEl) statusEl.textContent = 'Tracking GPS • Following designated road route';
    document.getElementById('btnStartGps').disabled = true;
    document.getElementById('btnPauseGps').disabled = false;
    document.getElementById('btnStopApplyGps').disabled = false;

    clearInterval(gpsTimerInterval);
    gpsTimerInterval = setInterval(() => {
      if (!gpsPaused) {
        gpsElapsedSec += 1;
        const timerEl = document.getElementById('gpsTimerDisplay');
        if (timerEl) timerEl.textContent = deps.formatHMS(gpsElapsedSec);
      }
    }, 1000);
  }

  function pauseGpsTracking() {
    gpsPaused = !gpsPaused;
    const pauseBtn = document.getElementById('btnPauseGps');
    const statusEl = document.getElementById('gpsStatus');
    if (pauseBtn) pauseBtn.textContent = gpsPaused ? 'Resume' : 'Pause';
    if (statusEl) statusEl.textContent = gpsPaused ? 'GPS Paused' : 'Tracking GPS...';
  }

  function finishAndFillGps() {
    clearInterval(gpsTimerInterval);

    const exactGpsKm = parseFloat(gpsDistanceKm.toFixed(2));
    const roadKm = parseFloat(
      parseFloat(document.getElementById('routeTargetKm')?.value || '0').toFixed(2)
    );
    const finalKm = exactGpsKm > 0 ? exactGpsKm : roadKm > 0 ? roadKm : 1.1;

    const distSelect = document.getElementById('distDropdown');
    const customWrap = document.getElementById('customDistWrap');
    const customInput = document.getElementById('customDistInput');
    if (distSelect) distSelect.value = 'custom';
    if (customWrap) customWrap.classList.remove('hidden');
    if (customInput) customInput.value = deps.fmt2(finalKm);

    const now = new Date();
    const isoLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    const afterDt = document.getElementById('afterDateTime');
    if (afterDt) afterDt.value = isoLocal;

    gpsActive = false;
    gpsPaused = false;
    document.getElementById('btnStartGps').disabled = false;
    document.getElementById('btnPauseGps').disabled = true;
    document.getElementById('btnPauseGps').textContent = 'Pause';
    document.getElementById('btnStopApplyGps').disabled = true;

    const statusEl = document.getElementById('gpsStatus');
    if (statusEl) {
      statusEl.textContent = `Captured ${deps.fmt2(finalKm)} km • Review & Save Trip`;
    }

    deps.onRouteDistanceUpdated(finalKm);
    deps.showToast(`Filled ${deps.fmt2(finalKm)} km!`);
  }

  function initLeafletMap() {
    const container = document.getElementById('realMapContainer');
    const notice = document.getElementById('mapFallbackNotice');
    if (!container) return;

    if (!window.L) {
      if (notice) {
        notice.textContent =
          'Leaflet script not available offline: map tiles are hidden, but Road Route Distance, GMaps link/coordinate handoff, and GPX/JSON route tools remain active.';
      }
      return;
    }

    if (mapInstance) {
      refreshSize();
      return;
    }

    try {
      const st = deps.getState();
      const center = [st.lastPos?.lat ?? 14.2118, st.lastPos?.lon ?? 121.1653];
      mapInstance = L.map('realMapContainer', { zoomControl: true }).setView(center, 15);

      roadLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap'
      });

      satelliteLayer = L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          maxZoom: 19,
          attribution: '&copy; Esri Satellite'
        }
      );

      if (st.mapLayer === 'satellite') {
        satelliteLayer.addTo(mapInstance);
        const layerBtn = document.getElementById('btnMapLayerToggle');
        if (layerBtn) layerBtn.textContent = 'Layer: Satellite';
      } else {
        roadLayer.addTo(mapInstance);
        const layerBtn = document.getElementById('btnMapLayerToggle');
        if (layerBtn) layerBtn.textContent = 'Layer: Road';
      }

      userMarker = L.circleMarker(center, {
        radius: 8,
        color: '#061325',
        weight: 2,
        fillColor: '#10b981',
        fillOpacity: 1
      })
        .addTo(mapInstance)
        .bindPopup('Your GPS Position');

      trackPolyline = L.polyline([], { color: '#10b981', weight: 4 }).addTo(mapInstance);
      roadPolyline = L.polyline(st.roadGeometry || [], { color: '#38bdf8', weight: 4 }).addTo(
        mapInstance
      );

      renderWaypointMarkers();

      mapInstance.on('click', (e) => {
        addRoadWaypoint(e.latlng.lat, e.latlng.lng);
      });

      setTimeout(() => {
        try {
          mapInstance.invalidateSize();
        } catch (err) {}
      }, 150);

      if (st.followGps) {
        startContinuousFollowGps();
      }
    } catch (e) {
      if (notice) {
        notice.textContent =
          'Map canvas fallback active: Leaflet could not render tiles right now, while road km, GMaps handoff, and GPX/JSON tools remain usable.';
      }
    }
  }

  function toggleMapPanelVisibility() {
    const body = document.getElementById('mapSectionBody');
    const btn = document.getElementById('btnToggleMapPanel');
    if (!body || !btn) return;
    const isCollapsed = body.classList.toggle('collapsed');
    btn.textContent = isCollapsed ? 'Map: Hidden' : 'Map: Expanded';
    if (!isCollapsed) {
      refreshSize();
    }
  }

  function refreshSize() {
    if (!mapInstance) {
      initLeafletMap();
      return;
    }
    setTimeout(() => {
      try {
        mapInstance.invalidateSize();
      } catch (e) {}
    }, 120);
  }

  function syncFollowButtonState() {
    const st = deps.getState();
    const btn = document.getElementById('btnFollowToggle');
    if (btn) {
      btn.textContent = `Follow: ${st.followGps ? 'ON' : 'OFF'}`;
      btn.classList.toggle('active-toggle', Boolean(st.followGps));
    }
  }

  function bindControls() {
    syncFollowButtonState();
    document.getElementById('btnToggleMapPanel')?.addEventListener('click', toggleMapPanelVisibility);
    document.getElementById('btnRefreshMapView')?.addEventListener('click', () => {
      refreshSize();
      deps.showToast('Map view refreshed');
    });
    document.getElementById('btnMapLayerToggle')?.addEventListener('click', toggleMapLayer);
    document.getElementById('btnFollowToggle')?.addEventListener('click', toggleFollowMode);
    document.getElementById('btnCacheAreaTiles')?.addEventListener('click', cacheVisibleMapTiles);
    document.getElementById('btnOpenGmapsRoute')?.addEventListener('click', openGoogleMapsRoutePicker);
    document.getElementById('btnApplyGmapsRoute')?.addEventListener('click', loadRouteFromGoogleMapsInput);
    document.getElementById('btnSaveOfflineRoute')?.addEventListener('click', saveCurrentRouteOffline);
    document.getElementById('btnExportRouteGpx')?.addEventListener('click', exportRouteGpx);

    document.getElementById('importRouteFile')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleRouteFileImport(file);
    });

    document.getElementById('btnLocateNow')?.addEventListener('click', () => {
      if (!('geolocation' in navigator)) return deps.showToast('GPS unavailable');
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const st = deps.getState();
          st.lastPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          deps.saveState();
          if (mapInstance) {
            mapInstance.setView([pos.coords.latitude, pos.coords.longitude], 16, { animate: false });
            if (userMarker) userMarker.setLatLng([pos.coords.latitude, pos.coords.longitude]);
          }
          deps.showToast('Centered on your GPS location');
        },
        () => deps.showToast('Could not read GPS location')
      );
    });

    document.getElementById('btnStartGps')?.addEventListener('click', startGpsTracking);
    document.getElementById('btnPauseGps')?.addEventListener('click', pauseGpsTracking);
    document.getElementById('btnStopApplyGps')?.addEventListener('click', finishAndFillGps);
  }

  window.NwowMapModule = {
    init(injectedDeps) {
      deps = injectedDeps;
      bindControls();
      initLeafletMap();
    },
    refreshSize
  };
})();
