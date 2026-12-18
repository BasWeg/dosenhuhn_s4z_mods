import * as common from '/pages/src/common.mjs';
import {
    initWindowChrome, setBackground, initGameConnection,
    initSettingsReactions, createElementCache, setHTML, ensureSettingsDefaults,
} from './dh-common.mjs';
import { createWebBluetoothCentral } from './ble.mjs';
import { DualRecorder, recordingToCsv, recordingToJson, summarizeRecording } from './dualrec.mjs';
const [echarts, theme] = await Promise.all([
    import('/pages/deps/src/echarts.mjs'),
    import('/pages/src/echarts-sauce-theme.mjs'),
]);

const doc = document.documentElement;

ensureSettingsDefaults({
    overlayMode: false,
    solidBackground: false,
    backgroundColor: '#00ff00',
    fontScale: 1,
    chartFontPx: 14,
    showLiveChart: true,
    liveAvgS: 3,
    autoStartEvent: false,
    autoStopEvent: true,
    stopOnNoPowerMin: 30,
    maxDurationMin: 240,
    preRollS: 10,
    zwiftSource: 'self',
});

const byId = createElementCache();
const central = createWebBluetoothCentral();
const recorder = new DualRecorder();

const PROBLEM_TEXT = {
    trainer: 'That device is a trainer, not a power meter. Pick your pedals.',
    'no-power': 'That device has no cycling power service.',
    unsupported: 'Web Bluetooth is not available in this window. Open it in Chrome/Edge on this PC.',
    connect: 'Connection failed. Wake the pedals by pedalling, then try again.',
};

const STOP_TEXT = {
    stop: 'stopped',
    no_power: 'auto-stopped (no pedal power)',
    four_hours: 'auto-stopped (max duration)',
    max_duration: 'auto-stopped (max duration)',
    event_end: 'auto-stopped (event ended)',
};

let statusMessage = '';
let wakeLock = null;
let externalUrl = null;
let liveChart = null;
let recordingChart = null;
const LIVE_WINDOW_S = 60;
let liveChartLast = 0;
let armed = false;
let shownRecording = null;

function resizeCharts() {
    liveChart?.resize();
    recordingChart?.resize();
}

function currentSettings() {
    return common.settingsStore.get();
}

function chartFont() {
    const raw = Number(currentSettings().chartFontPx);
    return Number.isFinite(raw) && raw > 0 ? Math.min(30, Math.max(6, raw)) : 14;
}

function minutesToMs(value, fallbackMinutes) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallbackMinutes * 60000;
    return n <= 0 ? 0 : n * 60000;
}

function applyRecorderSettings(settings = currentSettings()) {
    const avgS = Number(settings.liveAvgS);
    recorder.setAvgWindow((Number.isFinite(avgS) && avgS > 0 ? avgS : 3) * 1000);
    recorder.setLimits({
        noPowerTimeoutMs: minutesToMs(settings.stopOnNoPowerMin, 30),
        maxDurationMs: minutesToMs(settings.maxDurationMin, 240),
    });
    const preRollS = Number(settings.preRollS);
    recorder.setPreRoll(Number.isFinite(preRollS) && preRollS >= 0 ? preRollS * 1000 : 10000);
}

function applySettings() {
    const settings = currentSettings();
    const fontScale = Number(settings.fontScale) || 1;
    doc.style.fontSize = `${(4.6 * fontScale).toFixed(2)}mm`;
    const showLive = settings.showLiveChart !== false;
    byId('liveChartPanel').style.display = showLive ? '' : 'none';
    if (showLive) {
        requestAnimationFrame(() => liveChart?.resize());
    }
    applyRecorderSettings(settings);
}


const eventWatcher = {
    subgroupId: 0,
    started: false,
    autoRecordingId: null,
    info: null,
    baselineDistance: null,
    baselineEventDistance: null,
};

let lastSelfState = null;
let armedBaseDistance = null;

function eventStartMs(info) {
    const raw = info?.eventSubgroupStart;
    if (raw == null) return null;
    if (typeof raw === 'number') return raw < 1e12 ? raw * 1000 : raw;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
}

function stateDistance(athleteData) {
    const distance = athleteData?.state?.distance;
    return Number.isFinite(distance) ? distance : null;
}

function hasDistanceMoved(athleteData, baseline) {
    const distance = stateDistance(athleteData);
    return distance != null && baseline != null && Math.abs(distance - baseline) > 2;
}

function resetEventWatcher() {
    eventWatcher.subgroupId = 0;
    eventWatcher.started = false;
    eventWatcher.info = null;
    eventWatcher.autoRecordingId = null;
    eventWatcher.baselineDistance = null;
    eventWatcher.baselineEventDistance = null;
}

function armRecording() {
    if (recorder.phase !== 'ready') return;
    if (!recorder.meter || recorder.meter.link !== 'connected') {
        setStatus('Connect the pedals first.');
        return;
    }
    armed = true;
    armedBaseDistance = stateDistance(lastSelfState);
    if (eventWatcher.started && eventWatcher.subgroupId) {
        startArmedRecording();
        return;
    }
    setStatus(eventWatcher.subgroupId ?
        'Armed - waiting for event start.' :
        'Armed - waiting for movement / event start.');
    render();
}

function cancelArming(message) {
    if (!armed) return;
    armed = false;
    armedBaseDistance = null;
    if (message) setStatus(message);
    render();
}

function startArmedRecording() {
    const settings = currentSettings();
    armed = false;
    armedBaseDistance = null;
    if (!settings.autoStartEvent) {
        render();
        return;
    }
    if (recorder.phase !== 'ready') {
        setStatus('Start detected - recorder is busy, auto-record skipped.');
        render();
        return;
    }
    if (!recorder.meter || recorder.meter.link !== 'connected') {
        setStatus('Start detected - pedals not connected, auto-record cancelled.');
        render();
        return;
    }
    const inEvent = !!eventWatcher.subgroupId && eventWatcher.started;
    const name = inEvent ? `Event ${eventWatcher.info?.name || eventWatcher.subgroupId}` : undefined;
    if (recorder.start(name)) {
        if (inEvent) eventWatcher.autoRecordingId = recorder.recording?.id ?? null;
        setStatus(name ? `Auto-recording started: ${name}` : 'Recording started (movement detected).');
        void requestWakeLock();
    }
    render();
}

function endEventRecording(reason) {
    const autoId = eventWatcher.autoRecordingId;
    if (!autoId) return;
    eventWatcher.autoRecordingId = null;
    if (currentSettings().autoStopEvent === false) {
        setStatus(`Event ended (${reason}) - recording continues (auto-stop disabled).`);
        return;
    }
    if (recorder.phase === 'recording' && recorder.recording?.id === autoId) {
        recorder.stop('event_end', Date.now());
        releaseWakeLock();
        void recorder.persist().then(() => refreshRecordings());
        if (recorder.endedRecord) showRecordingChart(recorder.endedRecord);
        setStatus(`Auto-recording stopped: ${reason}`);
    }
}

/**
 * Event-Erkennung: Start, sobald der geplante Startzeitpunkt
 * (eventSubgroupStart) erreicht ist ODER sich die Distanz aus dem Pen
 * heraus bewegt (eventDistance/state.distance). state.time wird dafuer
 * nicht mehr verwendet (das ist die Session-Zeit und laeuft schon im Pen).
 * Ende bei verbleibender Event-Zeit/-Distanz <= 0 oder wenn die
 * Event-Subgroup verlassen wird.
 */
function handleEventState(athleteData) {
    const state = athleteData?.state;
    if (!state) return;
    const sgId = state.eventSubgroupId || 0;
    if (!sgId) {
        if (eventWatcher.subgroupId) {
            endEventRecording('left event');
            resetEventWatcher();
        }
        return;
    }
    if (sgId !== eventWatcher.subgroupId) {
        if (eventWatcher.subgroupId) {
            endEventRecording('event changed');
        }
        eventWatcher.subgroupId = sgId;
        eventWatcher.started = false;
        eventWatcher.autoRecordingId = null;
        eventWatcher.info = null;
        eventWatcher.baselineDistance = stateDistance(athleteData);
        eventWatcher.baselineEventDistance = Number.isFinite(state.eventDistance) ?
            state.eventDistance : null;
        common.rpc.getEventSubgroup(sgId).then(sg => {
            if (eventWatcher.subgroupId === sgId) eventWatcher.info = sg;
        }).catch(() => undefined);
    }
    if (eventWatcher.baselineDistance == null) {
        eventWatcher.baselineDistance = stateDistance(athleteData);
    }
    if (eventWatcher.baselineEventDistance == null && Number.isFinite(state.eventDistance)) {
        eventWatcher.baselineEventDistance = state.eventDistance;
    }
    if (!eventWatcher.started) {
        const startMs = eventStartMs(eventWatcher.info);
        const reachedStart = startMs != null && Date.now() >= startMs;
        const eventDistanceMoved = Number.isFinite(state.eventDistance) &&
            eventWatcher.baselineEventDistance != null &&
            Math.abs(state.eventDistance - eventWatcher.baselineEventDistance) > 2;
        const moved = hasDistanceMoved(athleteData, eventWatcher.baselineDistance);
        if (reachedStart || eventDistanceMoved || moved) {
            eventWatcher.started = true;
            if (armed) startArmedRecording();
        }
    }
    if (eventWatcher.started) {
        const remaining = athleteData.remaining;
        const remainingIsEvent = athleteData.remainingType ? athleteData.remainingType === 'event' : true;
        if (remaining != null && remainingIsEvent && remaining <= 0) {
            endEventRecording('event finished');
            eventWatcher.started = false;
        }
    }
}

function handleArmedMovement(athleteData) {
    if (!armed) return;
    const state = athleteData?.state;
    if (!state) return;
    if (state.eventSubgroupId) return;  // Event-Pfad uebernimmt handleEventState
    const distance = stateDistance(athleteData);
    if (distance == null) return;
    if (armedBaseDistance == null) {
        armedBaseDistance = distance;
        return;
    }
    if (Math.abs(distance - armedBaseDistance) > 2) {
        startArmedRecording();
    }
}

function feedZwift(source, athleteData) {
    const wanted = currentSettings().zwiftSource === 'watching' ? 'watching' : 'self';
    if (source !== wanted) return;
    recorder.ingestZwift(Date.now(), {
        athleteId: athleteData.athleteId,
        name: athleteData.athlete?.sanitizedFullname || athleteData.athlete?.fLast || null,
        power: athleteData.state?.power,
        heartrate: athleteData.state?.heartrate,
        cadence: athleteData.state?.cadence,
        speed: athleteData.state?.speed,
        altitude: athleteData.state?.altitude,
        distance: athleteData.state?.distance,
    });
}

function toggleChartExpand(targetId, force) {
    const panel = byId(targetId);
    if (!panel) return;
    const expand = force != null ? force : !panel.classList.contains('expanded');
    panel.classList.toggle('expanded', expand);
    renderExpandButtons();
    requestAnimationFrame(() => resizeCharts());
}

function renderExpandButtons() {
    const pairs = [
        ['liveChartPanel', 'expandLiveMs'],
        ['recordingChartPanel', 'expandRecordingMs'],
    ];
    for (const [panelId, msId] of pairs) {
        const panel = byId(panelId);
        const ms = byId(msId);
        if (!panel || !ms) continue;
        const expanded = panel.classList.contains('expanded');
        setText(ms, expanded ? 'fullscreen_exit' : 'open_in_full');
    }
}

function renderLiveChart(snap, force = false) {
    if (!liveChart) return;
    const now = Date.now();
    if (!force && now - liveChartLast < 500) return;
    liveChartLast = now;
    const start = now - LIVE_WINDOW_S * 1000;
    const points = (snap.history || []).filter(h => h.at >= start && h.at <= now + 250);
    const pedalData = points.map(h => [Math.round((h.at - now) / 100) / 10, h.pedal]);
    const zwiftData = points.map(h => [Math.round((h.at - now) / 100) / 10, h.zwift]);
    const fs = chartFont();
    const fsSmall = Math.round(fs * 0.85);
    liveChart.setOption({
        animation: false,
        textStyle: {fontSize: fs},
        grid: {left: Math.round(fs * 3.2), right: 14, top: Math.round(fs * 2.0), bottom: Math.round(fs * 1.6)},
        legend: {data: ['Pedals', 'Zwift'], left: 'center', top: 0,
            itemWidth: Math.round(fs * 1.15), itemHeight: Math.round(fs * 0.62), itemGap: Math.round(fs * 0.9),
            textStyle: {fontSize: fs}},
        tooltip: {
            trigger: 'axis',
            textStyle: {fontSize: fsSmall},
            formatter: params => {
                if (!params || !params.length) return '';
                const secs = Math.round(-params[0].value[0]);
                const lines = [`${secs}s ago`];
                for (const p of params) {
                    const value = p.value?.[1];
                    lines.push(`${p.marker}${p.seriesName}: ${value == null ? '-' : Math.round(value) + ' W'}`);
                }
                return lines.join('<br>');
            },
        },
        xAxis: {
            type: 'value',
            min: -LIVE_WINDOW_S,
            max: 0,
            splitLine: {show: false},
            axisLabel: {formatter: value => `${Math.round(value)}s`, fontSize: fsSmall},
        },
        yAxis: {type: 'value', min: 0, splitNumber: 2, axisLabel: {fontSize: fsSmall}},
        series: [
            {name: 'Pedals', type: 'line', showSymbol: false, data: pedalData,
                color: '#ff8a65', lineStyle: {width: 2}},
            {name: 'Zwift', type: 'line', showSymbol: false, data: zwiftData,
                color: '#64b5f6', lineStyle: {width: 2}},
        ],
    }, {lazyUpdate: true});
}

function pedalInfoText(info) {
    if (!info) return '';
    const parts = [];
    const label = [info.maker, info.model].filter(Boolean).join(' ') || info.name || '';
    if (label) parts.push(label);
    if (info.name && !label.includes(info.name)) parts.push(info.name);
    if (info.serial) parts.push(`S/N ${info.serial}`);
    if (info.firmware) parts.push(`FW ${info.firmware}`);
    if (info.hardware) parts.push(`HW ${info.hardware}`);
    if (info.software) parts.push(`SW ${info.software}`);
    if (info.crankLengthMm != null) parts.push(`Crank ${info.crankLengthMm} mm`);
    if (info.battery != null) parts.push(`Battery ${info.battery}%`);
    return parts.join(' · ');
}

function recordingDeviceInfoText(recording) {
    const parts = [];
    const pedal = pedalInfoText(recording.meter);
    if (pedal) parts.push(`Pedals: ${pedal}`);
    if (recording.zwift) {
        const zw = recording.zwift;
        parts.push(`Zwift: ${zw.name || '-'}${zw.athleteId != null ? ` (ID ${zw.athleteId})` : ''}`);
    }
    return parts.join('  |  ');
}

function showRecordingChart(recording) {
    if (!recording) return;
    shownRecording = recording;
    const panel = byId('recordingChartPanel');
    panel.style.display = '';
    setText(byId('recordingChartName'), recording.name || '');
    setText(byId('recordingDeviceInfo'), recordingDeviceInfoText(recording));
    if (!recordingChart) {
        recordingChart = echarts.init(byId('recordingChart'), 'sauce', {renderer: 'svg'});
    }
    const summary = (recording.summary && recording.summary.compare &&
        recording.summary.compare.cadenceMeanDeltaRpm !== undefined &&
        recording.summary.compare.ratings !== undefined &&
        recording.summary.compare.peakValues !== undefined &&
        recording.summary.compare.avgPct !== undefined &&
        recording.summary.compare.noDataSeconds !== undefined &&
        recording.summary.compare.peaks?.['5'] !== undefined) ?
        recording.summary : summarizeRecording(recording);
    setText(byId('recordingSummary'), summaryText(summary));
    setHTML(byId('recordingChecks'), compareTableHtml(summary));
    const samples = recording.samples || [];
    const t = samples.map(s => s.t);
    const pedal = samples.map(s => s.pedalPower);
    const zwift = samples.map(s => s.zwiftPower);
    const balance = samples.map(s => s.balanceLeft);
    const altitude = samples.map(s => (s.altitude != null && Number.isFinite(s.altitude)) ?
        Math.round(s.altitude * 10) / 10 : null);
    const altValues = altitude.filter(v => v !== null);
    let altMin = 0;
    let altMax = 1;
    if (altValues.length) {
        altMin = Math.floor(Math.min(...altValues) - 5);
        altMax = Math.ceil(Math.max(...altValues) + 5);
        if (altMax - altMin < 10) altMax = altMin + 10;
    }
    const fs = chartFont();
    const fsSmall = Math.round(fs * 0.85);
    recordingChart.setOption({
        animation: false,
        textStyle: {fontSize: fs},
        tooltip: {
            trigger: 'axis',
            textStyle: {fontSize: fsSmall},
            formatter: params => {
                if (!params || !params.length) return '';
                const index = params[0].dataIndex;
                const sample = samples[index] || {};
                const lines = [`t = ${fmtClock(Number(params[0].axisValue))}`];
                for (const p of params) {
                    if (p.seriesName === 'Altitude') continue;
                    const unit = p.seriesName.includes('Balance') ? ' %' : ' W';
                    lines.push(`${p.marker}${p.seriesName}: ` +
                        `${p.value == null ? '-' : Math.round(p.value * 10) / 10 + unit}`);
                }
                const info = [];
                if (sample.distance != null) info.push(`${(sample.distance / 1000).toFixed(2)} km`);
                if (sample.altitude != null) info.push(`${Math.round(sample.altitude)} m alt`);
                if (info.length) lines.push(info.join(' · '));
                return lines.join('<br>');
            },
        },
        legend: {data: ['Pedals (W)', 'Zwift (W)', 'Balance L (%)'], left: 'center', top: 0,
            itemWidth: Math.round(fs * 1.15), itemHeight: Math.round(fs * 0.62), itemGap: Math.round(fs * 0.9),
            textStyle: {fontSize: fs}},
        grid: {left: Math.round(fs * 3.0), right: Math.round(fs * 2.9), top: Math.round(fs * 2.2), bottom: Math.round(fs * 1.5) + Math.round(fs * 0.95)},
        xAxis: {
            type: 'category',
            data: t,
            boundaryGap: false,
            axisLabel: {formatter: value => fmtClock(Number(value)), fontSize: fsSmall},
        },
        yAxis: [
            {type: 'value', min: 0, name: 'W', splitNumber: 3,
                axisLabel: {fontSize: fsSmall}, nameTextStyle: {fontSize: fsSmall}},
            {type: 'value', min: 0, max: 100, name: '%', splitLine: {show: false},
                axisLabel: {fontSize: fsSmall}, nameTextStyle: {fontSize: fsSmall}},
            {type: 'value', min: altMin, max: altMax, show: false, splitLine: {show: false}},
        ],
        dataZoom: [
            {type: 'inside', xAxisIndex: 0},
            {type: 'slider', xAxisIndex: 0, height: Math.round(fs * 0.95), bottom: Math.round(fs * 0.3)},
        ],
        series: [
            {name: 'Altitude', type: 'line', yAxisIndex: 2, showSymbol: false, silent: true,
                data: altitude, color: '#9ccc65', z: 1,
                lineStyle: {width: 1, opacity: 0.5}, areaStyle: {opacity: 0.18}},
            {name: 'Pedals (W)', type: 'line', showSymbol: false, data: pedal,
                color: '#ff8a65', lineStyle: {width: 2}, z: 3},
            {name: 'Zwift (W)', type: 'line', showSymbol: false, data: zwift,
                color: '#64b5f6', lineStyle: {width: 2}, z: 3},
            {name: 'Balance L (%)', type: 'line', yAxisIndex: 1, showSymbol: false,
                data: balance, color: '#81c784', lineStyle: {type: 'dashed', width: 1}, z: 2,
                markLine: {
                    silent: true,
                    symbol: 'none',
                    animation: false,
                    lineStyle: {color: 'rgba(129, 199, 132, 0.55)', type: 'dotted', width: 1},
                    label: {
                        show: true,
                        formatter: '50 %',
                        position: 'insideEndTop',
                        color: 'rgba(129, 199, 132, 0.85)',
                        fontSize: fsSmall,
                    },
                    data: [{yAxis: 50}],
                }},
        ],
    }, {notMerge: true});
    requestAnimationFrame(() => recordingChart.resize());
}


/** URL der Seite im System-Browser (localhost = sicherer Kontext fuer Web Bluetooth). */
async function resolveExternalUrl() {
    if (externalUrl) return externalUrl;
    let serverUrl = null;
    try {
        serverUrl = await common.rpc.getWebServerURL();
    } catch (e) {
        console.warn('Could not get web server URL', e);
    }
    let file = '/mods/dosenhuhn_s4z_mods/pages/pedals.html';
    try {
        const manifests = await common.rpc.getWebWindowManifests();
        const desc = manifests.find(x => x.type === 'dosenhuhn_s4z_mods-dosenhuhn-pedals');
        if (desc?.file) file = desc.file;
    } catch (e) {
        console.warn('Could not get window manifests', e);
    }
    if (!serverUrl) {
        externalUrl = `${location.origin}${file}`;
        return externalUrl;
    }
    try {
        const url = new URL(serverUrl);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (!loopback && url.protocol === 'http:') {
            // Web Bluetooth verlangt einen sicheren Kontext; auf demselben Rechner ist localhost das.
            url.hostname = 'localhost';
        }
        externalUrl = `${url.origin}${file}`;
    } catch {
        externalUrl = `${serverUrl}${file}`;
    }
    return externalUrl;
}

function openExternal(url) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.setAttribute('external', '');
    link.style.display = 'none';
    document.body.appendChild(link);
    try {
        link.click();
    } finally {
        link.remove();
    }
}

function setText(el, text) {
    if (el && el._text !== text) {
        el._text = text;
        el.textContent = text;
    }
}

function setStatus(message) {
    statusMessage = message;
    const el = byId('demo');
    if (el) el.textContent = message;
}

function fmtClock(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const hours = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const mm = String(hours ? mins : mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hours ? `${hours}:${mm}:${ss}` : `${mins}:${ss}`;
}

function fmtPower(value) {
    return value == null || !Number.isFinite(value) ? '-' : `${Math.round(value)}<small>W</small>`;
}

function fmtSigned(value) {
    if (value == null || !Number.isFinite(value)) return '-';
    const rounded = Math.round(value * 10) / 10;
    return (rounded > 0 ? '+' : '') + rounded + '<small>W</small>';
}

function fmtNumber(value, digits = 0) {
    if (value == null || !Number.isFinite(value)) return '-';
    return digits ? value.toFixed(digits) : String(Math.round(value));
}

function bestLabel(duration) {
    return duration >= 60 ? `${duration / 60}m` : `${duration}s`;
}

function pctText(value) {
    if (value == null || !Number.isFinite(value)) return '-';
    return `${value > 0 ? '+' : ''}${value.toFixed(1)} %`;
}

function summaryText(summary) {
    if (!summary) return '';
    const lines = [];
    const extra = [];
    if (summary.distanceM != null) {
        extra.push(`Distance ${(summary.distanceM / 1000).toFixed(2)} km`);
    }
    if (summary.elevationGainM != null) {
        extra.push(`Elevation gain +${summary.elevationGainM} m`);
    }
    if (summary.balanceLeft != null) {
        extra.push(`Balance ${summary.balanceLeft}% / ${summary.balanceRight}%`);
    }
    if (summary.heartRate != null) extra.push(`HR ${summary.heartRate}`);
    if (extra.length) lines.push(extra.join(' · '));
    return lines.join('\n');
}

const RATING_TEXT = {ok: 'OK', warn: 'WARN', bad: 'HIGH'};

function ratingBadge(rating) {
    if (!rating) return '<span class="rating neutral">–</span>';
    return `<span class="rating ${rating}">${RATING_TEXT[rating] || rating}</span>`;
}

function compareTableHtml(summary) {
    const compare = summary?.compare;
    if (!compare) return '';
    const ratings = compare.ratings || {};
    const dash = '<span class="dim">–</span>';
    const rows = [];
    const row = (label, pedalVal, zwiftVal, deltaVal, hint = '', rating = null) =>
        `<tr><td class="check-label">${label}${hint ? `<div class="desc">${hint}</div>` : ''}</td>` +
        `<td class="num">${pedalVal ?? dash}</td>` +
        `<td class="num">${zwiftVal ?? dash}</td>` +
        `<td class="value">${deltaVal}</td>` +
        `<td class="status-cell">${ratingBadge(rating)}</td></tr>`;
    const avgPedal = summary.pedal?.power != null ? `${fmtNumber(summary.pedal.power)} W` : dash;
    const avgZwift = summary.zwift?.power != null ? `${fmtNumber(summary.zwift.power)} W` : dash;
    const avgDelta = summary.meanDelta == null ? '-' :
        `${summary.meanDelta > 0 ? '+' : ''}${summary.meanDelta} W`;
    const avgHint = compare.avgPct != null ?
        `Ø over valid samples · ${pctText(compare.avgPct)}` +
        (summary.meanAbsDelta != null ? ` · abs ${summary.meanAbsDelta} W · n=${summary.pairedSamples}` : '') : '';
    rows.push(row('Power Avg', avgPedal, avgZwift, avgDelta, avgHint, ratings.avgPower));
    for (const d of [5, 15, 60, 300, 1200]) {
        const vals = compare.peakValues?.[String(d)] || {};
        const pedalVal = vals.pedal != null ? `${vals.pedal} W` : dash;
        const zwiftVal = vals.zwift != null ? `${vals.zwift} W` : dash;
        rows.push(row(`Best ${bestLabel(d)}`, pedalVal, zwiftVal,
            pctText(compare.peaks?.[String(d)]), '', ratings.peaks?.[String(d)] ?? null));
    }
    const deltaHint = summary.meanDelta != null ?
        `Δ(P−Z) ${summary.meanDelta > 0 ? '+' : ''}${summary.meanDelta} W · abs ${summary.meanAbsDelta} W · n=${summary.pairedSamples}` : '';
    rows.push(row('Deviation (median, 5 s bins)', dash, dash,
        pctText(compare.gapPct), deltaHint, ratings.gap));
    if (compare.driftEarlyPct != null && compare.driftLatePct != null) {
        rows.push(row('Drift (start → end)', dash, dash,
            `${pctText(compare.driftEarlyPct)} → ${pctText(compare.driftLatePct)}`, '', ratings.drift));
    } else {
        rows.push(row('Drift (start → end)', dash, dash, '-', '', null));
    }
    if (compare.hardEfforts) {
        rows.push(row('Hard efforts (> 150 % avg)', dash, dash,
            `${pctText(compare.hardEfforts.pct)}`, `${compare.hardEfforts.seconds} s`, ratings.hardEfforts));
    } else {
        rows.push(row('Hard efforts (> 150 % avg)', dash, dash, '-', 'less than 30 s', null));
    }
    rows.push(row('No data (missing power)', `${compare.noPedalPowerSeconds ?? 0} s`,
        `${compare.noZwiftPowerSeconds ?? 0} s`, `${compare.noDataSeconds ?? 0} s`,
        'missing power samples per source · Δ = seconds without comparison', null));
    rows.push(row('Zwift power without pedalling', dash, dash,
        `${compare.noPedallingSeconds} s`, '', ratings.noPedalling));
    const cadAvgPedal = summary.cadence != null ? `${fmtNumber(summary.cadence, 1)} rpm` : dash;
    const cadAvgZwift = summary.zwiftCadence != null ? `${fmtNumber(summary.zwiftCadence, 1)} rpm` : dash;
    const meanDelta = compare.cadenceMeanDeltaRpm;
    const cadMeanText = meanDelta == null ? '-' : `${meanDelta > 0 ? '+' : ''}${meanDelta.toFixed(1)} rpm`;
    rows.push(row('Cadence', cadAvgPedal, cadAvgZwift, cadMeanText,
        `Ø over valid samples · mean Δ pedals − Zwift · n=${compare.cadencePairs}`,
        compare.cadencePairs >= 60 ? ratings.cadenceMean : null));
    if (compare.cadenceGapRpm != null && compare.cadencePairs >= 60) {
        rows.push(row('Cadence median Δ', dash, dash,
            `${compare.cadenceGapRpm} rpm`, `median |Δ| · n=${compare.cadencePairs}`,
            ratings.cadenceMedian));
    } else {
        rows.push(row('Cadence median Δ', dash, dash, '-', `n=${compare.cadencePairs}`, null));
    }
    return '<div class="checks-hint">All values compare <b>pedals vs Zwift</b> ' +
        '(W/rpm deltas = pedals − Zwift). % = (pedals − Zwift) / Zwift · 100 → ' +
        '<b>+</b> means pedals are higher, <b>−</b> means Zwift is higher.</div>' +
        '<table class="checks"><thead><tr><th>Check</th><th>Pedals</th><th>Zwift</th>' +
        '<th>Δ</th><th>Rating</th></tr></thead>' +
        `<tbody>${rows.join('')}</tbody></table>` +
        '<div class="checks-legend">Rating: OK / WARN / HIGH – deviation ≤ 2 / ≤ 5 / &gt; 5 %, ' +
        'drift ≤ 1.5 / ≤ 3 %, cadence ≤ 2 / ≤ 5 rpm, no pedalling 0 / ≤ 4 s</div>';
}

function render(snap = recorder.snapshot()) {
    // Geraetezeile
    const btAvailable = central.isAvailable();
    const meter = snap.meter;
    let deviceText;
    let metaText = '';
    if (snap.connecting === 'meter') {
        deviceText = 'Connecting to pedals...';
    } else if (!meter) {
        deviceText = btAvailable ? 'No pedals connected' : 'Web Bluetooth not available';
    } else {
        const info = meter.info || {};
        const name = [info.maker, info.model].filter(Boolean).join(' ') || info.name || 'Power meter';
        const linkText = meter.link === 'connected' ? 'connected' :
            meter.link === 'lost' ? 'connection lost' : 'disconnected';
        deviceText = `${name} · ${linkText}`;
        const meta = [];
        if (info.name) meta.push(info.name);
        if (info.serial) meta.push(`S/N ${info.serial}`);
        if (info.firmware) meta.push(`FW ${info.firmware}`);
        if (info.crankLengthMm != null) meta.push(`Crank ${info.crankLengthMm} mm`);
        if (info.battery != null) meta.push(`Battery ${info.battery}%`);
        metaText = meta.join(' · ');
    }
    if (snap.problem && PROBLEM_TEXT[snap.problem]) {
        deviceText = PROBLEM_TEXT[snap.problem];
    }
    setText(byId('deviceStatus'), deviceText);
    setText(byId('deviceMeta'), metaText);
    const debugText = meter && meter.info && meter.info.crankLengthMm == null &&
        meter.info.crankLengthDebug ? `Crank read: ${meter.info.crankLengthDebug}` : '';
    setText(byId('deviceDebug'), debugText);

    const showBrowserHint = !btAvailable;
    byId('browserHint').style.display = showBrowserHint ? '' : 'none';
    if (showBrowserHint) {
        byId('openBrowserBtn').style.display = window.isElectron ? '' : 'none';
        if (window.isElectron) {
            setText(byId('browserHintText'),
                'Web Bluetooth is not available inside Sauce windows. Open this page in Chrome or Edge '
                + 'on this PC (localhost is a secure context for Web Bluetooth):');
        } else if (window.isSecureContext === false) {
            setText(byId('browserHintText'),
                `Web Bluetooth needs a secure context. ${location.origin} is HTTP on a LAN IP, `
                + 'so the browser disables it. Options: open the localhost URL below on this PC, '
                + 'try the HTTPS URL (Sauce serves HTTPS on port+1, self-signed certificate), or add '
                + `${location.origin} to chrome://flags/#unsafely-treat-insecure-origin-as-secure `
                + 'and relaunch the browser.');
            try {
                const local = new URL(location.href);
                if (local.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(local.hostname)) {
                    const urls = [];
                    const httpsUrl = new URL(location.href);
                    httpsUrl.protocol = 'https:';
                    if (httpsUrl.port) httpsUrl.port = String(Number(httpsUrl.port) + 1);
                    urls.push(`HTTPS (port+1): ${httpsUrl.toString()}`);
                    local.hostname = 'localhost';
                    urls.push(`localhost: ${local.toString()}`);
                    setText(byId('browserHintUrl'), urls.join('\n'));
                }
            } catch {
                // ignore
            }
        } else {
            setText(byId('browserHintText'),
                'Web Bluetooth is not available in this browser. Use Chrome or Edge on desktop/Android '
                + '(or Bluefy on iOS).');
        }
    }

    byId('connectBtn').style.display = !meter ? '' : 'none';
    byId('connectBtn').classList.toggle('disabled', !btAvailable || !!snap.connecting || snap.phase === 'recording');
    byId('reconnectBtn').style.display = meter && meter.link !== 'connected' ? '' : 'none';
    byId('reconnectBtn').classList.toggle('disabled', !!snap.connecting || snap.phase === 'recording');
    byId('forgetBtn').style.display = meter ? '' : 'none';
    byId('forgetBtn').classList.toggle('disabled', snap.phase === 'recording');

    // Live-Werte (Vergleichstabelle Pedals | Zwift | Delta)
    setHTML(byId('pedalPower'), fmtPower(snap.power));
    setHTML(byId('zwiftPower'), fmtPower(snap.zwiftPower));
    setHTML(byId('powerDelta'), fmtSigned(snap.delta));
    setHTML(byId('pedalAvg'), fmtPower(snap.average));
    setHTML(byId('zwiftAvg'), fmtPower(snap.zwiftAverage));
    const avgDelta = snap.average != null && snap.zwiftAverage != null ?
        snap.average - snap.zwiftAverage : null;
    setHTML(byId('avgDelta'), fmtSigned(avgDelta));
    setHTML(byId('pedalCadence'), snap.rpm == null ? '-' : `${Math.round(snap.rpm)}<small>rpm</small>`);
    setHTML(byId('zwiftCadence'), snap.zwiftCadence == null ? '-' : `${Math.round(snap.zwiftCadence)}<small>rpm</small>`);
    const cadenceDelta = snap.rpm != null && snap.zwiftCadence != null ?
        Math.round(snap.rpm - snap.zwiftCadence) : null;
    setHTML(byId('cadenceDelta'), cadenceDelta == null ? '-' :
        `${cadenceDelta > 0 ? '+' : ''}${cadenceDelta}<small>rpm</small>`);
    setHTML(byId('zwiftHr'), snap.heartRate == null ? '-' : `${Math.round(snap.heartRate)}<small>bpm</small>`);
    setHTML(byId('liveDistance'), snap.distanceM == null ? '-' : `${(snap.distanceM / 1000).toFixed(2)}<small>km</small>`);
    setText(byId('recElapsed'), fmtClock(snap.elapsedS));
    setText(byId('sampleCount'), String(snap.sampleCount));

    // Balance
    const left = snap.balance;
    const right = snap.balanceRight;
    setHTML(byId('balanceLeft'), left == null ? '-' : `${left.toFixed(1)}<small>%</small>`);
    setHTML(byId('balanceRight'), right == null ? '-' : `${right.toFixed(1)}<small>%</small>`);
    const leftBar = byId('balanceLeftBar');
    const rightBar = byId('balanceRightBar');
    const leftWidth = left == null ? 50 : Math.max(0, Math.min(100, left));
    if (leftBar._width !== leftWidth) {
        leftBar._width = leftWidth;
        leftBar.style.width = `${leftWidth}%`;
        rightBar.style.width = `${100 - leftWidth}%`;
    }

    // Aufnahme-Status
    renderLiveChart(snap);

    const recording = snap.phase === 'recording';
    const autoEvent = !!currentSettings().autoStartEvent;
    setText(byId('startBtn'), autoEvent ? 'Arm recording' : 'Start recording');
    byId('startBtn').style.display = recording || armed ? 'none' : '';
    byId('stopBtn').style.display = recording ? '' : 'none';
    byId('cancelArmBtn').style.display = armed ? '' : 'none';
    byId('startBtn').classList.toggle('disabled',
        recording || armed || !meter || meter.link !== 'connected');
    let recState;
    if (recording) {
        const saveText = snap.saving ? 'saving...' : snap.saveError ? `save error: ${snap.saveError}` : snap.saved ? 'saved' : 'not saved yet';
        recState = `Recording · ${snap.sampleCount} samples · ${saveText}`;
    } else if (armed) {
        recState = 'Armed · waiting for start';
    } else if (snap.phase === 'ended' && snap.ended) {
        recState = `${snap.ended.name} ${STOP_TEXT[snap.ended.by] || 'stopped'}`;
    } else {
        recState = 'Ready';
    }
    setText(byId('recState'), recState);
    renderExpandButtons();
}

function sanitizeFilename(name) {
    return (name || 'dualrecording').replace(/[^\w\d.-]+/g, '_').slice(0, 60);
}

function download(filename, text, type) {
    const blob = new Blob([text], {type});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.download = filename;
    link.style.display = 'none';
    link.href = url;
    document.body.appendChild(link);
    try {
        link.click();
    } finally {
        URL.revokeObjectURL(url);
        link.remove();
    }
}

async function refreshRecordings() {
    const el = byId('recordings');
    let items = [];
    try {
        items = await recorder.store.list();
    } catch (e) {
        console.warn('Could not list recordings', e);
    }
    if (!items.length) {
        el.innerHTML = '<div class="rec-empty">No recordings yet.</div>';
        return;
    }
    el.innerHTML = items.map(item => {
        let date = '';
        try {
            date = new Date(item.startedAt).toLocaleString('de-DE', {
                day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
            });
        } catch {
            date = String(item.startedAt);
        }
        const meta = [date, fmtClock(item.durationS), `${item.sampleCount} samples`];
        const s = item.summary;
        if (s?.pedal?.power != null) meta.push(`Ø pedal ${s.pedal.power} W`);
        if (s?.zwift?.power != null) meta.push(`Ø Zwift ${s.zwift.power} W`);
        if (s?.meanDelta != null) meta.push(`Δ ${s.meanDelta > 0 ? '+' : ''}${s.meanDelta} W`);
        if (s?.distanceM != null) meta.push(`${(s.distanceM / 1000).toFixed(2)} km`);
        if (s?.balanceLeft != null) meta.push(`L/R ${s.balanceLeft}/${s.balanceRight}`);
        return `<div class="rec-item" data-id="${common.sanitizeAttr(item.id)}">
            <div class="rec-name">${common.sanitize(item.name || '-')}</div>
            <div class="rec-meta">${common.sanitize(meta.join(' · '))}</div>
            <div class="rec-actions">
                <button type="button" data-action="chart" title="Show recording data (chart, summary, checks)"><ms>area_chart</ms>Data</button>
                <button type="button" data-action="export-json" title="Download JSON"><ms>download</ms>JSON</button>
                <button type="button" data-action="export-csv" title="Download CSV"><ms>table</ms>CSV</button>
                <button type="button" class="danger" data-action="delete" title="Delete recording"><ms>delete_forever</ms>Delete</button>
            </div>
        </div>`;
    }).join('');
}

async function requestWakeLock() {
    try {
        if (navigator.wakeLock?.request) {
            wakeLock = await navigator.wakeLock.request('screen');
        }
    } catch {
        wakeLock = null;
    }
}

function releaseWakeLock() {
    try {
        wakeLock?.release?.();
    } catch {
        // ignore
    }
    wakeLock = null;
}

async function handleRecordingAction(action, id) {
    if (action === 'refresh') {
        await refreshRecordings();
        return;
    }
    if (action === 'connect') {
        if (!central.isAvailable()) {
            setStatus(PROBLEM_TEXT.unsupported);
            return;
        }
        setStatus('Choose your power pedals in the Bluetooth dialog...');
        await recorder.connectMeter(central);
        const snap = recorder.snapshot();
        setStatus(snap.meter ? 'Pedals connected.' :
            snap.problem ? (PROBLEM_TEXT[snap.problem] || 'Connection failed.') : '');
        return;
    }
    if (action === 'open-browser') {
        const url = await resolveExternalUrl();
        openExternal(url);
        setStatus(`Opened in browser: ${url}`);
        return;
    }
    if (action === 'reconnect') {
        await recorder.reconnectMeter();
        setStatus(recorder.meter?.link === 'connected' ? 'Pedals reconnected.' : 'Reconnect failed.');
        return;
    }
    if (action === 'forget') {
        if (recorder.phase === 'recording') return;
        if (armed) await cancelArming();
        await recorder.forgetMeter();
        setStatus('Pedals disconnected.');
        return;
    }
    if (action === 'cancel-arm') {
        cancelArming('Armed recording cancelled.');
        return;
    }
    if (action === 'start') {
        if (currentSettings().autoStartEvent) {
            armRecording();
            return;
        }
        if (recorder.start()) {
            setStatus('Recording started.');
            await requestWakeLock();
        } else {
            setStatus('Connect the pedals first.');
        }
        return;
    }
    if (action === 'stop') {
        recorder.stop('stop');
        releaseWakeLock();
        await recorder.persist();
        setStatus('Recording stopped and saved.');
        await refreshRecordings();
        if (recorder.endedRecord) {
            showRecordingChart(recorder.endedRecord);
        }
        return;
    }
    // Aufnahmen-Liste
    if (!id) return;
    if (action === 'delete') {
        if (confirm('Delete this recording?')) {
            await recorder.store.remove(id);
            await refreshRecordings();
            setStatus('Recording deleted.');
        }
        return;
    }
    if (action === 'chart') {
        const recording = await recorder.store.get(id);
        if (!recording) {
            setStatus('Recording not found.');
            return;
        }
        showRecordingChart(recording);
        byId('recordingChartPanel').scrollIntoView({block: 'nearest'});
        return;
    }
    if (action === 'export-json' || action === 'export-csv') {
        const recording = await recorder.store.get(id);
        if (!recording) {
            setStatus('Recording not found.');
            return;
        }
        const base = sanitizeFilename(recording.name);
        if (action === 'export-json') {
            download(`${base}.json`, recordingToJson(recording), 'application/json');
        } else {
            download(`${base}.csv`, recordingToCsv(recording), 'text/csv');
        }
        setStatus(`Exported ${base}.${action === 'export-json' ? 'json' : 'csv'}`);
    }
}

export async function main() {
    initWindowChrome(doc);
    common.initInteractionListeners();
    await initGameConnection(doc);
    initSettingsReactions(doc, changed => {
        if (changed.has('fontScale') || changed.has('chartFontPx') || changed.has('showLiveChart') ||
            changed.has('liveAvgS') || changed.has('stopOnNoPowerMin') ||
            changed.has('maxDurationMin') || changed.has('preRollS')) {
            applySettings();
            if (changed.has('chartFontPx')) {
                renderLiveChart(recorder.snapshot(), true);
                if (shownRecording) showRecordingChart(shownRecording);
            }
            requestAnimationFrame(() => resizeCharts());
        }
        if (changed.has('autoStartEvent') && currentSettings().autoStartEvent === false && armed) {
            armed = false;
        }
        render();
    });
    setBackground(doc);
    applySettings();

    common.subscribe('athlete/self', athleteData => {
        lastSelfState = athleteData;
        handleEventState(athleteData);
        handleArmedMovement(athleteData);
        feedZwift('self', athleteData);
    });
    common.subscribe('athlete/watching', athleteData => {
        feedZwift('watching', athleteData);
    });

    recorder.subscribe(() => render());
    setInterval(() => recorder.update(), 250);
    setInterval(() => render(), 500);

    echarts.registerTheme('sauce', theme.getTheme('dynamic'));
    liveChart = echarts.init(byId('liveChart'), 'sauce', {renderer: 'svg'});
    addEventListener('resize', resizeCharts);

    document.addEventListener('click', async ev => {
        const actionEl = ev.target.closest('[data-action]');
        if (!actionEl) return;
        ev.preventDefault();
        const action = actionEl.dataset.action;
        if (action === 'expand') {
            toggleChartExpand(actionEl.dataset.target);
            return;
        }
        const item = actionEl.closest('.rec-item');
        const id = item ? item.dataset.id : null;
        if (item) {
            ev.stopPropagation();
        }
        await handleRecordingAction(action, id);
    });
    document.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') {
            toggleChartExpand('liveChartPanel', false);
            toggleChartExpand('recordingChartPanel', false);
        }
    });

    window.addEventListener('beforeunload', ev => {
        if (recorder.phase === 'recording') {
            ev.preventDefault();
            ev.returnValue = '';
        }
    });
    window.addEventListener('pagehide', () => {
        if (recorder.phase === 'recording') {
            recorder.update();
            void recorder.persist();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && recorder.phase === 'recording') {
            void requestWakeLock();
        }
    });

    if (!central.isAvailable()) {
        setStatus(PROBLEM_TEXT.unsupported);
        if (window.isElectron) {
            resolveExternalUrl().then(url => {
                setText(byId('browserHintUrl'), url);
            }).catch(() => undefined);
        }
    }
    render();
    await refreshRecordings();
}

export async function settingsMain() {
    common.initInteractionListeners();
    await common.initSettingsForm('form#general')();
}
