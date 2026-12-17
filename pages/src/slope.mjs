// Gemeinsame Hoehen-/Steigungsberechnung fuer die Fenster states und zam.
// Die rohe Zwift-Hoehe wird je World/Course skaliert; die Steigung ergibt sich
// aus Hoehen- und Distanzdelta und wird in einem gleitenden Mittelwert geglaettet.

// CourseId is offered by api
export const WORLD_COURSE_DESCS = [
    {worldId: 1 , courseId: 6 , name:'Watopia'       , nicename: 'Watopia'        , scaling: 0.5, isPD4: true },
    {worldId: 2 , courseId: 2 , name:'Richmond'      , nicename: 'Richmond'       , scaling: 1, isPD4: true },
    {worldId: 3 , courseId: 7 , name:'London'        , nicename: 'London'         , scaling: 1, isPD4: true },
    {worldId: 4 , courseId: 8 , name:'NewYork'       , nicename: 'New York'       , scaling: 0.75, isPD4: true},
    {worldId: 5 , courseId: 9 , name:'Innsbruck'     , nicename: 'Innsbruck'      , scaling: 1, isPD4: true },
    {worldId: 6 , courseId: 10, name:'Bologna'       , nicename: 'Bologna'        , scaling: 1, isPD4: true },
    {worldId: 7 , courseId: 11, name:'Yorkshire'     , nicename: 'Yorkshire'      , scaling: 1, isPD4: true },
    {worldId: 8 , courseId: 12, name:'CritCity'      , nicename: 'Crit City'      , scaling: 1, isPD4: true },
    {worldId: 9 , courseId: 13, name:'MakuriIslands' , nicename: 'Makuri Islands' , scaling: 1, isPD4: true },
    {worldId: 10, courseId: 14, name:'France'        , nicename: 'France'         , scaling: 1, isPD4: true },
    {worldId: 11, courseId: 15, name:'Paris'         , nicename: 'Paris'          , scaling: 0.5, isPD4: true },
    {worldId: 12, courseId: 16, name:'GravelMountain', nicename: 'Gravel Mountain', scaling: 0.5, isPD4: true },
    {worldId: 13, courseId: 17, name:'Scotland'      , nicename: 'Scotland'       , scaling: 0.5, isPD4: true },
];

// Unbekannte Courses fallen auf scaling 1 / kein PD4 zurueck, statt zu crashen.
export function getCourseInfo(courseId) {
    const course = WORLD_COURSE_DESCS.find(a => a.courseId == courseId);
    return {
        scaling: course?.scaling ?? 1,
        isPD4: course?.isPD4 ?? false,
    };
}

// Skalierte Hoehe aus dem athlete/watching-state.
export function scaledAltitude(state, scaling) {
    const raw = state.z != null ? state.z : state.altitude;
    return (raw ?? 0) * scaling;
}

// Steigung in % oder 0, wenn keine verwertbare Bewegung vorliegt (z. B. Stillstand).
export function computeGradient(altitudeDelta, distanceDelta) {
    if (!Number.isFinite(altitudeDelta) || !Number.isFinite(distanceDelta) || !(distanceDelta > 0)) {
        return 0;
    }
    const gradient = altitudeDelta / distanceDelta;
    return Number.isFinite(gradient) ? gradient : 0;
}

// Gleitender Mittelwert fuer Steigung und Speed. Startwert ist 0, damit die
// Anzeige direkt nach dem Start nicht springt.
export function createSlopeAverager(size = 1) {
    let windowSize = Math.max(1, size || 1);
    const gradients = [0];
    const speeds = [0];

    function trim() {
        while (gradients.length > windowSize) {
            gradients.shift();
            speeds.shift();
        }
    }

    return {
        push(gradient, speed) {
            gradients.push(gradient);
            speeds.push(speed);
            trim();
        },
        reset() {
            gradients.length = 0;
            speeds.length = 0;
            gradients.push(0);
            speeds.push(0);
        },
        setSize(newSize) {
            windowSize = Math.max(1, newSize || 1);
            trim();
        },
        get gradient() {
            return gradients.reduce((a, b) => a + b, 0) / gradients.length;
        },
        get speed() {
            return speeds.reduce((a, b) => a + b, 0) / speeds.length;
        },
    };
}
