// Monte Carlo simulation: every trial is a full DCF.run, so a zero spread must reproduce the model exactly.
global.DCF = require('../js/engine.js');
const MC = require('../js/montecarlo.js');
const inp = require('../data/amzn-sample.json');
let pass = 0, fail = 0; const ok = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const near = (a, b, t = 1e-6) => a != null && Math.abs(a - b) < t;
const clone = o => JSON.parse(JSON.stringify(o));
const zero = { trials: 200, d: { growth: { spread: 0 }, margin: { spread: 0 }, wacc: { spread: 0 }, tg: { spread: 0 }, exitMult: { spread: 0 } } };
['corrected', 'workbook'].forEach(mode => ['Base', 'Bear', 'Bull'].forEach(s => {
  const r = MC.simulate(inp, s, mode, zero), v = DCF.run(inp, s, mode).perShare;
  ok(`${mode} ${s}: zero spread gives the model's value in every trial`, r.ok && r.valid === 200 && near(r.stats.min, v, 1e-9) && near(r.stats.max, v, 1e-9));
}));
// repeatable: same seed, same results; a different seed moves the median only a little
const a = MC.simulate(inp, 'Base', 'corrected', { trials: 5000, seed: 7 }), b = MC.simulate(inp, 'Base', 'corrected', { trials: 5000, seed: 7 }), c = MC.simulate(inp, 'Base', 'corrected', { trials: 5000, seed: 8 });
ok('same seed gives identical values', a.values.every((v, i) => v === b.values[i]));
ok('new seed moves the median by under 3%', Math.abs(c.stats.P[50] / a.stats.P[50] - 1) < 0.03);
ok('percentiles are in order', [1, 5, 10, 25, 50, 75, 90, 95, 99].every((p, i, A) => !i || a.stats.P[A[i - 1]] <= a.stats.P[p]));
ok('percentile convention matches PERCENTILE.INC', MC.pctile([1, 2, 3, 4], 0.25) === 1.75 && MC.pctile([5], 0.5) === 5);
ok('share above price counts trials ≥ price', near(a.probAbovePrice, a.values.filter(v => v >= inp.price).length / a.valid, 1e-12));
ok('downside = 5th percentile vs price', near(a.downside.p5, a.stats.P[5]) && near(a.downside.vsPrice, a.stats.P[5] / inp.price - 1));
// draws: centred on the model, spreads and correlation as set
const W = DCF.run(inp, 'Base', 'corrected').waccUsed, mean = x => x.reduce((p, q) => p + q, 0) / x.length;
const sd = x => { const m = mean(x); return Math.sqrt(x.reduce((p, q) => p + (q - m) ** 2, 0) / (x.length - 1)); };
const big = MC.simulate(inp, 'Base', 'corrected', { trials: 20000, corr: { gm: 0.6, wt: 0 } });
ok('WACC draws centred on the model WACC', near(mean(big.draws.wacc), W, 0.0005));
ok('WACC draws have σ ≈ 1 point', near(sd(big.draws.wacc), 0.01, 0.0005));
ok('growth and margin correlation ≈ 0.6', near(MC.corr(big.draws.growth, big.draws.margin), 0.6, 0.03));
ok('WACC and terminal growth independent', Math.abs(MC.corr(big.draws.wacc, big.draws.term)) < 0.03);
const uni = MC.simulate(inp, 'Base', 'corrected', { trials: 20000, d: { wacc: { dist: 'uniform', spread: 0.02 } } });
ok('uniform draws stay within ± half-width', Math.max(...uni.draws.wacc) <= W + 0.02 + 1e-12 && Math.min(...uni.draws.wacc) >= W - 0.02 - 1e-12);
ok('uniform σ = half-width ÷ √3', near(sd(uni.draws.wacc), 0.02 / Math.sqrt(3), 0.0005));
const tri = MC.simulate(inp, 'Base', 'corrected', { trials: 20000, d: { growth: { dist: 'triangular', spread: 0.03 } } });
ok('triangular σ = half-width ÷ √6', near(sd(tri.draws.growth), 0.03 / Math.sqrt(6), 0.0006));
// invalid draws: WACC too close to growth are set aside, never valued
const wide = MC.simulate(inp, 'Base', 'corrected', { trials: 3000, d: { wacc: { spread: 0.03 }, tg: { spread: 0.02 } } });
ok('trials with WACC within 0.5 pts of growth are set aside', wide.invalid > 0 && wide.valid + wide.invalid === 3000 && wide.draws.wacc.every((w, i) => w - wide.draws.term[i] >= MC.MIN_SPREAD));
// tornado: one driver at a time equals a direct override run
const T = MC.tornado(inp, 'Base', 'corrected', {});
const tw = T.rows.find(r => r.key === 'wacc');
ok('tornado WACC +1σ equals DCF.run at WACC + 1 point', near(tw.hi, DCF.run(inp, 'Base', 'corrected', { wacc: W + 0.01 }).perShare, 1e-9));
const tg = T.rows.find(r => r.key === 'growth'), gi = clone(inp); ['g1', 'g2', 'g3'].forEach(k => gi[k].Base += 0.02);
ok('tornado growth +1σ equals every growth rate + 2 points', near(tg.hi, DCF.run(gi, 'Base', 'corrected').perShare, 1e-9));
ok('tornado rows sorted widest first', T.rows.every((r, i) => !i || T.rows[i - 1].range >= r.range));
// reverse solve hits the target
const target = 250, S = MC.solveFor(inp, 'Base', 'corrected', target, {});
S.filter(r => r.reach).forEach(r => {
  const B = MC.base(inp, 'Base', 'corrected'), ov = {};
  if (r.key === 'wacc') ov.wacc = r.need; else if (r.key === 'term') ov.tg = r.need;
  else (r.key === 'growth' ? ['g1', 'g2', 'g3'] : ['em1', 'em5', 'em10', 'tem']).forEach(k => { ov[k] = inp[k].Base + r.need; });
  ok(`solve ${r.label} reaches $${target}`, near(DCF.run(inp, 'Base', 'corrected', ov).perShare, target, 0.01));
});
ok('every driver can reach $250 alone', S.every(r => r.reach));
const win = MC.winners(a, target);
ok('winning trials have lower WACC and higher growth on average', win.rows.find(r => r.key === 'wacc').win < win.rows.find(r => r.key === 'wacc').all && win.rows.find(r => r.key === 'growth').win > 0);
// exit multiple models: the terminal driver becomes the multiple
const ex = clone(inp); ex.tvMethod.Base = 'Exit Multiple';
const er = MC.simulate(ex, 'Base', 'corrected', { trials: 2000 });
ok('exit multiple case simulates the multiple', er.ok && er.info.term.set === 'exitMult' && near(mean(er.draws.term), ex.exitMult.Base, 0.15));
// settings are cleaned
const st = MC.settings({ trials: 9e9, corr: { gm: 3 }, d: { wacc: { dist: 'weird', spread: -1 } } });
ok('settings clamp trials, correlation and bad spreads', st.trials === 50000 && st.corr.gm === 0.95 && st.d.wacc.dist === 'normal' && st.d.wacc.spread === 0.01);
// a model that cannot calculate returns not ok
const bad = clone(inp); bad.g1.Base = null;
ok('incomplete model does not simulate', MC.simulate(bad, 'Base', 'corrected', {}).ok === false);
console.log(`monte carlo: ${pass} passed, ${fail} failed`); if (fail) process.exit(1);
