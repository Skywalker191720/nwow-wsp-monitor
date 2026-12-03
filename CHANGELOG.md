# Changelog

## v2.0.54 alpha
**Fixed**
- **Nothing was clickable**: `app.js` had two string literals broken across real line breaks (GPX export and CSV export), which is a SyntaxError. The whole script failed to load, so no tab, button or form handler was ever attached.
- Missing `icons/` folder (icon-192.png / icon-512.png) caused 404s, broken notification icons and an uninstallable PWA. Icons added.
- GPS ride tracking never recorded distance (the position watcher only started from the disabled Leaflet map). It now starts with **Start Ride**, ignores GPS jitter, avoids a phantom jump from a stale position, doesn't count paused time, and stops after **Finish & Fill** to save battery.
- Trip notes / state were injected into History as raw HTML (XSS). Now escaped; the Delete button uses event delegation instead of an inline `onclick`.
- A malformed trip in storage or a backup could crash the app on every load. Trips, charge clock and routes are now sanitised on load and on restore.
- Restoring a backup or importing a route file with the same filename twice did nothing. File inputs are now reset.
- Distance dropdown was missing whole-km values 15.00 – 100.00.
- Notifications could hang forever when no service worker was active.
- Service worker no longer precaches Leaflet (not loaded) and falls back to `index.html` offline.
- Tab buttons were bound twice; now bound once.
- Stale `v2.0.4` / `v2.0.53` strings updated everywhere.

**Unchanged by design**: the Leaflet map stays disabled (touch safety, from 2.0.53). Existing data carries over (same storage key).

## Tests
`python3 tests/test_app.py <path-to-app> 2.0.54-alpha` (needs `pip install playwright && playwright install chromium`).
