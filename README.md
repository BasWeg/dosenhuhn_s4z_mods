A MOD collection for Sauce for Zwift™
===========

<img src="assets/images/dosenhuhn_s4z_logo.png"/>

You need to place this Sauce for Zwift "Mod" into this directory ~/Documents/SauceMods/dosenhuhn_s4z_mods


Requirements:
--------
Sauce for Zwift™ 
### https://github.com/SauceLLC/sauce4zwift
for Mac / Windows / Linux:
### https://sauce.llc/products/sauce4zwift/download

Included Mods:
--------
<img src="assets/images/DH_Mods_Overview.png"/>

#### wprime and cp update
<img src="assets/images/wbal_cp_update.PNG"/>

This window will fetch the wprime and cp data for either 
- `<teamid>` of all registered riders from `https://www.zwiftracing.app/clubs/<teamid>`
- `<eventid>` of all registered riders from `https://www.zwiftracing.app/events/<eventid>`
- local json file with following structure:
```
[
  {
    "name": "<Name>", 
    "athleteId": <ZwiftId>, 
    "wPrime":<wprime_in_joule>, 
    "cp":<cp_in_watt>
  },
  {
    ...
  }
]
```
Alternative: instead of `wPrime`/`cp` you can provide a `power` object (`w30, w60, w120, w300, w1200`), from which CP/W' are estimated (Morton 3P).

The same estimation is used for ZR.app riders when the API omits CP/AWC. The `Source` column shows where the values come from (`api`, `morton3p`, `partial`, `default`, `json`, `intervals`). Rows marked `default` or `partial` use fallback values (20000 J / 200 W), are highlighted and skipped during the update.

#### power pedals / dual recording
This window connects directly to your power pedals (Cycling Power Service, Web Bluetooth) and shows live values: 3 s pedal power, Zwift power and the delta between them, cadence, heart rate (from Zwift), sample count/elapsed time and the left/right balance as a bar.

- **Connect**: pick your pedals in the Bluetooth dialog (kicks off with pedalling to wake the pedals). Trainers are rejected; only power meters with CPS are accepted.
- **Record**: records at 1 Hz in parallel: pedal power/cadence/L-R balance and Zwift power/heart rate/cadence/speed, plus altitude and cumulative distance (tracked monotonically from `state.distance` deltas, fallback by integrating speed - ready for a later FIT export). The pedal device info (name/maker/model/serial/firmware/crank length/battery) and the Zwift athlete are stored with each recording, shown in the recording view, included as `#` comment lines in the CSV header, and the default recording name gets a pedal label (e.g. `Dualrecording 17.12. 15:30 (ASSIOMA DUO)`). A configurable pre-roll (default 10 s) keeps the samples from before the recording trigger, so the start is captured. Recordings are autosaved every 5 s to IndexedDB. Auto-stop limits (no pedal power / max duration) and auto-start/stop at event start/end are configurable in the settings.
- **Arm mode / auto-recording**: with "Arm mode (event start / movement)" enabled the Start button becomes "Arm recording". Press it to arm; the window shows "Armed - waiting for start" (Cancel aborts). Recording starts automatically when: in an event the scheduled `eventSubgroupStart` is reached OR the rider starts moving out of the pen (`eventDistance`/`state.distance` change > 2 m), or in a free ride as soon as `state.distance` starts moving. `state.time` is no longer used (it is session time and was already > 0 in the pen). If armed inside a running event, recording starts immediately. Armed event recordings stop at event end (remaining <= 0, event left/changed) when enabled. Event state is read from `athlete/self`; event name/start time via `getEventSubgroup`.
- **Export**: JSON or CSV per recording (columns: `t, pedal_power_w, pedal_cadence_rpm, balance_left_pct, zwift_power_w, zwift_heart_rate_bpm, zwift_cadence_rpm, speed_ms, altitude_m, distance_m`).
- **Summary**: average pedal vs. Zwift power, mean delta/mean absolute delta, best efforts (5 s/1 min/5 min/20 min) for both, average L/R balance.
- **Deviation checks (pedals vs. Zwift, ported from powercrank)** shown as a table under the recording chart with columns Check | Pedals | Zwift | Δ | Rating: average power and average cadence rows (Ø Pedals / Ø Zwift / Δ), best efforts (5 s/15 s/1/5/20 min with absolute W) with their deviation, overall deviation (median % over 5 s bins, 50 W floor), drift (first vs. last quarter), best values and peak deviation (5 s/15 s/1 min/5 min/20 min, showing absolute pedals/Zwift W and the % deviation), hard efforts (> 150 % of average, min. 30 s), Zwift power without pedalling, no data (seconds with missing pedal/Zwift power, no rating), cadence median/mean delta. Sign convention: all percentages are (pedals - Zwift) / Zwift * 100, W/rpm deltas are pedals - Zwift, so + means pedals read higher than Zwift and - means Zwift is higher. Ratings: OK / WARN / HIGH - deviation <= 2 / <= 5 / > 5 %, drift <= 1.5 / <= 3 %, cadence <= 2 / <= 5 rpm, no pedalling 0 / <= 4 s.
- **Charts**: live chart of the last 60 s (pedals vs. Zwift). After stopping a recording (or clicking "Chart" in the recording list) the full recording is shown with pedals, Zwift, L/R balance and zoom (mouse wheel + slider), plus the altitude profile as a semi-transparent background in the chart (each chart has an enlarge button, Esc closes), its summary (incl. distance and elevation gain) and deviation checks. The live grid shows the current distance.
- **Settings** (gear button in the title bar): theme override, solid background/color, font scaling (0.6-1.8), chart text size in px (independent of font scaling), show/hide live chart, live averaging window (1-10 s), arm mode (start at event start / movement), stop armed recording at event end, pre-roll before start (seconds, default 10, 0 = off), auto-stop without pedal power (minutes, 0 = off), max recording duration (minutes, 0 = off), compare against own athlete (`self`) or watched athlete.

Requires Web Bluetooth, which Sauce's own Electron windows do not provide. When the window is opened inside Sauce it therefore shows an "Open in browser" button: it opens the same page in the system browser (Chrome/Edge) via `http://localhost:<webServerPort>`, which is a secure context for Web Bluetooth. The page talks to Sauce over the normal web/RPC connection, so live values, recording and export all work there. The window is meant for dual-recording checks (pedals vs. Zwift).

Web Bluetooth only works in a secure context: `http://localhost:<port>` or HTTPS. Accessing Sauce via its LAN IP (`http://192.168.x.x:1080`) is plain HTTP and not a secure context, so Chrome hides `navigator.bluetooth` there. Options: use the localhost URL on the same PC, or add the LAN origin under `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and relaunch Chrome, or put `key.pem`/`cert.pem` into Sauce's `https/` folder (Sauce then serves HTTPS on port+1) with a trusted certificate.

#### groups
The groups mod shows the team badge from the watched rider and teammates left of the bubbles. In zoomed view it will always show as first line <power> or <power/kg> and draft. For the second line it is possible to choose wBal. The colors of the subgroup ring around the group number (categories A-E) can be changed in the groups settings (enable "Use custom colors" first; otherwise the default colors are used).

<img src="assets/images/groups_settings.PNG"/>
<img src="assets/images/groups_zoomed.PNG"/>

#### nearby
The nearby mod added in settings the option to show teammates only.
  
#### averages
This windows shows the some collected average values like power and hr.

#### states
Shows actual state values like gradient, pwr, hr, speed and wbal. The pwr field swaps to w/kg at a gradient > 3.5
  
#### powerdist
Only a horizontal stacked bar chart showing the power distribution within the coggan zones (or selected zones)
  
#### powercolor
A empty window just changing its backround color related to actual power zone
  
#### gradient
This window shows the actual gradient. (The gradient is calculated if rider moved at least 5m)
  

