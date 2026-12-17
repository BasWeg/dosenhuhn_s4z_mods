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

/** Best average power for the given durations (in seconds). */
function bestEfforts(values, durations = [5, 60, 300, 1200]) {
    const out = {};
    const anyPower = values.some(v => v !== null && Number.isFinite(v));
    for (const duration of durations) {
        if (values.length < duration || !anyPower) {
            out[String(duration)] = null;
            continue;
        }
        let window = 0;
        for (let i = 0; i < duration; i++) window += values[i] ?? 0;
        let best = window;
        for (let i = duration; i < values.length; i++) {
            window += (values[i] ?? 0) - (values[i - duration] ?? 0);
            if (window > best) best = window;
        }
        out[String(duration)] = Math.round(best / duration);
    }
    return out;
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
    return {
        seconds: samples.length,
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
        cadence: averagePositive(samples.map(s => s.cadence)),
        zwiftCadence: averagePositive(samples.map(s => s.zwiftCadence)),
        pairedSamples: paired,
        meanDelta: paired ? Math.round(deltaSum / paired * 10) / 10 : null,
        meanAbsDelta: paired ? Math.round(absDeltaSum / paired * 10) / 10 : null,
    };
}

export function recordingToCsv(recording) {
    const lines = [
        't,pedal_power_w,pedal_cadence_rpm,balance_left_pct,zwift_power_w,zwift_heart_rate_bpm,zwift_cadence_rpm,speed_ms',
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

function defaultName(now) {
    try {
        return `Dualrecording ${new Intl.DateTimeFormat('de-DE', {
            day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
        }).format(new Date(now))}`;
    } catch {
        return `Dualrecording ${new Date(now).toISOString()}`;
    }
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
        this.zwift = null;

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
        this.avg.clear();
        this.cadence.clear();
    }

    // ---- Live-Daten einspeisen --------------------------------------------

    ingestMeterPower(at, measurement) {
        if (measurement.watts !== null) {
            this.lastReadingAt = at;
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
        this.lastSampleSecond = 0;
        this.history = [];

        this.recording = {
            version: 1,
            id: this.idFn(),
            name: name?.trim() || defaultName(now),
            startedAt: now,
            endedAt: null,
            durationS: 0,
            meter: {...this.meter.info},
            zwift: this.zwift ? {...this.zwift} : null,
            samples: [],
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

            const powerAt = this.watts && now - this.watts.at <= PEDAL_GAP_MS ? this.watts.at : null;
            if (powerAt !== null && now - powerAt >= NO_POWER_TIMEOUT_MS) {
                this.stop('no_power', powerAt);
            } else if (now - recording.startedAt >= FOUR_HOURS_MS) {
                this.stop('four_hours', recording.startedAt + FOUR_HOURS_MS);
            } else if (!this.saving && now - this.lastSavedAt >= this.autosaveMs) {
                this.lastSavedAt = now;
                void this.persist();
            }
        }

        this.notify();
    }

    addSample(second, now) {
        const fresh = (entry, maxAge) => entry && now - entry.at <= maxAge;
        this.recording?.samples.push({
            t: second,
            pedalPower: fresh(this.watts, 3000) ? this.watts.value : null,
            cadence: this.lastReadingAt !== null && now - this.lastReadingAt < 5000 ?
                this.cadence.value(now) : null,
            balanceLeft: fresh(this.left, 5000) ? this.left.value : null,
            zwiftPower: fresh(this.zwiftPower, 3000) ? this.zwiftPower.value : null,
            zwiftHeartRate: fresh(this.zwiftHeartRate, 5000) ? this.zwiftHeartRate.value : null,
            zwiftCadence: fresh(this.zwiftCadence, 5000) ? this.zwiftCadence.value : null,
            speed: fresh(this.speed, 5000) ? this.speed.value : null,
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
