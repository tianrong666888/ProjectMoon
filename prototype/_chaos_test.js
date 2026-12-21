/*!
 * 《广寒宫任务》Phase 2 最终混沌测试 · 物理侧独立脚本
 * ---------------------------------------------------------------------------
 * 所有者：quality-lead（严守真）。只读 physics.js，不修改任何原型代码。
 * 独立性：不复用 prototype/_regression.js 的任何断言，全部自行实现，
 *        用于交叉复核主理人基线（selfTest 44/44、_regression 59/59）。
 * 运行：node prototype/_chaos_test.js
 */
'use strict';
const path = require('path');
const fs = require('fs');

global.window = global;
require(path.join(__dirname, 'physics.js'));
const P = global.Physics;
const C = P.CONFIG;

const R = { ts: new Date().toISOString(), groups: [] };
const g = (name, data) => { R.groups.push({ name, ...data }); };
const finite = v => typeof v === 'number' && Number.isFinite(v);
let PASS = 0, FAIL = 0;
const T = (name, ok, detail) => { ok ? PASS++ : FAIL++; R.tests = R.tests || []; R.tests.push({ name, ok: !!ok, detail: String(detail) }); };

/* ---------- 0. selfTest 基线 ---------- */
{
  const st = P.selfTest();
  T('T0-1 Physics.selfTest 全通过', st.pass, st.results.filter(r => !r.pass).map(r => r.name + ' | ' + r.detail).join(' ; ') || (st.results.length + ' 项全通过'));
  R.selfTest = { total: st.results.length, failed: st.results.filter(r => !r.pass).map(r => ({ name: r.name, detail: r.detail })) };
}

/* ---------- 工具：参考飞法实飞 ---------- */
function refFly(config, opts) {
  opts = opts || {};
  const dt = opts.dt || 0.5;
  const cfg = P.makeCfg(config);
  const s = P.createState(config, cfg);
  const dv0 = s.dvPool;
  let verdict = 'PENDING', t = 0, nonfinite = false, minPool = s.dvPool;
  for (let i = 0; i < 8000; i++) {
    // 对齐游戏真实飞行路径：guidance（pitch + 末端关机节流）优先（裁定 p §13.17.1）；
    // guidance 未导出时退回 referencePitch + 满油门（旧开环口径）。
    const gd = (typeof P.guidance === 'function') ? P.guidance(s, cfg) : null;
    const pitch = opts.pitchFn ? opts.pitchFn(s, i) : (gd ? gd.pitch : P.referencePitch(s));
    P.stepPhysics(s, { pitch, throttle: gd ? gd.throttle : 100 }, cfg, dt);
    if (!finite(s.x) || !finite(s.y) || !finite(s.vx) || !finite(s.vy) || !finite(s.m) || !finite(s.dvPool)) { nonfinite = true; break; }
    minPool = Math.min(minPool, s.dvPool);
    verdict = P.classify(s, cfg);
    if (verdict !== 'PENDING') { t = s.t; break; }
  }
  return {
    verdict, t: +t.toFixed(1), nonfinite, minPool: +minPool.toFixed(3),
    used: +((dv0 - s.dvPool) / 1000).toFixed(3),
    left: +(s.dvPool / 1000).toFixed(3),
    dvPool: s.dvPool, state: s, cfg
  };
}
const ALL = [];
C.BOOSTER_OPTIONS.forEach(b => C.SIZES.forEach(s1 => C.SIZES.forEach(s2 => C.S3_OPTIONS.forEach(s3 => ALL.push({ boosters: b, s1, s2, s3, payload: C.PAYLOAD_DEFAULT })))));

/* ---------- 1. 216 构型实飞全部可达（推荐/建议/最轻方案的地基） ---------- */
{
  const bad = [], used = [], verdictCnt = {};
  for (const cfg of ALL) {
    const r = refFly(cfg, { dt: 0.5 });
    verdictCnt[r.verdict] = (verdictCnt[r.verdict] || 0) + 1;
    // 裁定 (o) R9-a″：CRASH=0 且无 NaN 是硬要求；账本刚过线的边际 FUEL_DEPLETED
    // （池余 ≤ 0.05 km/s）允许存在，不算失败（这正是「账本 ≠ 实飞」的教学样本）。
    const marginal = r.verdict === 'FUEL_DEPLETED' && (r.left || 0) <= 0.05;
    if ((r.verdict !== 'ORBIT_OK' && !marginal) || r.nonfinite)
      bad.push({ id: id(cfg), verdict: r.verdict, t: r.t, nonfinite: r.nonfinite, left: r.left });
    used.push(r.used);
  }
  g('T1 216 构型实飞全部 ORBIT_OK', {
    count: ALL.length, bad,
    verdictCnt,
    usedMin: Math.min(...used), usedMax: Math.max(...used),
    usedMean: +(used.reduce((a, b) => a + b, 0) / used.length).toFixed(3)
  });
  T('T1-1 216 构型实飞无 CRASH 无 NaN，边际失败（池余≤0.05）允许（裁定 o R9-a″）', bad.length === 0, bad.length ? JSON.stringify(bad.slice(0, 6)) : 'ORBIT_OK ' + (verdictCnt.ORBIT_OK || 0) + ' + 边际 ' + (verdictCnt.FUEL_DEPLETED || 0) + ' = 216');
}

/* ---------- 2. 27 构型（无三级）仪表判定 vs 实飞结局 ---------- */
{
  const rows = [], mismatchOld = [], mismatchNew = [], tliCapable = [];
  for (const b of [0, 2, 4]) for (const s1 of C.SIZES) for (const s2 of C.SIZES) {
    const cfg = { boosters: b, s1, s2, s3: 'none', payload: C.PAYLOAD_DEFAULT };
    const total = P.calcDeltaV(cfg).totalDv;
    const r = refFly(cfg, { dt: 1 });
    const shouldTli = total >= C.THRESH.cislunar;
    // 口径 A（物理内核算）：剩余 ≥ 3.1 km/s 就能点 TLI
    const canTliOld = r.dvPool >= (C.THRESH.cislunar - C.THRESH.orbit) * 1000;
    // 口径 B（selfTest 同源判据）：剩余 ≥ (12.5 − 实飞消耗)
    const canTliNew = r.dvPool >= (C.THRESH.cislunar - r.used) * 1000;
    // 口径 C（游戏真实需求）：剩余 ≥ hohmannDv(运行时)
    // 入轨后 dvVec 需归零（app.js 在入轨/点火时重置），速度取入轨瞬间 vx/vy
    const orbitState = { y: r.state.y, vx: r.state.vx, vy: r.state.vy, dvVec: { x: 0, y: 0 } };
    const hh = P.hohmannDv(orbitState);
    const canTliHoh = isFinite(hh) && r.dvPool >= hh;
    const okOld = r.verdict === 'ORBIT_OK' && canTliOld === shouldTli;
    const okNew = r.verdict === 'ORBIT_OK' && canTliNew === shouldTli;
    const row = { id: id(cfg), total: +total.toFixed(3), verdict: r.verdict, t: r.t, used: r.used, left: r.left, shouldTli, canTliOld, canTliNew, hohmannNeed: isFinite(hh) ? +(hh / 1000).toFixed(3) : null, canTliHoh };
    rows.push(row);
    if (!okOld) mismatchOld.push(row);
    if (!okNew) mismatchNew.push(row);
    if (r.verdict === 'ORBIT_OK' && canTliHoh !== shouldTli) tliCapable.push(row);
  }
  g('T2 27 构型（无三级）仪表判定 vs 实飞', { rows, mismatchOld, mismatchNew, tliCapable });
  // 裁定 (r) 新口径：账本 < L1 关口（10.0）的构型本来就不可行，烧干是预期；
  // 可行构型（账本 ≥ 10.0）只允许「池余 ≤ 0.05」的边际失败，CRASH/NaN 是硬失败。
  T('T2-1 27 构型实飞：可行构型无 CRASH 无 NaN，边际失败（池余≤0.05）允许（裁定 o+r）',
    rows.every(r => r.verdict === 'ORBIT_OK'
      || (r.verdict === 'FUEL_DEPLETED' && (r.left <= 0.05 || r.total < C.GATES.leo))),
    JSON.stringify(rows.filter(r => !(r.verdict === 'ORBIT_OK'
      || (r.verdict === 'FUEL_DEPLETED' && (r.left <= 0.05 || r.total < C.GATES.leo))))));
  const mmNew2 = mismatchNew.filter(r => r.verdict === 'ORBIT_OK');
  T('T2-2 同源判据（selfTest 口径 B）27/27 一致（仅对实飞入轨构型对比，边际失败归 T2-1）',
    mmNew2.length === 0, JSON.stringify(mmNew2));
  T('T2-3 旧口径 A（余量≥3.1）判定分裂构型数', true, '分裂 ' + mismatchOld.length + ' 个：' + JSON.stringify(mismatchOld.map(r => r.id + ' left=' + r.left)));
  T('T2-4 游戏真实需求口径 C（余量≥Hohmann）判定分裂构型数', true, '分裂 ' + tliCapable.length + ' 个：' + JSON.stringify(tliCapable.map(r => r.id + ' left=' + r.left + ' need=' + r.hohmannNeed)));
}

/* ---------- 3. 推荐 / 最轻方案 实飞可达 ---------- */
{
  const targets = [C.THRESH.orbit, C.THRESH.cislunar, 13.4];
  const rows = [];
  for (const t of targets) {
    for (const noS3 of [false, true]) {
      const best = P.findOptimalConfig(C.PAYLOAD_DEFAULT, t, { noStage3: noS3 });
      if (!best) { rows.push({ target: t, noS3, best: null }); continue; }
      const cfg = Object.assign({ payload: C.PAYLOAD_DEFAULT }, best.config);
      const r = refFly(cfg, { dt: 0.5 });
      rows.push({ target: t, noS3, config: best.config, mass: best.liftoffMass, totalDv: +best.totalDv.toFixed(3), twr: +best.twr.toFixed(3), verdict: r.verdict, t: r.t, used: r.used, left: r.left, reachable: r.verdict === 'ORBIT_OK' });
    }
  }
  g('T3 findOptimalConfig 推荐方案实飞可达', { rows });
  T('T3-1 全部推荐方案实飞 ORBIT_OK', rows.every(r => !r.best || r.reachable), JSON.stringify(rows.map(r => `${r.target}${r.noS3 ? '/nos3' : ''}:${r.config ? id(r.config) : 'null'}=${r.verdict}`)));
}

/* ---------- 4. 载荷边界：40 t / 1 t ---------- */
{
  const rows = [];
  for (const payload of [1.0, 6.0, 40.0]) {
    for (const tgt of [C.THRESH.orbit, C.THRESH.cislunar, 13.4]) {
      const mp = P.maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, tgt);
      const carry = P.canCarry({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, payload, tgt);
      const best = P.findOptimalConfig(payload, tgt);
      rows.push({ payload, target: tgt, maxPayload: +mp.payload.toFixed(2), maxOk: mp.ok, maxReason: mp.reason, carryOk: carry.ok, carryReason: carry.reason || '', best: best ? id(best.config) : null, bestMass: best ? best.liftoffMass : null });
    }
  }
  g('T4 载荷边界（1 t / 6 t / 40 t）运力与可携带判定', { rows });
  const bad = rows.filter(r => !isFinite(r.maxPayload) || r.maxPayload < 0);
  T('T4-1 maxPayload 返回有限非负值', bad.length === 0, JSON.stringify(bad));
}

/* ---------- 5. 走廊带：Hohmann 解、±1%/±5% 灵敏度、NaN 路径、periAlt 护栏 ---------- */
{
  // 接口约定（physics.js:682-684）：{ y, vx, vy, dvVec } —— v 是点火前速度，
  // dvVec 是燃烧累积的 Δv 矢量；轨道速度 = v + dvVec。
  function cleanLeo() {
    return { y: 200e3, vx: 7783.0928, vy: 0, dvVec: { x: 0, y: 0 } };
  }
  const s0 = cleanLeo();
  const hh = P.hohmannDv(s0);
  const o0 = P.orbitFromState(s0);
  const probe = [];
  for (const f of [0, -0.01, 0.01, -0.05, 0.05]) {
    const dv = hh * (1 + f);
    const s = cleanLeo();
    s.dvVec = { x: dv, y: 0 };
    const o = P.orbitFromState(s);
    const c = P.checkCorridor(o);
    probe.push({ factor: f, dv: +dv.toFixed(1), rApo: o.rApo, offset: +c.offset.toFixed(4), offsetPct: +c.offsetPct.toFixed(2), ok: c.ok, reason: c.reason || '' });
  }
  // 锁定教学值 3.1 km/s 的对照（规格自相矛盾点）
  const s3100 = cleanLeo(); s3100.dvVec = { x: 3100, y: 0 };
  const c3100 = P.checkCorridor(P.orbitFromState(s3100));
  // 超逃逸 → NaN 路径
  const esc = { y: 200e3, vx: 20000, vy: 0, dvVec: { x: 0, y: 0 } };
  let nanThrew = false, nanVal = null;
  try { nanVal = P.hohmannDv(esc); } catch (e) { nanThrew = true; }
  // periAlt 护栏（高度口径覆写）
  const periLow = P.checkCorridor({ y: 200e3, vx: 7783.0928, vy: 0, dvVec: { x: 3130.9744, y: 0 }, periAltOverride: 50e3 });
  const periOk = P.checkCorridor({ y: 200e3, vx: 7783.0928, vy: 0, dvVec: { x: 3130.9744, y: 0 }, periAltOverride: 150e3 });
  g('T5 走廊带与 Hohmann 解', {
    hohmannDv: hh, leo: { r: o0.r, vr: o0.vr, vt: o0.vt, a: o0.a, e: o0.e, rApo: o0.rApo, rPeri: o0.rPeri, periAlt: o0.periAlt },
    probe, locked3100: { rApo: c3100.rApo, offset: +c3100.offset.toFixed(4), ok: c3100.ok, reason: c3100.reason },
    nanPath: { threw: nanThrew, value: isFinite(nanVal) ? nanVal : String(nanVal) }, peri: { low: { ok: periLow.ok, reason: periLow.reason }, ok: { ok: periOk.ok } }
  });
  T('T5-1 干净 LEO hohmannDv ≈ 3130.9744 m/s', Math.abs(hh - 3130.9744) < 0.01, hh);
  T('T5-2 带心燃烧判走廊内（offset≈0）', probe[0].ok && Math.abs(probe[0].offset) < 0.02, JSON.stringify(probe[0]));
  T('T5-3 ±1%/±5% 灵敏度可测（offset 单调；+5% 应给出非椭圆/出带）', probe.length === 5 && probe.every(p => (isFinite(p.offset) || p.offset === Infinity) && isFinite(p.reason.length)), JSON.stringify(probe.map(p => p.factor + ':' + p.offset + ':' + p.ok)));
  T('T5-4 超逃逸 hohmannDv 返回 NaN 且不抛异常', nanThrew === false && !isFinite(nanVal), 'threw=' + nanThrew + ' val=' + nanVal);
  T('T5-5 periAlt<100 km 被拦截 / ≥100 km 通过', periLow.ok === false && periOk.ok === true, JSON.stringify({ low: periLow.reason }));
}

/* ---------- 6. 数值守恒：216 构型全燃尽 ---------- */
{
  const rows = [], bad = [];
  for (const cfg of ALL) {
    const c = P.makeCfg(cfg);
    const dv0 = P.calcDeltaV(cfg).totalDv * 1000;
    const s = P.createState(cfg, c);
    let prev = s.dvPool, sum = 0, mono = true;
    for (let i = 0; i < 6000; i++) {
      P.stepPhysics(s, { pitch: 45, throttle: 100 }, c, 0.5);
      const d = prev - s.dvPool;
      if (d < -1e-9) mono = false;
      sum += Math.max(0, d); prev = s.dvPool;
      const dry = s.prop && Object.keys(s.prop).every(k => s.prop[k] <= 0);
      if (dry) break;
    }
    const errPct = (sum / dv0 - 1) * 100;
    const row = { id: id(cfg), theoretical: +(dv0 / 1000).toFixed(3), accumulated: +(sum / 1000).toFixed(3), left: +(s.dvPool / 1000).toFixed(4), errPct: +errPct.toFixed(3), mono };
    rows.push(row);
    if (Math.abs(errPct) > 1 || s.dvPool < -1e-9 || !mono) bad.push(row);
  }
  g('T6 216 构型 Δv 守恒', { maxErrPct: Math.max(...rows.map(r => Math.abs(r.errPct))), minLeft: Math.min(...rows.map(r => r.left)), bad, sample: rows.slice(0, 6) });
  T('T6-1 216 构型守恒误差 <1%、池非负、单调', bad.length === 0, bad.length ? JSON.stringify(bad.slice(0, 5)) : 'maxErr=' + Math.max(...rows.map(r => Math.abs(r.errPct))).toFixed(3) + '%');
}

/* ---------- 7. 健壮性：dt / NaN / 非法构型 / predict 一致性 ---------- */
{
  const cfg = { boosters: 4, s1: 'L', s2: 'L', s3: 'M', payload: 6 };
  const c = P.makeCfg(cfg);
  // dt 边界
  const dtCases = [];
  for (const dt of [0, -1, NaN, undefined, null, 1e6]) {
    const s = P.createState(cfg, c);
    let err = null;
    try { P.stepPhysics(s, { pitch: 90, throttle: 100 }, c, dt); } catch (e) { err = String(e); }
    dtCases.push({ dt: String(dt), err, finite: ['x', 'y', 'vx', 'vy', 'm', 'dvPool'].every(k => finite(s[k])) });
  }
  // predict dt=0 / 负
  const pCases = [];
  for (const dt of [0, -1, NaN]) {
    const s = P.createState(cfg, c);
    const t0 = Date.now();
    let r = null, err = null;
    try { r = P.predict(s, { pitch: 90, throttle: 100 }, c, 300, dt); } catch (e) { err = String(e); }
    pCases.push({ dt: String(dt), ms: Date.now() - t0, err, samples: r ? r.samples.length : null, verdict: r ? r.verdict : null });
  }
  // 状态注入
  const injCases = [];
  for (const [name, mut] of [['y=NaN', s => s.y = NaN], ['vx=Inf', s => s.vx = Infinity], ['m=0', s => s.m = 0], ['dvPool=NaN', s => s.dvPool = NaN], ['stage=-1', s => s.stage = -1], ['stage=99', s => s.stage = 99]]) {
    const s = P.createState(cfg, c); mut(s);
    let err = null;
    try { P.stepPhysics(s, { pitch: 90, throttle: 100 }, c, 1); } catch (e) { err = String(e); }
    injCases.push({ name, err, finite: ['x', 'y', 'vx', 'vy', 'm', 'dvPool'].every(k => finite(s[k])), stage: s.stage });
  }
  // 非法构型
  const badCfgCases = [];
  for (const bc of [{ boosters: 3, s1: 'L', s2: 'L', s3: 'M' }, { boosters: 4, s1: 'X', s2: 'L', s3: 'M' }, { boosters: 4, s1: 'L', s2: 'L', s3: 'Q' }, { boosters: 4, s1: 'L', s2: 'L', s3: 'M', payload: 999 }, { boosters: 4, s1: 'L', s2: 'L', s3: 'M', payload: -5 }]) {
    let err = null, dv = null;
    try { dv = P.calcDeltaV(bc).totalDv; } catch (e) { err = String(e); }
    const v = P.validateConfig ? P.validateConfig(bc) : null;
    badCfgCases.push({ cfg: JSON.stringify(bc), err, dv: dv === null ? null : +dv.toFixed(3), valid: v ? v.valid : null, errors: v ? v.errors : null });
  }
  // 随机 fuzz：predict 与 step 一致性（含三级构型）
  let seed = 20261216;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = a => a[Math.floor(rnd() * a.length)];
  let mismatch = 0, steps = 0, inv = 0;
  for (let i = 0; i < 120; i++) {
    const cfgx = { boosters: pick(C.BOOSTER_OPTIONS), s1: pick(C.SIZES), s2: pick(C.SIZES), s3: pick(C.S3_OPTIONS), payload: 1 + rnd() * 39 };
    const cx = P.makeCfg(cfgx);
    const sx = P.createState(cfgx, cx);
    const cmd = { pitch: rnd() < 0.3 ? pick([0, 90]) : rnd() * 90, throttle: pick([0, 25, 50, 100]) };
    const dt = pick([0.25, 0.5, 1, 2]);
    const pr = P.predict(JSON.parse(JSON.stringify(sx)), cmd, cx, dt * 12, dt);
    const dr = JSON.parse(JSON.stringify(sx));
    for (let k = 0; k < pr.samples.length; k++) P.stepPhysics(dr, cmd, cx, dt);
    steps += pr.samples.length;
    if (Math.abs(pr.dvUsed - (sx.dvPool - dr.dvPool)) > 1e-6 || pr.finalState.stage !== dr.stage) mismatch++;
    // 不变量
    for (let k = 0; k < 40; k++) {
      P.stepPhysics(sx, cmd, cx, dt); steps++;
      if (!finite(sx.dvPool) || sx.dvPool < 0 || !finite(sx.m) || sx.m <= 0 || sx.stage < 0 || sx.stage > 3) { inv++; break; }
    }
  }
  g('T7 健壮性与一致性', { dtCases, pCases, injCases, badCfgCases, fuzz: { mismatch, steps, inv } });
  T('T7-1 stepPhysics 对 dt 边界不抛错且输出有限', dtCases.every(x => !x.err && x.finite), JSON.stringify(dtCases.filter(x => x.err || !x.finite)));
  T('T7-2 predict(dt≤0/NaN) 立即返回空预测不挂起', pCases.every(x => !x.err && x.ms < 200 && x.samples === 0), JSON.stringify(pCases));
  T('T7-3 NaN/∞/越界注入后输出有限且 stage 合法', injCases.every(x => !x.err && x.finite && x.stage >= 0 && x.stage <= 3), JSON.stringify(injCases));
  T('T7-4 非法构型不抛 TypeError（归一 + validateConfig 报错）', badCfgCases.every(x => !x.err && x.valid === false), JSON.stringify(badCfgCases));
  T('T7-5 随机 fuzz：predict 与 step 一致、无不变量违例', mismatch === 0 && inv === 0, 'mismatch=' + mismatch + ' inv=' + inv + ' steps=' + steps);
}

/* ---------- 9. TLI 燃烧方向 vs 走廊带口径（实飞方向 vs 霍曼求解器假设） ---------- */
{
  // 取 app.js 实飞「参考转弯」结束时的真实 LEO 状态（14:13 快照实测）
  const leo = { y: 480667.7444884132, vx: 7153.3895535631755, vy: 936.3384334405536 };
  const need = P.hohmannDv({ y: leo.y, vx: leo.vx, vy: leo.vy, dvVec: { x: 0, y: 0 } });
  const spd = Math.hypot(leo.vx, leo.vy);
  const ux = leo.vx / spd, uy = leo.vy / spd;          // 速度方向单位矢量
  function burn(dvVec) {
    const s = { y: leo.y, vx: leo.vx, vy: leo.vy, dvVec };
    const o = P.orbitFromState(s);
    const c = P.checkCorridor(o);
    return { rApo_km: Math.round(o.rApo / 1000), rPeri_km: Math.round(o.rPeri / 1000), periAlt_km: Math.round(o.periAlt / 1000), offset: +c.offset.toFixed(3), offsetPct: +c.offsetPct.toFixed(1), ok: c.ok, reason: c.reason };
  }
  const rows = {
    'A 沿速度方向(γ=7.46°, app.js:988 现状)': burn({ x: need * ux, y: need * uy }),
    'B 沿切向(pitch=0, 规格 §4.4 带心定义)': burn({ x: need, y: 0 }),
    'C 沿切向但烧锁定锚点 3.1': burn({ x: 3100, y: 0 }),
    'D 沿速度方向烧 3.1(教学口径)': burn({ x: 3100 * ux, y: 3100 * uy })
  };
  g('T9 TLI 燃烧方向 vs 走廊带', { need: +need.toFixed(2), spd: +spd.toFixed(1), gamma_deg: +(Math.atan2(leo.vy, leo.vx) * 180 / Math.PI).toFixed(2), leoOrbit: (() => { const o = P.orbitFromState({ y: leo.y, vx: leo.vx, vy: leo.vy, dvVec: { x: 0, y: 0 } }); return { rApo_km: Math.round(o.rApo / 1000), rPeri_km: Math.round(o.rPeri / 1000), periAlt_km: Math.round(o.periAlt / 1000), e: +o.e.toFixed(4) }; })(), rows });
  T('T9-1 沿切向烧 Hohmann Δv → 走廊内（offset≈0）', rows['B 沿切向(pitch=0, 规格 §4.4 带心定义)'].ok && Math.abs(rows['B 沿切向(pitch=0, 规格 §4.4 带心定义)'].offset) < 0.02, JSON.stringify(rows['B 沿切向(pitch=0, 规格 §4.4 带心定义)']));
  T('T9-2 沿速度方向烧同量 Hohmann Δv → 出带（app.js 现状口径）', !rows['A 沿速度方向(γ=7.46°, app.js:988 现状)'].ok, JSON.stringify(rows['A 沿速度方向(γ=7.46°, app.js:988 现状)']));
  T('T9-3 沿切向烧锁定锚点 3.1 → 出带（规格自相矛盾点复现）', !rows['C 沿切向但烧锁定锚点 3.1'].ok, JSON.stringify(rows['C 沿切向但烧锁定锚点 3.1']));
}

function id(c) { return c.boosters + '/' + c.s1 + '/' + c.s2 + (c.s3 && c.s3 !== 'none' ? '/' + c.s3 : ''); }

/* ---------- 8. 拼装页色带闸门(3.1 锚点) vs 实飞真实 TLI 需求(Hohmann) ---------- */
{
  const rows = [], split = [];
  for (const b of [0, 2, 4]) for (const s1 of C.SIZES) for (const s2 of C.SIZES) {
    const cfg = { boosters: b, s1, s2, s3: 'none', payload: C.PAYLOAD_DEFAULT };
    const r = refFly(cfg, { dt: 0.5 });                 // 与 app.js simulate() 同 dt=0.5
    const left = r.dvPool;
    const gaugeGreen = left >= (C.THRESH.cislunar - C.THRESH.orbit) * 1000;   // 拼装页色带闸门
    const orbitState = { y: r.state.y, vx: r.state.vx, vy: r.state.vy, dvVec: { x: 0, y: 0 } };
    const hh = P.hohmannDv(orbitState);
    const realNeed = isFinite(hh) ? hh : NaN;
    const canReal = isFinite(realNeed) && left >= realNeed;
    const row = {
      id: id(cfg), total: +P.calcDeltaV(cfg).totalDv.toFixed(3),
      verdict: r.verdict, t: r.t, used: r.used, left: +(left / 1000).toFixed(3),
      gaugeGreen, realNeedKm: isFinite(realNeed) ? +(realNeed / 1000).toFixed(3) : null,
      canReal, orbitSpeed: +Math.hypot(r.state.vx, r.state.vy).toFixed(1),
      orbitAltKm: +(r.state.y / 1000).toFixed(1)
    };
    rows.push(row);
    if (gaugeGreen !== canReal) split.push(row);
  }
  const greens = rows.filter(r => r.gaugeGreen);
  g('T8 拼装页色带(3.1 闸门) vs 实飞真实 TLI 需求(Hohmann)', {
    rows, split, greenCount: greens.length,
    greenOk: greens.filter(r => r.canReal).map(r => r.id),
    greenFail: greens.filter(r => !r.canReal).map(r => r.id + '(余' + r.left + '/需' + r.realNeedKm + ')')
  });
  T('T8-1 27 构型实飞无 CRASH 无 NaN，边际失败（池余≤0.05）允许（裁定 o，dt=0.5 对齐 app）',
    rows.every(r => r.verdict === 'ORBIT_OK' || (r.verdict === 'FUEL_DEPLETED' && r.left <= 0.05)),
    JSON.stringify(rows.filter(r => !(r.verdict === 'ORBIT_OK' || (r.verdict === 'FUEL_DEPLETED' && r.left <= 0.05)))));
  T('T8-2 色带 GREEN 构型数（随基线变化的计数项，仅记录）', true, 'GREEN=' + greens.length + ' ' + JSON.stringify(greens.map(r => r.id)));
  T('T8-3 GREEN 构型实飞均能完成真实 Hohmann TLI', split.length === 0, '分裂 ' + split.length + ' 个：' + JSON.stringify(split.map(r => r.id + ' 余' + r.left + '/需' + r.realNeedKm + ' 仪表GREEN=' + r.gaugeGreen + ' 实飞可TLI=' + r.canReal)));
}

/* ---------- 10. T10 走廊带可达性（按 app.js 真实燃烧过程复刻） ---------- */
{
  // app.js 走廊判定口径：corridorOf(tliOrigin, sim.dvVec) → orbitFromState(origin + dvVec)
  // 因此「走廊是否命中」只取决于累积推力矢量 dvVec；dvVec 由 pitch（固定推力角）线性累积。
  const CORR = C.CORRIDOR;
  function corridorAt(origin, dvVec) {
    return P.checkCorridor(P.orbitFromState({ y: origin.y, vx: origin.vx, vy: origin.vy, dvVec }));
  }
  function bandWindow(origin, ux, uy, maxSpent) {
    // 扫描 spent，返回满足「远地点在带内 且 近地点 ≥ MIN_PERI」的连续区间 [lo, hi]
    let lo = null, hi = null;
    for (let sp = 0; sp <= maxSpent; sp += 2) {
      const ok = corridorAt(origin, { x: sp * ux, y: sp * uy }).ok;
      if (ok && lo === null) lo = sp;
      if (ok) hi = sp;
    }
    return { lo, hi, width: (lo === null ? 0 : hi - lo) };
  }
  function simulateDefaultBurn(r, cfg, pitchDeg, need) {
    // 复刻 app.js startBurn + physicsTick('tli')：dvVec 清零 → 固定 pitch → spent ≥ need 自动停。
    // 含 app.js 的**末帧比例收油门（taper）**：走廊只认切向 Δv 且对它极度敏感，
    // 游戏在 remainTan ≤ tanRate×dt 的最后一帧按比例收油，把切向 Δv 精确收在 need 上。
    // （旧复刻全程满油门，超调一个整步 16~25 m/s，会把 +15% 带外构型误判成机制缺陷。）
    const s2 = JSON.parse(JSON.stringify(r.state));
    s2.dvVec = { x: 0, y: 0 };
    const origin = { y: s2.y, vx: s2.vx, vy: s2.vy };
    let spent = 0, tanSpent = 0, tanRate = 0, steps = 0, tapered = false;
    const dt = 0.5;
    while (spent < need && steps < 6000 && s2.dvPool > 0) {
      const before = s2.dvPool;
      const beforeTan = s2.dvVec.x;
      let throttle = 100;
      if (tanRate > 0.5) {
        const remainTan = need - tanSpent;
        if (remainTan > 0 && tanRate * dt >= remainTan) {
          throttle = Math.max(0, Math.min(100, remainTan / (tanRate * dt) * 100));
          tapered = true;
        }
      }
      P.stepPhysics(s2, { pitch: pitchDeg, throttle }, r.cfg, dt);
      spent += Math.max(0, before - s2.dvPool);
      const dTan = Math.max(0, s2.dvVec.x - beforeTan);
      tanSpent += dTan;
      if (dt > 0) tanRate = dTan / dt;
      steps++;
    }
    const c = corridorAt(origin, s2.dvVec);
    return {
      spent: +spent.toFixed(1), steps, tBurn: +(steps * 0.5).toFixed(1), tapered,
      overshoot: +(spent - need).toFixed(1),
      ok: c.ok, offset: +c.offset.toFixed(3), offsetPct: +c.offsetPct.toFixed(1),
      rApo_km: Math.round(c.rApo / 1000), periAlt_km: Math.round(c.periAlt / 1000), reason: c.reason
    };
  }
  const rows = [], defaultInBand = [], tangentialInBand = [], fuelOkRows = [];
  // 裁定 (r)：L2 关口 13.1 下「无三级」构型无解（账本上限 12.598），必须纳入三级构型测试
  for (const b of C.BOOSTER_OPTIONS) for (const s1 of C.SIZES) for (const s2 of C.SIZES) for (const s3 of C.S3_OPTIONS) {
    const cfg = { boosters: b, s1, s2, s3, payload: C.PAYLOAD_DEFAULT };
    const r = refFly(cfg, { dt: 0.5 });
    if (r.verdict !== 'ORBIT_OK') continue;
    const origin = { y: r.state.y, vx: r.state.vx, vy: r.state.vy };
    const spd = Math.hypot(origin.vx, origin.vy);
    const gamma = Math.atan2(origin.vy, origin.vx);          // 速度方向（app.js:988 的 pitch）
    const need = P.hohmannDv({ y: origin.y, vx: origin.vx, vy: origin.vy, dvVec: { x: 0, y: 0 } });
    if (!isFinite(need)) continue;
    const poolLeft = r.dvPool;
    const fuelOk = poolLeft >= need;
    // 裁定 (m5)：游戏 TLI 默认点火方向已改为切向 pitch=0（沿速度方向 γ 被实测证伪）
    const dflt = simulateDefaultBurn(r, cfg, 0, need);
    const winT = bandWindow(origin, 1, 0, Math.ceil(need * 1.8));       // 切向（pitch=0）
    const winG = bandWindow(origin, Math.cos(gamma), Math.sin(gamma), Math.ceil(need * 1.8)); // 沿速度方向
    const row = {
      id: id(cfg), needKm: +(need / 1000).toFixed(3), poolLeftKm: +(poolLeft / 1000).toFixed(3),
      fuelOk, gammaDeg: +(gamma * 180 / Math.PI).toFixed(2),
      orbitAltKm: +(origin.y / 1000).toFixed(1), orbitSpeed: +spd.toFixed(1),
      default: dflt,
      bandTangential: { lo: winT.lo, hi: winT.hi, width: winT.width, widthPct: +(winT.width / need * 100).toFixed(2), needInside: winT.lo !== null && need >= winT.lo && need <= winT.hi },
      bandVelocity: { lo: winG.lo, hi: winG.hi, width: winG.width, widthPct: +(winG.width / need * 100).toFixed(2), needInside: winG.lo !== null && need >= winG.lo && need <= winG.hi }
    };
    rows.push(row);
    if (dflt.ok) defaultInBand.push(row.id);
    if (fuelOk) fuelOkRows.push(row);
    if (winT.lo !== null) tangentialInBand.push(row.id);
  }
  // 人类可操作精度：满油门单步（dt=0.5）Δv 增量 vs 走廊带窗口宽度
  const stepInfo = rows.map(r => {
    const r2 = refFly({ boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: C.PAYLOAD_DEFAULT }, { dt: 0.5 });
    const s2 = JSON.parse(JSON.stringify(r2.state));
    s2.dvVec = { x: 0, y: 0 };
    const before = s2.dvPool;
    P.stepPhysics(s2, { pitch: 0, throttle: 100 }, r2.cfg, 0.5);
    return { perStepDv: +(before - s2.dvPool).toFixed(2), a: +((before - s2.dvPool) / 0.5).toFixed(2) };
  })[0];
  g('T10 走廊带可达性（实飞燃烧复刻）', { rows, defaultInBand, tangentialInBand, stepInfo, bandHalfWidthKm: Math.round(CORR.R_NOMINAL * CORR.HALF_WIDTH / 1000) });
  // 裁定 (r)+机制判定：燃料够（poolLeft ≥ need）的构型，默认切向燃烧必须全部落带；
  // 燃料不够的构型落不了带是运力约束，不是机制缺陷。
  T('T10-1 默认 TLI 燃烧（切向 pitch=0、自动停，裁定 m5）：fuelOk 构型全部落带且存在 fuelOk 构型',
    fuelOkRows.length > 0 && fuelOkRows.every(r => r.default.ok),
    'fuelOk ' + fuelOkRows.length + ' 个，落带 ' + defaultInBand.length + '/' + rows.length +
    '；未落带 fuelOk：' + JSON.stringify(fuelOkRows.filter(r => !r.default.ok).map(r => ({ id: r.id, off: r.default.offsetPct, spent: r.default.spent, need: r.needKm }))));
  T('T10-2 切向（pitch=0）存在可达走廊窗口的构型数 = 实飞入轨构型数', tangentialInBand.length === rows.length, tangentialInBand.length + '/' + rows.length);
  T('T10-3 切向燃烧的 Δv 窗口宽度（占需求 %）—— 判定人类可操作精度', true, '窗口宽度中位数 ' + (rows.map(r => r.bandTangential.widthPct).sort((a, b) => a - b)[Math.floor(rows.length / 2)]) + '%；满油门单步 Δv=' + stepInfo.perStepDv + ' m/s（a=' + stepInfo.a + ' m/s²）→ 等效 ' + (stepInfo.perStepDv / (rows[0] ? rows[0].needKm * 1000 * (rows[0].bandTangential.widthPct / 100) : 1) * 100).toFixed(0) + '% 需求');
}

/* ---------- 11. T11 口径一致性（终裁口径：9.4 / 12.5 / 登月舱 / 双池） ---------- */
{
  const src = {};
  for (const f of ['app.js', 'index.html', 'style.css', 'physics.js']) {
    try { src[f] = fs.readFileSync(path.join(__dirname, f), 'utf8'); } catch (e) { src[f] = ''; }
  }
  /* 11-1 推荐给玩家的构型必须实飞可达（9.4 与 12.5 两个火箭关口） */
  const reco = [];
  for (const pay of [1, 6, 20, 40]) {
    for (const gate of [C.THRESH.orbit, C.THRESH.cislunar]) {
      let best = null, err = null;
      try { best = P.findOptimalConfig(pay, gate, {}); } catch (e) { err = String(e && e.message || e); }
      if (!best) { reco.push({ pay, gate, best: null, err }); continue; }
      const cfg = Object.assign({ payload: pay }, best.config);
      const r = refFly(cfg, { dt: 0.5 });
      reco.push({ pay, gate, config: best.config, mass: best.liftoffMass, totalDv: +best.totalDv.toFixed(3), verdict: r.verdict, used: r.used, left: r.left, reachable: r.verdict === 'ORBIT_OK' });
    }
  }
  /* 11-2 起飞质量口径：liftoffMass − totalPayload 必须与 payload 无关（结构质量恒定） */
  const massRows = [];
  for (const pay of [1, 6, 20, 40]) {
    const d = P.calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: pay });
    massRows.push({ pay, liftoffMass: +d.liftoffMass.toFixed(3), payload: d.payload, totalPayload: d.totalPayload, struct: +(d.liftoffMass - d.totalPayload).toFixed(6) });
  }
  const structSet = Array.from(new Set(massRows.map(r => r.struct.toFixed(3))));
  /* 11-3 payload 与 totalPayload 不得混用 */
  const payRows = massRows.map(r => ({ pay: r.pay, calcPayload: r.payload, calcTotalPayload: r.totalPayload, expectTotal: r.pay + (typeof P.landerTotalT === 'function' ? P.landerTotalT() : 0) }));
  /* 11-4 登月舱参数与双池口径 */
  const L = C.PARTS.lander;
  const lander = {
    dry: L.dry, prop: L.prop, total: L.dry + L.prop,
    landerTotalT: typeof P.landerTotalT === 'function' ? P.landerTotalT() : null,
    dvCapacity: L.isp * C.g0 * Math.log((L.dry + L.prop) / L.dry),
    pool: (C.THRESH.loi + C.THRESH.landing) * 1000,
    specDry: 2000, specProp: 3400, specTotal: 5400
  };
  /* 11-5 makeLanderCfg 单位口径（物理侧 dry/prop0 是否与 CONFIG.PARTS.lander 一致） */
  let landerCfg = null, landerCfgErr = null;
  try { landerCfg = P.makeLanderCfg({ g0: 1.62, rho0: 0, R: 1737.4, CdA: 0 }); } catch (e) { landerCfgErr = String(e && e.message || e); }
  const landerCfgScale = landerCfg ? +(landerCfg.dry[0] / L.dry).toFixed(3) : null;
  /* 11-6 补油代码扫描：Math.max(num(...prop...) 形式 */
  const topUpHits = [];
  for (const f of ['app.js', 'physics.js']) {
    const lines = src[f].split('\n');
    lines.forEach((ln, i) => {
      if (/Math\.max\(\s*num\([^)]*prop/i.test(ln) || /prop\.[a-z0-9]+\s*=\s*Math\.max/i.test(ln)) {
        topUpHits.push({ file: f, line: i + 1, text: ln.trim().slice(0, 140) });
      }
    });
  }
  g('T11 口径一致性', { reco, massRows, payRows, lander, landerCfgScale, landerCfgErr, topUpHits });
  T('T11-1 推荐给玩家的构型（9.4 / 12.5 × 载荷 1/6/20/40 t）实飞全部 ORBIT_OK',
    reco.every(r => r.best === null || r.reachable), JSON.stringify(reco.filter(r => r.best && !r.reachable).map(r => ({ pay: r.pay, gate: r.gate, cfg: id(r.config), verdict: r.verdict, used: r.used, left: r.left }))));
  T('T11-2 起飞质量口径：liftoffMass − totalPayload 与 payload 无关（结构质量恒定）',
    structSet.length === 1, JSON.stringify(massRows));
  T('T11-3 payload 与 totalPayload 未混用（totalPayload = payload + 登月舱总重）',
    payRows.every(r => r.calcPayload === r.pay && Math.abs(r.calcTotalPayload - r.expectTotal) < 1e-6), JSON.stringify(payRows));
  T('T11-4 登月舱参数符合终裁（dry 2000 + prop 3400 = 5400 kg）且 Δv 能力 ≥ 池 2800',
    lander.dry === lander.specDry && lander.prop === lander.specProp && lander.dvCapacity >= lander.pool - 1,
    '当前 dry=' + lander.dry + ' prop=' + lander.prop + ' 总=' + lander.total + '（终裁 2000/3400/5400）；能力 ' + lander.dvCapacity.toFixed(1) + ' m/s vs 池 ' + lander.pool + ' m/s');
  T('T11-5 Physics.makeLanderCfg 的 dry/prop0 单位与 CONFIG.PARTS.lander 一致（无 1000× 放大）',
    landerCfgScale === 1, 'dry[0]/PARTS.dry = ' + landerCfgScale + '（1 = 一致；1000 = 物理侧单位 bug，UI 侧自行覆写绕过）');
  T('T11-6 补油代码扫描（prop 被 Math.max 凭空补足）', true, '命中 ' + topUpHits.length + ' 处：' + JSON.stringify(topUpHits.slice(0, 6)));
}

/* ---------- 12. T12 着陆段物理闭环（4 构型 · 2500 m / −25 m/s 起降） ---------- */
{
  const L = C.PARTS.lander;
  const rows = [];
  for (const cfgName of ['2/S/L/M', '0/L/L/M', '4/L/L/none', '4/S/L/L']) {
    const lc = P.makeLanderCfg({ g0: 1.62, rho0: 0, R: 1737.4, CdA: 0 });
    if (!lc) continue;
    lc.dry = [L.dry, 0, 0, 0]; lc.prop0 = [L.prop, 0, 0, 0];   // 复刻 app.js 的单位校正
    lc.g0 = 1.62; lc.rho0 = 0; lc.R = 1737.4; lc.CdA = 0;
    lc.startStage = 0; lc.stageCount = 1; lc.stageKeys = ['lander'];
    const st = {
      x: 0, y: 2500, vx: 0, vy: -25, m: L.dry + L.prop,
      prop: { lander: L.prop, b: 0, s1: 0, s2: 0, s3: 0 },
      stage: 0, dvPool: (C.THRESH.loi + C.THRESH.landing) * 1000, t: 0, alive: true, events: [], dvVec: { x: 0, y: 0 }
    };
    const thrustN = L.thrust * 1000;
    let t = 0, touchdown = null, propLeft = L.prop;
    for (let i = 0; i < 20000; i++) {
      const hover = Math.min(100, Math.max(0, st.m * 1.62 / thrustN * 100));
      const rate = -st.vy;
      const targetRate = Math.min(25, Math.max(1.5, st.y / 120));
      const throttle = Math.min(100, Math.max(0, hover + (rate - targetRate) * 18));
      P.stepPhysics(st, { pitch: 90, throttle }, lc, 0.2);
      t += 0.2;
      propLeft = st.prop.lander;
      if (st.y <= 0) { touchdown = { vy: +st.vy.toFixed(3), t: +t.toFixed(1), propLeft: +propLeft.toFixed(1) }; break; }
    }
    rows.push({ cfg: cfgName, touchdown, ok: !!touchdown && Math.abs(touchdown.vy) <= 2 && propLeft > 0 });
  }
  g('T12 着陆段闭环（2500 m / −25 m/s 起降）', { rows });
  T('T12-1 4 个构型着陆：触地 ≤ 2 m/s 且推进剂未耗尽',
    rows.every(r => r.ok), JSON.stringify(rows));
}

/* ---------- 13. T13 质量流率单源（非地球重力下 mdot 不得被放大） ---------- */
{
  const base = { boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: 6 };
  const rows = [];
  for (const g0 of [C.g0, 1.62, 0.001]) {
    const cfg = P.makeCfg(base, { g0 });
    const st = P.createState(base, cfg);
    const m0 = st.m, p0 = st.prop[cfg.stageKeys[0]] || 0;
    P.stepPhysics(st, { pitch: 90, throttle: 100 }, cfg, 0.5);
    rows.push({ g0, massLoss: +(m0 - st.m).toFixed(6), propLoss: +(p0 - (st.prop[cfg.stageKeys[0]] || 0)).toFixed(6) });
  }
  const uniq = Array.from(new Set(rows.map(r => r.massLoss.toFixed(6))));
  g('T13 质量流率单源', { rows });
  T('T13-1 g0 = 9.80665 / 1.62 / 0.001 三种重力下质量流率一致（mdot 不随当地重力放大）',
    uniq.length === 1, JSON.stringify(rows) + ' → 唯一值 ' + uniq.length);
}

/* ---------- 14. T14 符号字体 + 13.4 残留 全站扫描 ---------- */
{
  const files = ['app.js', 'index.html', 'style.css', 'physics.js'];
  const src = {};
  for (const f of files) { try { src[f] = fs.readFileSync(path.join(__dirname, f), 'utf8'); } catch (e) { src[f] = ''; } }
  const GLYPH = ['✓', '✗', '⛽', '⏳'];
  const glyph = [];
  for (const f of files) {
    const lines = src[f].split('\n');
    lines.forEach((ln, i) => {
      for (const ch of GLYPH) if (ln.indexOf(ch) >= 0) glyph.push({ file: f, line: i + 1, ch, text: ln.trim().slice(0, 90) });
    });
  }
  const legacy = [];
  for (const f of files) {
    const lines = src[f].split('\n');
    lines.forEach((ln, i) => {
      if (/13\.4/.test(ln) || /cislunar\s*\+\s*T\.loi/.test(ln) || /cislunar\s*\+\s*loi/.test(ln)) {
        const t = ln.trim();
        const isDoc = /^(\/\*|\*|\/\/)/.test(t) || /作废|废弃|旧口径|口径残留|不再是/.test(t);
        // 裁定 (r)：历史口径以信息项形式保留 —— HIST_* 变量、OLD/noStage3 基线对照调用、
        // 以及断言名称里对 §13.4 锚点的引用，都是合法的历史对照用途，不是判定阈值。
        const isHist = /HIST_/.test(t)
          || (/\bOLD\b/.test(t) && /13\.4/.test(t))
          || /findOptimalConfig\(\s*6\s*,\s*13\.4\s*,\s*\{[^}]*noStage3/.test(t)
          || /check\(\s*['"][^'"]*13\.4/.test(t);
        legacy.push({ file: f, line: i + 1, kind: isDoc ? 'doc' : (isHist ? 'hist' : 'code'), text: t.slice(0, 110) });
      }
    });
  }
  g('T14 符号字体 / 13.4 残留扫描', { glyph, legacy });
  T('T14-1 全站不含 ✓ ✗ ⛽ ⏳（微软雅黑无字形 → 豆腐块）', glyph.length === 0, '命中 ' + glyph.length + ' 处：' + JSON.stringify(glyph.slice(0, 8)));
  const legacyCode = legacy.filter(x => x.kind === 'code');
  T('T14-2 无 13.4 判定阈值残留（排除作废注释 + HIST_*/OLD 基线对照/断言名引用，裁定 r）', legacyCode.length === 0, '代码行命中 ' + legacyCode.length + ' 处（另有 ' + (legacy.length - legacyCode.length) + ' 处为「13.4 作废」说明注释）：' + JSON.stringify(legacyCode.slice(0, 8)));
}

/* ---------- 15. T15 27 构型逐行表（终裁口径：含登月舱、推力裁定 f） ---------- */
{
  const rows = [];
  for (const b of [0, 2, 4]) for (const s1 of C.SIZES) for (const s2 of C.SIZES) {
    const cfg = { boosters: b, s1, s2, s3: 'none', payload: C.PAYLOAD_DEFAULT };
    const r = refFly(cfg, { dt: 0.5 });
    const d = P.calcDeltaV(cfg);
    const orbitState = { y: r.state.y, vx: r.state.vx, vy: r.state.vy, dvVec: { x: 0, y: 0 } };
    const hh = P.hohmannDv(orbitState);
    rows.push({
      id: id(cfg), totalDv: +d.totalDv.toFixed(3), liftoffMass: +d.liftoffMass.toFixed(1),
      verdict: r.verdict, tOrbit: r.t, used: r.used, left: r.left,
      gaugeGreen: r.left >= (C.THRESH.cislunar - C.THRESH.orbit) * 1000,
      hohmannNeedKm: isFinite(hh) ? +(hh / 1000).toFixed(3) : null,
      canRealTLI: isFinite(hh) ? r.dvPool >= hh : false
    });
  }
  g('T15 27 构型逐行表', { rows });
  T('T15-1 27 构型表生成完成（终裁口径：含登月舱质量）', rows.length === 27, rows.length + ' 行');
}

R.summary = { total: PASS + FAIL, pass: PASS, fail: FAIL };
fs.writeFileSync(path.join(__dirname, '_chaos_test_results.json'), JSON.stringify(R, null, 2));
console.log('=== T1 216 构型实飞 ==='); console.log(JSON.stringify(R.groups[0]));
console.log('=== T2 27 构型 mismatch ==='); console.log(JSON.stringify(R.groups[1].mismatch));
console.log('=== T3 推荐方案 ==='); console.table(R.groups[2].rows.map(r => ({ target: r.target, noS3: r.noS3, config: r.config ? id(r.config) : 'null', mass: r.mass, dv: r.totalDv, twr: r.twr, verdict: r.verdict, used: r.used, left: r.left })));
console.log('=== T4 载荷边界 ==='); console.table(R.groups[3].rows);
console.log('=== T5 走廊带 ==='); console.log(JSON.stringify(R.groups[4], null, 1));
console.log('=== T6 守恒 ==='); console.log(JSON.stringify({ maxErrPct: R.groups[5].maxErrPct, minLeft: R.groups[5].minLeft, bad: R.groups[5].bad.length }));
console.log('=== T7 健壮性 ==='); console.log(JSON.stringify({ dt: R.groups[6].dtCases, predict: R.groups[6].pCases, inj: R.groups[6].injCases, badCfg: R.groups[6].badCfgCases, fuzz: R.groups[6].fuzz }, null, 1));
console.log('=== 汇总 ==='); console.log(JSON.stringify(R.summary));
console.log('=== 失败项 ===');
(R.tests || []).filter(t => !t.ok).forEach(t => console.log('- ' + t.name + ' :: ' + t.detail));
process.exit(R.summary.fail === 0 ? 0 : 1);
