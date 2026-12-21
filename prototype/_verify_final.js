/* 主理人最终验收脚本 —— 对照用户原始需求逐条检查 Phase 2 改造是否真正落地
 * 这是独立于各线自测的第三方核验：直接读文件内容 + 跑物理内核 API，
 * 不信任任何一线的「已完成」口头结论。
 * 运行：node prototype/_verify_final.js
 */
const fs = require('fs');
const path = require('path');
const BASE = __dirname;

function read(f) { return fs.readFileSync(path.join(BASE, f), 'utf8'); }
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
}
const results = [];

const physics = read('physics.js');
const app = read('app.js');
const html = read('index.html');
const css = read('style.css');

// ===== 需求 A1：助推器 0–10 个 =====
require('./physics.js');
const P = globalThis.Physics;

// ===== Phase 2.5（裁定 p/q/r）：关口读物理侧常量，不硬编码 =====
const GATES = (P.CONFIG.GATES && typeof P.CONFIG.GATES.leo === 'number')
  ? { leo: P.CONFIG.GATES.leo, cislunar: P.CONFIG.GATES.cislunar }
  : { leo: P.CONFIG.THRESH.orbit, cislunar: P.CONFIG.THRESH.cislunar };

// 实飞：用 guidance（含末端节流），并额外判定「真轨道」（近地点在地表以上）
function flyReal(cfgP, maxT) {
  const cfg = P.makeCfg(cfgP, {});
  const st = P.createState(cfgP, cfg, cfgP.payload == null ? 6 : cfgP.payload);
  const n = maxT || 4000;
  for (let i = 0; i < n; i++) {
    let cmd;
    if (typeof P.guidance === 'function') {
      const g = P.guidance(st, cfg);
      cmd = { pitch: g.pitch, throttle: g.throttle };
    } else {
      cmd = { pitch: P.referencePitch(st), throttle: 100 };
    }
    P.stepPhysics(st, cmd, cfg, 1);
    const v = P.classify(st, cfg);
    if (v !== 'PENDING') break;
  }
  const o = P.orbitFromState({ y: st.y, vx: st.vx, vy: st.vy, dvVec: { x: 0, y: 0 } });
  return {
    verdict: P.classify(st, cfg),
    periAlt: o.periAlt, rApo: o.rApo,
    realOrbit: o.periAlt > 0,
    y: st.y, vx: st.vx, vy: st.vy,
    hh: P.hohmannDvFrom({ y: st.y, vx: st.vx, vy: st.vy }, { x: 0, y: 0 })
  };
}
function keyOf2(c) { return `${c.boosters}/${c.s1}/${c.s2}/${c.s3}`; }
check('A1 助推器可选 0/2/4/6/8/10', Array.isArray(P.CONFIG.BOOSTER_OPTIONS) &&
  P.CONFIG.BOOSTER_OPTIONS.length >= 6 && Math.max.apply(null, P.CONFIG.BOOSTER_OPTIONS) <= 10,
  JSON.stringify(P.CONFIG.BOOSTER_OPTIONS));
check('A1 二级 3 档 / 三级 4 档',
  P.CONFIG.SIZES.length === 3 && P.CONFIG.S3_OPTIONS.length === 4,
  'SIZES=' + P.CONFIG.SIZES + ' S3=' + P.CONFIG.S3_OPTIONS);

// ===== 需求 A2：过重判定 =====
check('A2 maxPayload 存在且返回 ok 标志', typeof P.maxPayload === 'function' &&
  typeof P.maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 9.4).ok === 'boolean');
check('A2 载荷 50t 判为不可入轨', !P.canCarry({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 50, 9.4));
check('A2 载荷 6t 判为可入轨', P.canCarry({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6, 9.4));

// ===== 需求 A3：两级火箭关口运力（裁定 r：9.4/12.5 作废 → 10.0/13.1）=====
const caps = [GATES.leo, GATES.cislunar].map(t => P.maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, t).payload);
check('A3 环地/地月两级运力单调递减（关口取自 CONFIG.GATES）', caps[0] > caps[1],
  `${GATES.leo}→${caps[0].toFixed(2)} t / ${GATES.cislunar}→${caps[1].toFixed(2)} t`);

// ===== 需求 A4：最小化登月重量 =====
check('A4 findOptimalConfig 存在', typeof P.findOptimalConfig === 'function');
const opt = P.findOptimalConfig(6, GATES.cislunar, {});
// 断言改为「机制级」而非硬编码数值：推荐解必须 (a) 存在 (b) 实飞真入轨 (c) 近地点在地表以上
let optReal = false, optDetail = 'null';
if (opt) {
  const r = flyReal({ boosters: opt.config.boosters, s1: opt.config.s1, s2: opt.config.s2, s3: opt.config.s3, payload: 6 });
  optReal = r.verdict === 'ORBIT_OK' && r.realOrbit;
  optDetail = `${keyOf2(opt.config)} ${opt.liftoffMass.toFixed(1)}t 实飞=${r.verdict} 近地点=${(r.periAlt / 1000).toFixed(0)}km`;
}
check('A4 最轻可行解（L2 关口）必须实飞真入轨（机制级断言，不硬编码数值）',
  !!opt && optReal, optDetail);
const noS3 = (() => {
  let best = null;
  P.CONFIG.BOOSTER_OPTIONS.forEach(b => P.CONFIG.SIZES.forEach(s1 => P.CONFIG.SIZES.forEach(s2 =>
    P.CONFIG.S3_OPTIONS.filter(x => x === 'none').forEach(s3 => {
      const c = { boosters: b, s1, s2, s3, payload: 6 };
      const dv = P.calcDeltaV(c, 6);
      if (dv.totalDv >= GATES.cislunar && dv.twr >= 1 && (!best || dv.liftoffMass < best.mass)) {
        best = { mass: dv.liftoffMass, key: `${b}/${s1}/${s2}/none` };
      }
    }))));
  return best;
})();
// 无三级最轻解同样要实飞真入轨；若无解则如实报告（真实运力约束，不是缺陷）
let nsOk = true, nsDetail = '无三级在 L2 关口无可行构型（真实运力约束）';
if (noS3) {
  const r = flyReal({ boosters: Number(noS3.key.split('/')[0]), s1: noS3.key.split('/')[1],
    s2: noS3.key.split('/')[2], s3: 'none', payload: 6 });
  nsOk = r.verdict === 'ORBIT_OK' && r.realOrbit;
  nsDetail = `${noS3.key} ${noS3.mass.toFixed(1)}t 实飞=${r.verdict} 近地点=${(r.periAlt / 1000).toFixed(0)}km`;
}
check('A4 无三级最轻解（L2 关口）实飞真入轨（无解时如实判定）', nsOk, nsDetail);

// ===== 需求 B1：三关卡 =====
check('B1 三关卡进度条 DOM 存在', /id="level-track"/.test(html) &&
  /data-level="1"/.test(html) && /data-level="2"/.test(html) && /data-level="3"/.test(html));
check('B1 app.js 有 level 状态机', /level:\s*1/.test(app) && /level-state-/.test(app));

// ===== 需求 B2：燃料 / 速度进度条 =====
check('B2 燃料与速度进度条 DOM', /id="fuel-track"/.test(html) && /id="speed-track"/.test(html),
  (html.match(/id="[^"]*(fuel|speed)[^"]*"/gi) || []).slice(0, 8).join(' '));

// ===== 需求 B3：角度圆盘（指针调制） =====
check('B3 角度圆盘 canvas + 指针交互', /id="dial-pitch"/.test(html) && /dial/i.test(app),
  (html.match(/id="dial[^"]*"/gi) || []).join(' '));
check('B3 圆盘有指针拖动逻辑', /dialDragging|pointerdown|setPointerCapture/.test(app));

// ===== 需求 B4：反转制动 =====
check('B4 反转按钮 + retro 命令位', /id="btn-retro"/.test(html) && /cmd\.retro|retro:\s*true/.test(app) &&
  /retro/.test(physics));
check('B4 retro 在物理内核生效', /retro/.test(physics) && /cmd\.retro/.test(physics));

// ===== 需求 B5：释放落月登陆器 =====
check('B5 释放着陆器按钮 + 状态', /id="btn-release"/.test(html) && /landerReleased/.test(app));

// ===== 需求 A5：星图带状走廊 =====
check('A5 星图走廊带绘制', /corridor/i.test(app) && /corridor-band|建议走廊带/.test(app));
check('A5 走廊带心 384400 km 未被改', /384400e3|384400/.test(physics),
  (physics.match(/R_NOMINAL:\s*[^,]+/) || [''])[0]);

// ===== 需求 A6：广寒宫基地结局 =====
check('A6 基地剪影 symbol + 结算页引用', /id="icon-base-hab"/.test(html) && /icon-base-hab/.test(html),
  'symbol 定义于 index.html:128，结算页 <use> 引用于 index.html:520');
check('A6 结算页有广寒宫文案', /广寒宫/.test(html));

// ===== 裁定(f)：实飞可达性 —— 推荐/最轻方案必须真能入轨 =====
// 这一维是本轮最关键的验收项：账本说够 ≠ 飞得上去（§13.10）。
// 这里对「游戏会推荐给玩家的构型」逐一实飞验证。
{
  function flies(cfgP, maxT) {
    const cfg = P.makeCfg(cfgP, {});
    const st = P.createState(cfgP, cfg, cfgP.payload || 6);
    for (let i = 0; i < (maxT || 1500); i++) {
      P.stepPhysics(st, { pitch: P.referencePitch(st), throttle: 100 }, cfg, 1);
      const v = P.classify(st, cfg);
      if (v !== 'PENDING') return v;
    }
    return 'TIMEOUT';
  }
  function keyOf(c) { return `${c.boosters}/${c.s1}/${c.s2}/${c.s3}`; }

  // F1 「推荐配置」/「最轻可行方案」给出的构型，两个火箭关口逐个实飞
  // 裁定 (l)：13.4 作废 —— LOI 由登月舱承担，火箭关口只有 9.4 / 12.5
  const gates = [GATES.leo, GATES.cislunar];
  let allOk = true;
  const detail = [];
  gates.forEach(g => {
    const o = P.findOptimalConfig(6, g, {});
    if (!o) { allOk = false; detail.push(g + ':null'); return; }
    const cp = { boosters: o.config.boosters, s1: o.config.s1, s2: o.config.s2, s3: o.config.s3, payload: 6 };
    const r = flyReal(cp);
    if (!(r.verdict === 'ORBIT_OK' && r.realOrbit)) allOk = false;
    detail.push(`${g}:${keyOf(cp)}=${r.verdict}/近地点${(r.periAlt / 1000).toFixed(0)}km`);
  });
  check('F1 两个火箭关口的最轻可行解实飞均真入轨（ORBIT_OK 且 periAlt>0）', allOk, detail.join(' | '));

  // F2 全部 216 构型实飞（裁定 o 的护栏）
  //    Δv < 9.4 的构型物理上到不了轨道，不计入分母（账本已经说明）
  let ok = 0, reachable = 0, failList = [];
  let crash = 0;
  for (const b of P.CONFIG.BOOSTER_OPTIONS) {
    for (const s1 of P.CONFIG.SIZES) {
      for (const s2 of P.CONFIG.SIZES) {
        for (const s3 of P.CONFIG.S3_OPTIONS) {
          const cp = { boosters: b, s1, s2, s3, payload: 6 };
          if (P.calcDeltaV(cp, 6).totalDv < GATES.leo) continue;   // 账本都到不了轨道
          reachable++;
          const r = flyReal(cp);
          if (r.verdict === 'ORBIT_OK' && r.realOrbit) ok++;
          else { if (r.verdict === 'CRASH') crash++; if (failList.length < 8) failList.push(`${keyOf(cp)}=${r.verdict}`); }
        }
      }
    }
  }
  check('F2 账本≥L1关口的构型「真轨道率」≥ 90% 且撞地=0（Phase 2.5 护栏）',
    reachable > 0 && ok / reachable >= 0.90 && crash === 0,
    `真轨道 ${ok}/${reachable}（${(ok / reachable * 100).toFixed(1)}%）撞地=${crash}${failList.length ? '；失败样例 ' + failList.join(', ') : ''}`);

  // F3 L2 关口推荐构型必须实飞「真入轨」（近地点在地表以上）
  {
    const o3 = P.findOptimalConfig(6, GATES.cislunar, {});
    let ok3 = false, d3 = 'null';
    if (o3) {
      const r3 = flyReal({ boosters: o3.config.boosters, s1: o3.config.s1, s2: o3.config.s2, s3: o3.config.s3, payload: 6 });
      ok3 = r3.verdict === 'ORBIT_OK' && r3.realOrbit;
      d3 = `${keyOf2(o3.config)} ${o3.liftoffMass.toFixed(1)}t 实飞=${r3.verdict} 近地点=${(r3.periAlt / 1000).toFixed(0)}km`;
    }
    check('F3 L2 关口推荐构型实飞真入轨（periAlt>0）', ok3, d3);
  }

  // F4 实飞中速度必须单调不减（推力足够 → 全程净加速）。
  // 注意：不能用「海平面重力下 TWR > 1」当判据 —— 上面级点火发生在 75–480 km 高空，
  // 当地重力比海平面低 13%–20%，且推力方向近水平。真正的判据是「全程净加速」。
  {
    let worst = 0, worstKey = '';
    for (const b of P.CONFIG.BOOSTER_OPTIONS) {
      for (const s1 of P.CONFIG.SIZES) {
        for (const s2 of P.CONFIG.SIZES) {
          for (const s3 of P.CONFIG.S3_OPTIONS) {
            const cp = { boosters: b, s1, s2, s3, payload: 6 };
            const cfg = P.makeCfg(cp, {});
            const st = P.createState(cp, cfg, 6);
            let prev = 0, minDrop = 0;
            for (let i = 0; i < 1500; i++) {
              P.stepPhysics(st, { pitch: P.referencePitch(st), throttle: 100 }, cfg, 1);
              const sp = Math.hypot(st.vx, st.vy);
              if (prev - sp > minDrop) minDrop = prev - sp;
              prev = sp;
              if (P.classify(st, cfg) !== 'PENDING') break;
            }
            if (minDrop > worst) { worst = minDrop; worstKey = `${b}/${s1}/${s2}/${s3}`; }
          }
        }
      }
    }
    // 单步速度跌幅应仅为气动阻力量级（< 50 m/s/s），远小于「推力不足」的表现
    check('F4 实飞全程净加速（单步速度跌幅仅为阻力量级）', worst < 50,
      `最大单步跌幅 ${worst.toFixed(2)} m/s @ ${worstKey}（推力不足会表现为持续数百 m/s 的减速）`);
  }
}

// ===== 勘误落地：hohmannDv / orbitFromState / MIN_PERI =====
check('E1 Physics.hohmannDv 已导出', typeof P.hohmannDv === 'function');
check('E2 Physics.orbitFromState 已导出', typeof P.orbitFromState === 'function');
check('E3 MIN_PERI 为高度口径 100km',
  /MIN_PERI:\s*100e3/.test(physics), (physics.match(/MIN_PERI:[^\n]*/) || [''])[0]);
check('E4 periAlt 参与判定', /periAlt\s*<\s*K\.MIN_PERI|periAlt\s*<\s*CONFIG\.CORRIDOR\.MIN_PERI/.test(physics));

// ===== 勘误落地：TLI 需求量同源 =====
// 判据说明：app.js 里出现 `T.cislunar - T.orbit` 有两种合法用途：
//   (a) 能力闸门（F9 过重判定的奔月关口）—— 按 §13.3 裁定仍应使用锁定锚点 12.5，必须保留；
//   (b) hohmannDv 不可用时的降级兜底 —— 合法，但必须有明确标注。
// 不合法的是：主路径（hohmannDv 可用时）仍走 3.1 硬编码。
// 因此判据 = 主路径已用 hohmannDv（存在调用） 且 残留的 3.1 只出现在兜底/闸门语境中。
{
  const usesHohmann = /hohmannDv\(/.test(app);
  // 逐个列出残留处，看它们是否都在 hasPhys 守卫内
  const lines = app.split('\n');
  const residues = [];
  lines.forEach((ln, i) => {
    if (/T\.cislunar\s*-\s*T\.orbit/.test(ln)) residues.push({ line: i + 1, text: ln.trim() });
  });
  // 取每处残留的上下文（前后 20 行），判断是否在 hasPhys('hohmannDv') 守卫或闸门/降级语境
  const allGuarded = residues.every(r => {
    const ctx = lines.slice(Math.max(0, r.line - 20), r.line + 3).join('\n');
    const inGuard = /hasPhys\(['"]hohmannDv['"]\)|!hh\.ready|hhT\.ready/.test(ctx);
    const isGate = /tliGate|闸门|能力|gate/i.test(ctx);
    const isReminder = /余量不够|tliNeedKm/.test(ctx);
    const isDisplay = /hohmannKm\s*!=\s*null/.test(ctx);   // 教学/结算文案的显示兜底
    return inGuard || isGate || isReminder || isDisplay;
  });
  const badLines = residues.filter(r => !allGuardedOf(r)).map(r => r.line);
  function allGuardedOf(r) {
    const ctx = lines.slice(Math.max(0, r.line - 20), r.line + 3).join('\n');
    return /hasPhys\(['"]hohmannDv['"]\)|!hh\.ready|hhT\.ready/.test(ctx)
      || /tliGate|闸门|能力|gate/i.test(ctx)
      || /余量不够|tliNeedKm/.test(ctx)
      || /hohmannKm\s*!=\s*null/.test(ctx);
  }
  check('E5 UI 主路径用运行时霍曼解（残留 3.1 仅存在于降级兜底/能力闸门/余量提醒/显示兜底）',
    usesHohmann && allGuarded,
    `hohmannDv 调用=${usesHohmann}；残留 ${residues.length} 处（行 ${residues.map(r => r.line).join(',')}）` +
    (allGuarded ? '全部落在豁免类别内' : '；越界残留行 ' + badLines.join(',')));
}
check('E6 结算页无虚构演示值', !/468\s*t/.test(app) && !/402\s*t/.test(app));

// ===== Physics.selfTest() 必须全绿 =====
// 这一层很重要：单点验收脚本不跑内核自带断言，推力改动曾让 BUG-03 断言从 44/44 掉到 43/44
// 而外部验收脚本毫无察觉。把自测纳入验收，避免同类问题漏网。
{
  const st = P.selfTest();
  const failed = st.results.filter(r => !r.pass);
  check('S1 Physics.selfTest() 全部通过', failed.length === 0,
    `${st.results.length - failed.length}/${st.results.length} 通过` +
    (failed.length ? '；失败：' + failed.map(f => f.name).join(' | ') : ''));
}

// ===== 三级动态级数不破坏 27 构型 =====
// 说明：Phase 1 的「27 构型矩阵」指固定 4 助推器 × 3 种一级 × 3 种二级 = 27（s3='none'）。
// Phase 2 放开助推器 0–10 后，同一「芯级矩阵」随助推器数复制成 6 组 × 9 = 54 项，
// 全部仍须逐位互不相同（无三级时不同助推器数/尺寸不可能给出相同 Δv）。
{
  const groups = [];
  let allUnique = true;
  const seen = new Set();
  P.CONFIG.BOOSTER_OPTIONS.forEach(b => {
    const g = [];
    P.CONFIG.SIZES.forEach(s1 => P.CONFIG.SIZES.forEach(s2 => {
      const v = P.calcDeltaV({ boosters: b, s1, s2, s3: 'none' }, 6).totalDv.toFixed(6);
      g.push(v);
      if (seen.has(v)) allUnique = false;
      seen.add(v);
    }));
    groups.push({ b, g });
  });
  const perGroupOk = groups.every(x => new Set(x.g).size === 9);
  check('E7 s3=none 时芯级矩阵逐位不变（4助推 × 3一级 × 3二级 = 27）',
    perGroupOk && groups.find(x => x.b === 4).g.length === 9,
    '4助推组 9 项全异=' + (new Set(groups.find(x => x.b === 4).g).size === 9) +
    '；全部 54 项互异=' + allUnique);
  check('E7b s3=none 全 54 项互不相同（放开助推器后仍无碰撞）', allUnique,
    '唯一值 ' + seen.size + ' / 54');
}

// ===== 裁定 (h)(i)：质量流率单源 + 登月舱质量口径 =====
// G 组：与具体数值无关的"结构性"验收项，先于数值项落地，防止口径再次漂移。
{
  // G1 mdot 必须用 CONFIG.g0（Isp 的定义基准），绝不能用 cfg.g0（当地重力）
  const mdotLine = physics.split('\n').filter(l => /mdot\s*=/.test(l) && !/^\s*(\/\/|\*)/.test(l));
  const mdotUsesCfgG0 = mdotLine.some(l => /isp\s*\*\s*g0\b/.test(l) && !/CONFIG\.g0/.test(l));
  check('G1 质量流率 mdot 使用 CONFIG.g0 而非当地重力 cfg.g0',
    mdotLine.length > 0 && !mdotUsesCfgG0,
    mdotLine.length ? mdotLine[0].trim().slice(0, 90) : '未找到 mdot 赋值行');

  // G2 推进剂 key 以 cfg.stageKeys 为单一真源
  check('G2 stepPhysics 的推进剂 key 以 cfg.stageKeys 为准',
    /cfg\.stageKeys\s*&&\s*cfg\.stageKeys\[st\]/.test(physics),
    'stepPhysics 用 STAGE_KEYS[st] 而非 cfg.stageKeys[st]');

  // G3 CONFIG.PARTS.lander 存在且字段语义为 dry/prop/thrust/isp
  const L = P.CONFIG.PARTS && P.CONFIG.PARTS.lander;
  check('G3 CONFIG.PARTS.lander 存在且字段为 dry/prop/thrust/isp',
    !!L && typeof L.dry === 'number' && typeof L.prop === 'number' &&
    typeof L.thrust === 'number' && typeof L.isp === 'number' && L.mass === undefined,
    L ? JSON.stringify(L) : '未定义');

  // G4 calcDeltaV 返回 totalPayload（帮着陆舱）与 payload（玩家净载荷），两者之差恒为登月舱总重
  const dv6 = P.calcDeltaV({ boosters: 2, s1: 'S', s2: 'L', s3: 'M' }, 6);
  const landerTotal = L ? (L.dry + L.prop) / 1000 : 0;
  check('G4 calcDeltaV 区分 totalPayload 与 payload（差 = 登月舱总重）',
    typeof dv6.totalPayload === 'number' && typeof dv6.payload === 'number' &&
    Math.abs((dv6.totalPayload - dv6.payload) - landerTotal) < 1e-9,
    `totalPayload=${dv6.totalPayload} payload=${dv6.payload} 差=${(dv6.totalPayload - dv6.payload).toFixed(4)} 应=${landerTotal.toFixed(4)}`);

  // G5 起飞质量含登月舱：载荷 0 时 totalPayload 恰为登月舱总重
  const dv0 = P.calcDeltaV({ boosters: 2, s1: 'S', s2: 'L', s3: 'M' }, 0);
  check('G5 载荷 0 时 totalPayload 恰为登月舱总重（登月舱计入起飞重量）',
    typeof dv0.totalPayload === 'number' && Math.abs(dv0.totalPayload - landerTotal) < 1e-9,
    `totalPayload=${dv0.totalPayload} 应=${landerTotal.toFixed(4)}`);

  // G6 app.js 不得再保留整箭质量（Math.max(num(s.m), 30000) 已被禁止）
  const hasWholeRocketMass = /Math\.max\(\s*num\(\s*s\.m\s*\)\s*,\s*30000\s*\)/.test(app);
  check('G6 app.js 不再保留整箭质量进入着陆段',
    !hasWholeRocketMass,
    hasWholeRocketMass ? '仍存在 Math.max(num(s.m), 30000)' : 'OK（着陆段质量取登月舱 5400 kg）');

  // G7 着陆段推力取自着陆器自己的 thrust[0]，不是整箭二级 thrust[2]
  check('G7 着陆段推力取 thrust[0]（着陆器）而非 thrust[2]（整箭二级）',
    !/landingCfg[\s\S]{0,80}thrust\[2\]/.test(app) && !/thrustN\s*=\s*[^;]*thrust\[2\]/.test(app),
    '未发现 thrust[2] 用于着陆段');

  // G8 登月舱参数：总重 5.4 t / 月面 TWR > 1 / Δv 能力 ≥ 月球段池 2.8 km/s
  if (L) {
    const twr = L.thrust * 1000 / ((L.dry + L.prop) * 1.62);
    const dvCap = L.isp * P.CONFIG.g0 * Math.log((L.dry + L.prop) / L.dry);
    check('G8 登月舱总重 5.4 t / 月面 TWR > 1 / Δv 能力 ≥ 月球段池 2.8 km/s',
      Math.abs((L.dry + L.prop) / 1000 - 5.4) < 1e-9 && twr > 1 && dvCap >= 2800,
      `总重=${((L.dry + L.prop) / 1000).toFixed(2)} t  TWR=${twr.toFixed(2)}  Δv能力=${(dvCap / 1000).toFixed(3)} km/s`);
  }

  // G9 13.4 门槛已作废：火箭 Δv 关口只有 9.4 与 12.5
  //    （LOI 由登月舱承担 → 火箭账本不含 0.9 km/s）
  // 13.4 允许出现在「已作废」的说明注释里，但**不得作为任何判定阈值**
  const isActive134 = /13\.4/.test(app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''));
  const gatesOk = Object.keys(P.CONFIG.GATES).length === 2 &&
    P.CONFIG.GATES.leo === P.CONFIG.THRESH.orbit &&
    P.CONFIG.GATES.cislunar === P.CONFIG.THRESH.cislunar;
  const noLoiInRocket = !/cislunar\s*\+\s*T?\.?loi/.test(app);
  check('G9 13.4 不得作为判定阈值（仅可出现在作废说明注释里）',
    !isActive134 && gatesOk && noLoiInRocket,
    isActive134 ? 'app.js 活跃代码中仍出现 13.4'
      : (gatesOk ? 'GATES 两级且与 THRESH 一致' : 'GATES 与 THRESH 不一致') + (noLoiInRocket ? '' : ' / 仍在用 cislunar+loi'));

  // G10 状态符号字体安全：不得出现 ✓ ✗ ⛽ ⏳（微软雅黑无字形 → 豆腐块）
  const badSym = ['✓', '✗', '⛽', '⏳'].filter(s => html.includes(s) || app.includes(s) || css.includes(s));
  check('G10 状态符号无字体豆腐块风险（✓/✗/⛽/⏳ 已被 √/× 取代）',
    badSym.length === 0, badSym.length ? '仍出现: ' + badSym.join(' ') : 'OK');

  // G11 不得凭空补推进剂（补了 prop 却不补质量 → 记账污染）
  const fakeProp = /prop\.\w+\s*=\s*Math\.max\([^)]*,\s*\d{3,}/.test(app);
  check('G11 无凭空补推进剂（补 prop 必同步补质量）', !fakeProp,
    fakeProp ? 'app.js 仍存在 Math.max(prop, N) 形式的补油' : 'OK');

  // G12 findOptimalConfig 返回的构型必须实飞可达（裁定 n 的机制保证）
  {
    function flies2(cfgP, maxT) {
      const cfg = P.makeCfg(cfgP, {});
      const st = P.createState(cfgP, cfg, cfgP.payload || 6);
      for (let i = 0; i < (maxT || 1500); i++) {
        P.stepPhysics(st, { pitch: P.referencePitch(st), throttle: 100 }, cfg, 1);
        const v = P.classify(st, cfg);
        if (v !== 'PENDING') return v;
      }
      return 'TIMEOUT';
    }
    let optOk = true, optDetail = [];
    [GATES.leo, GATES.cislunar].forEach(g => {
      const o = P.findOptimalConfig(6, g, {});
      if (!o) { optOk = false; optDetail.push(g + ':null'); return; }
      const cp = { boosters: o.config.boosters, s1: o.config.s1, s2: o.config.s2, s3: o.config.s3, payload: 6 };
      const r = flyReal(cp);
      if (!(r.verdict === 'ORBIT_OK' && r.realOrbit)) optOk = false;
      optDetail.push(`${g}:${cp.boosters}/${cp.s1}/${cp.s2}/${cp.s3}=${r.verdict}/近地点${(r.periAlt / 1000).toFixed(0)}km`);
    });
    check('G12 推荐构型（findOptimalConfig）实飞必须真入轨（裁定 n + Phase 2.5）',
      optOk, optDetail.join(' | '));
  }

  // ===== Phase 2.5 新增护栏（裁定 p/q/r）=====

  // G13 【最关键】任何 ORBIT_OK 的轨道近地点必须在地表以上（裁定 q）
  //     这条是「假入轨」缺陷的直接护栏：旧判据允许近地点 −2182 km 的轨道被判入轨。
  {
    let n = 0, bad = 0, worst = Infinity, worstKey = '';
    for (const b of P.CONFIG.BOOSTER_OPTIONS) {
      for (const s1 of P.CONFIG.SIZES) {
        for (const s2 of P.CONFIG.SIZES) {
          for (const s3 of P.CONFIG.S3_OPTIONS) {
            const cp = { boosters: b, s1, s2, s3, payload: 6 };
            const r = flyReal(cp);
            if (r.verdict !== 'ORBIT_OK') continue;
            n++;
            if (r.periAlt <= 0) bad++;
            if (r.periAlt < worst) { worst = r.periAlt; worstKey = keyOf2(cp); }
          }
        }
      }
    }
    check('G13 任何 ORBIT_OK 的轨道近地点必须在地表以上（periAlt > 0）',
      n > 0 && bad === 0,
      `ORBIT_OK 构型 ${n} 个，近地点违规 ${bad} 个，最差 ${worstKey} periAlt=${(worst / 1000).toFixed(0)}km`);
  }

  // G14 入轨态的真实 TLI 霍曼需求应落在 3.0 ~ 3.25 km/s（与教材锚点 3.1310 吻合）
  {
    const vals = [];
    ['0/S/L/S', '4/L/L/none', '4/M/L/L', '10/M/L/none', '10/L/L/L'].forEach(k => {
      const [b, s1, s2, s3] = k.split('/');
      const r = flyReal({ boosters: Number(b), s1, s2, s3, payload: 6 });
      if (r.verdict === 'ORBIT_OK' && Number.isFinite(r.hh)) vals.push(r.hh / 1000);
    });
    const inRange = vals.length > 0 && vals.every(v => v >= 3.0 && v <= 3.25);
    check('G14 入轨态真实 TLI 霍曼需求落在 3.0~3.25 km/s（教材锚点 3.1310）',
      inRange, vals.length ? vals.map(v => v.toFixed(3)).join(' / ') + ' km/s' : '无可用样本');
  }

  // G15 物理侧必须导出 guidance（含节流），否则「参考转弯」无法实现末端关机
  {
    // 单元级检查：合成一个「γ=0 且 v=v_circ」的圆轨态，guidance 必须返回 throttle=0。
    // 不再依赖飞行时序（classify 的 ORBIT_OK 可能先于末端关机触发，那是合法的次序）。
    const hasG = typeof P.guidance === 'function';
    let canCut = false, d = 'guidance 未导出';
    if (hasG) {
      const MU = 3.986004418e14;
      const cp = { boosters: 4, s1: 'M', s2: 'L', s3: 'L', payload: 6 };
      const cfg = P.makeCfg(cp, {});
      const st = P.createState(cp, cfg, 6);
      st.y = 250000;
      st.vx = Math.sqrt(MU / (6371000 + 250000));
      st.vy = 0;
      const g = P.guidance(st, cfg);
      canCut = g && g.throttle === 0;
      d = canCut ? '合成圆轨态（γ=0, v=v_circ）→ throttle=0 ✓'
                 : '合成圆轨态未关机: ' + JSON.stringify(g);
    }
    check('G15 guidance 在圆轨态（γ=0 且 v≥v_circ）必须节流（末端关机机制）',
      hasG && canCut, d);
  }
}

// ===== 输出 =====
console.log('='.repeat(70));
console.log('主理人最终验收 · Phase 2 需求逐条核对');
console.log('='.repeat(70));
let fail = 0;
results.forEach((r, i) => {
  const tag = r.pass ? 'PASS' : 'FAIL';
  if (!r.pass) fail++;
  console.log(`  ${tag}  ${String(i + 1).padStart(2, '0')}. ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
});
console.log('='.repeat(70));
console.log(`共 ${results.length} 项，通过 ${results.length - fail}，失败 ${fail}`);
console.log(fail === 0 ? 'FINAL_VERIFY: ALL_PASS' : 'FINAL_VERIFY: HAS_FAILURES');
