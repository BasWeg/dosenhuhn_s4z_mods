import * as sauce from '/pages/src/../../shared/sauce/index.mjs';
import * as common from '/pages/src/common.mjs';
import { getCourseInfo, scaledAltitude, computeGradient, createSlopeAverager } from './slope.mjs';


const doc = document.documentElement;
const L = sauce.locale;
const H = L.human;
const num = H.number;
//const fieldsKey = 'dosenhuhn_states_settings_v1';
let imperial = common.storage.get('/imperialUnits');
L.setImperial(imperial);

// let fieldStates;

let gameConnection;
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
const unit = x => `<abbr class="unit">${x}</abbr>`;
const spd = (v, entry) => H.pace(v, {precision: 0, suffix: false, html: true, sport: entry.state.sport})+'<br>' +unit('kph');
const pwr = v => v ? num(v)+ '<br>' + unit('W') : '-';
const hr = v => v ? num(v)+ '<br>' + unit('bpm') : '-';
const cad = v => v ? num(v)+ '<br>' + unit('rpm') : '-';
//const grad = v => num(v)+ '<br>' + unit('%');
const grad_v2 = v => num(v, {precision: grad_precision, fixed: true}) + unit('%');
//const kj = (v, options) => v != null ? num(v, options) + unit('kJ') : '-';
// const wbal =  (x, entry) => (x != null && entry.athlete && entry.athlete.wPrime) ?
//                 common.fmtBattery(x / entry.athlete.wPrime) + kj(x / 1000, {precision: 1}) : '-';

const wbalpct =  (x, entry) => (x != null && entry.athlete && entry.athlete.wPrime) ?
            common.fmtBattery(x / entry.athlete.wPrime) + H.number(x / entry.athlete.wPrime*100) +'<br>' +unit('%') : '-';                

let overlayMode;
if (window.isElectron) {
    overlayMode = !!window.electron.context.spec.overlay;
    doc.classList.toggle('overlay-mode', overlayMode);
    document.querySelector('#titlebar').classList.toggle('always-visible', overlayMode !== true);
    if (common.settingsStore.get('overlayMode') !== overlayMode) {
        // Sync settings to our actual window state, not going to risk updating the window now
        common.settingsStore.set('overlayMode', overlayMode);
    }
}




function fmtWkg(v, entry) {
    if (v == null) {
        return '-';
    }
    const wkg = v / (entry.athlete && entry.athlete.weight);
    return (wkg !== Infinity && wkg !== -Infinity && !isNaN(wkg)) ?
        num(wkg, {precision: 1, fixed: true}) + '<br>' + unit('w/kg') :
        '-';
}



export async function main() {
    common.initInteractionListeners();
    let settings = common.settingsStore.get();
    let smoothCount = common.settingsStore.get('smoothCount') || 3;
    const slopeAverager = createSlopeAverager(smoothCount);
    grad_precision = common.settingsStore.get('grad_precision') || 0;
    if (document.getElementById('act_grd') || false)
    {
        document.getElementById('act_grd').style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
    }
    //common.initNationFlags();  // bg okay
  
     const gcs = await common.rpc.getGameConnectionStatus();

    gameConnection = !!(gcs && gcs.connected);
    doc.classList.toggle('game-connection', gameConnection);
    common.subscribe('status', gcs => {
        gameConnection = gcs.connected;
        doc.classList.toggle('game-connection', gameConnection);
    }, {source: 'gameConnection'});

    common.settingsStore.addEventListener('changed', async ev => {
        const changed = ev.data.changed;
        if (changed.has('solidBackground') || changed.has('backgroundColor')) {
            setBackground();
        }
        if (window.isElectron && changed.has('overlayMode')) {
            await common.rpc.updateWindow(window.electron.context.id,
                {overlay: changed.get('overlayMode')});
            await common.rpc.reopenWindow(window.electron.context.id);
        }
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
            if (document.getElementById('act_grd') || false)
            {
                document.getElementById('act_grd').style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
            }            
        }
             

        render();
        
    });

    common.storage.addEventListener('globalupdate', ev => {
        if (ev.data.key === '/imperialUnits') {
            L.setImperial(imperial = ev.data.value);
        } else if (ev.data.key === '/exteranlEventSite') {
            // eventSite = ev.data.value;
        }
    });
    setBackground();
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
            document.getElementById('act_speed').innerHTML = spd(watching.state.speed,watching);
            document.getElementById('act_pwr').innerHTML = (gradient > 3.4) ? fmtWkg(watching.state.power,watching) : pwr(watching.state.power);
            document.getElementById('act_wbal').innerHTML = wbalpct(watching.stats.power.wBal,watching); 
            document.getElementById('act_hr').innerHTML = hr(watching.state.heartrate);
            //document.getElementById('act_grd').innerHTML = grad(gradient_average);
            document.getElementById('act_cad').innerHTML = cad(watching.state.cadence);
            setSuperTuck(gradient_average,speed_average,settings.showSuperHint,settings.blinkSuper, settings.blinkValue, draft, isPD4);                      
        } else {
            document.getElementById('act_grd').innerHTML = grad_v2(gradient_average);
            document.getElementById('act_grd').style.setProperty('--grad_precision', (grad_precision > 0 ) ? 1 : 0);
            setSuperTuck(gradient_average,speed_average,settings.showSuperHint,settings.blinkSuper, settings.blinkValue, draft, isPD4);
        } 
        setGradientColor(gradient_average);
    });    
}



function render() {
    doc.style.setProperty('--font-scale', common.settingsStore.get('fontScale') || 1);
}

function setSuperTuck(gradient, speed, boShow, boblinkSuper, boblinkValue, draft, isPD4) {
    const super_dom = document.getElementById('super_svg') || false;
    const grd_dom = document.getElementById('act_grd') || false;
    if (boShow)
    {    
        if ((gradient < -3) && (speed > 58) && !(isPD4 && draft))
        {
            if(super_dom) super_dom.classList.toggle('boblinkSuper', !!boblinkSuper);
            if(grd_dom) grd_dom.classList.toggle('boblinkValue', !!boblinkValue);
        }
        else
        {
            if(super_dom) super_dom.classList.toggle('boblinkSuper', false);
            if(grd_dom) grd_dom.classList.toggle('boblinkValue', false);
        }
    }
    else
    {
        if(super_dom) super_dom.classList.toggle('boblinkSuper', false);
        if(grd_dom) grd_dom.classList.toggle('boblinkValue', false);        
    }
}

function setGradientColor(gradient) {
    const grd_dom = document.getElementById('act_grd') || false;
    if (grd_dom)
    {
        if (gradient >= 10)
        {
            grd_dom.style.setProperty('color', 'red');
        }  
        else if (gradient > 6)
        {
            grd_dom.style.setProperty('color', 'orange');
        }
        else if (gradient >= 3)
        {
            grd_dom.style.setProperty('color', 'yellow');
        }
        else
        {
            grd_dom.style.removeProperty('color');
        }
    }
    
}

function setBackground() {
    const {solidBackground, backgroundColor} = common.settingsStore.get();
    doc.classList.toggle('solid-background', !!solidBackground);
    if (solidBackground) {
        doc.style.setProperty('--background-color', backgroundColor);
    } else {
        doc.style.removeProperty('--background-color');
    }
}

function showSlope() {
    const grd_dom = document.getElementById('act_grd') || false;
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

