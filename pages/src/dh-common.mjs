// Gemeinsame Helfer fuer die DosenHuhn-Mods: Fenster-Chrome (Overlay-Modus),
// Game-Connection, Solid-Background, Imperial-Units, Settings-Reaktionen,
// Formatter und DOM-Helfer. Vermeidet das Boilerplate in jedem Einzelmodul.
import * as common from '/pages/src/common.mjs';

// Overlay-Fenster: Modus aus dem Electron-Kontext uebernehmen, CSS-Klasse setzen
// und an die Settings zurueckspiegeln (Titelbar-Sichtbarkeit).
export function initWindowChrome(doc = document.documentElement) {
    if (!window.isElectron) {
        return false;
    }
    const overlayMode = !!window.electron.context.spec.overlay;
    doc.classList.toggle('overlay-mode', overlayMode);
    document.querySelector('#titlebar')?.classList.toggle('always-visible', overlayMode !== true);
    if (common.settingsStore.get('overlayMode') !== overlayMode) {
        common.settingsStore.set('overlayMode', overlayMode);
    }
    return overlayMode;
}

export function setBackground(doc = document.documentElement, settings = common.settingsStore.get()) {
    const {solidBackground, backgroundColor} = settings;
    doc.classList.toggle('solid-background', !!solidBackground);
    if (solidBackground) {
        doc.style.setProperty('--background-color', backgroundColor);
    } else {
        doc.style.removeProperty('--background-color');
    }
}

// Abonniert den Game-Connection-Status und gibt den initialen Zustand zurueck.
export async function initGameConnection(doc = document.documentElement, onStatus) {
    const gcs = await common.rpc.getGameConnectionStatus();
    const apply = connected => {
        doc.classList.toggle('game-connection', connected);
        if (onStatus) {
            onStatus(connected);
        }
    };
    const connected = !!(gcs && gcs.connected);
    apply(connected);
    common.subscribe('status', gcs => apply(!!(gcs && gcs.connected)), {source: 'gameConnection'});
    return connected;
}

// Imperial-Units an die Sauce-Locale melden und Aenderungen uebernehmen.
export function initImperialUnits(L) {
    L.setImperial(common.storage.get('/imperialUnits'));
    common.storage.addEventListener('globalupdate', ev => {
        if (ev.data.key === '/imperialUnits') {
            L.setImperial(ev.data.value);
        }
    });
}

// Uebliche Settings-Reaktionen (Hintergrund, Overlay-Fenster) plus
// modulspezifischer handler(changed).
export function initSettingsReactions(doc, handler) {
    common.settingsStore.addEventListener('changed', async ev => {
        const changed = ev.data.changed;
        if (changed.has('solidBackground') || changed.has('backgroundColor')) {
            setBackground(doc);
        }
        if (window.isElectron && changed.has('overlayMode')) {
            await common.rpc.updateWindow(window.electron.context.id,
                {overlay: changed.get('overlayMode')});
            await common.rpc.reopenWindow(window.electron.context.id);
        }
        if (handler) {
            await handler(changed);
        }
    });
}

// Sauce SettingsStore.setDefault() greift nur, solange noch keine Settings
// gespeichert sind. Damit neue Keys auch bei bestehenden Settings ihre Defaults
// bekommen, wird jeder fehlende Key einzeln gesetzt.
export function ensureSettingsDefaults(defaults, store = common.settingsStore) {
    store.setDefault(defaults);
    for (const [key, value] of Object.entries(defaults)) {
        store.get(key, value);
    }
}

export const unit = x => `<abbr class="unit">${x}</abbr>`;

// Einheitliche Werte-Formatter. multiline=true zeigt Wert und Einheit in zwei
// Zeilen (states), multiline=false nutzt die Sauce-Suffixe (averages/zam).
export function createFormatters(H, {multiline = false} = {}) {
    const num = H.number;
    const sep = multiline ? '<br>' : '';
    const withUnit = (v, u) => v ? num(v) + sep + unit(u) : '-';
    return {
        num,
        unit,
        spd: (v, entry) => H.pace(v, {
            precision: 0,
            suffix: !multiline,
            html: true,
            sport: entry?.state?.sport,
        }) + (multiline ? sep + unit('kph') : ''),
        pwr: v => multiline ? withUnit(v, 'W') : H.power(v, {suffix: true, html: true}),
        hr: v => multiline ? withUnit(v, 'bpm') : (v ? num(v) : '-'),
        cad: v => withUnit(v, 'rpm'),
        kj: (v, options) => v != null ? num(v, options) + unit('kJ') : '-',
        fmtWkg(v, entry) {
            if (v == null) {
                return '-';
            }
            const wkg = v / (entry && entry.athlete && entry.athlete.weight);
            return (wkg !== Infinity && wkg !== -Infinity && !isNaN(wkg)) ?
                num(wkg, {precision: 1, fixed: true}) + sep + unit('w/kg') :
                '-';
        },
    };
}

// Schreibt HTML nur bei Aenderung (vermeidet unnoetige DOM-Mutationen/Repaints).
export function setHTML(el, html) {
    if (el && el._html !== html) {
        el._html = html;
        el.innerHTML = html;
    }
}

// Element-Referenzen einmalig holen und cachen.
export function createElementCache(root = document) {
    const cache = new Map();
    return id => {
        if (!cache.has(id)) {
            cache.set(id, root.getElementById(id));
        }
        return cache.get(id);
    };
}
