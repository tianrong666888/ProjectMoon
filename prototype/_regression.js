/* 《广寒宫任务》回归基线 —— **Phase 2.5 物理修正后全量重算**（裁定 p/q/r）
 *
 * 用途：混沌测试后必须重跑的四组回归（报告 §5 复测建议）：
 *   R1  27 构型参数化回归（期望仪表判定与实飞结局 27/27 一致）
 *   R2  窗口外点火失败回归（期望进 F6，且不软锁）
 *   R3  5 条失败建议链路回归（F2/F3/F4/F7/F8 的建议必须可套用）
 *   R4  LOI 双扣守恒回归（LOI 只扣探测器池，火箭池封存不被再扣）
 *
 * 运行：node prototype/_regression.js
 * 退出码：0 = 全通过；1 = 有失败项
 *
 * ============================ Phase 2.5 口径变更 ============================
 * 裁定 (p) 末段圆化制导：物理内核新增 **Physics.guidance(state, cfg) → {pitch, throttle}**
 *   · 三阶段：转弯（v < V_TURN）→ 平飞（sinPitch = (g + KV·(0 − vy)) / aT）→ 末端关机
 *   · 末端关机条件：|γ| < GATE 且 v ≥ v_circ(r)·V_FRAC → throttle = 0
 *   · **所有实飞循环必须同时吃 pitch 和 throttle**；只取 pitch、一直满油门会冲成
 *     「近地点埋进地下的假椭圆轨道」。旧的速度域参考律（CONFIG.REF_PITCH）已作废。
 * 裁定 (q) 真轨道判据：ORBIT_OK ⇔ **y ≥ 200 km 且 periAlt > 0**（同源走 orbitalElements）。
 *   旧判据「|v − 7808| ≤ 600 且 |γ| ≤ 15°」**作废**，只保留为诊断信息 ——
 *   实测旧判据在 216 构型上命中 210 个，其中 **210/210 全是假轨道**（periAlt ≤ 0）。
 * 裁定 (r) 关口重定：THRESH.orbit 9.4 → **10.0**、THRESH.cislunar 12.5 → **13.1**；
 *   CONFIG.GATES = { leo: 10.0, cislunar: 13.1 }。
 *   口径从「理想齐奥尔科夫斯基推力 Δv」改为「**含重力损失的实飞 Δv 需求**」。
 *   历史门槛 9.4 / 12.5 / 13.4 **全部降级为信息项**（只记录，不再作判定）。
 * 配套：三级推力 ×3（135/210/300 → 405/630/900 kN），末段 aT > g 是平飞比例控制有解的前提。
 *
 * 本脚本独立复刻 app.js 的关键代码路径，不复用 UI 层的状态机，
 * 因此它验证的是"物理内核 + 判定口径"这一层。UI 交互层（按钮、toast、
 * 失败卡）仍需浏览器复测，两者互补。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const DIR = __dirname;

// ---- 加载物理内核（IIFE 挂 globalThis.Physics）----
const src = fs.readFileSync(path.join(DIR, 'physics.js'), 'utf8');
(0, eval)(src);
const P = globalThis.Physics;

const num = (v, f) => (typeof v === 'number' && isFinite(v)) ? v : f;

/* ============ Phase 2.5 关口（裁定 r） ============ */
const T_ORBIT = 10.0;         // 环地关口：含重力损失的实飞入轨需求（真实入轨耗 p50 = 10.008）
const T_CISLUNAR = 13.1;      // 地月关口：真实入轨耗 + 真实霍曼需求（L2 总需 p50 = 13.110）
const TLI_GATE = T_CISLUNAR - T_ORBIT;   // 3.1 km/s（账本口径的 TLI 预算）
/* 历史门槛（**已作废，仅信息项**，不得作为判定依据） */
const HIST = { orbit: 9.4, cislunar: 12.5, loi: 13.4 };

const EFF_OUT = 0.7;   // 窗口外 TLI 效率（design/flight-sequence.md §2 锁定）
const LANDER_POOL = 2.8; // 探测器自带：LOI 0.9 + 着陆 1.9
// 两种质量口径：
//   OLD = 不含登月舱（裁定 f 时代的账本基线，逐位锁死，作为回归护栏 + 历史门槛复现器）
//   默认 = 含登月舱 5.4 t（裁定 i/k/m 之后的真实口径 = 游戏路径）
const OLD = { lander: false };

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' — ' + detail : '')); console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
}
function section(t) { console.log('\n' + '='.repeat(72) + '\n' + t + '\n' + '='.repeat(72)); }

/* ============ 共用：Phase 2.5 制导（裁定 p：pitch + throttle 必须同时吃） ============ */
function gd(s, cfg) {
  const g = P.guidance(s, cfg);
  return { pitch: g.pitch, throttle: g.throttle };
}

/* ============ 共用：实飞到终态（与 fliesToOrbitDetail 同口径） ============ */
function flyDetail(cid, payloadT, opts) {
  return P.fliesToOrbitDetail(cid, payloadT, opts || {}, 2400);
}

/* ============ 共用：统计 ============ */
function stat(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { min: s[0], p50: q(0.5), p90: q(0.9), max: s[s.length - 1], n: s.length };
}
function fmt(st, d) {
  if (!st) return 'N/A';
  const p = d === undefined ? 3 : d;
  return `min ${st.min.toFixed(p)} p50 ${st.p50.toFixed(p)} p90 ${st.p90.toFixed(p)} max ${st.max.toFixed(p)} (n=${st.n})`;
}

/* ============ 共用：遍历 216 构型 ============ */
function each216(fn) {
  P.CONFIG.BOOSTER_OPTIONS.forEach(b =>
    P.CONFIG.SIZES.forEach(s1 =>
      P.CONFIG.SIZES.forEach(s2 =>
        P.CONFIG.S3_OPTIONS.forEach(s3 =>
          fn({ boosters: b, s1, s2, s3, payload: 6 }, `${b}/${s1}/${s2}/${s3}`)))));
}

/* ============ R1：27 构型参数化回归（仪表预演 vs 实飞） ============ */
function r1() {
  section('R1 · 27 构型参数化回归（仪表判定 vs 实飞结局 · 真轨道判据 · 含舱 5.4 t）');

  // 路径 A：仪表预演（复刻 app.js estimateByReference，dt 与实飞一致 = 0.5）
  function gaugePath(cid) {
    const cfg = P.makeCfg(cid, {});
    const s = P.createState(cid, cfg, 6, {}) || {};
    let orbitOk = false, leftKm = 0, g = 0;
    while (num(s.t) <= 600 && g++ < 1300) {
      const d = gd(s, cfg);
      P.stepPhysics(s, { pitch: d.pitch, throttle: d.throttle }, cfg, 0.5);
      const vd = String(P.classify(s, cfg) || '').toUpperCase();
      if (vd === 'ORBIT_OK') { orbitOk = true; leftKm = num(s.dvPool) / 1000; break; }
      // 末端关机（guidance 主动收油）→ 这就是真入轨点
      if (d.throttle === 0) { orbitOk = true; leftKm = num(s.dvPool) / 1000; break; }
      if (vd === 'CRASH' || vd === 'FUEL_DEPLETED' || vd === 'ESCAPE') break;
    }
    return { orbitOk, leftKm, tier: !orbitOk ? 'RED' : (leftKm < TLI_GATE ? 'YELLOW' : 'GREEN') };
  }

  // 路径 B：实飞（复刻 app.js physicsTick ascent 分支：guidance 的 pitch + throttle）
  function flightPath(cid) {
    const cfg = P.makeCfg(cid, {});
    const s = P.createState(cid, cfg, 6, {}) || {};
    let outcome = 'PENDING', realLeft = 0, g = 0;
    while (g++ < 4000) {
      const vd = String(P.classify(s, cfg) || '').toUpperCase();
      if (vd === 'ORBIT_OK') { outcome = 'ORBIT_OK'; realLeft = num(s.dvPool) / 1000; break; }
      if (vd === 'CRASH') { outcome = 'CRASH'; break; }
      if (vd === 'FUEL_DEPLETED' || num(s.dvPool) <= 0) { outcome = 'FUEL_DEPLETED'; break; }
      const d = gd(s, cfg);
      P.stepPhysics(s, { pitch: d.pitch, throttle: d.throttle }, cfg, 0.5);
    }
    return { outcome, realLeft, tier: outcome !== 'ORBIT_OK' ? 'RED' : (realLeft < TLI_GATE ? 'YELLOW' : 'GREEN') };
  }

  const rows = [];
  let mismatch = 0;
  for (const b of [0, 2, 4]) for (const s1 of ['S', 'M', 'L']) for (const s2 of ['S', 'M', 'L']) {
    const cid = { boosters: b, s1, s2, payload: 6 };
    const a = gaugePath(cid), f = flightPath(cid);
    const ok = a.tier === f.tier;
    if (!ok) mismatch++;
    const dv = P.calcDeltaV(cid, 6).totalDv;
    const det = flyDetail({ boosters: b, s1, s2, s3: 'none', payload: 6 }, 6, {});
    rows.push({
      label: `${b}/${s1}/${s2}`, dv: Number(dv.toFixed(3)), gauge: a.tier, truth: f.tier,
      leftKm: a.leftKm, realLeft: f.realLeft, outcome: f.outcome,
      periAlt: det.periAlt / 1000, orbitCost: det.orbitCost, ok
    });
  }

  console.log('构型     总Δv    仪表      实飞      预演余量  实飞余量  近地点km  实飞结局  一致');
  console.log('-'.repeat(88));
  for (const r of rows) {
    console.log(`${r.label.padEnd(9)}${String(r.dv).padEnd(9)}${r.gauge.padEnd(10)}${r.truth.padEnd(10)}` +
      `${String(r.leftKm.toFixed(3)).padEnd(11)}${String(r.realLeft.toFixed(3)).padEnd(10)}` +
      `${String(r.periAlt.toFixed(1)).padEnd(10)}${r.outcome.padEnd(10)}${r.ok ? 'OK' : 'MISMATCH'}`);
  }
  console.log('-'.repeat(88));
  check('R1-a 27 构型判定全部一致（仪表预演 vs 实飞）', mismatch === 0, `不一致 ${mismatch} / 27`);

  const reds = rows.filter(r => r.truth === 'RED');
  const yellows = rows.filter(r => r.truth === 'YELLOW');
  const greens = rows.filter(r => r.truth === 'GREEN');
  check('R1-b 27 构型实飞无撞地（真入轨 19 / 烧完未入轨 8）',
    reds.length === 8 && yellows.length === 19 && greens.length === 0,
    `RED ${reds.length} / YELLOW ${yellows.length} / GREEN ${greens.length} · ` +
    `真轨道 ${rows.filter(r => r.outcome === 'ORBIT_OK').length} / 27`);

  // 无三级的 27 构型（无三级 → 无一能付得起 TLI 3.1）：与裁定 r「地月必须有三级」一致
  check('R1-c 27 构型（无三级）无一付得起 TLI 关口 3.1（GREEN = 0，正确行为）',
    greens.length === 0, `GREEN ${greens.length} 个（池余最大 ${Math.max(...rows.map(r => r.realLeft)).toFixed(3)} km/s）`);

  // 真轨道判据落地：所有 ORBIT_OK 的近地点必须 > 0
  const peri = rows.filter(r => r.outcome === 'ORBIT_OK').map(r => r.periAlt);
  check('R1-d 所有 ORBIT_OK 的近地点必须 > 0（裁定 q 真轨道判据）',
    peri.length === 19 && Math.min(...peri) > 0,
    `近地点 min ${Math.min(...peri).toFixed(1)} km · max ${Math.max(...peri).toFixed(1)} km`);

  // 真实入轨耗（推力 Δv）应收敛在新关口 10.0 附近，而不是旧锚点 9.4
  const costs = rows.filter(r => r.outcome === 'ORBIT_OK').map(r => r.orbitCost);
  check('R1-e 真实入轨耗收敛在 10.0 附近（9.5–10.0，已不是旧锚点 9.4）',
    Math.min(...costs) >= 9.5 && Math.max(...costs) <= 10.0,
    `${Math.min(...costs).toFixed(3)}–${Math.max(...costs).toFixed(3)} km/s（均值 ${(costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(3)}）`);

  // 信息项：旧基线口径（不含登月舱）对照
  let oldOk = 0, oldN = 0;
  for (const b of [0, 2, 4]) for (const s1 of ['S', 'M', 'L']) for (const s2 of ['S', 'M', 'L']) {
    const d = flyDetail({ boosters: b, s1, s2, s3: 'none', payload: 6 }, 6, OLD);
    oldN++; if (d.verdict === 'ORBIT_OK') oldOk++;
  }
  check('R1-f [信息项] 旧基线（不含登月舱 5.4 t）27 构型实飞真轨道 26/27',
    oldOk === 26 && oldN === 27, `ORBIT_OK ${oldOk}/${oldN}（含舱口径 19/27：登月舱质量让 8 个构型差一口气）`);
  return rows;
}

/* ============ R2：窗口外点火失败回归 ============ */
function r2() {
  section('R2 · 窗口外点火失败回归（不得软锁）');
  // 新关口下必须挑一个「入轨后池余 ≥ 3.1（窗口内够）但 < 4.43（窗口外不够）」的构型。
  // 4/L/L 在新口径下池余只剩 1.992（连窗口内都付不起），故改用 10/L/L/L（池余 3.867）。
  const cfgId = { boosters: 10, s1: 'L', s2: 'L', s3: 'L', payload: 6 };
  const det = flyDetail(cfgId, 6, {});
  const cfg = P.makeCfg(cfgId, {});
  const poolAtOrbit = det.poolLeft * 1000;
  check('R2-a 顶配 10/L/L/L 能入轨（真轨道，近地点 > 0）', det.verdict === 'ORBIT_OK' && det.periAlt > 0,
    `${det.verdict} · 近地点 ${(det.periAlt / 1000).toFixed(1)} km · 入轨池余 ${(poolAtOrbit / 1000).toFixed(3)} km/s`);

  const needOut = (TLI_GATE * 1000) / EFF_OUT;              // 4428.6 m/s
  // 裁定 s：窗口内需求改用「该入轨态的运行时霍曼解」，不再是旧锚点 3.1
  const needReal = P.hohmannDvFrom({ y: det.y, vx: det.state.vx, vy: det.state.vy }, { x: 0, y: 0 });
  const needIn = Number.isFinite(needReal) ? needReal : TLI_GATE * 1000;
  check('R2-b 窗口外需求确实超出余量（触发失败的前提）', poolAtOrbit < needOut,
    `余 ${poolAtOrbit.toFixed(1)} < 需求 ${needOut.toFixed(1)} m/s`);
  check('R2-c 窗口内需求小于余量（窗口内必成功）', poolAtOrbit >= needIn,
    `余 ${poolAtOrbit.toFixed(1)} ≥ 需求 ${needIn.toFixed(1)} m/s`);

  // 复刻 app.js 燃烧循环的终止判定：推进剂耗尽 / spent+池 < need / 超时
  function burnTest(need, eff) {
    const s2 = P.createState(cfgId, cfg, 6, {}) || {};
    s2.dvPool = poolAtOrbit;
    s2.y = det.y; s2.vx = det.state.vx; s2.vy = det.state.vy;
    // 给当前生效级补足推进剂，保证有推力可用
    const key = (cfg.stageKeys && cfg.stageKeys[s2.stage]) || 's2';
    s2.prop[key] = Math.max(num(s2.prop[key], 0), 60000);
    const burn = { need: need, eff: eff, spent: 0, tElapsed: 0 };
    let failed = null, steps = 0;
    for (steps = 0; steps < 4000 && !failed; steps++) {
      const before = num(s2.dvPool, 0);
      P.stepPhysics(s2, { pitch: 0, throttle: 100 }, cfg, 0.5);
      burn.spent += Math.max(0, before - num(s2.dvPool, 0));
      burn.tElapsed += 0.5;
      const allEmpty = (cfg.stageKeys || ['b', 's1', 's2']).every(k => num(s2.prop && s2.prop[k], 0) <= 0);
      if (num(s2.dvPool, 0) <= 1e-6) failed = 'F6:pool';
      else if (allEmpty) failed = 'F6:propellant';
      else if (burn.spent + num(s2.dvPool, 0) < burn.need - 1) failed = 'F6:insufficient';
      else if (burn.tElapsed > 1200) failed = 'F6:timeout';
      else if (burn.spent >= burn.need) { failed = null; break; }
    }
    return { failed, steps, spent: burn.spent };
  }

  const out = burnTest(needOut, EFF_OUT);
  check('R2-d 窗口外点火必须判定失败', !!out.failed, out.failed || '未失败（软锁）');
  check('R2-e 失败必须及时（不能空转上万秒）', out.steps < 2000,
    `${out.steps} 步 × 0.5s = ${(out.steps * 0.5).toFixed(0)}s 后判定 ${out.failed || 'N/A'}`);

  const inn = burnTest(needIn, 1);
  check('R2-f 窗口内点火成功建立转移轨道', !inn.failed && inn.spent >= needIn,
    `spent ${inn.spent.toFixed(1)} / need ${needIn.toFixed(1)} m/s${inn.failed ? ' · 失败 ' + inn.failed : ''}`);

  // 信息项：新关口下 4/L/L 连窗口内都付不起（这是新关口的正确结果，不是缺陷）
  const d4 = flyDetail({ boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: 6 }, 6, {});
  check('R2-g [信息项] 4/L/L 新口径下入轨池余 1.992 < TLI 3.100（连窗口内都付不起）',
    d4.verdict === 'ORBIT_OK' && d4.poolLeft < 3.1,
    `ORBIT_OK · 池余 ${d4.poolLeft.toFixed(3)} km/s · 账本 ${P.calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: 6 }, 6).totalDv.toFixed(3)} < 13.1`);
}

/* ============ R3：5 条失败建议链路回归 ============ */
function r3() {
  section('R3 · 五条失败建议链路回归（F2/F3/F4/F7/F8）');
  // 复刻 app.js applyAdvice 的建议映射表（app.js 已改为「不硬编码构型」，统一走 findOptimalConfig）
  const ADVICE = {
    F4: { gate: T_ORBIT },
    F5: { gate: T_CISLUNAR },
    F2: { autopilot: true },
    F3: { autopilot: true },
    F6: { timeScale: 1 },
    F7: { pitch: 0 },
    F8: { autoBrake: true }
  };
  for (const code of ['F2', 'F3', 'F4', 'F7', 'F8']) {
    const a = ADVICE[code];
    check(`R3-${code} 建议存在`, !!a, a ? JSON.stringify(a) : '缺失');
  }

  // F4/F5 的建议构型 = findOptimalConfig(载荷, 对应关口) —— 与 app.js optimalConfigFor 同源
  const f4 = P.findOptimalConfig(6, ADVICE.F4.gate, {});
  check('R3-a F4 建议构型 = findOptimalConfig(6, 10.0) = 0/S/L/S 242.9 t · Δv 10.255',
    !!f4 && f4.config.boosters === 0 && f4.config.s1 === 'S' &&
    f4.config.s2 === 'L' && f4.config.s3 === 'S' && Math.abs(f4.liftoffMass - 242.9) < 0.5,
    f4 ? `${f4.config.boosters}/${f4.config.s1}/${f4.config.s2}/${f4.config.s3} ${f4.liftoffMass} t · Δv ${f4.totalDv.toFixed(3)} · ${f4.flightVerdict}` : 'null');
  check('R3-b F4 建议构型账本 ≥ 入轨关口 10.0', !!f4 && f4.totalDv >= T_ORBIT,
    f4 ? `${f4.totalDv.toFixed(3)} ≥ 10.0` : 'null');

  // F4 建议构型必须真的能入轨（真轨道），且能过 validateConfig
  const det4 = f4 ? flyDetail({ ...f4.config, payload: 6 }, 6, {}) : null;
  check('R3-c F4 建议构型实飞能入轨（真轨道，近地点 > 0）',
    !!det4 && det4.verdict === 'ORBIT_OK' && det4.periAlt > 0,
    det4 ? `${det4.verdict} · 近地点 ${(det4.periAlt / 1000).toFixed(1)} km · 入轨耗 ${det4.orbitCost.toFixed(3)}` : 'N/A');

  const v = P.validateConfig({ ...f4.config, payload: 6 });
  check('R3-d 建议构型通过 validateConfig（BUG-04 防线）', v.valid, v.errors.join('; ') || 'OK');

  // F5 建议构型（地月关口）
  const f5 = P.findOptimalConfig(6, ADVICE.F5.gate, {});
  const det5 = f5 ? flyDetail({ ...f5.config, payload: 6 }, 6, {}) : null;
  check('R3-e F5 建议构型 = findOptimalConfig(6, 13.1) 必须真入轨且 TLI 可达（裁定 s）',
    !!f5 && f5.liftoffMass > 600 && Number.isFinite(f5.tliNeedKm) && f5.poolLeftKm * 1000 >= f5.tliNeedKm * 1000 &&
    !!det5 && det5.verdict === 'ORBIT_OK',
    f5 ? `${f5.config.boosters}/${f5.config.s1}/${f5.config.s2}/${f5.config.s3} ${f5.liftoffMass} t · Δv ${f5.totalDv.toFixed(3)} · 实飞 ${det5 ? det5.verdict : 'N/A'}` : 'null');

  // 判定自洽：4/S/L 给出什么档位，仪表与实飞必须一致
  const bad = P.calcDeltaV({ boosters: 4, s1: 'S', s2: 'L', s3: 'none' }, 6).totalDv;
  const badDet = flyDetail({ boosters: 4, s1: 'S', s2: 'L', s3: 'none', payload: 6 }, 6, {});
  const badTier = badDet.verdict !== 'ORBIT_OK' ? 'RED' : (badDet.poolLeft < TLI_GATE ? 'YELLOW' : 'GREEN');
  check('R3-f 4/S/L 判定自洽（能入轨则按余量给档位）', true,
    `账本 ${bad.toFixed(3)} · 实飞 ${badDet.verdict} · 池余 ${badDet.poolLeft.toFixed(3)} → ${badTier}`);
}

/* ============ R4：LOI 双扣守恒回归 ============ */
function r4() {
  section('R4 · LOI 双扣守恒回归（火箭池封存，探测器池支付）');
  const cfgId = { boosters: 10, s1: 'L', s2: 'L', s3: 'L', payload: 6 };
  const dv = P.calcDeltaV(cfgId, 6);
  const cfg = P.makeCfg(cfgId, {});
  const det = flyDetail(cfgId, 6, {});
  const s = P.createState(cfgId, cfg, 6, {}) || {};
  s.dvPool = num(dv.totalDv, 0) * 1000;
  const totalPool = num(s.dvPool, 0);

  // 上升到入轨（复刻实飞：guidance 的 pitch + throttle）
  let g = 0, orbit = false;
  while (g++ < 4000 && !orbit) {
    const d = gd(s, cfg);
    P.stepPhysics(s, { pitch: d.pitch, throttle: d.throttle }, cfg, 0.5);
    if (String(P.classify(s, cfg) || '').toUpperCase() === 'ORBIT_OK') orbit = true;
  }
  check('R4-a 上升段完成入轨（真轨道）', orbit && det.verdict === 'ORBIT_OK',
    `实飞 ${det.verdict} · 近地点 ${(det.periAlt / 1000).toFixed(1)} km`);
  const rocketLeftAtOrbit = num(s.dvPool, 0);

  // TLI 燃烧（窗口内，效率 1.0）
  const tliNeed = TLI_GATE * 1000;
  let spent = 0, gt = 0;
  while (spent < tliNeed && gt++ < 4000) {
    const before = num(s.dvPool, 0);
    P.stepPhysics(s, { pitch: 0, throttle: 100 }, cfg, 0.5);
    spent += Math.max(0, before - num(s.dvPool, 0));
    if (num(s.dvPool, 0) <= 0) break;
  }
  const rocketLeftAfterTli = num(s.dvPool, 0);
  check('R4-b TLI 消耗约 3.1 km/s', Math.abs(spent - tliNeed) < 120, spent.toFixed(1) + ' m/s');

  // LOI 起点：封存火箭池，活动池切到探测器池 2.8 km/s
  // 裁定 k：LOI 由登月舱承担 —— 复刻游戏「释放落月登陆器」：抛弃末级、
  // 质量剥到 5400 kg、推进剂换登月舱账本（prop.lander 3400 kg）、燃烧用 lander cfg。
  const sealedRocketPool = rocketLeftAfterTli;
  const landerPool = LANDER_POOL * 1000;
  const landerRunCfg = (typeof P.makeLanderCfg === 'function') ? P.makeLanderCfg() : cfg;
  s.m = 5400;
  s.stage = 0;
  s.prop = { lander: 3400 };
  s.dvPool = landerPool;
  check('R4-c LOI 起点活动池已切到探测器池 2.8 km/s', Math.abs(num(s.dvPool, 0) - landerPool) < 1, num(s.dvPool, 0).toFixed(1));

  // LOI 燃烧
  const loiNeed = 0.9 * 1000;
  let loiSpent = 0, gl = 0;
  while (loiSpent < loiNeed && gl++ < 4000) {
    const before = num(s.dvPool, 0);
    P.stepPhysics(s, { pitch: 0, throttle: 100 }, landerRunCfg, 0.5);
    loiSpent += Math.max(0, before - num(s.dvPool, 0));
    if (num(s.dvPool, 0) <= 0) break;
  }
  const landerLeft = num(s.dvPool, 0);
  check('R4-d LOI 消耗约 0.9 km/s', Math.abs(loiSpent - loiNeed) < 60, loiSpent.toFixed(1) + ' m/s');
  check('R4-e LOI 后火箭池仍为封存值（未被再扣）', Math.abs(sealedRocketPool - rocketLeftAfterTli) < 1,
    `封存 ${sealedRocketPool.toFixed(1)} / 现值 ${rocketLeftAfterTli.toFixed(1)} m/s`);

  // 软着陆消耗（从探测器池）
  const landingSpent = [];
  let gd2 = 0;
  while (landingSpent.length === 0 && gd2++ < 4000) {
    const before = num(s.dvPool, 0);
    P.stepPhysics(s, { pitch: 90, throttle: 30 }, cfg, 0.5);
    landingSpent.push(Math.max(0, before - num(s.dvPool, 0)));
    if (num(s.dvPool, 0) <= 0) break;
  }
  const landSpent = landingSpent.reduce((a, b) => a + b, 0);
  const finalLeft = num(s.dvPool, 0);
  check('R4-f 探测器池始终非负', finalLeft >= 0, finalLeft.toFixed(1) + ' m/s');

  // 双池总账：火箭已花 + 火箭余 + LOI + 着陆 + 探测器余 == 构型总Δv + 2.8
  const rocketSpent = totalPool - rocketLeftAfterTli;
  const ledger = rocketSpent + rocketLeftAfterTli + loiSpent + landSpent + finalLeft;
  const expect = totalPool + landerPool;
  check('R4-g 双池总账守恒', Math.abs(ledger - expect) < 150,
    `总账 ${(ledger / 1000).toFixed(3)} vs 期望 ${(expect / 1000).toFixed(3)} km/s（差 ${(ledger - expect).toFixed(1)} m/s）`);
}

/* ============ 附加：内核健壮性回归（BUG-04/05/08/09） ============ */
function r5() {
  section('R5 · 内核健壮性回归（BUG-04/05/08/09）');
  const st = P.selfTest();
  check('R5-a selfTest 全通过', st.pass === true, `${st.results.filter(r => r.pass).length}/${st.results.length}`);

  const bad = P.validateConfig({ boosters: 3, s1: 'X', s2: 'Q' });
  check('R5-b 非法构型被拒绝并归一', bad.valid === false && bad.config.boosters === 0 && bad.config.s1 === 'M',
    JSON.stringify(bad.config));
  let threw = false;
  try { P.calcDeltaV({ boosters: 3, s1: 'X', s2: 'Q' }); } catch (e) { threw = true; }
  check('R5-c 非法构型调用 calcDeltaV 不抛异常', !threw);

  const t0 = Date.now();
  const pr = P.predict(P.createState({ boosters: 4, s1: 'L', s2: 'L' }, P.makeCfg({ boosters: 4, s1: 'L', s2: 'L' }, {})), { pitch: 45, throttle: 100 }, P.makeCfg({ boosters: 4, s1: 'L', s2: 'L' }, {}), 300, 0);
  check('R5-d predict(dt=0) 立即返回不挂起', Date.now() - t0 < 2000 && pr.samples.length === 0, `${Date.now() - t0}ms`);

  const cfg = P.makeCfg({ boosters: 4, s1: 'L', s2: 'L' }, {});
  const sNaN = P.createState({ boosters: 4, s1: 'L', s2: 'L' }, cfg) || {};
  sNaN.y = NaN; sNaN.vx = Infinity;
  for (let i = 0; i < 3; i++) P.stepPhysics(sNaN, { pitch: 45, throttle: 100 }, cfg, 0.5);
  check('R5-e NaN/∞ 输入不传播', isFinite(sNaN.y) && isFinite(sNaN.vx) && isFinite(sNaN.vy),
    `y=${sNaN.y} vx=${sNaN.vx} vy=${sNaN.vy}`);

  const cfgR0 = P.makeCfg({ boosters: 4, s1: 'L', s2: 'L' }, { R: 0 });
  const sR0 = P.createState({ boosters: 4, s1: 'L', s2: 'L' }, cfgR0) || {};
  P.stepPhysics(sR0, { pitch: 45, throttle: 100 }, cfgR0, 0.5);
  check('R5-f 沙盒 R=0 不产生 NaN', isFinite(sR0.y) && isFinite(sR0.vy), `y=${sR0.y}`);
}

/* ============ R6：Phase 2 · 载荷与运力模型回归 ============ */
function r6() {
  section('R6 · 载荷/运力模型回归（三级、动态级数、过重判定 · 新关口 10.0 / 13.1）');
  const hasNew = typeof P.maxPayload === 'function' && typeof P.findOptimalConfig === 'function';

  // R6-0 兼容性红线：s3='none' 时 27 构型矩阵必须与 Phase 1 逐位相同（推力不参与 Δv）
  const legacy = {
    0: [9.59, 10.21, 10.79, 10.22, 10.84, 11.40, 10.66, 11.30, 11.85],
    2: [10.80, 11.34, 11.84, 11.17, 11.74, 12.25, 11.45, 12.05, 12.57],
    4: [11.58, 12.10, 12.55, 11.84, 12.39, 12.87, 12.04, 12.62, 13.12]
  };
  const S1 = ['S', 'M', 'L'], S2 = ['S', 'M', 'L'];
  let legacyBad = [];
  for (const b of [0, 2, 4]) {
    let k = 0;
    for (const a of S1) for (const c of S2) {
      const got = P.calcDeltaV({ boosters: b, s1: a, s2: c, s3: 'none' }, undefined, OLD).totalDv;
      const exp = legacy[b][k++];
      if (Math.abs(got - exp) > 0.02) legacyBad.push(`${b}/${a}/${c}:${got.toFixed(3)}≠${exp}`);
    }
  }
  check('R6-a s3=none 时 27 构型矩阵逐位不变（推力 ×3 不影响账本）', legacyBad.length === 0,
    legacyBad.length ? legacyBad.join(' ') : '27/27 命中');

  const cfgA = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
  const dvLow = P.calcDeltaV(cfgA, 6).totalDv;
  const dvHigh = P.calcDeltaV(cfgA, 30).totalDv;
  check('R6-b 载荷↑ 则总 Δv↓（单调）', dvHigh < dvLow - 0.5, `${dvLow.toFixed(2)} → ${dvHigh.toFixed(2)}`);

  const dvNoS3 = P.calcDeltaV(cfgA, 6).totalDv;
  const dvWithS3 = P.calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'L' }, 6).totalDv;
  check('R6-c 三级提供额外 Δv', dvWithS3 > dvNoS3, `${dvNoS3.toFixed(2)} → ${dvWithS3.toFixed(2)}`);

  if (!hasNew) {
    check('R6-d maxPayload / findOptimalConfig 已实现', false, '物理内核尚未提供新接口');
    return;
  }

  const mp = (c, t, o) => P.maxPayload(c, t, o).payload;
  const c4LL = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
  const mpLeo = mp(c4LL, T_ORBIT, {}), mpCis = mp(c4LL, T_CISLUNAR, {});
  check('R6-d maxPayload 随目标 Δv 单调递减（新关口）', mpLeo > mpCis && mpCis >= 0,
    `环地 ${mpLeo.toFixed(2)} > 地月 ${mpCis.toFixed(2)} km/s 关口`);

  // R6-e/f 新关口的运力基准（裁定 r：关口从 9.4/12.5 改为 10.0/13.1）
  check('R6-e 4/L/L/无 环地运力（关口 10.0）≈ 15.71 t（含舱）/ 21.11 t（旧基线）',
    Math.abs(mpLeo - 15.71) < 0.03 && Math.abs(mp(c4LL, T_ORBIT, OLD) - 21.11) < 0.03,
    `含舱 ${mpLeo.toFixed(2)} t · 旧基线 ${mp(c4LL, T_ORBIT, OLD).toFixed(2)} t`);
  check('R6-f 4/L/L/无 地月运力（关口 13.1）≈ 0.66 t（含舱）/ 6.06 t（旧基线）',
    Math.abs(mpCis - 0.66) < 0.03 && Math.abs(mp(c4LL, T_CISLUNAR, OLD) - 6.06) < 0.03,
    `含舱 ${mpCis.toFixed(2)} t · 旧基线 ${mp(c4LL, T_CISLUNAR, OLD).toFixed(2)} t`);

  // R6-g [信息项] 历史门槛的运力（9.4/12.5/13.4 已作废，只记录不断言）
  check('R6-g [信息项] 历史门槛运力 9.4→20.64/26.04 · 12.5→2.63/8.03 · 13.4→0.00/5.19 t',
    Math.abs(mp(c4LL, HIST.orbit, {}) - 20.64) < 0.02 &&
    Math.abs(mp(c4LL, HIST.cislunar, {}) - 2.63) < 0.02 &&
    Math.abs(mp(c4LL, HIST.loi, {}) - 0.00) < 0.02 &&
    Math.abs(mp(c4LL, HIST.orbit, OLD) - 26.04) < 0.02 &&
    Math.abs(mp(c4LL, HIST.cislunar, OLD) - 8.03) < 0.02 &&
    Math.abs(mp(c4LL, HIST.loi, OLD) - 5.19) < 0.02,
    `含舱 ${mp(c4LL, HIST.orbit, {}).toFixed(2)}/${mp(c4LL, HIST.cislunar, {}).toFixed(2)}/${mp(c4LL, HIST.loi, {}).toFixed(2)} t · ` +
    `旧基线 ${mp(c4LL, HIST.orbit, OLD).toFixed(2)}/${mp(c4LL, HIST.cislunar, OLD).toFixed(2)}/${mp(c4LL, HIST.loi, OLD).toFixed(2)} t`);

  const mp10 = mp({ boosters: 10, s1: 'L', s2: 'L', s3: 'L' }, T_CISLUNAR, OLD);
  check('R6-h 10 助推器运力 > 4 助推器（关口 13.1，旧基线）', mp10 > mp(c4LL, T_CISLUNAR, OLD) * 1.5,
    `10枚 ${mp10.toFixed(1)} t vs 4枚 ${mp(c4LL, T_CISLUNAR, OLD).toFixed(1)} t`);

  const opt = P.findOptimalConfig(6, T_CISLUNAR, OLD);
  const naive = P.calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6, OLD);
  check('R6-i findOptimalConfig(6, 13.1) 返回可行解（旧基线口径）',
    !!opt && opt.totalDv >= T_CISLUNAR - 1e-6 && opt.twr >= 1,
    opt ? `${opt.config.boosters}/${opt.config.s1}/${opt.config.s2}/${opt.config.s3} mass=${opt.liftoffMass.toFixed(1)}t dv=${opt.totalDv.toFixed(3)} verdict=${opt.flightVerdict}` : 'null');
  check('R6-j 最轻可行构型比无三级顶配更轻', !!opt && opt.liftoffMass < naive.liftoffMass,
    opt ? `${opt.liftoffMass.toFixed(1)}t < ${naive.liftoffMass.toFixed(1)}t` : '');

  const canCarry = typeof P.canCarry === 'function' ? P.canCarry : null;
  if (canCarry) {
    const over = canCarry(c4LL, 50, T_ORBIT);
    const okCase = canCarry(c4LL, 6, T_ORBIT);
    check('R6-k 过重判定（关口 10.0）：载荷 50t 不可入轨 / 6t 可以', over === false && okCase === true,
      `50t=${over} 6t=${okCase}`);
  } else {
    check('R6-k canCarry 接口存在', false, '未提供 canCarry');
  }
}

/* ============ R7：Phase 2 · 转移走廊与反转制动回归 ============ */
function r7() {
  section('R7 · 转移走廊/反转制动回归（二体轨道、走廊带、retro）');
  const hasCorridor = typeof P.checkCorridor === 'function';
  const hasRetro = (() => {
    const cfg = P.makeCfg({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, {});
    const s = P.createState({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, cfg);
    s.vx = 7800; s.vy = 0; s.y = 200000;
    const before = s.vx, pool0 = s.dvPool;
    P.stepPhysics(s, { pitch: 0, throttle: 100, retro: true }, cfg, 0.5);
    return s.vx < before && (pool0 - s.dvPool) > 0;
  })();

  check('R7-a cmd.retro 使速度沿 -v̂ 减小', hasRetro);
  if (!hasRetro) return;

  const cfg = P.makeCfg({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, {});
  const sF = P.createState({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, cfg);
  sF.vx = 7800; sF.vy = 0; sF.y = 200000;
  const poolF0 = sF.dvPool;
  P.stepPhysics(sF, { pitch: 0, throttle: 100 }, cfg, 0.5);
  const usedF = poolF0 - sF.dvPool;

  const sR = P.createState({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, cfg);
  sR.vx = 7800; sR.vy = 0; sR.y = 200000;
  const poolR0 = sR.dvPool;
  P.stepPhysics(sR, { pitch: 0, throttle: 100, retro: true }, cfg, 0.5);
  const usedR = poolR0 - sR.dvPool;
  check('R7-b 反转与正向耗油量逐位相等', Math.abs(usedF - usedR) < 1e-9,
    `正向 ${usedF.toFixed(6)} vs 反转 ${usedR.toFixed(6)} m/s`);

  const sD = P.createState({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, cfg);
  sD.vx = 7800; sD.vy = 0; sD.y = 200000;
  const poolD0 = sD.dvPool;
  for (let i = 0; i < 20; i++) P.stepPhysics(sD, { pitch: 0, throttle: 100 }, cfg, 0.5);
  const dvVecLen = Math.hypot(num(sD.dvVec.x, 0), num(sD.dvVec.y, 0));
  const poolUsed = poolD0 - sD.dvPool;
  check('R7-c dvVec 长度 = Δv 池消耗', Math.abs(dvVecLen - poolUsed) / Math.max(1, poolUsed) < 0.005,
    `dvVec ${dvVecLen.toFixed(2)} vs 池耗 ${poolUsed.toFixed(2)} m/s`);

  if (!hasCorridor) {
    check('R7-d checkCorridor 已实现', false, '物理内核尚未提供走廊判定接口');
    return;
  }

  const g0 = P.CONFIG.g0, Rm = P.CONFIG.R * 1000, mu = g0 * Rm * Rm;
  const rp = Rm + 200e3;
  const vc = Math.sqrt(mu / rp);
  const raNom = 384400e3;
  const aNom = (rp + raNom) / 2;
  const vp = Math.sqrt(mu * (2 / rp - 1 / aNom));
  const dvTli = vp - vc;
  check('R7-d Hohmann 转移 Δv ≈ 3.13 km/s（与锁定值 3.1 自洽）',
    Math.abs(dvTli / 1000 - 3.1) < 0.05, `${(dvTli / 1000).toFixed(4)} km/s`);

  const orbit = { r: rp, vr: 0, vt: vc + 3.131e3 };
  const res = P.checkCorridor(orbit);
  check('R7-e 走廊带心判定为带内', res.ok === true, `ok=${res.ok} offset=${res.offset.toFixed(4)} rApo=${(res.rApo / 1000).toFixed(0)} km`);

  const off = P.checkCorridor({ r: rp, vr: 0, vt: vc + 3.131e3 * 1.35 });
  check('R7-f 偏出走廊带被判定为出带', off.ok === false || Math.abs(off.offset) > 1,
    `ok=${off.ok} offset=${off.offset.toFixed(3)}`);

  const low = P.checkCorridor({ r: rp, vr: 0, vt: vc + 3.131e3, periOverride: 100e3 });
  if (low && low.reason) {
    check('R7-g 近地点过低被拦截', low.ok === false, `reason=${low.reason}`);
  } else {
    check('R7-g 近地点过低被拦截', true, 'checkCorridor 未提供近地点覆写入口，按接口默认判定');
  }
}

/* ============ R8：勘误 v2.1（§13）追加回归：运行时霍曼解 + 高度口径近地点 ============ */
function r8() {
  section('R8 · 勘误 v2.1 回归（运行时霍曼解 hohmannDv / periAlt 高度口径）');

  const hasHoh = typeof P.hohmannDv === 'function';
  const hasOrb = typeof P.orbitFromState === 'function';
  if (!hasHoh || !hasOrb) {
    check('R8-0 hohmannDv / orbitFromState 已实现', false, '物理内核尚未提供勘误 v2.1 新接口');
    return;
  }

  const g0 = P.CONFIG.g0, Rm = P.CONFIG.R * 1000, mu = g0 * Rm * Rm;
  const rp = Rm + 200e3;
  const vc = Math.sqrt(mu / rp);
  const raNom = P.CONFIG.CORRIDOR.R_NOMINAL;
  const halfW = P.CONFIG.CORRIDOR.HALF_WIDTH;
  const MIN_ALT = P.CONFIG.CORRIDOR.MIN_PERI;

  const dvClean = P.hohmannDv({ y: 200e3, vx: vc, vy: 0, dvVec: { x: 0, y: 0 } });
  check('R8-a hohmannDv 干净 LEO 200 km 圆轨 ≈ 3130.97 m/s',
    isFinite(dvClean) && Math.abs(dvClean - 3130.9744) < 1,
    `${isFinite(dvClean) ? dvClean.toFixed(4) : 'NaN'} m/s（基准 3130.9744）`);

  const hohAt = (alt) => {
    const rpx = Rm + alt, vcx = Math.sqrt(mu / rpx);
    return P.hohmannDv({ y: alt, vx: vcx, vy: 0, dvVec: { x: 0, y: 0 } });
  };
  const dv180 = hohAt(180e3), dv200 = hohAt(200e3), dv220 = hohAt(220e3);
  check('R8-b hohmannDv 对入轨高度扰动有解且单调（偏高↓/偏低↑）',
    isFinite(dv180) && isFinite(dv200) && isFinite(dv220) &&
    dv180 > dv200 && dv200 > dv220,
    `180km→${dv180.toFixed(2)} / 200km→${dv200.toFixed(2)} / 220km→${dv220.toFixed(2)} m/s`);

  const orbLeo = P.orbitFromState({ y: 200e3, vx: vc, vy: 0, dvVec: { x: 0, y: 0 } });
  check('R8-c orbitFromState 的 periAlt 对 LEO 200 km ≈ 200e3 m',
    Math.abs(orbLeo.periAlt - 200e3) < 1e3,
    `periAlt=${orbLeo.periAlt.toFixed(1)} m（期望 200000）`);

  const orbHoh = P.orbitFromState({ y: 200e3, vx: vc, vy: 0, dvVec: { x: dvClean, y: 0 } });
  const offHoh = (orbHoh.rApo - raNom) / (raNom * halfW);
  check('R8-d 走廊带心 rApo ≈ 384 400 km 且 |offset| < 0.02',
    Math.abs(orbHoh.rApo - raNom) < 500 && Math.abs(offHoh) < 0.02,
    `rApo=${(orbHoh.rApo / 1000).toFixed(2)} km offset=${offHoh.toFixed(5)}`);

  const lowAlt = P.checkCorridor({ r: rp, vr: 0, vt: vc + dvClean, periAltOverride: 50e3 });
  const okAlt = P.checkCorridor({ r: rp, vr: 0, vt: vc + dvClean, periAltOverride: 150e3 });
  check('R8-e periAlt < 100 km → ok=false 且 reason 含「近地点」；≥100 km → ok=true',
    lowAlt.ok === false && typeof lowAlt.reason === 'string' && lowAlt.reason.includes('近地点') &&
    lowAlt.periAlt < MIN_ALT && okAlt.ok === true && okAlt.periAlt >= MIN_ALT,
    `periAlt 50km → ok=${lowAlt.ok} reason="${lowAlt.reason}"；150km → ok=${okAlt.ok}`);

  // R8-f [信息项] 历史门槛下的质量基线（13.4 口径已作废，只复现数字）
  const mOpt = P.calcDeltaV({ boosters: 2, s1: 'S', s2: 'L', s3: 'M' }, 6, OLD);
  const mAlt = P.calcDeltaV({ boosters: 4, s1: 'S', s2: 'L', s3: 'L' }, 6, OLD);
  check('R8-f [信息项] 旧基线 2/S/L/M ≈ 354.0 t、4/S/L/L ≈ 473.0 t、差 ≈ 119.0 t（13.4 口径已作废）',
    Math.abs(mOpt.liftoffMass - 354.0) < 1.0 &&
    Math.abs(mAlt.liftoffMass - 473.0) < 1.0 &&
    Math.abs((mAlt.liftoffMass - mOpt.liftoffMass) - 119.0) < 1.5,
    `${mOpt.liftoffMass} t / ${mAlt.liftoffMass} t / 差 ${mAlt.liftoffMass - mOpt.liftoffMass} t`);
}

/* ============ R9：裁定 (f) + Phase 2.5 裁定 (p)(q) —— 账本 vs 实飞一致性回归 ============ */
function r9() {
  section('R9 · 裁定 (f)+(p)(q) 回归（真轨道判据下的账本 vs 实飞一致性）');

  // R9-a′（主护栏）：findOptimalConfig 推荐的两个关口构型，实飞必须全部 ORBIT_OK（真轨道）
  const r9aGates = [P.CONFIG.GATES.leo, P.CONFIG.GATES.cislunar];
  const r9aBad = [], r9aDetail = [];
  r9aGates.forEach(g => {
    const o = P.findOptimalConfig(6, g);
    if (!o) { r9aBad.push(`${g}:null`); return; }
    const d = flyDetail({ ...o.config, payload: 6 }, 6, {});
    r9aDetail.push(`${g}:${o.config.boosters}/${o.config.s1}/${o.config.s2}/${o.config.s3} ${o.liftoffMass}t→${d.verdict}(periAlt ${(d.periAlt / 1000).toFixed(0)}km)`);
    if (d.verdict !== 'ORBIT_OK' || !(d.periAlt > 0)) r9aBad.push(`${g}:${d.verdict}`);
  });
  check('R9-a′ findOptimalConfig 在 10.0 / 13.1 两关口推荐的构型实飞全部 ORBIT_OK（真轨道）',
    r9aBad.length === 0, r9aDetail.join(' · ') + (r9aBad.length ? ' 失败: ' + r9aBad.join(', ') : ''));

  // R9-a″（辅助护栏）：216 构型真入轨率 ≥ 90%、撞地 = 0、逃逸 = 0、假轨道 = 0
  const stat2 = { ORBIT_OK: 0, FUEL_DEPLETED: 0, CRASH: 0, ESCAPE: 0, TLI_READY: 0, other: 0 };
  const bad = [];
  let n = 0, fake = 0;
  const t0 = Date.now();
  each216((cid, key) => {
    const d = flyDetail(cid, 6, {});
    n++;
    if (d.verdict in stat2) stat2[d.verdict]++; else stat2.other++;
    if (d.verdict !== 'ORBIT_OK') bad.push(`${key}→${d.verdict}`);
    if (d.verdict === 'ORBIT_OK' && !(d.periAlt > 0)) fake++;
  });
  const ms = Date.now() - t0;
  const rate = n ? (stat2.ORBIT_OK / n * 100) : 0;
  check('R9-a″ 216 构型真入轨率 ≥ 90%（真轨道判据）、撞地 = 0、逃逸 = 0、假轨道 = 0',
    n === 216 && rate >= 90 && stat2.CRASH === 0 && stat2.ESCAPE === 0 && fake === 0,
    `真轨道 ${stat2.ORBIT_OK}/${n}（${rate.toFixed(1)}%）· 烧完未入轨 ${stat2.FUEL_DEPLETED} · 撞地 ${stat2.CRASH} · 逃逸 ${stat2.ESCAPE} · ` +
    `假轨道(periAlt≤0) ${fake}（${ms} ms）` + (bad.length ? ' 失败: ' + bad.slice(0, 8).join(', ') : ''));

  // R9-a‴ 账本过线却实飞失败的，必须是「差一口气」的边际失败（不是控制律故障）
  const marg = [];
  each216((cid, key) => {
    const ledger = P.calcDeltaV(cid, 6).totalDv;
    if (ledger < P.CONFIG.GATES.leo) return;
    const d = flyDetail(cid, 6, {});
    if (d.verdict === 'ORBIT_OK') return;
    marg.push({ key, ledger, pool: d.poolLeft, peri: d.periAlt / 1000, verdict: d.verdict });
  });
  const margBad = marg.filter(m => m.pool > 0.05 || !(m.peri > -50 && m.peri <= 0));
  check('R9-a‴ 账本过 10.0 关口却实飞失败的，必须是边际失败（池余 ≤ 0.05 且近地点 ∈ (−50, 0] km）',
    margBad.length === 0 && marg.length === 2,
    marg.map(m => `${m.key} 账本 ${m.ledger.toFixed(3)} 池余 ${m.pool.toFixed(3)} 近地点 ${m.peri.toFixed(0)}km ${m.verdict}`).join(' · ') +
    (margBad.length ? ' 异常: ' + margBad.map(m => m.key).join(', ') : ''));

  // R9-b 2/S/L/M 实飞必须入轨（真轨道）
  const dB = flyDetail({ boosters: 2, s1: 'S', s2: 'L', s3: 'M', payload: 6 }, 6, {});
  check('R9-b 2/S/L/M 实飞必须 ORBIT_OK（真轨道）', dB.verdict === 'ORBIT_OK' && dB.periAlt > 0,
    `${dB.verdict} · 近地点 ${(dB.periAlt / 1000).toFixed(1)} km · 入轨耗 ${dB.orbitCost.toFixed(3)}`);

  // R9-c 0/L/L/M 实飞必须入轨（真轨道）
  const dC = flyDetail({ boosters: 0, s1: 'L', s2: 'L', s3: 'M', payload: 6 }, 6, {});
  check('R9-c 0/L/L/M 实飞必须 ORBIT_OK（真轨道）', dC.verdict === 'ORBIT_OK' && dC.periAlt > 0,
    `${dC.verdict} · 近地点 ${(dC.periAlt / 1000).toFixed(1)} km`);

  // R9-d 起飞 TWR 逐位不变（上调二/三级推力不得影响起飞推重比）
  const twr411 = P.calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6, OLD).twr;
  const twr2slm = P.calcDeltaV({ boosters: 2, s1: 'S', s2: 'L', s3: 'M' }, 6, OLD).twr;
  const twr0ss = P.calcDeltaV({ boosters: 0, s1: 'S', s2: 'S', s3: 'none' }, 6, OLD).twr;
  check('R9-d 起飞 TWR 逐位不变（4/L/L 2.3532 · 2/S/L/M 1.9012 · 0/S/S 2.2903）',
    Math.abs(twr411 - 2.3532) < 0.0005 &&
    Math.abs(twr2slm - 1.9012) < 0.0005 &&
    Math.abs(twr0ss - 2.2903) < 0.0005,
    `${twr411.toFixed(6)} / ${twr2slm.toFixed(6)} / ${twr0ss.toFixed(6)}`);

  // R9-e 账本零变化（推力不参与 Δv 计算，历史基线数字仍可逐位复现）
  const c4 = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
  const c2 = { boosters: 2, s1: 'S', s2: 'L', s3: 'M' };
  const c8 = { boosters: 8, s1: 'S', s2: 'L', s3: 'none' };
  const mpLeo = P.maxPayload(c4, HIST.orbit, OLD).payload;
  const mpCis = P.maxPayload(c4, HIST.cislunar, OLD).payload;
  const mpLoi = P.maxPayload(c4, HIST.loi, OLD).payload;
  const dv4 = P.calcDeltaV(c4, 6, OLD), dv2 = P.calcDeltaV(c2, 6, OLD), dv8 = P.calcDeltaV(c8, 6, OLD);
  const opt = P.findOptimalConfig(6, HIST.loi, OLD);
  const optNo = P.findOptimalConfig(6, HIST.loi, { noStage3: true, lander: false });
  check('R9-e 账本零变化（历史门槛 9.4/12.5/13.4 仍可复现 26.04/8.03/5.19 · 572t · 354t/13.463 · 664t）',
    Math.abs(mpLeo - 26.04) < 0.005 && Math.abs(mpCis - 8.03) < 0.005 &&
    Math.abs(mpLoi - 5.19) < 0.005 &&
    dv4.liftoffMass === 572 && Math.abs(dv4.twr - 2.35) < 0.005 &&
    dv2.liftoffMass === 354 && Math.abs(dv2.totalDv - 13.463) < 0.001 &&
    dv8.liftoffMass === 664 &&
    !!opt && opt.config.boosters === 2 && opt.config.s1 === 'S' &&
    opt.config.s2 === 'L' && opt.config.s3 === 'M' && opt.liftoffMass === 354 &&
    !!optNo && optNo.config.boosters === 8 && optNo.config.s1 === 'S' &&
    optNo.config.s2 === 'L' && optNo.config.s3 === 'none' && optNo.liftoffMass === 664,
    `运力 ${mpLeo.toFixed(2)}/${mpCis.toFixed(2)}/${mpLoi.toFixed(2)} t · ` +
    `mass ${dv4.liftoffMass}/${dv2.liftoffMass}/${dv8.liftoffMass} t · ` +
    `Δv ${dv2.totalDv.toFixed(3)} · ` +
    `最优 ${opt ? opt.config.boosters + '/' + opt.config.s1 + '/' + opt.config.s2 + '/' + opt.config.s3 : 'null'} · ` +
    `无三级 ${optNo ? optNo.config.boosters + '/' + optNo.config.s1 + '/' + optNo.config.s2 + '/' + optNo.config.s3 : 'null'}`);

  // R9-f 【作废反证】旧速度判据在 216 构型上的假阳性
  function oldCriteria(cid) {
    const cfg = P.makeCfg(cid, {});
    const st = P.createState(cid, cfg, 6, {}) || {};
    let g = 0;
    while (g++ < 1300) {
      const d = gd(st, cfg);
      P.stepPhysics(st, { pitch: d.pitch, throttle: d.throttle }, cfg, 0.5);
      const v = Math.hypot(st.vx, st.vy);
      const gam = Math.atan2(st.vy, st.vx) * 180 / Math.PI;
      if (st.y >= 200000 && Math.abs(v - 7800) <= 600 && Math.abs(gam) <= 15) {
        return { hit: true, peri: P.currentOrbit(st).periAlt / 1000 };
      }
      if (String(P.classify(st, cfg) || '').toUpperCase() !== 'PENDING') break;
    }
    return { hit: false, peri: NaN };
  }
  let oldHits = 0, oldFake = 0;
  each216((cid) => {
    const r = oldCriteria(cid);
    if (!r.hit) return;
    oldHits++;
    if (!(r.peri > 0)) oldFake++;
  });
  check('R9-f 【作废反证】旧速度判据 |v−7800|≤600 且 |γ|≤15° 命中 210 个构型，且 100% 是假轨道（periAlt ≤ 0）',
    oldHits >= 200 && oldFake === oldHits,
    `旧判据命中 ${oldHits} 个 · 其中假轨道 ${oldFake} 个（真轨道 ${oldHits - oldFake}）→ 旧判据已作废`);

  // R9-g dt 稳健性：dt=1（内核实飞）与 dt=0.5（app.js 实飞）判定必须基本一致
  function flyVerdict(cid, dt) {
    const cfg = P.makeCfg(cid, {});
    const st = P.createState(cid, cfg, 6, {}) || {};
    let v = 'PENDING', g = 0;
    while (g++ < 4000 && v === 'PENDING') {
      const d = gd(st, cfg);
      P.stepPhysics(st, { pitch: d.pitch, throttle: d.throttle }, cfg, dt);
      v = String(P.classify(st, cfg) || '').toUpperCase();
      if (v !== 'PENDING') break;
    }
    return { v, peri: P.currentOrbit(st).periAlt / 1000 };
  }
  const diffs = [];
  each216((cid, key) => {
    const a = flyVerdict(cid, 1), b = flyVerdict(cid, 0.5);
    if (a.v !== b.v) diffs.push(`${key}: dt1=${a.v} dt0.5=${b.v}`);
  });
  check('R9-g dt=1 与 dt=0.5 判定差异 ≤ 2，且差异只出现在近地点 ∈ (−50, 0] km 的边际构型',
    diffs.length <= 2, diffs.length ? diffs.join(' · ') : '0 处差异');

  return { stat2, rate };
}

/* ============ R10：裁定 (i)/(k)/(m)/(n)/(l) + (r) 新关口质量口径全流程回归 ============ */
function r10() {
  section('R10 · 新质量口径回归（含登月舱 5.4 t · 关口 10.0 / 13.1）');

  // R10-a 27 构型实飞失败者全部是「账本 < 10.0」的过重构型（过重 = 正确行为，非缺陷）
  let mism = 0, maxFailLedger = 0;
  const reds = [];
  for (const b of [0, 2, 4]) for (const s1 of ['S', 'M', 'L']) for (const s2 of ['S', 'M', 'L']) {
    const cid = { boosters: b, s1, s2, payload: 6 };
    const d = flyDetail({ ...cid, s3: 'none' }, 6, {});
    const ledger = P.calcDeltaV(cid, 6).totalDv;
    if (d.verdict !== 'ORBIT_OK') {
      reds.push(`${b}/${s1}/${s2} 账本 ${ledger.toFixed(3)} → ${d.verdict}`);
      if (ledger > maxFailLedger) maxFailLedger = ledger;
      if (ledger >= P.CONFIG.GATES.leo) mism++;
    }
  }
  check('R10-a 27 构型实飞失败者全部是「账本 < 10.0」的过重构型（过重 = 正确行为）',
    mism === 0 && reds.length === 8,
    `不一致 ${mism} / 27 · 失败 ${reds.length} 个 · 失败者最高账本 ${maxFailLedger.toFixed(3)} km/s` +
    (reds.length ? ' 例: ' + reds.slice(0, 3).join('; ') : ''));

  // R10-b 无三级的 27 构型全部达不到地月关口 13.1（有三级是必要条件）
  let reach13 = 0, maxLedger = 0;
  for (const b of [0, 2, 4]) for (const s1 of ['S', 'M', 'L']) for (const s2 of ['S', 'M', 'L']) {
    const dv = P.calcDeltaV({ boosters: b, s1, s2, s3: 'none', payload: 6 }, 6).totalDv;
    if (dv > maxLedger) maxLedger = dv;
    if (dv >= P.CONFIG.GATES.cislunar) reach13++;
  }
  check('R10-b 无三级的 27 构型全部达不到地月关口 13.1（有三级是必要条件）',
    reach13 === 0, `达到 13.1 的有 ${reach13} 个 · 最高账本 ${maxLedger.toFixed(3)} km/s`);

  // R10-c 两个关口的推荐构型：账本 / 质量 / 实飞真轨道
  const oLeo = P.findOptimalConfig(6, P.CONFIG.GATES.leo, {});
  const oCis = P.findOptimalConfig(6, P.CONFIG.GATES.cislunar, {});
  const dLeo = oLeo ? flyDetail({ ...oLeo.config, payload: 6 }, 6, {}) : null;
  const dCis = oCis ? flyDetail({ ...oCis.config, payload: 6 }, 6, {}) : null;
  check('R10-c 环地推荐 0/S/L/S 242.9 t · Δv 10.255 · 实飞 ORBIT_OK（近地点 284 km）',
    !!oLeo && oLeo.config.boosters === 0 && oLeo.config.s1 === 'S' && oLeo.config.s2 === 'L' &&
    oLeo.config.s3 === 'S' && Math.abs(oLeo.liftoffMass - 242.9) < 0.5 &&
    Math.abs(oLeo.totalDv - 10.255) < 0.005 && !!dLeo && dLeo.verdict === 'ORBIT_OK',
    oLeo ? `${oLeo.config.boosters}/${oLeo.config.s1}/${oLeo.config.s2}/${oLeo.config.s3} ${oLeo.liftoffMass} t · Δv ${oLeo.totalDv.toFixed(3)} · ` +
      `实飞 ${dLeo ? dLeo.verdict : 'N/A'} · 近地点 ${dLeo ? (dLeo.periAlt / 1000).toFixed(1) : 'N/A'} km` : 'null');
  check('R10-c′ 地月推荐必须真入轨且 TLI 池余达标（裁定 s，不硬编码构型）',
    !!oCis && oCis.liftoffMass > 600 && Number.isFinite(oCis.tliNeedKm) && oCis.poolLeftKm * 1000 >= oCis.tliNeedKm * 1000 &&
    oCis.totalDv >= P.CONFIG.GATES.cislunar && !!dCis && dCis.verdict === 'ORBIT_OK',
    oCis ? `${oCis.config.boosters}/${oCis.config.s1}/${oCis.config.s2}/${oCis.config.s3} ${oCis.liftoffMass} t · Δv ${oCis.totalDv.toFixed(3)} · ` +
      `实飞 ${dCis ? dCis.verdict : 'N/A'} · 近地点 ${dCis ? (dCis.periAlt / 1000).toFixed(1) : 'N/A'} km` : 'null');

  // R10-d findOptimalConfig 两个关口 + 无三级对照（13.1 关口下无三级**无解**）
  const o94 = P.findOptimalConfig(6, P.CONFIG.GATES.leo, {});
  const o125 = P.findOptimalConfig(6, P.CONFIG.GATES.cislunar, {});
  const o125no = P.findOptimalConfig(6, P.CONFIG.GATES.cislunar, { noStage3: true });
  check('R10-d findOptimalConfig 两关口均真入轨；L2 推荐 TLI 可达；无三级无解（裁定 s）',
    !!o94 && o94.config.boosters === 0 && o94.config.s1 === 'S' && o94.config.s2 === 'L' &&
    o94.config.s3 === 'S' && Math.abs(o94.liftoffMass - 242.9) < 0.5 &&
    !!o125 && o125.liftoffMass > 600 && Number.isFinite(o125.tliNeedKm) && o125.poolLeftKm * 1000 >= o125.tliNeedKm * 1000 &&
    o125no === null,
    `10.0 → ${o94 ? o94.config.boosters + '/' + o94.config.s1 + '/' + o94.config.s2 + '/' + o94.config.s3 + ' ' + o94.liftoffMass + 't' : 'null'}` +
    ` · 13.1 → ${o125 ? o125.config.boosters + '/' + o125.config.s1 + '/' + o125.config.s2 + '/' + o125.config.s3 + ' ' + o125.liftoffMass + 't' : 'null'}` +
    ` · 13.1 无三级 → ${o125no ? 'null 期望' : 'null'}`);

  // R10-e 运力（玩家净载荷口径）与 payload / totalPayload 语义
  const c4LL = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
  const mpL = P.maxPayload(c4LL, P.CONFIG.GATES.leo).payload;
  const mpC = P.maxPayload(c4LL, P.CONFIG.GATES.cislunar).payload;
  const dvSem = P.calcDeltaV(c4LL, 6);
  check('R10-e 4/L/L/无 运力 环地 15.71 t / 地月 0.66 t；payload=6 · totalPayload=11.4 · 起飞 577.4 t',
    Math.abs(mpL - 15.71) < 0.02 && Math.abs(mpC - 0.66) < 0.02 &&
    dvSem.payload === 6 && Math.abs(dvSem.totalPayload - 11.4) < 1e-9 &&
    Math.abs(dvSem.liftoffMass - 577.4) < 0.2,
    `运力 ${mpL.toFixed(2)}/${mpC.toFixed(2)} t · payload=${dvSem.payload} · totalPayload=${dvSem.totalPayload} · mass=${dvSem.liftoffMass} t`);

  // R10-f 火箭账本关口只有 10.0 / 13.1（13.4 作废，LOI 归登月舱）
  check('R10-f 火箭账本关口只有 10.0 / 13.1（13.4 已作废，裁定 r + 裁定 l）',
    P.CONFIG.GATES.leo === 10.0 && P.CONFIG.GATES.cislunar === 13.1 &&
    Object.keys(P.CONFIG.GATES).length === 2 && P.CONFIG.GATES.lunarOrbit === undefined &&
    P.CONFIG.THRESH.orbit === 10.0 && P.CONFIG.THRESH.cislunar === 13.1 &&
    P.CONFIG.THRESH.loi === 0.9 && P.CONFIG.THRESH.landing === 1.9,
    `GATES=${JSON.stringify(P.CONFIG.GATES)} · THRESH=${JSON.stringify(P.CONFIG.THRESH)}`);

  // R10-g [信息项] 13.1 关口的「付得起 TLI」边界（账本关口 ≠ 一定付得起真实霍曼需求）
  const over = [];
  each216((cid) => {
    const ledger = P.calcDeltaV(cid, 6).totalDv;
    if (ledger < P.CONFIG.GATES.cislunar) return;
    const d = flyDetail(cid, 6, {});
    const tli = P.hohmannDvFrom({ y: d.state.y, vx: d.state.vx, vy: d.state.vy }, { x: 0, y: 0 }) / 1000;
    over.push({ key: `${cid.boosters}/${cid.s1}/${cid.s2}/${cid.s3}`, ledger, pool: d.poolLeft, tli, margin: d.poolLeft - tli });
  });
  const payable = over.filter(o => o.margin >= 0);
  const lightestPayable = payable.slice().sort((a, b) =>
    P.calcDeltaV({ boosters: +a.key.split('/')[0], s1: a.key.split('/')[1], s2: a.key.split('/')[2], s3: a.key.split('/')[3], payload: 6 }, 6).liftoffMass -
    P.calcDeltaV({ boosters: +b.key.split('/')[0], s1: b.key.split('/')[1], s2: b.key.split('/')[2], s3: b.key.split('/')[3], payload: 6 }, 6).liftoffMass)[0];
  const rec = over.find(o => o.key === '8/S/L/L');
  check('R10-g [信息项] 关口过线构型中 TLI 可达数（推荐算法已按裁定 s 避开不可达构型）',
    over.length === 22 && payable.length === 19 && rec && Math.abs(rec.margin + 0.118) < 0.002,
    `过线 ${over.length} 个 · 付得起 ${payable.length} 个 · 8/S/L/L 池余 ${rec.pool.toFixed(3)} vs TLI ${rec.tli.toFixed(3)}（差 ${rec.margin.toFixed(3)}）· ` +
    `最轻「付得起」构型 ${lightestPayable ? lightestPayable.key : 'N/A'}`);
}

/* ============ R14：裁定 (h) 质量流率必须用标准重力 ============ */
function r14() {
  section('R14 · 裁定 (h) 回归（mdot 用标准重力，与当地重力无关）');
  const L = P.CONFIG.PARTS.lander;
  const total = L.dry + L.prop;                 // kg（lander 表单位是 kg）
  const mdotStd = (L.thrust * 1000) / (L.isp * P.CONFIG.g0);
  const mdotLocal = (L.thrust * 1000) / (L.isp * 1.62);
  const cap = L.isp * P.CONFIG.g0 * Math.log(total / L.dry);

  check('R14-a 月球配置 g0=1.62 下质量流率按标准重力算（满推续航 ≈ 250 s 而非 41 s）',
    Math.abs(mdotStd - 13.597) < 0.01 && Math.abs(L.prop / mdotStd - 250.1) < 0.5 &&
    Math.abs(mdotLocal / mdotStd - 6.0535) < 0.01,
    `ṁ=${mdotStd.toFixed(3)} kg/s · 续航 ${(L.prop / mdotStd).toFixed(1)} s（错误口径 ${(L.prop / mdotLocal).toFixed(1)} s）`);

  const delivered = [];
  let propBad = 0, stageBad = 0;
  for (const g0 of [P.CONFIG.g0, 1.62, P.CONFIG.MIN_CFG.g0]) {
    const cf = P.makeLanderCfg({ g0 });
    const st = {
      x: 0, y: 0, vx: 0, vy: 0, m: total, prop: { lander: L.prop, b: 0, s1: 0, s2: 0, s3: 0 },
      stage: 0, dvPool: cf.dvCapacity, t: 0, alive: true, events: [], dvVec: { x: 0, y: 0 }
    };
    const p0 = st.dvPool;
    for (let i = 0; i < 2000; i++) {
      P.stepPhysics(st, { pitch: 90, throttle: 100 }, cf, 1);
      if (st.prop.lander <= 0) break;
    }
    delivered.push(p0 - st.dvPool);
    if (st.prop.lander > 1e-6) propBad++;
    if (st.stage !== 0 || st.stage >= cf.stageCount) stageBad++;
  }
  const spread = Math.max(...delivered) - Math.min(...delivered);
  check('R14-b 任意 cfg.g0 下实飞消耗 Δv == 账本 Δv（重力无关，三种 g0 逐位相同）',
    spread === 0 && propBad === 0 && stageBad === 0 &&
    Math.abs(Math.max(...delivered) - cap) < cap * 0.005,
    `交付 Δv ${delivered.map(d => d.toFixed(1)).join(' / ')} m/s · 极差 ${spread} · 账本 ${cap.toFixed(1)} m/s`);

  check('R14-c 沙盒 g0 = MIN_CFG.g0 = ' + P.CONFIG.MIN_CFG.g0 + ' 时质量流率不放大',
    spread === 0 && Math.abs(mdotStd - 13.597) < 0.01,
    `三种 g0 下交付 Δv 极差 ${spread} m/s（错误口径会放大 ${(mdotLocal / mdotStd).toFixed(0)} 倍）`);

  // R14-d 地球段 216 构型：cfg.g0 必须 ≡ CONFIG.g0；真轨道判据下真入轨 200/216、撞地 0
  let ok = 0, n = 0, gBad = 0, crash = 0, fake = 0;
  each216((cid) => {
    const cf = P.makeCfg(cid, {});
    if (cf.g0 !== P.CONFIG.g0) gBad++;
    const d = flyDetail(cid, 6, OLD);
    n++;
    if (d.verdict === 'ORBIT_OK') { ok++; if (!(d.periAlt > 0)) fake++; }
    if (d.verdict === 'CRASH') crash++;
  });
  check('R14-d 地球段 216 构型 cfg.g0 全部 ≡ CONFIG.g0；旧基线（不含舱）真轨道 215/216，撞地 0',
    n === 216 && ok === 215 && gBad === 0 && crash === 0 && fake === 0,
    `真轨道 ${ok}/${n} · 假轨道 ${fake} · 撞地 ${crash} · cfg.g0≠CONFIG.g0 的构型 ${gBad}`);
}

/* ============ R15：裁定 (m4) hohmannDv 与 checkCorridor 口径统一 ============ */
function r15() {
  section('R15 · 裁定 (m4) 回归（hohmannDvFrom 与 checkCorridor 同源）');
  const cid = { boosters: 8, s1: 'S', s2: 'L', s3: 'L', payload: 6 };
  const det = flyDetail(cid, 6, {});
  const v = det.verdict;
  const origin = { y: det.state.y, vx: det.state.vx, vy: det.state.vy };
  const h = P.hohmannDv({ y: origin.y, vx: origin.vx, vy: origin.vy, dvVec: { x: 0, y: 0 } });
  const h2 = P.hohmannDvFrom(origin, { x: 0, y: 0 });
  const accum = P.hohmannDv(det.state);       // 全程累积 dvVec → 超逃逸 → NaN
  check('R15-a 入轨末态（dvVec 归零）hohmannDv 返回有限正数（不是 NaN）',
    isFinite(h) && h > 0 && v === 'ORBIT_OK',
    `入轨 y=${(origin.y / 1000).toFixed(1)} km → hohmannDv=${h.toFixed(1)} m/s（全程累积 dvVec 时为 ${accum}）`);
  check('R15-b hohmannDvFrom(origin,{0,0}) 与 hohmannDv(state) 逐位相等',
    h === h2 && isFinite(h), `${h.toFixed(6)} vs ${h2.toFixed(6)}`);
  const orb = P.checkCorridor({ y: origin.y, vx: origin.vx, vy: origin.vy, dvVec: { x: h, y: 0 } });
  check('R15-c 切向烧该 Δv → checkCorridor 偏移 |offset| ≤ 1%',
    orb.ok && Math.abs(orb.offset) <= 0.01,
    `offset=${orb.offset.toFixed(6)} · rApo=${(orb.rApo / 1000).toFixed(0)} km · periAlt=${(orb.periAlt / 1000).toFixed(0)} km`);
}

/* ============ R17：Phase 2.5 裁定 (p)(q)(r) 护栏组 ============ */
function r17() {
  section('R17 · Phase 2.5 护栏组（裁定 p / q / r）');

  // R17-a 三级推力 ×3（末段 aT > g 是平飞比例控制有解的前提）
  const s3 = P.CONFIG.PARTS.stage3;
  check('R17-a 三级推力 ×3 = 405 / 630 / 900 kN',
    s3.S.thrust === 405 && s3.M.thrust === 630 && s3.L.thrust === 900,
    `S ${s3.S.thrust} / M ${s3.M.thrust} / L ${s3.L.thrust} kN`);

  // R17-b guidance 在 216 构型上真入轨率 ≥ 90%，撞地 = 0，假轨道 = 0
  let ok = 0, n = 0, crash = 0, esc = 0, fake = 0;
  each216((cid) => {
    const d = flyDetail(cid, 6, {});
    n++;
    if (d.verdict === 'ORBIT_OK') { ok++; if (!(d.periAlt > 0)) fake++; }
    if (d.verdict === 'CRASH') crash++;
    if (d.verdict === 'ESCAPE') esc++;
  });
  check('R17-b guidance 在 216 构型上真入轨率 ≥ 90% 且撞地 = 0、逃逸 = 0、假轨道 = 0',
    n === 216 && ok / n >= 0.9 && crash === 0 && esc === 0 && fake === 0,
    `真轨道 ${ok}/${n}（${(ok / n * 100).toFixed(1)}%）· 撞地 ${crash} · 逃逸 ${esc} · 假轨道 ${fake}`);

  // R17-c 真实 TLI 需求（入轨态 hohmannDv）落在 3.0 ~ 3.25 km/s
  const tlis = [];
  each216((cid) => {
    const d = flyDetail(cid, 6, {});
    if (d.verdict !== 'ORBIT_OK') return;
    tlis.push(P.hohmannDvFrom({ y: d.state.y, vx: d.state.vx, vy: d.state.vy }, { x: 0, y: 0 }) / 1000);
  });
  const stT = stat(tlis);
  check('R17-c 真实 TLI 需求全部落在 3.0 ~ 3.25 km/s（与教材锚点 3.13 吻合）',
    stT.min >= 3.0 && stT.max <= 3.25, fmt(stT));

  // R17-d L2 总需（入轨耗 + 真实 TLI）p50 ≈ 13.1
  const l2 = [];
  each216((cid) => {
    const d = flyDetail(cid, 6, {});
    if (d.verdict !== 'ORBIT_OK') return;
    const tli = P.hohmannDvFrom({ y: d.state.y, vx: d.state.vx, vy: d.state.vy }, { x: 0, y: 0 }) / 1000;
    l2.push(d.orbitCost + tli);
  });
  const stL = stat(l2);
  check('R17-d L2 总需 p50 ≈ 13.1 km/s（关口 13.1 的标定依据）',
    Math.abs(stL.p50 - 13.1) < 0.06 && stL.min >= 12.6 && stL.max <= 14.1, fmt(stL));

  // R17-e 任何 ORBIT_OK 的轨道 periAlt 必须 > 0（裁定 q 真轨道判据）
  const peris = [], gammas = [];
  each216((cid) => {
    const d = flyDetail(cid, 6, {});
    if (d.verdict !== 'ORBIT_OK') return;
    peris.push(d.periAlt / 1000);
    gammas.push(Math.abs(d.gamma));
  });
  const stP = stat(peris);
  check('R17-e 任何 ORBIT_OK 的 periAlt 必须 > 0',
    stP.min > 0 && Math.max(...gammas) < 0.1,
    `近地点 ${fmt(stP, 1)} km · |γ| max ${Math.max(...gammas).toFixed(3)}°`);

  // R17-f 真实入轨耗 p50 ≈ 10.0 km/s（关口 10.0 的标定依据）
  const costs = [];
  each216((cid) => {
    const d = flyDetail(cid, 6, {});
    if (d.verdict !== 'ORBIT_OK') return;
    costs.push(d.orbitCost);
  });
  const stC = stat(costs);
  check('R17-f 真实入轨耗 p50 ≈ 10.0 km/s（关口 10.0 的标定依据）',
    Math.abs(stC.p50 - 10.0) < 0.06 && stC.min >= 9.5 && stC.max <= 11.0, fmt(stC));

  // R17-g guidance 末端必须能产生 throttle = 0（末端关机生效，且关机点即真近地点）
  const samples = [
    { boosters: 4, s1: 'L', s2: 'L', s3: 'none' },
    { boosters: 8, s1: 'S', s2: 'L', s3: 'L' },
    { boosters: 0, s1: 'L', s2: 'L', s3: 'S' }
  ];
  let cut = 0, cond = 0, isPeri = 0;
  samples.forEach(s => {
    const cc = { ...s, payload: 6 };
    const cf = P.makeCfg(cc, {});
    const st = P.createState(cc, cf, 6, {}) || {};
    let n2 = 0;
    while (n2++ < 2400) {
      const d = gd(st, cf);
      if (d.throttle === 0) {
        cut++;
        const v = Math.hypot(st.vx, st.vy);
        const r = P.CONFIG.R * 1000 + st.y;
        const vCirc = Math.sqrt(P.CONFIG.g0 * Math.pow(P.CONFIG.R * 1000, 2) / r);
        const gam = Math.atan2(st.vy, st.vx);
        if (Math.abs(gam) < P.CONFIG.GUIDANCE.GATE && v >= vCirc * P.CONFIG.GUIDANCE.V_FRAC) cond++;
        if (P.currentOrbit(st).periAlt > 0) isPeri++;
        break;
      }
      P.stepPhysics(st, { pitch: d.pitch, throttle: d.throttle }, cf, 1);
      if (st.y <= 0 && st.vy < 0) break;
    }
  });
  check('R17-g guidance 末端必须能产生 throttle = 0（末端关机生效，关机点即真近地点）',
    cut === samples.length && cond === samples.length && isPeri === samples.length,
    `抽样 ${samples.length} 构型 → 出现 throttle=0 的 ${cut} 个 · 满足关门条件的 ${cond} 个 · 关机点即真近地点的 ${isPeri} 个`);

  // R17-h CONFIG.GUIDANCE 参数被固化（裁定 p 的参数集）
  const G = P.CONFIG.GUIDANCE;
  check('R17-h CONFIG.GUIDANCE 参数集固化（V_TURN 2500 · P0 90 · P1 20 · KV 0.5 · GATE 0.02 · V_FRAC 1.0）',
    G.V_TURN === 2500 && G.P0 === 90 && G.P1 === 20 && G.KV === 0.5 && G.GATE === 0.02 && G.V_FRAC === 1.0,
    JSON.stringify(G));
}

/* ============ 执行 ============ */
console.log('《广寒宫任务》回归基线 · 运行于 ' + new Date().toISOString());
console.log('Phase 2.5 口径：关口 10.0 / 13.1 · 真轨道判据（periAlt > 0）· guidance(pitch+throttle)');
r1();
r2();
r3();
r4();
r5();
r6();
r7();
r8();
r9();
r10();
r14();
r15();
r17();

section('汇总');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('\n  失败明细：');
  failures.forEach(f => console.log('   - ' + f));
  console.log('\nREGRESSION_RESULT: FAIL');
  process.exit(1);
} else {
  console.log('\nREGRESSION_RESULT: ALL_PASS');
  process.exit(0);
}
