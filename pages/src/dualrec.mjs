// Dual-Recording-Logik: Pedale (BLE/CPS) und Zwift-Daten (Sauce
// athlete/watching) gemeinsam mit 1 Hz aufzeichnen, in IndexedDB speichern,
// als JSON/CSV exportieren und auswerten.
import { BleError, connectPowerMeter, POWER_METER_FILTER } from './ble.mjs';

const DB_NAME = 'dosenhuhn_pedals';
const DB_VERSION = 1;
const STORE_NAME = 'recordings';

const PEDAL_GAP_MS = 3000;
const NO_POWER_TIMEOUT_MS = 30 * 60 * 1000;
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const HISTORY_POINTS = 240;  // 60 s bei 4-Hz-Tick

/** Rolling average over a time window (default 3 s). */
export class RollingAverage {
    constructor(windowMs = 3000) {
        this.windowMs = windowMs;
        this.readings = [];
    }

    feed(watts, at) {
        this.readings.push({at, watts});
        this.trim(at);
    }

    clear() {
        this.readings = [];
    }

    value(now) {
        this.trim(now);
        if (!this.readings.length) return null;
        let sum = 0;
        for (const reading of this.readings) sum += reading.watts;
        return Math.round(sum / this.readings.length);
    }

    trim(now) {
        while (this.readings.length && now - this.readings[0].at > this.windowMs) {
            this.readings.shift();
        }
    }
}

/** Cadence derived from crank revolutions/time (CPS crank data). */
export class CadenceTracker {
    constructor() {
        this.last = null;
        this.rpm = null;
    }

    feed(crank, at) {
        if (!crank) return;
        const previous = this.last;
        if (!previous) {
            this.last = {...crank, at};
            return;
        }
        const revs = (crank.revs - previous.revs + 65536) % 65536;
        const time = (crank.time - previous.time + 65536) % 65536;
        if (revs === 0 || time === 0) return;

        this.rpm = revs > 20 ? null : Math.round((revs * 60 * 1024) / time);
        this.last = {...crank, at};
    }

    value(now) {
        if (!this.last) return null;
        return now - this.last.at > 3000 ? 0 : this.rpm;
    }

    clear() {
        this.last = null;
        this.rpm = null;
    }
}

function averagePositive(values) {
    let sum = 0;
    let count = 0;
    for (const value of values) {
        if (value !== null && Number.isFinite(value) && value > 0) {
            sum += value;
            count++;
        }
    }
    return count ? Math.round(sum / count) : null;
}

function averagePositive1(values) {
    let sum = 0;
    let count = 0;
    for (const value of values) {
        if (value !== null && Number.isFinite(value) && value > 0) {
            sum += value;
            count++;
        }
    }
    return count ? Math.round(sum / count * 10) / 10 : null;
}

function averageNumbers(values) {
    let sum = 0;
    let count = 0;
    for (const value of values) {
        if (value !== null && Number.isFinite(value)) {
            sum += value;
            count++;
        }
    }
    return count ? Math.round(sum / count) : null;
}

/**
 * Best average power for the given durations (seconds). Missing samples
 * (dropouts) are excluded: a window needs at least 90 % valid samples and
 * divides by the number of valid samples, so gaps do not count as 0 W.
 */
function bestEfforts(values, durations = [5, 60, 300, 1200]) {
    const out = {};
    const mask = values.map(v => v !== null && Number.isFinite(v));
    for (const duration of durations) {
        const best = bestAverageValue(values, mask, duration);
        out[String(duration)] = best === null ? null : Math.round(best);
    }
    return out;
}

/** Median (oder null bei leerer Liste). */
function medianOrNull(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ?
        sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function round1(value) {
    return Math.sign(value) * Math.round(Math.abs(value) * 10) / 10;
}

function percentDifference(meter, reference) {
    return meter != null && reference ? ((meter - reference) / reference) * 100 : null;
}

/** 5-s-Bins ueber gemeinsame gueltige Samples (wie im powercrank-Vergleich). */
function pairedBins(meter, ref, mask, stepSeconds = 5, minValid = 4) {
    const bins = [];
    for (let start = 0; start < meter.length; start += stepSeconds) {
        let sumMeter = 0;
        let sumRef = 0;
        let count = 0;
        const end = Math.min(meter.length, start + stepSeconds);
        for (let i = start; i < end; i++) {
            const m = meter[i];
            const r = ref[i];
            if (!mask[i] || m == null || r == null) continue;
            sumMeter += m;
            sumRef += r;
            count++;
        }
        if (count >= minValid) {
            bins.push({start, refAvg: sumRef / count, meterAvg: sumMeter / count, count});
        }
    }
    return bins;
}

const DELTA_OPTIONS = {method: 'median', floor: 50};

/** Prozentuale Abweichung Pedale vs. Zwift ueber Bins (Median, Floor 50 W). */
function percentDeltaFromBins(bins, options = DELTA_OPTIONS) {
    const filtered = bins.filter(bin => bin.refAvg >= options.floor);
    if (options.method === 'average') {
        const totalRef = filtered.reduce((sum, bin) => sum + bin.refAvg, 0);
        if (!filtered.length || totalRef === 0) return null;
        const totalMeter = filtered.reduce((sum, bin) => sum + bin.meterAvg, 0);
        return ((totalMeter - totalRef) / totalRef) * 100;
    }
    const values = filtered
        .filter(bin => bin.refAvg !== 0)
        .map(bin => ((bin.meterAvg - bin.refAvg) / bin.refAvg) * 100);
    return medianOrNull(values);
}

/** Beste rollierende Leistung mit mind. 90 % gueltigen Samples im Fenster. */
function bestAverageValue(values, mask, seconds) {
    if (values.length < seconds) return null;
    let sum = 0;
    let count = 0;
    let best = null;
    for (let i = 0; i < values.length; i++) {
        if (mask[i]) {
            sum += values[i] ?? 0;
            count++;
        }
        if (i >= seconds && mask[i - seconds]) {
            sum -= values[i - seconds] ?? 0;
            count--;
        }
        if (i >= seconds - 1 && count >= seconds * 0.9) {
            const avg = sum / count;
            if (best === null || avg > best) best = avg;
        }
    }
    return best;
}

/**
 * Vergleichs-Checks Pedale vs. Zwift (informativ, Port aus powercrank):
 * Gesamtabweichung, Drift, Peak-Abweichungen, harte Efforts,
 * Zwift-Leistung ohne Treten, Kadenzabweichung.
 */
function rateAbsPct(value) {
    if (value == null || !Number.isFinite(value)) return null;
    const a = Math.abs(value);
    return a <= 2 ? 'ok' : a <= 5 ? 'warn' : 'bad';
}

function rateDrift(early, late) {
    if (early == null || late == null) return null;
    const a = Math.abs(late - early);
    return a <= 1.5 ? 'ok' : a <= 3 ? 'warn' : 'bad';
}

function rateRpm(value) {
    if (value == null || !Number.isFinite(value)) return null;
    const a = Math.abs(value);
    return a <= 2 ? 'ok' : a <= 5 ? 'warn' : 'bad';
}

function rateNoPedalling(seconds) {
    if (seconds == null) return null;
    return seconds === 0 ? 'ok' : seconds <= 4 ? 'warn' : 'bad';
}

function comparePedalsToZwift(samples) {
    const length = samples.length;
    const pedal = samples.map(s => s.pedalPower);
    const zwift = samples.map(s => s.zwiftPower);
    const pedalCadence = samples.map(s => s.cadence);
    const zwiftCadence = samples.map(s => s.zwiftCadence);
    const mask = pedal.map((value, i) => value != null && zwift[i] != null);

    const bins = pairedBins(pedal, zwift, mask, 5, 4);
    const gapPct = percentDeltaFromBins(bins);
    const earlyPct = percentDeltaFromBins(bins.filter(bin => bin.start < length / 4));
    const latePct = percentDeltaFromBins(bins.filter(bin => bin.start >= (length * 3) / 4));

    const peaks = {};
    const peakValues = {};
    for (const duration of [5, 15, 60, 300, 1200]) {
        const a = bestAverageValue(pedal, mask, duration);
        const b = bestAverageValue(zwift, mask, duration);
        const pct = percentDifference(a, b);
        peaks[String(duration)] = pct === null ? null : round1(pct);
        peakValues[String(duration)] = {
            pedal: a === null ? null : Math.round(a),
            zwift: b === null ? null : Math.round(b),
        };
    }

    let refSum = 0;
    let refCount = 0;
    for (let i = 0; i < length; i++) {
        if (mask[i]) {
            refSum += zwift[i];
            refCount++;
        }
    }
    const refAverage = refCount ? refSum / refCount : null;
    let hardEfforts = null;
    if (refAverage) {
        const hardBins = bins.filter(bin => bin.refAvg > 1.5 * refAverage);
        if (hardBins.length >= 6) {
            const pct = percentDeltaFromBins(hardBins);
            if (pct !== null) {
                hardEfforts = {
                    pct: round1(pct),
                    seconds: hardBins.length * 5,
                    bins: hardBins.length,
                };
            }
        }
    }

    let noPedallingSeconds = 0;
    let noPedalPowerSeconds = 0;
    let noZwiftPowerSeconds = 0;
    let noDataSeconds = 0;
    const cadenceDiffs = [];
    let cadenceDeltaSum = 0;
    for (let i = 0; i < length; i++) {
        const missingPedal = pedal[i] == null || !Number.isFinite(pedal[i]);
        const missingZwift = zwift[i] == null || !Number.isFinite(zwift[i]);
        if (missingPedal) noPedalPowerSeconds++;
        if (missingZwift) noZwiftPowerSeconds++;
        if (missingPedal || missingZwift) noDataSeconds++;
        const refPower = zwift[i];
        const meterPower = pedal[i];
        const cadence = pedalCadence[i];
        if (mask[i] && refPower != null && refPower >= 150 &&
            meterPower != null && meterPower < 20 && !cadence) {
            noPedallingSeconds++;
        }
        const a = pedalCadence[i];
        const b = zwiftCadence[i];
        if (a != null && b != null && a > 0 && b > 0) {
            cadenceDiffs.push(Math.abs(a - b));
            cadenceDeltaSum += a - b;
        }
    }
    const cadenceMedian = medianOrNull(cadenceDiffs);

    const pedalAverage = averageNumbers(pedal);
    const zwiftAverage = averageNumbers(zwift);
    const avgPctRaw = percentDifference(pedalAverage, zwiftAverage);
    const avgPct = avgPctRaw === null ? null : round1(avgPctRaw);
    const gapRatingValue = gapPct === null ? null : round1(gapPct);
    const earlyValue = earlyPct === null ? null : round1(earlyPct);
    const lateValue = latePct === null ? null : round1(latePct);
    const cadenceGap = cadenceMedian === null ? null : round1(cadenceMedian);
    const cadenceMean = cadenceDiffs.length ? round1(cadenceDeltaSum / cadenceDiffs.length) : null;
    const peakRatings = {};
    for (const [key, value] of Object.entries(peaks)) {
        peakRatings[key] = rateAbsPct(value);
    }
    return {
        avgPct,
        gapPct: gapRatingValue,
        driftEarlyPct: earlyValue,
        driftLatePct: lateValue,
        peaks,
        peakValues,
        hardEfforts,
        noPedallingSeconds,
        noDataSeconds,
        noPedalPowerSeconds,
        noZwiftPowerSeconds,
        cadenceGapRpm: cadenceGap,
        cadenceMeanDeltaRpm: cadenceMean,
        cadencePairs: cadenceDiffs.length,
        ratings: {
            avgPower: rateAbsPct(avgPct),
            gap: rateAbsPct(gapRatingValue),
            drift: rateDrift(earlyValue, lateValue),
            peaks: peakRatings,
            hardEfforts: hardEfforts ? rateAbsPct(hardEfforts.pct) : null,
            noPedalling: rateNoPedalling(noPedallingSeconds),
            cadenceMedian: cadenceDiffs.length >= 60 ? rateRpm(cadenceGap) : null,
            cadenceMean: cadenceDiffs.length >= 60 ? rateRpm(cadenceMean) : null,
        },
    };
}

/** Auswertung einer Aufnahme (auch fuer bereits gespeicherte). */
export function summarizeRecording(recording) {
    const samples = recording.samples || [];
    const pedal = samples.map(s => s.pedalPower);
    const zwift = samples.map(s => s.zwiftPower);
    const balanceLeftValues = samples.map(s => s.balanceLeft).filter(v => v !== null && Number.isFinite(v));
    const balanceLeft = balanceLeftValues.length ?
        Math.round(balanceLeftValues.reduce((a, b) => a + b, 0) / balanceLeftValues.length * 10) / 10 : null;
    let deltaSum = 0;
    let absDeltaSum = 0;
    let paired = 0;
    for (const sample of samples) {
        if (sample.pedalPower !== null && sample.zwiftPower !== null &&
            Number.isFinite(sample.pedalPower) && Number.isFinite(sample.zwiftPower)) {
            const delta = sample.pedalPower - sample.zwiftPower;
            deltaSum += delta;
            absDeltaSum += Math.abs(delta);
            paired++;
        }
    }
    const distances = samples.map(s => s.distance).filter(v => v !== null && Number.isFinite(v));
    const distanceM = distances.length ? Math.round(distances[distances.length - 1] * 10) / 10 : null;
    let elevationGain = 0;
    let hasAltitude = false;
    let prevAltitude = null;
    for (const sample of samples) {
        const alt = sample.altitude;
        if (alt !== null && Number.isFinite(alt)) {
            hasAltitude = true;
            if (prevAltitude !== null && alt > prevAltitude) {
                elevationGain += alt - prevAltitude;
            }
            prevAltitude = alt;
        }
    }
    return {
        seconds: samples.length,
        distanceM,
        elevationGainM: hasAltitude ? Math.round(elevationGain) : null,
        pedal: {
            power: averageNumbers(pedal),
            best: bestEfforts(pedal),
        },
        zwift: {
            power: averageNumbers(zwift),
            best: bestEfforts(zwift),
        },
        balanceLeft,
        balanceRight: balanceLeft !== null ? Math.round((100 - balanceLeft) * 10) / 10 : null,
        heartRate: averagePositive(samples.map(s => s.zwiftHeartRate)),
        cadence: averagePositive1(samples.map(s => s.cadence)),
        zwiftCadence: averagePositive1(samples.map(s => s.zwiftCadence)),
        pairedSamples: paired,
        meanDelta: paired ? Math.round(deltaSum / paired * 10) / 10 : null,
        meanAbsDelta: paired ? Math.round(absDeltaSum / paired * 10) / 10 : null,
        compare: comparePedalsToZwift(samples),
    };
}

function cleanMeta(value) {
    return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function recordingToCsv(recording) {
    const meta = [];
    const name = cleanMeta(recording.name);
    if (name) meta.push(`# recording: ${name}`);
    if (recording.startedAt) meta.push(`# started: ${new Date(recording.startedAt).toISOString()}`);
    if (recording.durationS != null) meta.push(`# duration_s: ${recording.durationS}`);
    const meter = recording.meter || {};
    const meterParts = [];
    const label = [meter.maker, meter.model].filter(Boolean).join(' ') || meter.name || '';
    if (label) meterParts.push(cleanMeta(label));
    if (meter.serial) meterParts.push(`S/N ${cleanMeta(meter.serial)}`);
    if (meter.firmware) meterParts.push(`FW ${cleanMeta(meter.firmware)}`);
    if (meter.crankLengthMm != null) meterParts.push(`crank ${meter.crankLengthMm} mm`);
    if (meter.battery != null) meterParts.push(`battery ${meter.battery}%`);
    if (meterParts.length) meta.push(`# pedals: ${meterParts.join(' · ')}`);
    if (recording.zwift) {
        meta.push(`# zwift: ${cleanMeta(recording.zwift.name || '-')} (id ${recording.zwift.athleteId ?? '-'})`);
    }
    const lines = [
        ...meta,
        't,pedal_power_w,pedal_cadence_rpm,balance_left_pct,zwift_power_w,zwift_heart_rate_bpm,zwift_cadence_rpm,speed_ms,altitude_m,distance_m',
    ];
    for (const sample of recording.samples) {
        lines.push([
            sample.t,
            sample.pedalPower ?? '',
            sample.cadence ?? '',
            sample.balanceLeft ?? '',
            sample.zwiftPower ?? '',
            sample.zwiftHeartRate ?? '',
            sample.zwiftCadence ?? '',
            sample.speed ?? '',
            sample.altitude ?? '',
            sample.distance ?? '',
        ].join(','));
    }
    return `${lines.join('\n')}\n`;
}

export function recordingToJson(recording) {
    return JSON.stringify(recording, null, 2);
}

function clone(value) {
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
}

function toListItem(recording) {
    const {samples, ...meta} = recording;
    return {...meta, sampleCount: samples.length};
}

class MemoryRecordingStore {
    constructor() {
        this.recordings = new Map();
    }

    async save(recording) {
        this.recordings.set(recording.id, clone(recording));
    }

    async list() {
        return [...this.recordings.values()]
            .map(toListItem)
            .sort((a, b) => b.startedAt - a.startedAt);
    }

    async get(id) {
        const found = this.recordings.get(id);
        return found ? clone(found) : null;
    }

    async remove(id) {
        this.recordings.delete(id);
    }
}

function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

class IndexedDbRecordingStore {
    constructor() {
        this.dbPromise = null;
        this.fallback = new MemoryRecordingStore();
    }

    open() {
        if (this.dbPromise) return this.dbPromise;
        this.dbPromise = new Promise(resolve => {
            if (typeof indexedDB === 'undefined') {
                resolve(null);
                return;
            }
            try {
                const request = indexedDB.open(DB_NAME, DB_VERSION);
                request.onupgradeneeded = () => {
                    if (!request.result.objectStoreNames.contains(STORE_NAME)) {
                        request.result.createObjectStore(STORE_NAME, {keyPath: 'id'});
                    }
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(null);
                request.onblocked = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
        return this.dbPromise;
    }

    async store(mode) {
        const db = await this.open();
        if (!db) return null;
        try {
            return db.transaction(STORE_NAME, mode).objectStore(STORE_NAME);
        } catch {
            return null;
        }
    }

    async save(recording) {
        const objectStore = await this.store('readwrite');
        if (!objectStore) {
            await this.fallback.save(recording);
            return;
        }
        try {
            await requestToPromise(objectStore.put(clone(recording)));
        } catch {
            await this.fallback.save(recording);
        }
    }

    async list() {
        const objectStore = await this.store('readonly');
        if (!objectStore) return this.fallback.list();
        try {
            const all = await requestToPromise(objectStore.getAll());
            return all.map(toListItem).sort((a, b) => b.startedAt - a.startedAt);
        } catch {
            return this.fallback.list();
        }
    }

    async get(id) {
        const objectStore = await this.store('readonly');
        if (!objectStore) return this.fallback.get(id);
        try {
            const found = await requestToPromise(objectStore.get(id));
            return found ? clone(found) : null;
        } catch {
            return this.fallback.get(id);
        }
    }

    async remove(id) {
        const objectStore = await this.store('readwrite');
        if (!objectStore) {
            await this.fallback.remove(id);
            return;
        }
        try {
            await requestToPromise(objectStore.delete(id));
        } catch {
            await this.fallback.remove(id);
        }
    }
}

export function createRecordingStore() {
    if (typeof indexedDB !== 'undefined') return new IndexedDbRecordingStore();
    return new MemoryRecordingStore();
}

function meterLabel(info) {
    if (!info) return '';
    const label = [info.maker, info.model].filter(Boolean).join(' ') || info.name || '';
    return String(label).trim().slice(0, 28);
}

function defaultName(now, meterInfo) {
    let base;
    try {
        base = `Dualrecording ${new Intl.DateTimeFormat('de-DE', {
            day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
        }).format(new Date(now))}`;
    } catch {
        base = `Dualrecording ${new Date(now).toISOString()}`;
    }
    const label = meterLabel(meterInfo);
    return label ? `${base} (${label})` : base;
}

function makeId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Aufzeichnung Pedale + Zwift. 1-Hz-Samples, Autosave, Auto-Stopp und
 * Live-Werte. Reine Logik ohne DOM.
 */
export class DualRecorder {
    constructor(options = {}) {
        this.nowFn = options.now ?? (() => Date.now());
        this.store = options.store ?? createRecordingStore();
        this.idFn = options.id ?? makeId;
        this.autosaveMs = options.autosaveMs ?? 5000;
        this.noPowerTimeoutMs = options.noPowerTimeoutMs ?? NO_POWER_TIMEOUT_MS;
        this.maxDurationMs = options.maxDurationMs ?? FOUR_HOURS_MS;
        this.preRollMs = options.preRollMs ?? 10000;

        this.meter = null;
        this.phase = 'ready';
        this.connecting = null;
        this.problem = null;
        this.recording = null;
        this.endedRecord = null;
        this.summary = null;
        this.ended = null;
        this.saved = false;
        this.saving = false;
        this.savedAt = null;
        this.saveError = null;

        this.listeners = new Set();
        this.nowMs = this.nowFn();
        this.history = [];

        this.avg = new RollingAverage(3000);
        this.zwiftAvg = new RollingAverage(3000);
        this.cadence = new CadenceTracker();

        this.watts = null;
        this.zwiftPower = null;
        this.zwiftHeartRate = null;
        this.zwiftCadence = null;
        this.speed = null;
        this.left = null;
        this.lastReadingAt = null;
        this.lastPedalPowerAt = null;
        this.zwift = null;
        this.altitude = null;
        this.lastRawDistance = null;
        this.lastSpeedAt = null;
        this.distanceM = 0;
        this.distanceValid = false;
        this.distanceBaseline = 0;
        this.preRoll = [];
        this.lastPreRollAt = 0;

        this.lastSampleSecond = 0;
        this.lastSavedAt = 0;
        this.saveAgain = false;
    }

    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    notify() {
        for (const listener of [...this.listeners]) listener();
    }

    /** Fensterbreite fuer die gleitenden Live-Mittelwerte (ms). */
    setAvgWindow(ms) {
        this.avg.windowMs = ms;
        this.zwiftAvg.windowMs = ms;
    }

    /** Auto-Stopp-Grenzen setzen (0 = deaktiviert). */
    setLimits({noPowerTimeoutMs, maxDurationMs} = {}) {
        if (noPowerTimeoutMs != null) this.noPowerTimeoutMs = noPowerTimeoutMs;
        if (maxDurationMs != null) this.maxDurationMs = maxDurationMs;
    }

    /** Pre-Roll-Puffer vor dem Aufnahmestart (0 = deaktiviert). */
    setPreRoll(ms) {
        this.preRollMs = Math.max(0, Number(ms) || 0);
        if (!this.preRollMs) this.preRoll = [];
    }

    // ---- Geraeteverbindung -------------------------------------------------

    problemFromError(error) {
        if (error instanceof BleError) {
            if (error.code === 'cancelled') return null;
            if (['trainer', 'no-power', 'unsupported'].includes(error.code)) return error.code;
        }
        return 'connect';
    }

    async connectMeter(central) {
        if (this.connecting || this.phase === 'recording') return;
        this.problem = null;
        this.connecting = 'meter';
        this.notify();
        try {
            await this.meter?.close();
            this.meter = null;
            this.resetMeterLive();
            const device = await central.requestDevice(POWER_METER_FILTER);
            if (!device) return;
            this.meter = await connectPowerMeter(central, device, {
                onPower: (at, measurement) => this.ingestMeterPower(at, measurement),
                onLink: () => this.notify(),
            });
        } catch (error) {
            this.problem = this.problemFromError(error);
        } finally {
            this.connecting = null;
            this.notify();
        }
    }

    async reconnectMeter() {
        if (!this.meter || this.meter.link === 'connected' || this.connecting) return;
        this.connecting = 'meter';
        this.problem = null;
        this.notify();
        try {
            if (!(await this.meter.reconnect())) this.problem = 'connect';
        } catch {
            this.problem = 'connect';
        } finally {
            this.connecting = null;
            this.notify();
        }
    }

    async forgetMeter() {
        const meter = this.meter;
        this.meter = null;
        this.resetMeterLive();
        await meter?.close();
        this.notify();
    }

    resetMeterLive() {
        this.watts = null;
        this.left = null;
        this.lastReadingAt = null;
        this.preRoll = [];
        this.lastPreRollAt = 0;
        this.avg.clear();
        this.cadence.clear();
    }

    // ---- Live-Daten einspeisen --------------------------------------------

    ingestMeterPower(at, measurement) {
        if (measurement.watts !== null) {
            this.lastReadingAt = at;
            this.lastPedalPowerAt = at;
            this.watts = {value: measurement.watts, at};
            this.avg.feed(measurement.watts, at);
        }
        this.cadence.feed(measurement.crank, at);
        if (measurement.left !== null) this.left = {value: measurement.left, at};
        if (this.phase === 'recording') this.notify();
    }

    /** Zwift-/Sauce-Werte aus `athlete/watching`. */
    ingestZwift(at, data = {}) {
        if (Number.isFinite(data.power)) {
            this.zwiftPower = {value: data.power, at};
            this.zwiftAvg.feed(data.power, at);
        }
        if (Number.isFinite(data.heartrate)) this.zwiftHeartRate = {value: data.heartrate, at};
        if (Number.isFinite(data.cadence)) this.zwiftCadence = {value: data.cadence, at};
        if (Number.isFinite(data.speed)) this.speed = {value: data.speed, at};
        if (Number.isFinite(data.altitude)) this.altitude = {value: data.altitude, at};
        if (Number.isFinite(data.distance)) {
            // state.distance ist die Session-Distanz; Delta aufsummieren, damit die
            // Aufnahme auch bei Sauce-Resets (z. B. Event-Start) monoton bleibt.
            if (this.lastRawDistance !== null && data.distance >= this.lastRawDistance) {
                this.distanceM += data.distance - this.lastRawDistance;
            }
            this.lastRawDistance = data.distance;
            this.distanceValid = true;
            this.lastSpeedAt = at;
        } else if (Number.isFinite(data.speed)) {
            // Fallback ohne Distanzstrom: ueber die Zeit integrieren.
            if (this.lastSpeedAt !== null) {
                const dt = (at - this.lastSpeedAt) / 1000;
                if (dt > 0 && dt < 5) this.distanceM += data.speed * dt;
            }
            this.lastSpeedAt = at;
            this.distanceValid = true;
        }
        if (data.athleteId != null || data.name) {
            this.zwift = {athleteId: data.athleteId ?? this.zwift?.athleteId ?? null,
                name: data.name ?? this.zwift?.name ?? null};
            if (this.recording) {
                this.recording.zwift = {...this.zwift};
            }
        }
    }

    // ---- Aufzeichnung ------------------------------------------------------

    start(name) {
        if (!this.meter || this.meter.link !== 'connected' || this.phase !== 'ready') return false;
        const now = this.nowFn();
        this.nowMs = now;
        this.problem = null;
        this.ended = null;
        this.endedRecord = null;
        this.summary = null;
        this.saved = false;
        this.saving = false;
        this.saveAgain = false;
        this.saveError = null;
        this.savedAt = null;
        this.lastSavedAt = now;
        this.lastPedalPowerAt = null;
        this.history = [];

        // Pre-Roll: die letzten Sekunden vor dem Trigger mit in die Aufnahme nehmen.
        let preRollEntries = [];
        if (this.preRollMs > 0) {
            preRollEntries = this.preRoll.filter(e => now - e.at <= this.preRollMs + 500);
            const maxEntries = Math.max(1, Math.round(this.preRollMs / 1000));
            while (preRollEntries.length > maxEntries) preRollEntries.shift();
        }
        let baseline = this.distanceM;
        if (preRollEntries.length) {
            const firstWithDistance = preRollEntries.find(e => e.distanceRaw != null);
            if (firstWithDistance) baseline = firstWithDistance.distanceRaw;
        }
        this.distanceBaseline = baseline;
        const startedAt = preRollEntries.length ? now - preRollEntries.length * 1000 : now;
        const preRollSamples = preRollEntries.map((entry, idx) => ({
            t: idx + 1,
            pedalPower: entry.pedalPower,
            cadence: entry.cadence,
            balanceLeft: entry.balanceLeft,
            zwiftPower: entry.zwiftPower,
            zwiftHeartRate: entry.zwiftHeartRate,
            zwiftCadence: entry.zwiftCadence,
            speed: entry.speed,
            altitude: entry.altitude,
            distance: entry.distanceRaw != null ?
                Math.round((entry.distanceRaw - baseline) * 10) / 10 : null,
        }));
        this.preRoll = [];
        this.lastSampleSecond = preRollSamples.length;

        this.recording = {
            version: 1,
            id: this.idFn(),
            name: name?.trim() || defaultName(now, this.meter?.info),
            startedAt,
            endedAt: null,
            durationS: 0,
            meter: {...this.meter.info},
            zwift: this.zwift ? {...this.zwift} : null,
            samples: preRollSamples,
            summary: null,
        };
        this.phase = 'recording';
        this.notify();
        return true;
    }

    stop(by = 'stop', at = this.nowFn()) {
        if (!this.recording) return;
        const recording = this.recording;
        this.nowMs = at;

        const elapsed = Math.max(0, Math.floor((at - recording.startedAt) / 1000));
        while (this.lastSampleSecond < elapsed) {
            const second = ++this.lastSampleSecond;
            this.addSample(second, at);
        }

        recording.endedAt = at;
        recording.durationS = Math.max(0, Math.round((at - recording.startedAt) / 1000));
        recording.summary = summarizeRecording(recording);

        this.endedRecord = recording;
        this.recording = null;
        this.phase = 'ended';
        this.summary = recording.summary;
        this.ended = {id: recording.id, name: recording.name, by, at};

        void this.persist();
        this.notify();
    }

    clearEnded() {
        if (this.phase !== 'ended') return;
        this.phase = 'ready';
        this.ended = null;
        this.summary = null;
        this.endedRecord = null;
        this.problem = null;
        this.saved = false;
        this.saving = false;
        this.notify();
    }

    async persist() {
        const recording = this.recording ?? this.endedRecord;
        if (!recording) return;
        if (this.saving) {
            this.saveAgain = true;
            return;
        }
        this.saving = true;
        this.saved = false;
        this.saveError = null;
        this.notify();
        try {
            await this.store.save(recording);
            this.saved = true;
            this.savedAt = this.nowFn();
        } catch (e) {
            this.saved = false;
            this.saveError = e instanceof Error ? e.message : String(e);
        } finally {
            this.saving = false;
        }
        if (this.saveAgain) {
            this.saveAgain = false;
            await this.persist();
        }
        this.notify();
    }

    async dispose() {
        if (this.recording) this.stop('stop');
        await this.persist();
        await this.meter?.close();
        this.meter = null;
        this.notify();
    }

    // ---- 4-Hz-Tick ---------------------------------------------------------

    update(now = this.nowFn()) {
        this.nowMs = now;

        if (this.phase === 'ready' && this.meter && this.preRollMs > 0) {
            if (now - this.lastPreRollAt >= 1000) {
                this.lastPreRollAt = now;
                this.preRoll.push({
                    at: now,
                    ...this.buildLiveValues(now),
                    distanceRaw: this.distanceValid ? this.distanceM : null,
                });
                const maxEntries = Math.max(1, Math.round(this.preRollMs / 1000));
                while (this.preRoll.length > maxEntries) {
                    this.preRoll.shift();
                }
            }
        }

        if (this.meter) {
            this.history.push({at: now, pedal: this.power, zwift: this.zwiftPowerAvg});
            if (this.history.length > HISTORY_POINTS) {
                this.history.splice(0, this.history.length - HISTORY_POINTS);
            }
        }

        if (this.phase === 'recording' && this.recording) {
            const recording = this.recording;
            const elapsed = Math.max(0, Math.floor((now - recording.startedAt) / 1000));
            while (this.lastSampleSecond < elapsed) {
                const second = ++this.lastSampleSecond;
                this.addSample(second, now);
            }

            const powerAt = this.lastPedalPowerAt;
            if (this.noPowerTimeoutMs > 0 && powerAt !== null && now - powerAt >= this.noPowerTimeoutMs) {
                this.stop('no_power', powerAt);
            } else if (this.maxDurationMs > 0 && now - recording.startedAt >= this.maxDurationMs) {
                this.stop('max_duration', recording.startedAt + this.maxDurationMs);
            } else if (!this.saving && now - this.lastSavedAt >= this.autosaveMs) {
                this.lastSavedAt = now;
                void this.persist();
            }
        }

        this.notify();
    }

    buildLiveValues(now) {
        const fresh = (entry, maxAge) => entry && now - entry.at <= maxAge;
        return {
            pedalPower: fresh(this.watts, 3000) ? this.watts.value : null,
            cadence: this.lastReadingAt !== null && now - this.lastReadingAt < 5000 ?
                this.cadence.value(now) : null,
            balanceLeft: fresh(this.left, 5000) ? this.left.value : null,
            zwiftPower: fresh(this.zwiftPower, 3000) ? this.zwiftPower.value : null,
            zwiftHeartRate: fresh(this.zwiftHeartRate, 5000) ? this.zwiftHeartRate.value : null,
            zwiftCadence: fresh(this.zwiftCadence, 5000) ? this.zwiftCadence.value : null,
            speed: fresh(this.speed, 5000) ? this.speed.value : null,
            altitude: fresh(this.altitude, 5000) ? this.altitude.value : null,
        };
    }

    addSample(second, now) {
        this.recording?.samples.push({
            t: second,
            ...this.buildLiveValues(now),
            distance: this.distanceValid ?
                Math.round((this.distanceM - this.distanceBaseline) * 10) / 10 : null,
        });
    }

    // ---- Abgeleitete Live-Werte -------------------------------------------

    get power() {
        return this.avg.value(this.nowMs);
    }

    get rawPower() {
        return this.watts && this.nowMs - this.watts.at < 5000 ? this.watts.value : null;
    }

    get balance() {
        return this.left && this.nowMs - this.left.at < 5000 ? this.left.value : null;
    }

    get balanceRight() {
        const left = this.balance;
        return left === null ? null : Math.round((100 - left) * 10) / 10;
    }

    get rpm() {
        return this.lastReadingAt !== null && this.nowMs - this.lastReadingAt < 5000 ?
            this.cadence.value(this.nowMs) : null;
    }

    get zwiftPowerAvg() {
        return this.zwiftAvg.value(this.nowMs);
    }

    get zwiftRawPower() {
        return this.zwiftPower && this.nowMs - this.zwiftPower.at < 5000 ? this.zwiftPower.value : null;
    }

    get heartRate() {
        return this.zwiftHeartRate && this.nowMs - this.zwiftHeartRate.at < 5000 ?
            this.zwiftHeartRate.value : null;
    }

    get zwiftCadenceLive() {
        return this.zwiftCadence && this.nowMs - this.zwiftCadence.at < 5000 ?
            this.zwiftCadence.value : null;
    }

    get delta() {
        const pedal = this.power;
        const zwift = this.zwiftPowerAvg;
        return pedal !== null && zwift !== null ? pedal - zwift : null;
    }

    get elapsedS() {
        if (this.recording) {
            return Math.max(0, Math.floor((this.nowMs - this.recording.startedAt) / 1000));
        }
        return this.summary?.seconds ?? 0;
    }

    get average() {
        if (this.phase === 'recording') {
            const samples = this.recording?.samples ?? [];
            return averageNumbers(samples.map(s => s.pedalPower));
        }
        return this.summary?.pedal?.power ?? null;
    }

    get zwiftAverage() {
        if (this.phase === 'recording') {
            const samples = this.recording?.samples ?? [];
            return averageNumbers(samples.map(s => s.zwiftPower));
        }
        return this.summary?.zwift?.power ?? null;
    }

    get sampleCount() {
        return this.recording?.samples.length ?? this.summary?.seconds ?? 0;
    }

    snapshot() {
        return {
            phase: this.phase,
            connecting: this.connecting,
            problem: this.problem,
            meter: this.meter ? {info: this.meter.info, link: this.meter.link} : null,
            elapsedS: this.elapsedS,
            power: this.power,
            rawPower: this.rawPower,
            average: this.average,
            rpm: this.rpm,
            balance: this.balance,
            balanceRight: this.balanceRight,
            zwiftPower: this.zwiftPowerAvg,
            zwiftRawPower: this.zwiftRawPower,
            zwiftAverage: this.zwiftAverage,
            delta: this.delta,
            heartRate: this.heartRate,
            zwiftCadence: this.zwiftCadenceLive,
            distanceM: this.distanceValid ?
                Math.round((this.phase === 'ready' ? this.distanceM : this.distanceM - this.distanceBaseline) * 10) / 10 : null,
            history: this.history.slice(),
            sampleCount: this.sampleCount,
            recording: this.recording ? {
                id: this.recording.id,
                name: this.recording.name,
                startedAt: this.recording.startedAt,
                zwift: this.recording.zwift,
            } : null,
            summary: this.summary,
            ended: this.ended ? {...this.ended} : null,
            saved: this.saved,
            saving: this.saving,
            savedAt: this.savedAt,
            saveError: this.saveError,
        };
    }
}
