# NWOW WSP Monitor v2.0.56-beta

## Install / update
1. Extract the ZIP and deploy the files together to the same HTTPS static host/PWA location as the previous release.
2. Open the app online once so the new service worker and app assets install, then reload.
3. Existing trip history, odometer, saved routes, and charge-clock data continue using the existing storage key.
4. Allow location access. GPS works without mobile data when the phone can obtain a satellite fix; browser tracking may pause when the OS suspends the page.

## Offline raster map folder
Use **Import Offline Map** and select a folder of raster tiles with paths in this format:

`zoom/x/y.png` (also `.jpg`, `.jpeg`, or `.webp`)

The browser imports these into IndexedDB on the device. A matching tile pack must cover the area and zoom levels you need. The app does not ship a map database. Obtain tiles from a provider that explicitly permits offline storage and use.

## Map and routing notes
- Road map styling is Google Maps-inspired, not Google Maps data or branding.
- Online road snapping uses OSRM; offline route distance falls back to straight-line waypoint geometry.
- Location heading uses GPS course when available, otherwise device compass events when supported.
- Voltage reach/advisory is an estimate from the existing battery model and logged voltage, not a live BMS reading or guarantee.
