# Changelog

## v2.0.56-beta
**Added**
- Replaced the disabled map placeholder with a dependency-free canvas map using OpenStreetMap road tiles and a Google Maps-inspired blue location dot, heading beam, route line, and waypoint pins.
- Live GPS position, course heading when the device supplies it, breadcrumb track, route overlay, tap-to-add waypoints, drag-to-pan, pinch/wheel zoom, and follow mode.
- Offline tile cache with cache-first service-worker handling, plus import of external offline raster tile folders laid out as `zoom/x/y.png` (or `.jpg` / `.webp`) into IndexedDB.
- Route tiles can be saved around the current position and along imported/designated route points at nearby zoom levels.
- Existing route import/export, GPX, odometer, trip history, charge clock, and voltage/range advisory data remain in place.

**Important limitations**
- GPS positioning works without mobile data only when the phone has a working GPS receiver and location permission; heading depends on device compass/course support. Browsers may suspend tracking when the app is backgrounded or the screen is locked.
- A true offline basemap requires importing a legally obtained raster tile folder or previously cached supported tiles. Tile downloads require internet and provider permission; Google Maps tiles are not used.
- Road snapping/turn-by-turn routing requires the online OSRM service. Offline route distance falls back to straight-line waypoint geometry and is labelled accordingly.
- Voltage reach is an estimate based on the app's existing SLA model and logged voltage, not a live battery/BMS measurement or guarantee.

**Compatibility**
- Existing v2.0.54 data storage key is retained for automatic migration.
- No third-party JavaScript map library is required.

## v2.0.54 alpha
Previous release; see git history for its fixes and test coverage.
