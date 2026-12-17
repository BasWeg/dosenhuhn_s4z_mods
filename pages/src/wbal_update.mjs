//const sauce = await import(`/pages/src/../../shared/sauce/index.mjs`);
const common = await import(`/pages/src/common.mjs`);
import { resolveCpAndAwc } from './cpModel.mjs';
const page = location.pathname.split('/').at(-1).split('.')[0];
console.log(page);
var queue =[];
var teamid = "";
var icuapi = "";
var zrapi = "";
var icuid = "";
var zwiftid = "";
var type = "";



teamid = common.settingsStore.get('wbal_team_id') || '';
icuapi = common.settingsStore.get('wbal_icu_api') || '';
icuid = common.settingsStore.get('wbal_icu_id') || '';
zwiftid = common.settingsStore.get('wbal_icu_zwiftid') || '';
zrapi = common.settingsStore.get('wbal_zrapi') || '';



document.getElementById("teamNumber").value =  teamid;   
document.getElementById("intervalsAPI").value =  icuapi; 
document.getElementById("intervalsID").value =  icuid; 
document.getElementById("zwiftID").value =  zwiftid; 
document.getElementById("zrAPI").value =  zrapi; 


async function myFunction() {
    await doWbalCPUpdate();
    return;
}

  function generateTable(data) {
    const table = document.querySelector('#content table');
    const tbody = table.querySelector('tbody');
    let _html='';
    let idx = 0;
    for (const element of data) {
        const cls = element.Fallback ? ' class="fallback" title="Fallback-Wert (20000 J / 200 W) - wird beim Update uebersprungen"' : '';
        _html += `<tr${cls}><td>${++idx}</td>` +
            `<td>${element.athleteId}</td>` +
            `<td>${element.Wbal}</td>` +
            `<td>${element.CP}</td>` +
            `<td>${element.Source}</td></tr>`;
    }
    tbody.innerHTML = _html;
  }

// Ermittelt CP und W' aus rider.power. Bevorzugt vollstaendige API-Werte (CP/AWC),
// sonst Morton-3P-Schaetzung aus der Best-Effort-Kurve (w30..w1200).
function resolveFromPower(power) {
    return resolveCpAndAwc(power);
}

// Baut einen Queue-Eintrag. Fallback = mindestens ein Wert fehlt und wurde mit
// Default (20000 J / 200 W) aufgefuellt; solche Eintraege werden nicht geschrieben.
function makeAthleteEntry(athleteId, {wPrime, cp, power, source}={}) {
    const resolved = resolveFromPower(power);
    const haveWPrime = wPrime != null || resolved.awc != null;
    const haveCp = cp != null || resolved.cp != null;
    const awc = wPrime != null ? wPrime : resolved.awc;
    const cpW = cp != null ? cp : resolved.cp;
    const isExplicit = wPrime != null || cp != null;
    let src = source;
    if (!src) {
        src = isExplicit ? 'json' : (resolved.source === 'none' ? 'default' : resolved.source);
    }
    return {
        athleteId,
        Wbal: Math.round(awc ?? 20000),
        CP: Math.round(cpW ?? 200),
        Source: src,
        Fallback: !(haveWPrime && haveCp),
    };
}

async function processFiles(e) {
    type = "wbal_jupdate";
    var file = e.target.files[0];
    let iqueue = [];
    document.getElementById("event_or_team").textContent = "Json:";
    document.getElementById("update_btn").style = "visibility:hidden";
    document.getElementById("demo").innerHTML = "";

    var reader = new FileReader();
    reader.onload = function (e) {

        const json_content = JSON.parse(e.target.result);
        
        try
        {
            for (let rider of json_content){
                iqueue.push(makeAthleteEntry(rider.athleteId, {
                    wPrime: rider.wPrime,
                    cp: rider.cp,
                    power: rider.power
                }));
            }
        }
        catch 
        {
            document.getElementById("fetch_descr").innerHTML = "NO VALID JSON!";
            queue=[];
            const table = document.querySelector('#content table');
            const tbody = table.querySelector('tbody');
            tbody.innerHTML = '';            
        }

        // output.textContent = JSON.stringify(json_content);
        document.getElementById("fetch_descr").innerHTML = "... loaded";
        document.getElementById("update_btn").style = "visibility:visible";
        queue = iqueue;
        generateTable(queue); // generate the table first      
    };
    reader.readAsText(file);
  }



async function doFetchTeamData(team){
    let iqueue = [];
    document.getElementById("event_or_team").textContent = "Team:";
    document.getElementById("update_btn").style = "visibility:hidden";
//    let url = `https://www.zwiftracing.app/api/riders?club=${team}&page=0&pageSize=1000`;
    //let url = `https://zwift-ranking.herokuapp.com/public/clubs/${team}`;
    let url = `https://api.zwiftracing.app/api/public/clubs/${team}`;
    document.getElementById("demo").innerHTML = "Fetching data from zwiftracing...";
    let tname = "";
    let myjson = await fetch(url, {
        headers: {
            "Authorization": `${zrapi}`,
        }}).then(response=>response.json());
    // console.log(JSON.stringify(myjson));
    // eslint-disable-next-line no-prototype-builtins
    if (myjson.hasOwnProperty("name")){ 
        // valid data - get teamname from 1st rider
        tname = myjson.name;
        console.log(tname);
        for (let rider of myjson.riders){
            //document.getElementById("demo").innerHTML = "Fetching: " + rider?.riderId + " - " + rider?.name + " - WBAL:" + Math.round(rider?.power?.AWC ?? 20000);
            iqueue.push(makeAthleteEntry(rider?.riderId, {power: rider?.power}));
        }
        document.getElementById("update_btn").style = "visibility:visible";
        document.getElementById("fetch_descr").textContent = tname;
        generateTable(iqueue);
        teamid = team; 
        common.settingsStore.set('wbal_zrapi',zrapi);
    }
    else {
        console.log("Kein Team");
        document.getElementById("fetch_descr").textContent = "NO TEAM FOUND!";
        const table = document.querySelector('#content table');
        const tbody = table.querySelector('tbody');
        tbody.innerHTML = '';        
    } 

    document.getElementById("demo").innerHTML = "... fetching done";
    
    return iqueue;
} 


async function doFetchEventData(event){
    let iqueue = [];
    document.getElementById("event_or_team").textContent = "Event:";
    document.getElementById("update_btn").style = "visibility:hidden";    
    //https://www.zwiftracing.app/api/events/3239317
//    let url = `https://www.zwiftracing.app/api/riders?club=${team}&page=0&pageSize=1000`;
    //let url = `https://dosenhuhn.de/get_event_v2.php`;
    let url = `https://dosenhuhn.de/get_event.php`;
    let myeventlist = await fetch(url).then(response=>response.json());
    var index = myeventlist.map(function(o) { return o.eventId; }).indexOf(`${event}`);
    //check if eventid is in myeventlist
    //console.log(index);
    if (index < 0)
    {
        document.getElementById("fetch_descr").textContent = "NO EVENT FOUND!";
        return []; 
    } 
     
    //url = `https://dosenhuhn.de/get_event_v2.php?event=${event}`;
    url = `https://dosenhuhn.de/get_event.php?event=${event}`;
    document.getElementById("demo").innerHTML = "Fetching data from zwiftracing...";
    let myjson = await fetch(url, {
        method: "GET",
        headers: {
            "Authorization": `Bearer ${zrapi}`,
            "Content-Type": "application/json"
        }}).then(response=>response.json());
    // console.log(JSON.stringify(myjson));
    // eslint-disable-next-line no-prototype-builtins
    if (!myjson.hasOwnProperty('message')){ 
        for (let pen of myjson){
            // valid data - get teamname from 1st rider
            //tname = myjson.riders[0].club.name;
            //console.log(tname);
            for (let rider of pen.riders){
                //document.getElementById("demo").innerHTML = "Fetching: " + rider?.riderId + " - " + rider?.name + " - WBAL:" + Math.round(rider?.power?.AWC ?? 20000);
                iqueue.push(makeAthleteEntry(rider?.riderId, {power: rider?.power}));
            }
        } 
        document.getElementById("update_btn").style = "visibility:visible";
        document.getElementById("fetch_descr").textContent = myeventlist[index].title;
        generateTable(iqueue);      
    }
    else {
        console.log("Kein Event");
        document.getElementById("fetch_descr").textContent = "NO EVENT FOUND!";
        const table = document.querySelector('#content table');
        const tbody = table.querySelector('tbody');
        tbody.innerHTML = '';        
    } 

    document.getElementById("demo").innerHTML = "... fetching done";
    
    return iqueue;
} 

async function doFetchIntervalsData(apikey, id, zwiftid){
    let iqueue = [];
    document.getElementById("event_or_team").textContent = "Intervals:";
    document.getElementById("update_btn").style = "visibility:hidden";    


var headers = new Headers({
    'Authorization': `Basic ${btoa("API_KEY:" + apikey)}`
});     
    let url = `https://intervals.icu/api/v1/athlete/${id}/mmp-model?type=Ride`;
    //console.log(url);
    document.getElementById("demo").innerHTML = "Fetching data from intervals.icu...";
    let myjson = await fetch(url,{headers: headers}).then(response=>response.json());
    //console.log(JSON.stringify(myjson));
    if (myjson?.type){ 
    // eslint-disable-next-line no-prototype-builtins
                //document.getElementById("demo").innerHTML = "Fetching: " + rider?.riderId + " - " + rider?.name + " - WBAL:" + Math.round(rider?.power?.AWC ?? 20000);
        iqueue.push(makeAthleteEntry(zwiftid, {wPrime: myjson?.wPrime, cp: myjson?.ftp, source: 'intervals'}));
        document.getElementById("update_btn").style = "visibility:visible";
        document.getElementById("fetch_descr").textContent = `FTP: ${myjson?.ftp} - WPrime: ${myjson?.wPrime} `;
        generateTable(iqueue);
        common.settingsStore.set('wbal_icu_api',apikey);
        common.settingsStore.set('wbal_icu_id',id); 
        common.settingsStore.set('wbal_icu_zwiftid',zwiftid); 
            
    }
    else {
        console.log("Kein ICU");
        document.getElementById("fetch_descr").textContent = "NO Data FOUND!";
        const table = document.querySelector('#content table');
        const tbody = table.querySelector('tbody');
        tbody.innerHTML = '';        
    } 

    document.getElementById("demo").innerHTML = "... fetching done";
    
    return iqueue;
} 

export async function doWbalCPUpdate(){
    const demo = document.getElementById("demo");
    demo.innerHTML = queue.length + " entries";
    console.log("----- UPDATE -----");
    let updated = 0;
    const failed = [];
    const skipped = [];
    for (const [idx, athlete] of queue.entries()){
        if (!athlete) {
            continue;
        }
        if (athlete.Fallback) {
            skipped.push(athlete.athleteId);
            continue;
        }
        demo.innerHTML = `Updating (${idx + 1}/${queue.length}): ${athlete.athleteId} - W' ${athlete.Wbal} J, CP ${athlete.CP} W`;
        try {
            await common.rpc.updateAthlete(athlete.athleteId, {wPrime: athlete.Wbal, cp: athlete.CP});
            updated++;
        } catch (e) {
            console.warn("Failed wbal/cp update", athlete.athleteId, e);
            failed.push(athlete.athleteId);
        }
    }
    demo.innerHTML = `Updated ${updated}/${queue.length}` +
        (failed.length ? ` - failed: ${failed.join(', ')}` : '') +
        (skipped.length ? ` - skipped (fallback): ${skipped.length}` : '');
    document.getElementById("update_btn").style = "visibility:hidden";

    if (type == "wbal_tupdate")
    {
        // store team id
        //console.log('wbal_tupdate ',teamid);
        common.settingsStore.set('wbal_zrapi',zrapi);
        common.settingsStore.set('wbal_team_id',teamid);
    }
}


export async function main() {
    common.initInteractionListeners();
	document.addEventListener('click', async ev => {
        const btn = ev.target.closest('.button[data-action]');
        if (!btn) {
            return;
        }
        if (btn.dataset.action === 'update') {
            await myFunction();
        } else if (btn.dataset.action ==='fetch-tzr'){
            zrapi = document.getElementById("zrAPI").value;
            type = "wbal_tupdate";
            queue = await doFetchTeamData(document.getElementById("teamNumber").value);
        } else if (btn.dataset.action ==='fetch-ezr'){
            zrapi = document.getElementById("zrAPI").value;
            type = "wbal_eupdate";
            queue = await doFetchEventData(document.getElementById("eventNumber").value);
        }
        else if (btn.dataset.action ==='fetch-icu'){
            type = "wbal_icu";
            icuapi = document.getElementById("intervalsAPI").value;
            icuid = document.getElementById("intervalsID").value;
            zwiftid = +(document.getElementById("zwiftID").value);
            queue = await doFetchIntervalsData(icuapi,icuid,zwiftid);
        }        
    });
    document.getElementById("update_btn").style = "visibility:hidden";

    const inputfile = document.getElementById('fileInput');
    inputfile.addEventListener('change', processFiles);    
}
