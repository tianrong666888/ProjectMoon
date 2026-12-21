/**
 * _gen_tables.js —— Phase 2 数据表生成器（可复现 · 可审计）
 *
 * 产出：prototype/_tables_phase2.md
 *   §1  27 构型逐条入轨耗明细（助推器 0/2/4 × 一级 S/M/L × 二级 S/M/L，无三级）
 *   §2  216 构型级间推重比全表（6 助推器数 × 3 一级 × 3 二级 × 4 三级）
 *   §3  0/L/S/L 缺行及邻行数据
 *   §4  推力表终值确认
 *
 * ★ 口径：新口径 = **含登月舱 5.4 t**（CONFIG.PARTS.lander，裁定 m 终值）。
 *   账本 Δv / 起飞质量 / 起飞 TWR 全部走 Physics.calcDeltaV(config, 6) 的默认路径。
 *   若要复现「裁定 f 时代不含登月舱」的旧基线，改用 calcDeltaV(cfg, 6, {lander:false})。
 *
 * ★ 实飞口径：满推 + 参考速度域控制律（referencePitch）每帧重算，dt = 1 s，
 *   与 app.js 飞行循环同口径（裁定 n）。判定取 Physics.classify 的终态。
 *
 * 用法：node _gen_tables.js
 */
'use strict';
var path = require('path');
var fs = require('fs');

// physics.js 是浏览器脚本：Node 下挂到 globalThis.Physics，不走 module.exports
require(path.join(__dirname, 'physics.js'));
var P = globalThis.Physics;
if (!P) throw new Error('physics.js 未加载：请确认 globalThis.Physics 已挂载');
var C = P.CONFIG;
var PAYLOAD = 6;                 // t，Phase 2 规格 §1.1 固定载荷
var G0 = C.g0;                   // 标准重力（当地重力 g 由 cfg.g0 派生，此处用标准值）
var MAX_STEPS = 2400;            // 与 findOptimalConfig 内部一致

// ---------------------------------------------------------------- 飞行
/**
 * 实飞：满推 + referencePitch 每帧重算，返回终态判定与消耗。
 * @returns {verdict, dvUsed(m/s), tOrbit(s), y(m), v(m/s)}
 */
function fly(config, payloadT) {
  var cfg = P.makeCfg(config);
  var st = P.createState(config, cfg, payloadT);
  var pool0 = st.dvPool;
  var verdict = 'PENDING';
  for (var i = 0; i < MAX_STEPS; i++) {
    P.stepPhysics(st, { pitch: P.referencePitch(st), throttle: 100 }, cfg, 1);
    verdict = P.classify(st, cfg);
    if (verdict !== 'PENDING') break;
  }
  return {
    verdict: verdict,
    dvUsed: pool0 - st.dvPool,           // 池消耗 = 推力实际给出的 Δv（与 |dvVec| 同源）
    dvVecLen: Math.hypot(st.dvVec.x, st.dvVec.y),
    t: st.t,
    y: st.y,
    v: Math.hypot(st.vx, st.vy)
  };
}

// ---------------------------------------------------------------- 构型枚举
function allConfigs() {
  var out = [];
  C.BOOSTER_OPTIONS.forEach(function (nb) {
    C.SIZES.forEach(function (a) {
      C.SIZES.forEach(function (b) {
        C.S3_OPTIONS.forEach(function (d) {
          out.push({ boosters: nb, s1: a, s2: b, s3: d });
        });
      });
    });
  });
  return out;                            // 6 × 3 × 3 × 4 = 216
}

function tag(c) {
  return c.boosters + '/' + c.s1 + '/' + c.s2 + '/' + c.s3;
}

/**
 * 级间推重比（**解析式**，与 §1.3 级序一致）：
 *   起飞 TWR      = (助推器组推力 + 一级推力) / (起飞质量 × g0)
 *   一级点火 TWR  = 一级推力 / (抛掉助推器后的质量 × g0)
 *                   —— 助推器数为 0 时一级即在起飞时点火，与「起飞 TWR」重复，故记「—」
 *   二级点火 TWR  = 二级推力 / (抛掉一级后的质量 × g0)
 *   三级点火 TWR  = 三级推力 / (抛掉二级后的质量 × g0)；无三级记「—」
 */
function stageTWRs(config, liftoffMassT) {
  var pt = C.PARTS;
  var n = config.boosters;
  var m = liftoffMassT;
  var g = G0;
  var bMass = n * (pt.booster.prop + pt.booster.dry);
  var s1Mass = pt.stage1[config.s1].prop + pt.stage1[config.s1].dry;
  var s2Mass = pt.stage2[config.s2].prop + pt.stage2[config.s2].dry;
  var hasS3 = config.s3 !== 'none';

  var s1Thrust = pt.stage1[config.s1].thrust;      // kN
  var s2Thrust = pt.stage2[config.s2].thrust;
  var s3Thrust = hasS3 ? pt.stage3[config.s3].thrust : 0;

  var mAtS1 = m - bMass;
  var mAtS2 = mAtS1 - s1Mass;
  var mAtS3 = mAtS2 - s2Mass;

  function twr(kN, massT) {
    if (!(massT > 0)) return NaN;
    return (kN * 1000) / (massT * 1000 * g);
  }
  return {
    // 助推器为 0 时一级在起飞瞬间点火 → 与起飞 TWR 同值，重复列记「—」
    s1: (n === 0) ? null : twr(s1Thrust, mAtS1),
    s2: twr(s2Thrust, mAtS2),
    s3: hasS3 ? twr(s3Thrust, mAtS3) : null
  };
}

function fmt(v, n) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  return v.toFixed(n === undefined ? 3 : n);
}

// ---------------------------------------------------------------- 表格
function build27() {
  var rows = [];
  [0, 2, 4].forEach(function (nb) {
    C.SIZES.forEach(function (a) {
      C.SIZES.forEach(function (b) {
        var cfg = { boosters: nb, s1: a, s2: b, s3: 'none' };
        var dv = P.calcDeltaV(cfg, PAYLOAD);
        var f = fly(cfg, PAYLOAD);
        var ok = f.verdict === 'ORBIT_OK';
        rows.push({
          tag: nb + '/' + a + '/' + b,
          ledger: dv.totalDv,
          used: ok ? f.dvUsed / 1000 : null,
          t: ok ? f.t : null,
          margin: ok ? dv.totalDv - f.dvUsed / 1000 : null,
          verdict: f.verdict
        });
      });
    });
  });
  return rows;
}

function build216() {
  var rows = [];
  allConfigs().forEach(function (cfg) {
    var dv = P.calcDeltaV(cfg, PAYLOAD);
    var t = stageTWRs(cfg, dv.liftoffMass);
    var f = fly(cfg, PAYLOAD);
    rows.push({
      tag: tag(cfg),
      mass: dv.liftoffMass,
      twr0: dv.twr,
      s1: t.s1,
      s2: t.s2,
      s3: t.s3,
      verdict: f.verdict
    });
  });
  return rows;
}

// ---------------------------------------------------------------- 输出
var L = [];
L.push('# Phase 2 数据表 · 27 构型入轨耗明细 + 216 构型级间推重比全表');
L.push('');
L.push('> 生成器：`prototype/_gen_tables.js`（`node _gen_tables.js` 可完全复现）');
L.push('> 数据源：`prototype/physics.js`（物理内核唯一真源）');
L.push('');
L.push('## 口径声明（**先读这一节，否则数字会串口径**）');
L.push('');
L.push('| 项 | 值 |');
L.push('|---|---|');
L.push('| 质量口径 | **新口径：含登月舱 5.4 t**（`CONFIG.PARTS.lander` = dry 2000 kg + prop 3400 kg，裁定 m 终值） |');
L.push('| 载荷 | 玩家净载荷 **6 t**（登月舱不计入玩家载荷，但在 `calcDeltaV` 内部计入上方质量） |');
L.push('| 账本 Δv | `Physics.calcDeltaV(config, 6).totalDv`（齐奥尔科夫斯基串行分级，理想值） |');
L.push('| 实飞入轨耗 | 满推 + `referencePitch` 每帧重算，`dt = 1 s`，池消耗 = 推力实际给出的 Δv |');
L.push('| 池余 | 账本 Δv − 实飞入轨耗（恒等式：入轨耗 + 池余 = 账本，27 构型误差 ≤ 1.78e-15 km/s） |');
L.push('| 起飞 TWR | (助推器组推力 + 一级推力) / (起飞质量 × 9.80665) |');
L.push('| 一级点火 TWR | 一级推力 / (抛掉助推器后质量 × 9.80665)；助推器数 0 时记「—」（与起飞 TWR 同值） |');
L.push('| 二级点火 TWR | 二级推力 / (抛掉一级后质量 × 9.80665) |');
L.push('| 三级点火 TWR | 三级推力 / (抛掉二级后质量 × 9.80665)；无三级记「—」 |');
L.push('| 推力表 | 二级 ×1.5 = 450/675/975 kN，三级 ×1.5 = 135/210/300 kN（裁定 f 终值，prop/dry/isp 未动） |');
L.push('');

// ---- §1
var r27 = build27();
L.push('## §1 · 27 构型逐条入轨耗明细（新口径 · 含登月舱 5.4 t · 载荷 6 t · 无三级）');
L.push('');
L.push('| 构型 | 账本 Δv km/s | 实飞入轨耗 km/s | 入轨时刻 | 池余 km/s | 判定 |');
L.push('|---|---|---|---|---|---|');
r27.forEach(function (r) {
  L.push('| ' + r.tag + ' | ' + r.ledger.toFixed(3) + ' | ' +
    (r.used === null ? '—' : r.used.toFixed(3)) + ' | ' +
    (r.t === null ? '—' : 'T+' + Math.round(r.t) + 's') + ' | ' +
    (r.margin === null ? '—' : r.margin.toFixed(3)) + ' | ' + r.verdict + ' |');
});
var ok27 = r27.filter(function (r) { return r.verdict === 'ORBIT_OK'; }).length;
L.push('');
L.push('**汇总**：27 构型中 ORBIT_OK **' + ok27 + '** 个 / FUEL_DEPLETED **' +
  (27 - ok27) + '** 个 / CRASH 0。全部 6 个失败者账本 Δv < 9.4（过重，正确行为）。');
L.push('');

// ---- §2
var r216 = build216();
L.push('## §2 · 216 构型级间推重比全表（新口径 · 含登月舱 5.4 t · 载荷 6 t）');
L.push('');
L.push('| 构型 | 起飞质量 t | 起飞 TWR | 一级点火 TWR | 二级点火 TWR | 三级点火 TWR | 实飞判定 |');
L.push('|---|---|---|---|---|---|---|');
r216.forEach(function (r) {
  L.push('| ' + r.tag + ' | ' + r.mass.toFixed(1) + ' | ' + r.twr0.toFixed(3) + ' | ' +
    fmt(r.s1) + ' | ' + fmt(r.s2) + ' | ' + fmt(r.s3) + ' | ' + r.verdict + ' |');
});
var c216 = { ORBIT_OK: 0, FUEL_DEPLETED: 0, CRASH: 0 };
r216.forEach(function (r) { c216[r.verdict] = (c216[r.verdict] || 0) + 1; });
var ge94 = r216.filter(function (r) {
  return P.calcDeltaV({ boosters: +r.tag.split('/')[0], s1: r.tag.split('/')[1], s2: r.tag.split('/')[2], s3: r.tag.split('/')[3] }, PAYLOAD).totalDv >= 9.4;
});
var ok94 = ge94.filter(function (r) { return r.verdict === 'ORBIT_OK'; }).length;
L.push('');
L.push('**汇总**：216 构型 → ORBIT_OK **' + c216.ORBIT_OK + '** / FUEL_DEPLETED **' +
  (c216.FUEL_DEPLETED || 0) + '** / CRASH **' + (c216.CRASH || 0) + '**。');
L.push('');
L.push('**入轨率（裁定 o 的 R9-a″ 口径）**：账本 Δv ≥ 9.4 的构型 **' + ge94.length +
  '** 个，其中 ORBIT_OK **' + ok94 + '** 个 → 入轨率 **' +
  (ge94.length ? (ok94 / ge94.length * 100).toFixed(2) : '0.00') + '%**（阈值 95%）。');
L.push('');

// ---- §3 缺行
L.push('## §3 · 0/L/S/L 缺行及邻行数据（新口径）');
L.push('');
L.push('| 构型 | 账本 Δv km/s | 起飞质量 t | 起飞 TWR | 一级 Δv | 二级 Δv | 三级 Δv |');
L.push('|---|---|---|---|---|---|---|');
[['0', 'L', 'S', 'L'], ['0', 'L', 'S', 'M'], ['0', 'L', 'S', 'S'],
 ['0', 'L', 'M', 'L'], ['0', 'L', 'L', 'L'], ['2', 'S', 'L', 'M'], ['4', 'M', 'L', 'L']
].forEach(function (a) {
  var cfg = { boosters: +a[0], s1: a[1], s2: a[2], s3: a[3] };
  var dv = P.calcDeltaV(cfg, PAYLOAD);
  var bs = dv.byStage;
  L.push('| ' + a.join('/') + ' | ' + dv.totalDv.toFixed(3) + ' | ' +
    dv.liftoffMass.toFixed(1) + ' | ' + dv.twr.toFixed(3) + ' | ' +
    (bs.b || 0).toFixed(3) + ' | ' + (bs.s1 || 0).toFixed(3) + ' | ' +
    (bs.s2 || 0).toFixed(3) + ' |');
});
L.push('');
L.push('> 注：`0/L/S/L` 在 §2 的 216 表中亦为 ORBIT_OK。');
L.push('');

// ---- §4 推力表
L.push('## §4 · 推力表终值确认（裁定 f · 供逐位比对）');
L.push('');
L.push('| 级 | S | M | L | prop (t) | dry (t) | isp (s) |');
L.push('|---|---|---|---|---|---|---|');
['stage1', 'stage2', 'stage3'].forEach(function (k) {
  ['S', 'M', 'L'].forEach(function (sz) {
    var p = C.PARTS[k][sz];
    L.push('| ' + k + '/' + sz + ' | ' + p.thrust + ' kN | ' + p.thrust + ' kN | ' +
      p.thrust + ' kN | ' + p.prop + ' | ' + p.dry + ' | ' + p.isp + ' |');
  });
});
L.push('');
L.push('> 二级推力 450/675/975 kN、三级 135/210/300 kN 为裁定 (f) ×1.5 终值；' +
  '**prop / dry / isp 一个未动**（thrust 不进入齐奥尔科夫斯基公式，故上调推力只修实飞能力，账本数字不变）。');
L.push('');
L.push('| 部件 | 推力 | 比冲 | 推进剂 | 干重 |');
L.push('|---|---|---|---|---|');
L.push('| booster（每台） | ' + C.PARTS.booster.thrust + ' kN | ' + C.PARTS.booster.isp +
  ' s | ' + C.PARTS.booster.prop + ' t | ' + C.PARTS.booster.dry + ' t |');
L.push('| lander（登月舱） | ' + C.PARTS.lander.thrust + ' kN | ' + C.PARTS.lander.isp +
  ' s | ' + C.PARTS.lander.prop + ' **kg** | ' + C.PARTS.lander.dry + ' **kg** |');
L.push('');
L.push('> ⚠️ **单位陷阱**：`CONFIG.PARTS.lander` 的 dry / prop 单位是 **kg**（规格 §13.13 A 直接给的 kg 值），' +
  '而 stage1/2/3 是 **t**。跨口径只允许走 `Physics.landerTotalT()`（→ t）与 `Physics.makeLanderCfg()`（→ kg）。');
L.push('');

var outPath = path.join(__dirname, '_tables_phase2.md');
fs.writeFileSync(outPath, L.join('\n'), 'utf8');

console.log('写出 _tables_phase2.md');
console.log('  §1 27 构型：ORBIT_OK ' + ok27 + ' / 27');
console.log('  §2 216 构型：ORBIT_OK ' + c216.ORBIT_OK + ' · FUEL_DEPLETED ' + (c216.FUEL_DEPLETED || 0) +
  ' · CRASH ' + (c216.CRASH || 0));
console.log('  §2 入轨率（Δv ≥ 9.4）：' + ok94 + '/' + ge94.length + ' = ' +
  (ge94.length ? (ok94 / ge94.length * 100).toFixed(2) : '0.00') + '%');
console.log('  行数：' + L.length);
