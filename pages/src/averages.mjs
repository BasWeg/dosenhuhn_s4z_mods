import * as sauce from '/pages/src/../../shared/sauce/index.mjs';
import * as common from '/pages/src/common.mjs';
import {
    initWindowChrome, setBackground, initGameConnection, initImperialUnits,
    initSettingsReactions, createFormatters, createElementCache, setHTML,
} from './dh-common.mjs';

const doc = document.documentElement;
const L = sauce.locale;
const H = L.human;

initImperialUnits(L);

common.settingsStore.setDefault({
    autoscroll: true,
    refreshInterval: 2,
    overlayMode: false,
    fontScale: 1,
    solidBackground: false,
    backgroundColor: '#00ff00',
});

const {spd, pwr, hr} = createFormatters(H);
const byId = createElementCache();

initWindowChrome(doc);

export async function main() {
    common.initInteractionListeners();
    await initGameConnection(doc);
    initSettingsReactions(doc, () => render());
    setBackground(doc);

    let athleteId;
    common.subscribe('athlete/watching', watching => {
        if (watching.athleteId !== athleteId) {
            athleteId = watching.athleteId;
        }

        setHTML(byId('1min_pwr'), pwr(watching.stats.power.smooth[60]));
        setHTML(byId('5min_pwr'), pwr(watching.stats.power.smooth[300]));
        setHTML(byId('20min_pwr'), pwr(watching.stats.power.smooth[1200]));

        setHTML(byId('1min_pwr_peak'), pwr(watching.stats.power.peaks[60].avg));
        setHTML(byId('5min_pwr_peak'), pwr(watching.stats.power.peaks[300].avg));
        setHTML(byId('20min_pwr_peak'), pwr(watching.stats.power.peaks[1200].avg));

        setHTML(byId('1min_spd'), spd(watching.stats.speed.smooth[60], watching));
        setHTML(byId('5min_spd'), spd(watching.stats.speed.smooth[300], watching));
        setHTML(byId('20min_spd'), spd(watching.stats.speed.smooth[1200], watching));

        setHTML(byId('1min_hr'), hr(watching.stats.hr.smooth[60]));
        setHTML(byId('5min_hr'), hr(watching.stats.hr.smooth[300]));
        setHTML(byId('20min_hr'), hr(watching.stats.hr.smooth[1200]));
    });
}


function render() {

}


export async function settingsMain() {
    common.initInteractionListeners();
    await common.initSettingsForm('form#general')();
}
