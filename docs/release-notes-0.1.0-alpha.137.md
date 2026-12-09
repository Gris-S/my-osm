Pre-release of **MY OSM**, a free map app built on OpenStreetMap: no account, no ads, and no data sent to Google.

# 🚀 Big update

This is the largest update since the first alpha: **over 40 changes since 0.1.0-alpha.124** (0.1.0-alpha.136 was a GitHub-only preview of this release), with two new features (**Visit mode** and **much faster search**), traffic alerts during car navigation, and about sixty fixes from a full code audit.

## ⚡ Search: results in seconds, not minutes
On some days the public Photon server answers very slowly; on 9 December 2026 a single search took **about 48 seconds**, and the search bar waited the whole time. The only fallback (the French address database) was used only if Photon *failed*, and it knows nothing outside France.

- **Photon now gets 3 seconds.** If it has not answered by then, **Nominatim** (OpenStreetMap's own search, worldwide, shops and places included) takes over, with 5 seconds of its own. Then the French address database, then your downloaded offline areas.
- **The Enter key goes straight to Nominatim**, without waiting for Photon, unless Photon has already shown places for what you typed. If Nominatim fails or finds nothing, the usual search runs instead.
- Measured on a Pixel 8 with Photon cut off on purpose: results in **3.3 s** instead of never; **Enter** found *Marienplatz, München* in **0.4 s**.
- Nominatim is only asked once per search you abandon or confirm, **never at every letter**, as its usage policy requires.

## 🗺️ New: Visit mode
Turn a folder of saved places into a visit. Tap **▶** next to a folder in **Saved places** (a folder that contains a GPX track still follows its track, as before).

- **A list of the places** with their distance from you. Each place is **To do**, **Done** or **Set aside**, kept per folder from one outing to the next. *Mark everything to do again* starts over.
- **Next place**: walking navigation to the nearest place still to do. Tapping a place in the list goes there instead.
- **Optimised route**: the best order through every place still to do (nearest first, then crossings removed), in three shapes: **Loop** (back to where you started), **End anywhere**, or **End at a place** of the folder. Choose walking, cycling or car; the route panel then gives the real duration. It does not start on its own.
- **A place is marked Done by itself** when you come within 50 m of it during the visit (opening the visit from your hotel, saved in the same folder, does not tick it).
- **During navigation, a step card** at the bottom: **“stop 2/4 · 9 min · Place d'Espagne — then Panthéon, Piazza Navona”**, with **Skip**, **Set aside** and **Finish**. The “then …” line wraps on two lines rather than cutting the second name. Turn-by-turn directions stay at the top. Skip and Set aside go on to the next place from where you are.
- When the place you were heading to is done, the navigation closes and the visit comes back with the next one.

## 📁 GPX into an existing folder
Opening a GPX, KML or GeoJSON file, you can now save it into a **folder you already have**, not only a new one. If that folder already holds a track, the new one is accepted only if it **continues** it (start or end within 200 m) and the two are joined; otherwise the app says why and lets you pick another folder.

## 🚗 Car navigation
- **Official traffic events** (Bison Futé, France) on your route are listed in the route panel before you leave, with their start and end dates, then marked on the map and announced while driving. Events not in effect are dropped.
- **Traffic incidents can be tapped** to see what they are and how long they last; the coloured stretch is tappable too.
- **Inside a traffic jam, the progress bar shows the jam itself**: “1.2 km left” and the delay.
- **The map can be moved by hand while driving**, then recentres.

## 🧭 Navigation
- **An interrupted trip is offered again** at the next launch: “Resume navigation to …?” (within 2 hours, not if you are already there). All modes.
- The trip or run in progress is kept when the app leaves the screen.
- The song title scrolls twice per track, then rests.
- On public transport, the hidden compass no longer keeps its space next to the layers.

## 🔧 Under the hood
- A full code audit: about sixty defects fixed across the map, navigation, offline maps, transport and search (including a speed camera missed on long straight roads, and a “get off” alert given too early).
- Lighter memory use and faster map redraws; offline search also indexes names written in another alphabet.

## Upgrading
- **From 0.1.0-alpha.22 or later:** installs over it normally. Offline maps, saved places, history and settings are kept.
- **From 0.1.0-alpha.16 or earlier:** that build was signed with a development key, so Android will refuse to install over it. Uninstall first — which **erases downloaded offline maps, saved places, history and settings.**

## Docker
No new Docker image for this release; `ghcr.io/gris-s/my-osm:latest` stays at 0.1.0-alpha.124.

## Good to know
- **No API keys are bundled.** Without keys, public transport runs on [Transitous](https://transitous.org) everywhere. Optional free keys (Paris region transport, TomTom, Mapillary, Météo-France) go in **Menu › API**.
- The interface is available in English and French.
- Android 7.0 (API 24) or later. This is an alpha: things may break.

## File
`MY-OSM-0.1.0-alpha.137.apk`
SHA-256 `c2eecc2f9e84b4eda3a0d30a39891563ef304fe306e854d7a6b505b494fde2ae`
