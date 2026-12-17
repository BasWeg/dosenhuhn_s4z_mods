import * as sauce from '/pages/src/../../shared/sauce/index.mjs';
import * as common from '/pages/src/common.mjs';
import {
    initWindowChrome, setBackground, initGameConnection, initImperialUnits,
    initSettingsReactions, createElementCache,
} from './dh-common.mjs';
//import * as echarts from '/pages/deps/src/echarts.mjs';
const [echarts, theme] = await Promise.all([
    import('/pages/deps/src/echarts.mjs'),
    import('/pages/src/echarts-sauce-theme.mjs'),
]);

const doc = document.documentElement;
const L = sauce.locale;

//const fieldsKey = 'dosenhuhn_powerdist_settings_v1';
initImperialUnits(L);

const byId = createElementCache();
const chartRefs = new Set();

let chart_options = {
    animation: false,
    tooltip: {
        trigger: 'axis',
        axisPointer: {
          // Use axis to trigger tooltip
          type: 'shadow' // 'shadow' as default; can also be 'line' or 'shadow'
        }
      },

      grid: {
        left: '4%',
        bottom: '4%',
        right: '4%',
        top: '4%'},
    xAxis: {
      type: 'value',
      boundaryGap: [0, 0.01],
      min: 0,
      max: 100,
      axisLabel: {
        color: 'white',
        show: false,
        textStyle: {
            fontSize: '15',
          },
      },

    },
    yAxis: {
      type: 'category',
      data: ['']
    },
    series: []
  };


  

common.settingsStore.setDefault({
    autoscroll: true,
    refreshInterval: 2,
    overlayMode: false,
    fontScale: 1,
    solidBackground: false,
    backgroundColor: '#00ff00',
});

initWindowChrome(doc);



function resizeCharts() {
    for (const r of chartRefs) {
        const c = r.deref();
        if (!c) {
            chartRefs.delete(r);
        } else {
            c.resize();
        }
    }
}

export async function main() {
    common.initInteractionListeners();
    //common.initNationFlags();  // bg okay
  
    //let refresh;
    //const setRefresh = () => {
    //    refresh = (common.settingsStore.get('refreshInterval') || 0) * 1000 - 100; // within 100ms is fine.
    //};
    await initGameConnection(doc);
    initSettingsReactions(doc, () => render());
    setBackground(doc);

    // common.settingsStore.addEventListener('changed', ev => {
    //     const changed = ev.data.changed;
    //     if (changed.size === 1) {
    //         if (changed.has('backgroundColor')) {
    //             setBackground();
    //         } else if (changed.has('/imperialUnits')) {
    //             imperial = changed.get('/imperialUnits');
    //         } else if (!changed.has('/theme')) {
    //             location.reload();
    //         }
    //     } else {
    //         location.reload();
    //     }
    // });
    
    //setRefresh();
    let athleteId;
    
    echarts.registerTheme('sauce', theme.getTheme('dynamic'));
    addEventListener('resize', resizeCharts);
    
    const chart = echarts.init(byId('chart-container'),'sauce', {renderer: 'svg'});
    chartRefs.add(new WeakRef(chart));

    let colors;
    let powerZones;
    let lastChartRender = 0;

    common.subscribe('athlete/watching', watching => {
        if (watching.athleteId !== athleteId) {
            athleteId = watching.athleteId;

            colors = null;
            powerZones = null;
            common.rpc.getPowerZones(1).then(zones =>{ powerZones = zones; colors = common.getPowerZoneColors(powerZones)});
        }
        if (!colors) {
            return;
        }

        const now = Date.now();
        if (now - lastChartRender < 900) {
            return;
        }
        lastChartRender = now;

        const timeInZones = (watching.stats.power.timeInZones || []).filter(item => item.zone !="SS");
        const sum = timeInZones.reduce((total, item) => total + item.time, 0);

        chart_options.series = timeInZones.map(x => ({
                data: [sum > 0 ? Math.round((x.time/sum)*1e4)/1e2 : 0],
                name: x.zone,
                stack: 'total',
                type: 'bar',
                barwidth: '100%',
                itemStyle: {
                    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                        {offset: 0, color: colors[x.zone]},
                        {offset: 1, color: colors[x.zone] + '8'},
                    ]),
                },
            }));

        chart.setOption(chart_options, {lazyUpdate: true});
    });    
}


function render() {

}

export async function settingsMain() {
    common.initInteractionListeners();
    await common.initSettingsForm('form#general')();
    //await initWindowsPanel();
}

