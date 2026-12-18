// Web-Bluetooth-Anbindung fuer die Pedal-Kopplung (Port aus powercrank).
// Minimaler BLE-Adapter: Geraete anfragen, GATT verbinden, Cycling-Power- und
// Herzfrequenz-Pakete parsen, Batterie/Device-Info lesen, Reconnect verwalten.

export const CPS_SERVICE = '00001818-0000-1000-8000-00805f9b34fb';
export const CPS_MEASUREMENT = '00002a63-0000-1000-8000-00805f9b34fb';
export const CPS_FEATURE = '00002a65-0000-1000-8000-00805f9b34fb';
export const CRANK_LENGTH = '00002a5b-0000-1000-8000-00805f9b34fb';

// Nordic UART (Assioma text console, e.g. `getparam` for crank length).
export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export const HEART_RATE_SERVICE = '0000180d-0000-1000-8000-00805f9b34fb';
export const HEART_RATE_MEASUREMENT = '00002a37-0000-1000-8000-00805f9b34fb';

export const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
export const BATTERY_LEVEL = '00002a19-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_SERVICE = '0000180a-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_MANUFACTURER = '00002a29-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_MODEL = '00002a24-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_SERIAL = '00002a25-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_FIRMWARE = '00002a26-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_HARDWARE = '00002a27-0000-1000-8000-00805f9b34fb';
export const DEVICE_INFO_SOFTWARE = '00002a28-0000-1000-8000-00805f9b34fb';

// Services, die einen Smart-Trainer kennzeichnen (kein Leistungsmesser).
export const TRAINER_SERVICES = [
    '00001826-0000-1000-8000-00805f9b34fb',
    '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e',
    'a026ee0b-0a7d-4ab3-97fa-f1500f9feb8b',
];

export const POWER_METER_FILTER = {
    services: [CPS_SERVICE],
    optionalServices: [BATTERY_SERVICE, DEVICE_INFO_SERVICE, NUS_SERVICE],
};

export const HEART_RATE_FILTER = {
    services: [HEART_RATE_SERVICE],
    optionalServices: [BATTERY_SERVICE, DEVICE_INFO_SERVICE],
};

export class BleError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'BleError';
        this.code = code;
    }
}

function withTimeout(promise, ms, fallback) {
    return new Promise(resolve => {
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish(fallback), ms);
        promise.then(finish, () => finish(fallback));
    });
}

function decodeText(value) {
    const text = new TextDecoder('utf-8')
        .decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
        .replace(/\0+$/g, '')
        .trim();
    return text || null;
}

class WebBleCharacteristicAdapter {
    constructor(characteristic) {
        this.characteristic = characteristic;
    }

    get uuid() {
        return this.characteristic.uuid;
    }

    async read() {
        try {
            return await this.characteristic.readValue();
        } catch {
            return null;
        }
    }

    async write(data) {
        const c = this.characteristic;
        const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        const methods = [];
        if (c.properties?.write && c.writeValueWithResponse) {
            methods.push(() => c.writeValueWithResponse(buffer));
        }
        if (c.properties?.writeWithoutResponse && c.writeValueWithoutResponse) {
            methods.push(() => c.writeValueWithoutResponse(buffer));
        }
        if (c.writeValueWithResponse) methods.push(() => c.writeValueWithResponse(buffer));
        if (c.writeValueWithoutResponse) methods.push(() => c.writeValueWithoutResponse(buffer));
        if (c.writeValue) methods.push(() => c.writeValue(buffer));
        let lastError = null;
        for (const fn of methods) {
            try {
                await fn();
                return;
            } catch (error) {
                lastError = error;
            }
        }
        if (lastError instanceof Error) throw lastError;
        throw new BleError('failed', 'Schreiben fehlgeschlagen');
    }

    async subscribe(onValue) {
        const listener = event => {
            const value = event.target?.value;
            if (value) onValue(value);
        };
        this.characteristic.addEventListener('characteristicvaluechanged', listener);
        try {
            await this.characteristic.startNotifications();
        } catch (error) {
            this.characteristic.removeEventListener('characteristicvaluechanged', listener);
            throw error;
        }
        return async () => {
            this.characteristic.removeEventListener('characteristicvaluechanged', listener);
            try {
                await this.characteristic.stopNotifications();
            } catch {
                // Bereits getrennt: nichts zu stoppen.
            }
        };
    }
}

class WebBleConnectionAdapter {
    constructor(raw, gatt) {
        this.raw = raw;
        this.gatt = gatt;
        this.listeners = new Set();
        this.deviceListener = () => {
            for (const listener of [...this.listeners]) listener();
        };
        this.raw.addEventListener('gattserverdisconnected', this.deviceListener);
    }

    get device() {
        return {id: this.raw.id, name: this.raw.name ?? null};
    }

    onDisconnected(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    async getServices() {
        try {
            const services = await this.gatt.getPrimaryServices();
            return services.map(service => service.uuid.toLowerCase());
        } catch {
            return [];
        }
    }

    async getCharacteristic(serviceUuid, characteristicUuid) {
        try {
            const service = await this.gatt.getPrimaryService(serviceUuid);
            const characteristic = await service.getCharacteristic(characteristicUuid);
            return new WebBleCharacteristicAdapter(characteristic);
        } catch (error) {
            throw new BleError(
                'characteristic-not-found',
                `Characteristic ${characteristicUuid} nicht gefunden: ${
                    error instanceof Error ? error.message : 'fehlgeschlagen'}`,
            );
        }
    }

    async disconnect() {
        this.raw.removeEventListener('gattserverdisconnected', this.deviceListener);
        this.listeners.clear();
        try {
            this.gatt.disconnect();
        } catch {
            // Bereits getrennt.
        }
    }
}

class WebBluetoothCentral {
    constructor() {
        this.devices = new Map();
    }

    isAvailable() {
        return typeof navigator !== 'undefined' &&
            typeof navigator.bluetooth === 'object' &&
            navigator.bluetooth !== null;
    }

    get bluetooth() {
        const bt = navigator.bluetooth;
        if (!bt) throw new BleError('unsupported', 'Web Bluetooth ist nicht verfuegbar');
        return bt;
    }

    async requestDevice(filter) {
        try {
            const filters = [
                ...(filter.namePrefixes || []).map(namePrefix => ({namePrefix})),
                ...(filter.services || []).map(service => ({services: [service]})),
            ];
            if (!filters.length) throw new Error('Leerer Device-Filter');
            const device = await this.bluetooth.requestDevice({
                filters,
                optionalServices: [...filter.optionalServices],
            });
            this.devices.set(device.id, device);
            return {id: device.id, name: device.name ?? null};
        } catch (error) {
            if (error instanceof DOMException &&
                (error.name === 'NotFoundError' || error.name === 'AbortError')) {
                return null;
            }
            throw new BleError(
                'failed',
                `Geraet konnte nicht angefragt werden: ${
                    error instanceof Error ? error.message : 'fehlgeschlagen'}`,
            );
        }
    }

    async connect(device, onDisconnected) {
        const raw = this.devices.get(device.id);
        if (!raw) throw new BleError('failed', 'Unbekanntes Geraet, bitte erneut anfragen');
        try {
            if (!raw.gatt) throw new Error('GATT nicht verfuegbar');
            const gatt = await raw.gatt.connect();
            const connection = new WebBleConnectionAdapter(raw, gatt);
            if (onDisconnected) connection.onDisconnected(onDisconnected);
            return connection;
        } catch (error) {
            try {
                raw.gatt?.disconnect();
            } catch {
                // Ignorieren.
            }
            if (error instanceof BleError) throw error;
            throw new BleError(
                'failed',
                `Verbindung fehlgeschlagen: ${error instanceof Error ? error.message : 'fehlgeschlagen'}`,
            );
        }
    }
}

export function createWebBluetoothCentral() {
    return new WebBluetoothCentral();
}

/**
 * Cycling Power Measurement (0x2A63).
 * @returns {{watts:number|null, left:number|null, crank:{revs:number,time:number}|null}|null}
 */
export function parseCpsMeasurement(value) {
    if (value.byteLength < 4) return null;

    const flags = value.getUint16(0, true);
    const watts = value.getInt16(2, true);
    let offset = 4;
    let left = null;

    if (flags & 1) {
        if (value.byteLength < offset + 1) return {watts, left, crank: null};
        const rawBalance = value.getUint8(offset);
        if (flags & 2 && rawBalance !== 255) left = rawBalance / 2;
        offset += 1;
    }
    if (flags & 4) offset += 2;
    if (flags & 16) offset += 6;

    let crank = null;
    if (flags & 32 && value.byteLength >= offset + 4) {
        crank = {
            revs: value.getUint16(offset, true),
            time: value.getUint16(offset + 2, true),
        };
    }

    return {watts, left, crank};
}

/** Heart Rate Measurement (0x2A37). */
export function parseHeartRate(value) {
    if (value.byteLength < 2) return null;
    const flags = value.getUint8(0);
    if (flags & 1) return value.byteLength >= 3 ? value.getUint16(1, true) : null;
    return value.getUint8(1);
}

const READ_TIMEOUT = 1500;

export async function readBatteryLevel(connection) {
    try {
        const characteristic = await withTimeout(
            connection.getCharacteristic(BATTERY_SERVICE, BATTERY_LEVEL), READ_TIMEOUT, null);
        if (!characteristic) return null;
        const value = await withTimeout(characteristic.read(), READ_TIMEOUT, null);
        if (!value || value.byteLength < 1) return null;
        return Math.min(100, value.getUint8(0));
    } catch {
        return null;
    }
}

const INFO_FIELDS = [
    ['maker', DEVICE_INFO_MANUFACTURER, 64],
    ['model', DEVICE_INFO_MODEL, 64],
    ['serial', DEVICE_INFO_SERIAL, 64],
    ['hardware', DEVICE_INFO_HARDWARE, 32],
    ['firmware', DEVICE_INFO_FIRMWARE, 32],
    ['software', DEVICE_INFO_SOFTWARE, 32],
];

export async function readDeviceInfo(connection) {
    const info = {};
    for (const [field, uuid, maxLength] of INFO_FIELDS) {
        try {
            const characteristic = await withTimeout(
                connection.getCharacteristic(DEVICE_INFO_SERVICE, uuid), READ_TIMEOUT, null);
            if (!characteristic) continue;
            const value = await withTimeout(characteristic.read(), READ_TIMEOUT, null);
            if (!value) continue;
            const text = decodeText(value);
            if (text) info[field] = text.slice(0, maxLength);
        } catch {
            // Optionale Information.
        }
    }
    return info;
}

// Crank Length characteristic (0x2A5B): uint16 little endian in 0.5 mm steps,
// 0xFFFF = unknown.
export function parseCrankLength(value) {
    if (!value || value.byteLength < 2) return null;
    const raw = value.getUint16(0, true);
    if (raw === 0 || raw === 0xffff) return null;
    const mm = raw * 0.5;
    return mm >= 50 && mm <= 300 ? mm : null;
}

async function readCrankLengthGatt(connection) {
    try {
        const characteristic = await withTimeout(
            connection.getCharacteristic(CPS_SERVICE, CRANK_LENGTH), READ_TIMEOUT, null);
        if (!characteristic) return {mm: null, debug: 'gatt 2A5B: characteristic missing'};
        const value = await withTimeout(characteristic.read(), READ_TIMEOUT, null);
        if (!value || value.byteLength < 2) return {mm: null, debug: 'gatt 2A5B: no data'};
        const rawHex = Array.from(
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
            b => b.toString(16).padStart(2, '0')).join(' ');
        const mm = parseCrankLength(value);
        return {mm, debug: `gatt 2A5B: ${rawHex}${mm == null ? ' (invalid)' : ''}`};
    } catch (e) {
        return {mm: null, debug: `gatt 2A5B: ${e?.message || e}`};
    }
}

// Liest die Kurbellaenge aus einer Assioma-Konsolenantwort (`getparam`/`info`).
export function parseConsoleCrankLength(text) {
    if (!text) return null;
    const patterns = [
        // Assioma getparam: `crank_len;1725;U16;0x00;1000;2000;1725;` (0.1 mm)
        /(?:^|[\n;])\s*crank[^;\n:=]*[;:=]\s*([0-9]+(?:[.,][0-9]+)?)/im,
        /(?:^|[\n;])\s*cl\s*[;:=]\s*([0-9]+(?:[.,][0-9]+)?)/im,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (!match) continue;
        let value = Number(match[1].replace(',', '.'));
        if (!Number.isFinite(value)) continue;
        // Assioma liefert crank_len in 0.1 mm (1725 -> 172.5 mm)
        if (value > 500) value /= 10;
        if (value >= 50 && value <= 300) return Math.round(value * 10) / 10;
    }
    return null;
}

async function readAssiomaCrankLengthConsole(connection, timeoutMs = 1500) {
    let unsubscribe = null;
    const debugParts = [];
    try {
        const tx = await withTimeout(
            connection.getCharacteristic(NUS_SERVICE, NUS_TX), 800, null);
        const rx = await withTimeout(
            connection.getCharacteristic(NUS_SERVICE, NUS_RX), 800, null);
        if (!tx || !rx) return {mm: null, debug: 'console: NUS not available'};
        const decoder = new TextDecoder('utf-8');
        let text = '';
        let waiter = null;
        let armed = false;
        const checkDone = () => {
            if (!armed || !waiter) return;
            const clean = text.replace(/\r/g, '');
            if (/[;:=]/.test(clean) && /(?:^|\n)\s*>\s*$/.test(clean)) {
                const finish = waiter;
                waiter = null;
                finish();
            }
        };
        unsubscribe = await rx.subscribe(value => {
            if (!value.byteLength) return;
            text += decoder.decode(
                new Uint8Array(value.buffer, value.byteOffset, value.byteLength), {stream: true});
            checkDone();
        });
        const send = async (command, ms) => {
            const start = text.length;
            armed = false;
            await tx.write(new TextEncoder().encode(`${command}\n`));
            armed = true;
            await new Promise(resolve => {
                let settled = false;
                let timer = null;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    if (timer !== null) clearTimeout(timer);
                    if (waiter === finish) waiter = null;
                    resolve();
                };
                waiter = finish;
                timer = setTimeout(finish, ms);
                checkDone();
            });
            return text.slice(start);
        };
        let segment = '';
        try {
            segment = await send('getparam', timeoutMs);
        } catch (e) {
            debugParts.push(`console write: ${e?.message || e}`);
        }
        const compact = str => str.replace(/\s+/g, ' ').trim();
        debugParts.push(`console getparam: ${compact(segment).slice(0, 240)}`);
        let mm = parseConsoleCrankLength(segment);
        if (mm == null) {
            try {
                const infoSeg = await send('info', Math.min(1000, timeoutMs));
                debugParts.push(`console info: ${compact(infoSeg).slice(0, 160)}`);
                mm = parseConsoleCrankLength(infoSeg) ?? parseConsoleCrankLength(`${segment}\n${infoSeg}`);
            } catch (e) {
                debugParts.push(`console info write: ${e?.message || e}`);
            }
        }
        return {mm, debug: debugParts.join(' | ')};
    } catch (e) {
        debugParts.push(`console: ${e?.message || e}`);
        return {mm: null, debug: debugParts.join(' | ')};
    } finally {
        if (unsubscribe) await unsubscribe().catch(() => undefined);
    }
}

export async function describeDevice(connection) {
    const crankPromise = (async () => {
        const gatt = await readCrankLengthGatt(connection);
        if (gatt.mm != null) return gatt;
        const fromConsole = await readAssiomaCrankLengthConsole(connection);
        return {mm: fromConsole.mm, debug: `${gatt.debug} | ${fromConsole.debug}`};
    })();
    const [info, battery, crank] = await Promise.all([
        readDeviceInfo(connection),
        readBatteryLevel(connection),
        crankPromise,
    ]);
    const result = {name: connection.device.name, ...info, battery};
    if (crank.mm != null) result.crankLengthMm = crank.mm;
    if (crank.mm == null && crank.debug) result.crankLengthDebug = crank.debug.slice(0, 400);
    console.debug('Crank length read:', crank);
    return result;
}

export async function connectPowerMeter(central, device, handlers = {}) {
    let unsubscribers = [];
    let linkState = 'connected';
    let closed = false;
    let raw = null;

    const cleanup = async () => {
        const old = unsubscribers;
        unsubscribers = [];
        await Promise.all(old.map(fn => fn().catch(() => undefined)));
    };

    const notifyLink = state => {
        linkState = state;
        handlers.onLink?.(state);
    };

    const setup = async connection => {
        await cleanup();
        const services = await connection.getServices();
        if (services.some(uuid => TRAINER_SERVICES.includes(uuid))) {
            throw new BleError('trainer', 'Dieses Geraet ist ein Trainer, kein Leistungsmesser.');
        }
        if (!services.includes(CPS_SERVICE)) {
            throw new BleError('no-power', 'Das Geraet hat keinen Cycling-Power-Service.');
        }
        try {
            const feature = await connection.getCharacteristic(CPS_SERVICE, CPS_FEATURE);
            await feature.read();
        } catch {
            // Optional.
        }
        const characteristic = await connection.getCharacteristic(CPS_SERVICE, CPS_MEASUREMENT);
        const unsubscribe = await characteristic.subscribe(value => {
            const measurement = parseCpsMeasurement(value);
            if (measurement) handlers.onPower?.(Date.now(), measurement);
        });
        unsubscribers.push(unsubscribe);
    };

    const handleLost = () => {
        if (closed || linkState === 'lost') return;
        notifyLink('lost');
    };

    const open = async () => {
        const connection = await central.connect(device, handleLost);
        raw = connection;
        try {
            await setup(connection);
        } catch (error) {
            await connection.disconnect().catch(() => undefined);
            raw = null;
            throw error;
        }
        notifyLink('connected');
        return connection;
    };

    try {
        const connection = await open();
        const info = await describeDevice(connection);
        return {
            device,
            info,
            get link() {
                return linkState;
            },
            async close() {
                if (closed) return;
                closed = true;
                notifyLink('closed');
                const connection = raw;
                raw = null;
                await connection?.disconnect().catch(() => undefined);
                await cleanup();
            },
            async reconnect() {
                if (closed) return false;
                try {
                    await open();
                    return true;
                } catch {
                    notifyLink('lost');
                    return false;
                }
            },
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}
