/* 主理人独立验算脚本 —— 核查 design-strategist 上报的 §7.4 结算页示例值污染
 * 目的：验证 ①是否存在 468 t 起飞质量的构型 ②最轻可行解真值 ③2/S/L/none 真值
 *      ④0/L/L/M 与 4/L/L/none 真值 ⑤2/S/L/M 分级 Δv 明细与环月运力余量
 * 口径：全部以 prototype/physics.js 为准（isp3=460），用 Physics 自己的 API 复算
 * 运行：node prototype/_verify_settle.js
 */
const path = require('path');
require(path.join(__dirname, 'physics.js'));
const P = globalThis.Physics;   // physics.js 以 root.Physics 方式导出，无 module.exports

const SIZES = P.CONFIG.SIZES;              // ['S','M','L']
const S3 = P.CONFIG.S3_OPTIONS;            // ['none','S','M','L']
const BOOSTERS = P.CONFIG.BOOSTER_OPTIONS; // [0,2,4,6,8,10]

// ---- 遍历全部 216 构型，收集「载 6.0 t 的起飞质量」分布 ----
const rows = [];
for (const b of BOOSTERS) {
  for (const s1 of SIZES) {
    for (const s2 of SIZES) {
      for (const s3 of S3) {
        const key = `${b}/${s1}/${s2}/${s3}`;
        const dv = P.calcDeltaV({ boosters: b, s1, s2, s3, payload: 6 }, 6);
        rows.push({
          key, boosters: b, s1, s2, s3,
          mass: dv.liftoffMass,
          dv: dv.totalDv,
          twr: dv.twr,
          stage3Dv: dv.stage3Dv,
          byStage: dv.byStage
        });
      }
    }
  }
}
console.log('构型总数 =', rows.length);
const get = k => rows.find(r => r.key === k) || null;

// ---- ①是否存在起飞质量 468 t 的构型 ----
const near468 = rows.filter(r => Math.abs(r.mass - 468) < 0.5);
console.log('\n[①] 起飞质量 ≈468 t 的构型数量 =', near468.length);
if (near468.length) console.log('   ', near468.map(r => r.key).join(', '));
const masses = rows.map(r => r.mass).sort((a, b) => a - b);
console.log('    起飞质量范围 =', masses[0].toFixed(1), '~', masses[masses.length - 1].toFixed(1), 't');

// ---- ②最轻可行解：环月关口 13.4 km/s，载 6.0 t ----
const opt = P.findOptimalConfig(6, 13.4, {});
console.log('\n[②] findOptimalConfig(6.0, 13.4) =', opt
  ? `${opt.config.boosters}/${opt.config.s1}/${opt.config.s2}/${opt.config.s3}` +
    `  mass=${opt.liftoffMass.toFixed(1)}t dv=${opt.totalDv.toFixed(3)} twr=${opt.twr.toFixed(2)}`
  : 'null');

// ---- ③2/S/L/none ----
const r2slNo = get('2/S/L/none');
console.log('\n[③] 2/S/L/none →', r2slNo ? `mass=${r2slNo.mass.toFixed(1)}t dv=${r2slNo.dv.toFixed(3)}` : '不存在');

// ---- ④0/L/L/M 与 4/L/L/none ----
for (const k of ['0/L/L/M', '4/L/L/none']) {
  const r = get(k);
  console.log(`[④] ${k} →`, r ? `mass=${r.mass.toFixed(1)}t dv=${r.dv.toFixed(3)} s3dv=${r.stage3Dv.toFixed(2)}` : '不存在');
}

// ---- ⑤2/S/L/M 分级 Δv 明细 + 环月运力余量 ----
const c235 = { boosters: 2, s1: 'S', s2: 'L', s3: 'M', payload: 6 };
const dv235 = P.calcDeltaV(c235, 6);
console.log('\n[⑤] 2/S/L/M 分级 Δv 明细 (payload=6t):');
console.log('    b=' + dv235.byStage.b.toFixed(2) + '  s1=' + dv235.byStage.s1.toFixed(2) +
  '  s2=' + dv235.byStage.s2.toFixed(2) + '  s3=' + dv235.byStage.s3.toFixed(2) +
  '  total=' + dv235.totalDv.toFixed(3));
for (const target of [9.4, 12.5, 13.4]) {
  const cap = P.maxPayload(c235, target);
  console.log(`    maxPayload(target=${target}) = ${cap.payload.toFixed(2)} t  ok=${cap.ok}` +
    `  余量 = ${(cap.payload - 6).toFixed(2)} t`);
}

// ---- ⑥ 差值 ----
if (opt) {
  const r4 = get('4/L/L/none');
  console.log('\n[⑥] 468 / 最轻 =', (468 / opt.liftoffMass).toFixed(3), '(规格 §7.4 的 A 级分子分母均不存在)');
  console.log('    真实差值(最轻 vs 4/L/L/none) =', (r4.mass - opt.liftoffMass).toFixed(1), 't');
  if (r2slNo) console.log('    真实差值(最轻 vs 2/S/L/none) =', (r2slNo.mass - opt.liftoffMass).toFixed(1), 't');
}

// ---- ⑦ 载 6t 且 Δv≥13.4 的构型 ----
const feasible = rows.filter(r => r.dv >= 13.4 && r.twr >= 1).sort((a, b) => a.mass - b.mass);
console.log('\n[⑦] 载 6.0t 且 Δv≥13.4 且 TWR≥1 的构型数 =', feasible.length);
console.log('    最轻 5 个:', feasible.slice(0, 5).map(r => `${r.key}=${r.mass.toFixed(1)}t`).join('  '));
console.log('    最重 3 个:', feasible.slice(-3).map(r => `${r.key}=${r.mass.toFixed(1)}t`).join('  '));

// ---- ⑧ 载 6t 全部构型的质量分布（找 468 t 附近所有点） ----
const sorted = [...rows].sort((a, b) => a.mass - b.mass);
let closest = sorted[0];
for (const r of sorted) if (Math.abs(r.mass - 468) < Math.abs(closest.mass - 468)) closest = r;
console.log(`\n[⑧] 最接近 468 t 的构型 = ${closest.key} mass=${closest.mass.toFixed(1)}t` +
  `  Δ=${(closest.mass - 468).toFixed(1)}t`);

// ---- ⑨ 无三级（s3='none'）最轻可行解：载 6.0 t，Δv≥13.4，TWR≥1 ----
const noS3 = rows.filter(r => r.s3 === 'none' && r.dv >= 13.4 && r.twr >= 1)
                 .sort((a, b) => a.mass - b.mass);
console.log('\n[⑨] 无三级 最轻可行解（载6.0t, Δv≥13.4）:');
noS3.slice(0, 5).forEach(r => console.log('   ', r.key, '=', r.mass.toFixed(1) + 't', 'dv=' + r.dv.toFixed(3)));
if (opt && noS3.length) {
  console.log('    有三级最轻 ' + opt.liftoffMass.toFixed(1) + 't vs 无三级最轻 ' +
    noS3[0].mass.toFixed(1) + 't  差 = ' + (noS3[0].mass - opt.liftoffMass).toFixed(1) + 't' +
    '  （轻 ' + ((1 - opt.liftoffMass / noS3[0].mass) * 100).toFixed(1) + '%）');
}
// ---- ⑩ 8/S/L/none 是否为 664 t（此前 §13.2 记录的值） ----
const r8 = get('8/S/L/none');
console.log('\n[⑩] 8/S/L/none →', r8 ? `mass=${r8.mass.toFixed(1)}t dv=${r8.dv.toFixed(3)}` : '不存在');
// ---- ⑪ 2/S/L/L / 2/M/L/S 的真值（design-strategist 表格里出现过） ----
for (const k of ['2/S/L/L', '2/M/L/S', '2/L/M/L', '4/L/L/M']) {
  const r = get(k);
  console.log(`[⑪] ${k} →`, r ? `mass=${r.mass.toFixed(1)}t dv=${r.dv.toFixed(3)}` : '不存在');
}
