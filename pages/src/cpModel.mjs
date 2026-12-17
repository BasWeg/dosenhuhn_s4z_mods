// Morton 3-Parameter-CP-Modell: P(t) = CP + W' / (t + D) mit D = W' / (Pmax - CP).
// Fuer festes D ist das Modell linear in (CP, W'), daher genuegt eine 1D-Suche ueber D
// mit geschlossener Regression – deterministisch, ohne Startwert-Abhaengigkeit.

const DURATIONS_S = [
  ['w30', 30],
  ['w60', 60],
  ['w120', 120],
  ['w300', 300],
  ['w1200', 1200],
];
const MIN_POINTS = 4;
const D_MIN_S = 1;
const D_MAX_S = 300;
const CP_RANGE_W = [50, 700];
const W_PRIME_RANGE_J = [3000, 80000];
const PMAX_MAX_W = 3000;

function positive(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

// Regression P = cp + w * x mit x = 1 / (t + d)
function regress(points, d) {
  const n = points.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const { t, p } of points) {
    const x = 1 / (t + d);
    sx += x;
    sy += p;
    sxx += x * x;
    sxy += x * p;
  }
  const denom = n * sxx - sx * sx;
  if (!(denom > 0)) return null;
  const w = (n * sxy - sx * sy) / denom;
  const cp = (sy - w * sx) / n;
  let sse = 0;
  for (const { t, p } of points) {
    const r = p - (cp + w / (t + d));
    sse += r * r;
  }
  return { cp, w, sse };
}

// Zulaessig: fallende Kurve (W' > 0) und plausibles Pmax; sonst wuerde der Fit
// bei steilem 30->60-s-Abfall (Sprinter) in unrealistische Pmax-Werte ausweichen.
function feasible(fit, d) {
  return Boolean(fit) && fit.w > 0 && fit.cp + fit.w / d <= PMAX_MAX_W;
}

/**
 * Schaetzt CP und W' (AWC) aus den Best-Effort-Leistungen 30 s - 20 min.
 * @param {object} power ZwiftRacing `rider.power` (w30, w60, w120, w300, w1200)
 * @returns {{cpW:number, wPrimeJ:number, pmaxW:number, points:number}|null}
 */
export function estimateMorton3P(power) {
  if (!power || typeof power !== 'object') return null;
  const points = [];
  for (const [key, t] of DURATIONS_S) {
    const p = positive(power[key]);
    if (p !== null) points.push({ t, p });
  }
  const hasLong = points.some((pt) => pt.t === 300) && points.some((pt) => pt.t === 1200);
  if (points.length < MIN_POINTS || !hasLong) return null;

  // Grobe geometrische Suche, danach Goldener Schnitt um das Minimum.
  const steps = 240;
  const ratio = Math.pow(D_MAX_S / D_MIN_S, 1 / steps);
  let best = null;
  let bestIndex = -1;
  for (let i = 0; i <= steps; i++) {
    const d = D_MIN_S * Math.pow(ratio, i);
    const fit = regress(points, d);
    if (feasible(fit, d) && (!best || fit.sse < best.sse)) {
      best = { ...fit, d };
      bestIndex = i;
    }
  }
  if (!best) return null;

  let lo = D_MIN_S * Math.pow(ratio, Math.max(0, bestIndex - 1));
  let hi = D_MIN_S * Math.pow(ratio, Math.min(steps, bestIndex + 1));
  const phi = (Math.sqrt(5) - 1) / 2;
  const cost = (d) => {
    const fit = regress(points, d);
    return feasible(fit, d) ? fit.sse : Infinity;
  };
  let c = hi - phi * (hi - lo);
  let e = lo + phi * (hi - lo);
  let fc = cost(c);
  let fe = cost(e);
  for (let i = 0; i < 60; i++) {
    if (fc < fe) {
      hi = e;
      e = c;
      fe = fc;
      c = hi - phi * (hi - lo);
      fc = cost(c);
    } else {
      lo = c;
      c = e;
      fc = fe;
      e = lo + phi * (hi - lo);
      fe = cost(e);
    }
  }
  const d = (lo + hi) / 2;
  const fit = regress(points, d);
  if (!feasible(fit, d) || fit.sse > best.sse) return finalize(best, points.length);
  return finalize({ ...fit, d }, points.length);
}

function finalize(fit, count) {
  const { cp, w, d } = fit;
  const pmax = cp + w / d;
  if (
    !(cp >= CP_RANGE_W[0] && cp <= CP_RANGE_W[1]) ||
    !(w >= W_PRIME_RANGE_J[0] && w <= W_PRIME_RANGE_J[1]) ||
    !(pmax > cp && pmax <= PMAX_MAX_W)
  ) {
    return null;
  }
  return { cpW: cp, wPrimeJ: w, pmaxW: pmax, points: count };
}

/**
 * CP/AWC fuer die DB: API-Werte, wenn beide vorhanden; sonst Morton-3P-Schaetzung;
 * sonst einzelne vorhandene API-Werte. Gemischte Herkunft (CP aus API, W' geschaetzt) wird vermieden.
 * @returns {{cp:number|null, awc:number|null, source:'api'|'morton3p'|'partial'|'none'}}
 */
export function resolveCpAndAwc(power) {
  const apiCp = positive(power?.CP);
  const apiAwc = positive(power?.AWC);
  if (apiCp !== null && apiAwc !== null) return { cp: apiCp, awc: apiAwc, source: 'api' };
  const estimate = estimateMorton3P(power);
  if (estimate) {
    return {
      cp: Math.round(estimate.cpW * 10) / 10,
      awc: Math.round(estimate.wPrimeJ),
      source: 'morton3p',
    };
  }
  if (apiCp !== null || apiAwc !== null) return { cp: apiCp, awc: apiAwc, source: 'partial' };
  return { cp: null, awc: null, source: 'none' };
}
