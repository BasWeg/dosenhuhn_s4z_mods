import * as sauce from '/pages/src/../../shared/sauce/index.mjs';
import * as common from '/pages/src/common.mjs';
import { getCourseInfo, scaledAltitude, computeGradient, createSlopeAverager } from './slope.mjs';
import {
    initWindowChrome, setBackground, initGameConnection, initImperialUnits,
    initSettingsReactions, createFormatters, createElementCache, setHTML,
} from './dh-common.mjs';


const doc = document.documentElement;
const L = sauce.locale;
const H = L.human;
initImperialUnits(L);

const page = location.pathname.split('/').at(-1).split('.')[0];
//console.log(page);


  

common.settingsStore.setDefault({
    autoscroll: true,
    refreshInterval: 2,
    overlayMode: false,
    fontScale: 1,
    solidBackground: false,
    backgroundColor: '#00ff00',
    showSuperHint: false,
    blinkSuper: false,
    blinkValue : false,
    showSlope: false,
    smoothCount: 3,
    grad_precision: 0
});

var grad_precision = 0;
const {num, unit, spd, pwr, hr, cad, fmtWkg} = createFormatters(H, {multiline: true});
const byId = createElementCache();
//const grad = v => num(v)+ '<br>' + unit('%');
const grad_v2 = v => num(v, {precision: grad_precision, fixed: true}) + unit('%');
//const kj = (v, options) => v != null ? num(v, options) + unit('kJ') : '-';
// const wbal =  (x, entry) => (x != null && entry.athlete && entry.athlete.wPrime) ?
//                 common.fmtBattery(x / entry.athlete.wPrime) + kj(x / 1000, {precision: 1}) : '-';

const wbalpct =  (x, entry) => (x != null && entry.athlete && entry.athlete.wPrime) ?
            common.fmtBattery(x / entry.athlete.wPrime) + H.number(x / entry.athlete.wPrime*100) +'<br>' +unit('%') : '-';

initWindowChrome(doc);


export async function main() {
    common.initInteractionListeners();
    let settings = common.settingsStore.get();
    let smoothCount = common.settingsStore.get('smoothCount') || 3;
    const slopeAverager = createSlopeAverager(smoothCount);
    grad_precision = common.settingsStore.get('grad_precision') || 0;
    const grdEl = byId('act_grd');
    if (grdEl)
    {
        grdEl.style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
    }
    //common.initNationFlags();  // bg okay

    await initGameConnection(doc);

    initSettingsReactions(doc, changed => {
        // console.log(changed);
        if (changed.has('showSlope')) {
            showSlope();
        }
        if (changed.has('showSuperHint') || changed.has('blinkSuper') || changed.has('blinkValue')) {
            settings = common.settingsStore.get();
        }
        if (changed.has('smoothCount')) {
            smoothCount = changed.get('smoothCount');
            slopeAverager.setSize(smoothCount);
        }
        if (changed.has('grad_precision')) {
            grad_precision = changed.get('grad_precision');
            const grd = byId('act_grd');
            if (grd)
            {
                grd.style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
            }
        }

        render();
    });

    setBackground(doc);
    showSlope();
    render();
    // setRefresh();
    // let lastRefresh = 0;
    let athleteId;

    let altitude = null;
    let gradient = 0;
    let worldtime_old = null;
    common.subscribe('athlete/watching', watching => {
        if (watching.athleteId !== athleteId) {
            athleteId = watching.athleteId;
            slopeAverager.reset();
            altitude = null;
            worldtime_old = null;
        }

        const { scaling, isPD4 } = getCourseInfo(watching.state.courseId);
        const altitude_new = scaledAltitude(watching.state, scaling);
        const draft = watching.state.draft ?? 0;
        const worldtime_new = watching.state.worldTime;

        if (worldtime_old == null)
        {
            worldtime_old = worldtime_new;
        }
        if (altitude == null)
        {
            gradient = 0;
            altitude = altitude_new;
        }
        const distance_new = watching.state.speed * (worldtime_new-worldtime_old)/60/60;
        if (distance_new > 0)
        {
            gradient = computeGradient(altitude_new - altitude, distance_new);
            slopeAverager.push(gradient, watching.state.speed);
            altitude = altitude_new;
        }
        worldtime_old = worldtime_new;
        const gradient_average = slopeAverager.gradient;
        const speed_average = slopeAverager.speed;

        if(page == 'states'){ 
            setHTML(byId('act_speed'), spd(watching.state.speed,watching));
            setHTML(byId('act_pwr'), (gradient > 3.4) ? fmtWkg(watching.state.power,watching) : pwr(watching.state.power));
            setHTML(byId('act_wbal'), wbalpct(watching.stats.power.wBal,watching));
            setHTML(byId('act_hr'), hr(watching.state.heartrate));
            //document.getElementById('act_grd').innerHTML = grad(gradient_average);
            setHTML(byId('act_cad'), cad(watching.state.cadence));
            setSuperTuck(gradient_average,speed_average,settings.showSuperHint,settings.blinkSuper, settings.blinkValue, draft, isPD4);
        } else {
            const grd = byId('act_grd');
            setHTML(grd, grad_v2(gradient_average));
            grd.style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
            setSuperTuck(gradient_average,speed_average,settings.showSuperHint,settings.blinkSuper, settings.blinkValue, draft, isPD4);
        }
        setGradientColor(gradient_average);
    });    
}



function render() {
    doc.style.setProperty('--font-scale', common.settingsStore.get('fontScale') || 1);
}

function setSuperTuck(gradient, speed, boShow, boblinkSuper, boblinkValue, draft, isPD4) {
    const super_dom = byId('super_svg');
    const grd_dom = byId('act_grd');
    if (boShow)
    {
        if ((gradient < -3) && (speed > 58) && !(isPD4 && draft))
        {
            super_dom?.classList.toggle('boblinkSuper', !!boblinkSuper);
            grd_dom?.classList.toggle('boblinkValue', !!boblinkValue);
        }
        else
        {
            super_dom?.classList.toggle('boblinkSuper', false);
            grd_dom?.classList.toggle('boblinkValue', false);
        }
    }
    else
    {
        super_dom?.classList.toggle('boblinkSuper', false);
        grd_dom?.classList.toggle('boblinkValue', false);
    }
}

function setGradientColor(gradient) {
    const grd_dom = byId('act_grd');
    if (!grd_dom)
    {
        return;
    }
    let color = '';
    if (gradient >= 10)
    {
        color = 'red';
    }
    else if (gradient > 6)
    {
        color = 'orange';
    }
    else if (gradient >= 3)
    {
        color = 'yellow';
    }
    if (grd_dom._color === color)
    {
        return;
    }
    grd_dom._color = color;
    if (color)
    {
        grd_dom.style.setProperty('color', color);
    }
    else
    {
        grd_dom.style.removeProperty('color');
    }
}

function showSlope() {
    const grd_dom = byId('act_grd');
    if (grd_dom)
    {
        const {showSlope} = common.settingsStore.get();
        grd_dom.classList.toggle('showSlope', !!showSlope);
    }

}


export async function settingsMain() {
    common.initInteractionListeners();
    await common.initSettingsForm('form#general')();
    //await initWindowsPanel();
}

