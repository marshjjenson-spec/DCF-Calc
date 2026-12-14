// ===== MONTE CARLO SIMULATION (pure functions; no UI) =====
// Runs the analyst's own DCF thousands of times, each time with a different random draw of four drivers:
// revenue growth, operating margin, WACC and the terminal assumption (terminal growth for Gordon Growth, the exit
// multiple for Exit Multiple). Every trial is a full DCF.run with overrides, so the simulation uses exactly the same
// formulas as the rest of the model. Draws are centred on the scenario's own inputs: growth and margin are shifted
// by the same number of percentage points in every forecast year; WACC and the terminal input are drawn directly.
// A seeded generator makes every run repeatable.
const DCFMonteCarlo = (() => {
  const isNum = v => typeof v === 'number' && isFinite(v);
  const E = typeof DCF !== 'undefined' ? DCF : require('./engine.js');
  const DRIVERS = ['growth', 'margin', 'wacc', 'term'];
  const DISTS = ['normal', 'triangular', 'uniform'];
  const MIN_SPREAD = 0.005; // Gordon Growth trials need WACC at least 0.5 points above terminal growth
  const defaults = () => ({
    trials: 10000, seed: 2026,
    d: {
      growth: { dist: 'normal', spread: 0.02 },
      margin: { dist: 'normal', spread: 0.02 },
      wacc: { dist: 'normal', spread: 0.01 },
      tg: { dist: 'normal', spread: 0.005 },
      exitMult: { dist: 'normal', spread: 2 },
    },
    corr: { gm: 0.3, wt: 0 }, // growth with margin; WACC with the terminal input
    target: null,
  });
  // fill any missing setting from the defaults (older saved models, partial edits)
  function settings(s) {
    const D = defaults(), o = s || {};
    const out = { trials: isNum(o.trials) ? Math.round(Math.min(50000, Math.max(100, o.trials))) : D.trials, seed: isNum(o.seed) ? Math.round(o.seed) : D.seed, d: {}, corr: {}, target: isNum(o.target) ? o.target : null };
    Object.keys(D.d).forEach(k => { const a = (o.d || {})[k] || {}; out.d[k] = { dist: DISTS.includes(a.dist) ? a.dist : D.d[k].dist, spread: isNum(a.spread) && a.spread >= 0 ? a.spread : D.d[k].spread }; });
    Object.keys(D.corr).forEach(k => { const v = (o.corr || {})[k]; out.corr[k] = isNum(v) ? Math.max(-0.95, Math.min(0.95, v)) : D.corr[k]; });
    return out;
  }
  // standard deviation implied by a symmetric distribution with this spread (σ for normal, half-width otherwise)
  const sdOf = (dist, w) => dist === 'normal' ? w : dist === 'uniform' ? w / Math.sqrt(3) : w / Math.sqrt(6);
  const rangeOf = (dist, w) => dist === 'normal' ? 3 * w : w; // furthest a draw can land from the centre

  // ---------- random numbers ----------
  function rng(seed) { // mulberry32: small, fast, repeatable
    let a = (seed >>> 0) || 1;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function gauss(r) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }
  function normCdf(z) { // Abramowitz-Stegun 7.1.26, accurate to about 1e-7
    const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
    return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }
  // turn a standard normal draw into a draw from the chosen distribution, centred on 0 (Gaussian copula)
  function shape(z, dist, w) {
    if (!(w > 0)) return 0;
    if (dist === 'normal') return w * Math.max(-3, Math.min(3, z));
    const u = normCdf(z);
    if (dist === 'uniform') return w * (2 * u - 1);
    return u < 0.5 ? -w + w * Math.sqrt(2 * u) : w - w * Math.sqrt(2 * (1 - u));
  }

  // ---------- the model's own centre ----------
  function base(inp, s, mode) {
    const r = E.run(inp, s, mode);
    if (!r.ok) return { ok: false, run: r };
    const tvMethod = r.tvMethod, linked = !!r.linked;
    return { ok: true, run: r, value: r.perShare, price: inp.price, wacc: r.waccUsed, tg: r.g, exitMult: inp.exitMult ? inp.exitMult[s] : null, tvMethod, linked, termKey: tvMethod === 'Exit Multiple' ? 'exitMult' : 'tg' };
  }
  // what each driver means for this model: label, units, centre, whether it can move the value
  function driverInfo(B, S) {
    const tk = B.termKey;
    return {
      growth: { key: 'growth', set: 'growth', label: 'Revenue growth', short: 'Growth', kind: 'shift', unit: 'pp', centre: 0, active: !B.linked, what: 'Added to the growth rate of every forecast year' },
      margin: { key: 'margin', set: 'margin', label: 'Operating margin', short: 'Margin', kind: 'shift', unit: 'pp', centre: 0, active: !B.linked, what: 'Added to the EBITDA margin of every year (EBIT margin moves by the same points)' },
      wacc: { key: 'wacc', set: 'wacc', label: 'WACC', short: 'WACC', kind: 'level', unit: 'pct', centre: B.wacc, active: true, what: 'The discount rate' },
      term: tk === 'tg'
        ? { key: 'term', set: 'tg', label: 'Terminal growth', short: 'Terminal g', kind: 'level', unit: 'pct', centre: B.tg, active: true, what: 'Long-run growth after year 10' }
        : { key: 'term', set: 'exitMult', label: 'Exit multiple', short: 'Exit ×', kind: 'level', unit: 'x', centre: B.exitMult, active: true, what: 'EV / EBITDA multiple applied to year 10' },
    };
  }
  // DCF.run overrides for one set of driver values (shifts for growth/margin, levels for WACC and the terminal input)
  function overrides(inp, s, B, x) {
    const v = k => inp[k][s], ov = { wacc: x.wacc };
    if (x.growth) ['g1', 'g2', 'g3'].forEach(k => { ov[k] = v(k) + x.growth; });
    if (x.margin) ['em1', 'em5', 'em10', 'tem'].forEach(k => { ov[k] = v(k) + x.margin; });
    if (B.termKey === 'tg') ov.tg = x.term; else ov.exitMult = x.term;
    return ov;
  }
  // one valuation; null when the draw is not a valid model (WACC ≤ 0, WACC too close to growth, negative multiple)
  function value(inp, s, mode, B, x) {
    if (!(x.wacc > 0)) return null;
    if (B.termKey === 'tg' && B.tvMethod === 'Gordon Growth' && !(x.wacc - x.term >= MIN_SPREAD)) return null;
    if (B.termKey === 'exitMult' && !(x.term > 0)) return null;
    const r = E.run(inp, s, mode, overrides(inp, s, B, x));
    return r.ok && isNum(r.perShare) ? r.perShare : null;
  }
  const centreOf = (B, I) => ({ growth: 0, margin: 0, wacc: B.wacc, term: I.term.centre });

  // ---------- percentiles (same convention as Excel PERCENTILE.INC) ----------
  function pctile(sorted, p) {
    const n = sorted.length; if (!n) return null;
    const h = (n - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
    return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
  }

  // ---------- the simulation ----------
  function simulate(inp, s, mode, cfg) {
    const S = settings(cfg), B = base(inp, s, mode);
    if (!B.ok) return { ok: false, base: B };
    const I = driverInfo(B, S), r = rng(S.seed), C = centreOf(B, I);
    const spec = k => { const d = S.d[I[k].set]; return { dist: d.dist, w: I[k].active ? d.spread : 0 }; };
    const sp = Object.fromEntries(DRIVERS.map(k => [k, spec(k)]));
    const rgm = S.corr.gm, rwt = S.corr.wt;
    const n = S.trials, vals = [], draws = { growth: [], margin: [], wacc: [], term: [] };
    let invalid = 0;
    for (let i = 0; i < n; i++) {
      const z1 = gauss(r), z2 = rgm * z1 + Math.sqrt(1 - rgm * rgm) * gauss(r);
      const z3 = gauss(r), z4 = rwt * z3 + Math.sqrt(1 - rwt * rwt) * gauss(r);
      const z = { growth: z1, margin: z2, wacc: z3, term: z4 };
      const x = {}; DRIVERS.forEach(k => { x[k] = C[k] + shape(z[k], sp[k].dist, sp[k].w); });
      const v = value(inp, s, mode, B, x);
      if (v === null) { invalid++; continue; }
      vals.push(v); DRIVERS.forEach(k => draws[k].push(x[k]));
    }
    const sorted = vals.slice().sort((a, b) => a - b), m = sorted.length;
    const mean = m ? vals.reduce((a, b) => a + b, 0) / m : null;
    const sd = m > 1 ? Math.sqrt(vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (m - 1)) : null;
    const P = {}; [0.01, 0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99].forEach(p => { P[Math.round(p * 100)] = pctile(sorted, p); });
    const share = t => m ? vals.filter(v => v >= t).length / m : null;
    const price = inp.price;
    return {
      ok: m > 0, settings: S, base: B, info: I, centre: C, n, valid: m, invalid, values: vals, sorted, draws,
      stats: { mean, sd, min: sorted[0], max: sorted[m - 1], P, cv: mean ? sd / mean : null },
      price, probAbovePrice: isNum(price) ? share(price) : null,
      // downside at the 5th percentile: 1 trial in 20 ends below this value
      downside: isNum(price) && m ? { p5: P[5], vsPrice: P[5] / price - 1, vsBase: P[5] / B.value - 1, loss: Math.max(0, price - P[5]) } : null,
      target: S.target, probAboveTarget: isNum(S.target) ? share(S.target) : null,
    };
  }

  // ---------- histogram bins ----------
  function histogram(sorted, bins = 40, clip = [0.005, 0.995]) {
    if (!sorted || !sorted.length) return null;
    const lo = pctile(sorted, clip[0]), hi = pctile(sorted, clip[1]);
    if (!(hi > lo)) return { lo: lo - 1, hi: hi + 1, w: (hi - lo + 2) / bins, counts: Object.assign(Array(bins).fill(0), { [Math.floor(bins / 2)]: sorted.length }), below: 0, above: 0 };
    const w = (hi - lo) / bins, counts = Array(bins).fill(0); let below = 0, above = 0;
    sorted.forEach(v => { if (v < lo) { below++; counts[0]++; } else if (v > hi) { above++; counts[bins - 1]++; } else counts[Math.min(bins - 1, Math.floor((v - lo) / w))]++; });
    return { lo, hi, w, counts, below, above };
  }

  // ---------- tornado: each driver alone at −1σ and +1σ, the others at the model's own values ----------
  function tornado(inp, s, mode, cfg) {
    const S = settings(cfg), B = base(inp, s, mode);
    if (!B.ok) return null;
    const I = driverInfo(B, S), C = centreOf(B, I);
    const rows = DRIVERS.filter(k => I[k].active).map(k => {
      const d = S.d[I[k].set], sig = sdOf(d.dist, d.spread);
      const at = dx => value(inp, s, mode, B, Object.assign({}, C, { [k]: C[k] + dx }));
      const lo = at(-sig), hi = at(sig);
      return { key: k, label: I[k].label, unit: I[k].unit, kind: I[k].kind, centre: C[k], sigma: sig, loX: C[k] - sig, hiX: C[k] + sig, lo, hi, range: isNum(lo) && isNum(hi) ? Math.abs(hi - lo) : Infinity };
    });
    rows.sort((a, b) => b.range - a.range);
    return { base: B.value, rows };
  }

  // ---------- reverse solve: what would each driver alone need to be to reach a target price ----------
  // Bisection on the driver, others held at the model's own values. Searches a wide but sensible range.
  function solveFor(inp, s, mode, target, cfg) {
    const S = settings(cfg), B = base(inp, s, mode);
    if (!B.ok || !isNum(target)) return null;
    const I = driverInfo(B, S), C = centreOf(B, I);
    const RANGE = {
      growth: [-0.30, 0.40], margin: [-0.40, 0.40],
      wacc: B.termKey === 'tg' && B.tvMethod === 'Gordon Growth' ? [B.tg + MIN_SPREAD + 1e-7, 0.30] : [0.01, 0.30],
      term: B.termKey === 'tg' ? [-0.05, B.wacc - MIN_SPREAD - 1e-7] : [0.5, 80],
    };
    return DRIVERS.filter(k => I[k].active).map(k => {
      const f = x => { const v = value(inp, s, mode, B, Object.assign({}, C, { [k]: x })); return v === null ? null : v - target; };
      let [a, b] = RANGE[k];
      let fa = f(a), fb = f(b);
      const row = { key: k, label: I[k].label, unit: I[k].unit, kind: I[k].kind, centre: C[k], need: null, change: null, reach: false, range: [a, b] };
      if (!isNum(fa) || !isNum(fb) || fa * fb > 0) return row; // target not reachable with this driver alone within the range
      for (let i = 0; i < 80 && b - a > 1e-9; i++) { const c = (a + b) / 2, fc = f(c); if (!isNum(fc)) break; if (fa * fc <= 0) { b = c; fb = fc; } else { a = c; fa = fc; } }
      row.need = (a + b) / 2; row.change = row.need - C[k]; row.reach = true;
      return row;
    });
  }
  // the "win" filter: among trials at or above the target, the average of each driver beside the average of all trials
  function winners(sim, target) {
    if (!sim || !sim.ok || !isNum(target)) return null;
    const idx = []; sim.values.forEach((v, i) => { if (v >= target) idx.push(i); });
    const avg = (arr, ix) => ix.length ? ix.reduce((a, i) => a + arr[i], 0) / ix.length : null;
    const all = sim.values.map((_, i) => i);
    return {
      n: idx.length, share: idx.length / sim.valid,
      rows: DRIVERS.filter(k => sim.info[k].active).map(k => ({ key: k, label: sim.info[k].label, unit: sim.info[k].unit, kind: sim.info[k].kind, centre: sim.centre[k], all: avg(sim.draws[k], all), win: avg(sim.draws[k], idx), lose: avg(sim.draws[k], all.filter(i => sim.values[i] < target)) })),
    };
  }
  // correlation of two arrays (used in tests and to show the realised correlation)
  function corr(a, b) {
    const n = a.length, ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n;
    let sab = 0, sa = 0, sb = 0; for (let i = 0; i < n; i++) { const da = a[i] - ma, db = b[i] - mb; sab += da * db; sa += da * da; sb += db * db; }
    return sa && sb ? sab / Math.sqrt(sa * sb) : null;
  }
  return { DRIVERS, DISTS, MIN_SPREAD, defaults, settings, sdOf, rangeOf, rng, normCdf, shape, base, driverInfo, simulate, histogram, tornado, solveFor, winners, pctile, corr };
})();
if (typeof module !== 'undefined') module.exports = DCFMonteCarlo;
