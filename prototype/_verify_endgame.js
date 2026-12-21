/* 主理人通关链路验证 —— 从装配到广寒宫基地的端到端模拟
 * 目的：证明「玩家照界面提示操作，确实能通关」，而不是证明某几个函数返回了预期值。
 * 做法：按真实游戏流程走一遍（装配 → 起飞入轨 → TLI → 走廊判定 → 滑行 → LOI → 释放着陆器 → 降落 → 结算），
 *       全部用物理内核 + app.js 的算法口径，不手写任何魔法数。
 *
 * Phase 2.5 更新（裁定 p/q/r）：
 *   - 关口读 Physics.CONFIG.GATES（不再硬编码 13.4）
 *   - 起飞段用 Physics.guidance（含末端节流），并强制校验「真轨道」periAlt > 0
 *   - TLI 需求用 hohmannDvFrom(origin, {x:0,y:0})（与 checkCorridor 字面同源）
 *   - 登月舱字段语义：dry/prop 单位为 kg（不是 t），总重派生
 *   - 目标律：clamp(y/120, 1.5, 25)（裁定 g：y/120 本身即收敛到 1.8 m/s，下限收紧到 1.5 留余量）
 * 运行：node prototype/_verify_endgame.js
 */
require('./physics.js');
const P = globalThis.Physics;
const T = P.CONFIG.THRESH;
const GATES = (P.CONFIG.GATES && typeof P.CONFIG.GATES.leo === 'number')
  ? { leo: P.CONFIG.GATES.leo, cislunar: P.CONFIG.GATES.cislunar }
  : { leo: T.orbit, cislunar: T.cislunar };
const out = [];
function say(s) { out.push(s); console.log(s); }
function keyOf(c) { return `${c.boosters}/${c.s1}/${c.s2}/${c.s3}`; }

/* ---------- 起飞段：guidance + 真轨道判定 ---------- */
function flyToOrbit(CFG) {
  const cfg = P.makeCfg(CFG, {});
  const sim = P.createState(CFG, cfg, CFG.payload);
  const pool0 = sim.dvPool;
  let verdict = 'PENDING';
  for (let i = 0; i < 4000; i++) {
    let cmd;
    if (typeof P.guidance === 'function') {
      const g = P.guidance(sim, cfg);
      cmd = { pitch: g.pitch, throttle: g.throttle };
    } else {
      cmd = { pitch: P.referencePitch(sim), throttle: 100 };
    }
    P.stepPhysics(sim, cmd, cfg, 1);
    verdict = P.classify(sim, cfg);
    if (verdict !== 'PENDING') break;
  }
  const o = P.orbitFromState({ y: sim.y, vx: sim.vx, vy: sim.vy, dvVec: { x: 0, y: 0 } });
  return {
    sim, cfg, verdict,
    used: (pool0 - sim.dvPool) / 1000,
    periAlt: o.periAlt, rApo: o.rApo,
    realOrbit: o.periAlt > 0
  };
}

say('══════ 广寒宫任务 · 端到端通关验证（Phase 2.5）══════');
say('');
say(`关口（读 Physics.CONFIG.GATES）：L1 = ${GATES.leo} km/s · L2 = ${GATES.cislunar} km/s`);
say('');

// ---------- L1 装配 ----------
say('【L1 装配】');
const PAYLOAD = 6;
const opt = P.findOptimalConfig(PAYLOAD, GATES.cislunar, {});
say(`  最轻可行解（L2 关口）= ${opt ? keyOf(opt.config) + '  ' + opt.liftoffMass.toFixed(1) + ' t  Δv=' + opt.totalDv.toFixed(3) : 'null'}`);
const CFG = opt
  ? { boosters: opt.config.boosters, s1: opt.config.s1, s2: opt.config.s2, s3: opt.config.s3, payload: PAYLOAD }
  : null;
if (!CFG) { say('  ✗ L2 关口无可行构型，端到端验证终止'); process.exit(1); }
const dv = P.calcDeltaV(CFG, PAYLOAD);
say(`  构型 = ${keyOf(CFG)}  载荷 ${CFG.payload} t`);
say(`  起飞质量 ${dv.liftoffMass.toFixed(1)} t · 总 Δv ${dv.totalDv.toFixed(3)} km/s · 起飞 TWR ${dv.twr.toFixed(2)}`);
const cap = P.maxPayload(CFG, GATES.cislunar);
say(`  L2 关口运力 = ${cap.payload.toFixed(2)} t（载 ${CFG.payload} t → ${CFG.payload <= cap.payload ? '√ 可行' : '× 过重'}）`);

// ---------- L1 起飞入轨 ----------
say('');
say('【L1 起飞 → 入轨】（guidance 制导 + 末端关机）');
const r1 = flyToOrbit(CFG);
const sim = r1.sim;
say(`  判定 = ${r1.verdict}  @T+${sim.t.toFixed(0)}s  ${r1.realOrbit ? '√ 真轨道' : '× 假轨道'}`);
say(`  入轨高度 ${(sim.y / 1000).toFixed(0)} km · 速度 ${Math.hypot(sim.vx, sim.vy).toFixed(0)} m/s · γ ${(Math.atan2(sim.vy, sim.vx) * 180 / Math.PI).toFixed(2)}°`);
say(`  轨道近地点 ${(r1.periAlt / 1000).toFixed(0)} km · 远地点 ${(r1.rApo / 1000 - P.CONFIG.R).toFixed(0)} km`);
say(`  入轨消耗 Δv ${r1.used.toFixed(3)} km/s · 火箭池余 ${(sim.dvPool / 1000).toFixed(3)} km/s`);
say(`  账本 ${dv.totalDv.toFixed(3)} − 实飞 ${r1.used.toFixed(3)} = 重力损失 ${(dv.totalDv - r1.used).toFixed(3)} km/s`);

// ---------- L2 TLI ----------
say('');
say('【L2 地月转移】');
// app.js 的 corridorOf(origin, dvVec) 用「点火前快照速度 + dvVec」反解轨道，速度只算一次。
// 必须用 hohmannDvFrom(origin, {x:0,y:0}) —— 与 checkCorridor 字面同源（裁定 m4）。
const tliOrigin = { y: sim.y, vx: sim.vx, vy: sim.vy };
const tliNeed = P.hohmannDvFrom(tliOrigin, { x: 0, y: 0 });
say(`  入轨状态: y=${(tliOrigin.y / 1000).toFixed(0)} km, vx=${tliOrigin.vx.toFixed(1)} m/s, vy=${tliOrigin.vy.toFixed(1)} m/s`);
say(`  运行时霍曼需求量（纯切向）= ${(tliNeed / 1000).toFixed(4)} km/s`);
const eff = 1;                                  // 窗口内
const needMs = tliNeed / eff;
say(`  窗口内效率 eff=${eff} → 实际需烧 ${(needMs / 1000).toFixed(4)} km/s`);
say(`  池余 ${(sim.dvPool / 1000).toFixed(3)} km/s → ${sim.dvPool >= needMs ? '√ 够用' : '× 不够'}`);
if (!(sim.dvPool >= needMs)) { say('  × 无法进入 L2'); process.exit(1); }

// 点火：dvVec 累加脉冲（app.js 的 stepPhysics 行为），轨道由 origin + dvVec 反解
const dvVec = { x: 0, y: 0 };
dvVec.x += needMs;                              // 顺行（切向）脉冲
sim.dvPool -= needMs;
const corridor = P.checkCorridor({ y: tliOrigin.y, vx: tliOrigin.vx, vy: tliOrigin.vy, dvVec });
say(`  点火后 rApo = ${(corridor.rApo / 1000).toFixed(0)} km · rPeri = ${(corridor.rPeri / 1000).toFixed(0)} km · periAlt ${(corridor.periAlt / 1000).toFixed(0)} km`);
say(`  走廊判定 ok=${corridor.ok} · offset=${corridor.offset.toExponential(2)} (${corridor.offsetPct.toFixed(2)}%) · ${corridor.reason}`);
say(`  实际点火后池余 ${(sim.dvPool / 1000).toFixed(3)} km/s`);

// ---------- L3 LOI 反转制动 ----------
say('');
say('【L3 绕月捕获 → 落月】');
const rocketLeft = sim.dvPool;
say(`  TLI 后火箭池余 ${(rocketLeft / 1000).toFixed(3)} km/s（按 app.js：LOI 与着陆由探测器自带 2.8 km/s 承担）`);
const landerPool = (T.loi + T.landing) * 1000;
say(`  探测器自带池 = LOI ${T.loi} + 着陆 ${T.landing} = ${(landerPool / 1000).toFixed(1)} km/s`);

const loiNeedKm = P.loiNeedKm(corridor.offset);
const effLoi = 1;
const loiUsed = loiNeedKm * 1000 / effLoi;
say(`  LOI 需求 = ${loiNeedKm.toFixed(3)} km/s（带心 0.9 × (1 + 0.55×|offset|)）→ 实烧 ${(loiUsed / 1000).toFixed(3)} km/s`);

// 着陆段：真实积分（复刻 app.js landingTick 的比例控制律 + 着陆器质量）
// 舱字段语义（裁定 i）：dry/prop 单位 kg，总重 = dry + prop
const LANDER = P.CONFIG.PARTS.lander;
const landerMassKg = LANDER.dry + LANDER.prop;
let touchdown = null;
{
  const landerCfg = {
    g0: 1.62, R: P.CONFIG.R, rho0: 0, H: P.CONFIG.H, CdA: 0,
    thrust: [LANDER.thrust, LANDER.thrust, LANDER.thrust, LANDER.thrust],
    isp: [LANDER.isp, LANDER.isp, LANDER.isp, LANDER.isp],
    dry: [LANDER.dry, 0, 0, 0],
    prop0: [LANDER.prop, 0, 0, 0],
    startStage: 0, stageCount: 1, stageKeys: ['lander'],
    s3: 'none', payload: 0
  };
  const ls = {
    x: 0, y: 2500, vx: 0, vy: -25, t: 0,
    m: landerMassKg, alive: true,
    prop: { b: LANDER.prop, s1: 0, s2: 0, s3: 0, lander: LANDER.prop },
    dvPool: landerPool - loiUsed,
    dvVec: { x: 0, y: 0 }, stage: 0
  };
  const thrustN = LANDER.thrust * 1000;
  let minPool = ls.dvPool;
  for (let i = 0; i < 20000; i++) {
    const dt = 0.2;
    const hover = Math.max(0, Math.min(100, ls.m * 1.62 / Math.max(1, thrustN) * 100));
    const rate = -ls.vy;
    // 目标律（裁定 g）：y/120 本身即收敛到 1.80 m/s，下限收紧到 1.5 留余量
    const targetRate = Math.max(1.5, Math.min(25, ls.y / 120));
    const throttle = Math.max(0, Math.min(100, hover + (rate - targetRate) * 18));
    P.stepPhysics(ls, { pitch: 90, throttle }, landerCfg, dt);
    minPool = Math.min(minPool, ls.dvPool);
    const descent = -ls.vy;
    if (ls.y <= 0) { ls.y = 0; touchdown = descent; break; }
    if (ls.dvPool <= 0 && descent > 5 && ls.y > 0) { touchdown = Infinity; break; }
  }
  const used = landerPool - loiUsed - minPool;
  say(`  着陆器：干重 ${(LANDER.dry / 1000).toFixed(1)} t + 推进剂 ${(LANDER.prop / 1000).toFixed(1)} t = 总重 ${(landerMassKg / 1000).toFixed(1)} t`);
  say(`  推力 ${LANDER.thrust} kN · 月面 TWR ${(LANDER.thrust * 1000 / (landerMassKg * 1.62)).toFixed(2)}`);
  say(`  着陆段实耗 Δv = ${(used / 1000).toFixed(3)} km/s（预算 ${T.landing.toFixed(1)}）`);
  say(`  触地速度 = ${touchdown === null ? 'TIMEOUT' : (touchdown === Infinity ? '燃料耗尽' : touchdown.toFixed(2) + ' m/s')}` +
      `  → ${touchdown !== null && touchdown <= 2 ? '√ 软着陆成功' : '× 失败（目标 ≤ 2 m/s）'}`);
}

// ---------- 结算 ----------
say('');
say('【结算 · 广寒宫月球基地】');
const ratio = dv.liftoffMass / opt.liftoffMass;
const grade = ratio <= 1.05 ? 'S' : ratio <= 1.15 ? 'A' : ratio <= 1.35 ? 'B' : 'C';
say(`  送达载荷 ${CFG.payload} t · 起飞总质量 ${dv.liftoffMass.toFixed(1)} t`);
say(`  最轻可行方案 ${opt.liftoffMass.toFixed(1)} t（${keyOf(opt.config)}）`);
say(`  差值 ${(dv.liftoffMass - opt.liftoffMass).toFixed(1)} t · 质量比 ${ratio.toFixed(3)} → 综合评级 ${grade} 级`);
say(`  L1 入轨近地点 ${(r1.periAlt / 1000).toFixed(0)} km ★`);
say(`  L2 走廊偏移 ${corridor.offsetPct.toFixed(1)}% · TLI ${(tliNeed / 1000).toFixed(2)} km/s ★`);
say(`  L3 LOI ${(loiUsed / 1000).toFixed(2)} km/s · 触地 ${touchdown} m/s ★`);
say('');
say('  ★★ 广寒宫月球基地已建立 ★★');

const ok = r1.verdict === 'ORBIT_OK' && r1.realOrbit && corridor.ok &&
           touchdown !== null && touchdown !== Infinity && touchdown <= 2 && sim.dvPool >= 0;
say('');
say(ok ? 'ENDGAME_VERIFY: ALL_PASS' : 'ENDGAME_VERIFY: FAIL');
process.exit(ok ? 0 : 1);
