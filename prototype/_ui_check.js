/* 《广寒宫任务》UI 侧自检 —— prototype/_ui_check.js
 *
 * 用途：把 Phase 2 §13.9 / §13.10 / §13.13 / §13.15 / §13.16 的
 *       「界面显示值 = 燃烧判定值」「判定与执行同源」「跨关口不比较」这几条红线钉死，
 *       并给主理人全部必须看到的数字。
 *
 * 运行：node prototype/_ui_check.js
 * 退出码：0 = 全通过；1 = 有失败项
 *
 * 设计原则（本脚本存在的唯一理由）：
 *   每个数字都来自 **app.js 里真实的 burnPlan() / tliHohmann() / tliContext() /
 *   corridorOf() / releaseLander() / startLanding() / landingTick() / refreshAssembly() 调用**，
 *   不是把公式重抄一遍。做法是把 physics.js 与 app.js 原样加载进一个 Node vm 沙箱
 *   （配一套最小 DOM 桩），再通过 app.js 暴露的 GAME_DEBUG 钩子驱动。
 *   因此 app.js 改了，这里立刻跟着变。
 *
 * 断言分组：
 *   U1  干净入轨 · 窗口内 → 界面显示的 TLI 需求量 ≈ 3.13 km/s
 *   U2  干净入轨 · 窗口外（eff=0.7）→ ≈ 4.47 km/s
 *   U3  超逃逸（vx=20000）→ 不崩、TLI 按钮禁用、给出可读原因
 *   U4  走廊带心实飞 → checkCorridor 的 rApo ≈ 384 400 km、offset ≈ 0
 *   U5  降级路径（物理内核缺 hohmannDv / hohmannDvFrom）→ 必须明确标注
 *   U6  裁定 m4：dvVec 未清零时第一次点 TLI 仍能点火（且快照与清零都发生）
 *   U7  裁定 m5：TLI 默认 pitch = 0（切向），与走廊解同源
 *   U8  裁定 m6：默认载荷 2.0 t，默认构型 4/L/L/无三级 两关都过得去
 *   U9  裁定 k：LOI 推进剂来自 state.prop.lander，末级推进剂不被补油
 *   U10 裁定 g/i：释放落月登陆器后 game.sim.m == 登月舱总重（读物理内核，不写死）
 *   U11 裁定 g：着陆段 2500 m / −25 m/s 起降 → 触地 ≤ 2 m/s，推进剂未耗尽
 *   U12 裁定 g：4 个构型都过着陆段
 *   U13 裁定 m/o：13.4 不出现在任何火箭 Δv 门槛处；全站无豆腐块符号
 *   U14 P1-1：窗口内 Δv 不足 → danger 态 + 差额文案
 *   U15 P1-2：任何燃烧期间「反转制动」锁定
 *   U16 P1-4：「最轻可行方案」无解 ≠ 物理内核能力不足
 *   U17 裁定 m8：建议的 pitch（起飞俯仰角）与 tliPitch（TLI 点火方向）分离
 *   U18 裁定 m10：评级分母按玩家实际完成的关口取
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;

/* ============================ 最小 DOM 桩 ============================ */
/* app.js 只用到很少的 DOM API（document.getElementById / querySelector(All) /
 * createElement / addEventListener，canvas 2d context，window.Physics 等）。
 * 这里用 Proxy 兜住未声明的属性，任何未知调用都变成 no-op，
 * 保证自检脚本只测「数值口径」，不测渲染。 */

function ctx2d() {
  const noop = function () {};
  return {
    canvas: null, fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
    globalAlpha: 1, lineCap: '', lineJoin: '', textAlign: '', textBaseline: '',
    shadowBlur: 0, shadowColor: '', filter: 'none',
    measureText: () => ({ width: 0 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData: noop, setTransform: noop, resetTransform: noop,
    save: noop, restore: noop, translate: noop, rotate: noop, scale: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
    arc: noop, arcTo: noop, ellipse: noop, rect: noop,
    quadraticCurveTo: noop, bezierCurveTo: noop,
    fill: noop, stroke: noop, clip: noop,
    fillRect: noop, strokeRect: noop, clearRect: noop,
    fillText: noop, strokeText: noop, drawImage: noop, setLineDash: noop
  };
}

function makeEl(tag) {
  const attrs = {};
  const cls = new Set();
  const target = {
    tagName: String(tag || 'div').toUpperCase(),
    nodeType: 1, id: '', className: '', textContent: '', innerHTML: '', innerText: '',
    value: '', title: '', hidden: false, disabled: false, checked: false,
    childElementCount: 0, children: [], childNodes: [], parentNode: null,
    width: 0, height: 0, clientWidth: 420, clientHeight: 260,
    offsetWidth: 420, offsetHeight: 260, scrollTop: 0, scrollLeft: 0,
    style: {}, dataset: {},
    classList: {
      add: function () { Array.prototype.forEach.call(arguments, (c) => cls.add(c)); },
      remove: function () { Array.prototype.forEach.call(arguments, (c) => cls.delete(c)); },
      toggle: (c, force) => {
        if (force === undefined) { cls.has(c) ? cls.delete(c) : cls.add(c); }
        else if (force) { cls.add(c); } else { cls.delete(c); }
      },
      contains: (c) => cls.has(c),
      replace: (a, b) => { cls.delete(a); cls.add(b); }
    },
    setAttribute: (n, v) => { attrs[n] = String(v); },
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    removeAttribute: (n) => { delete attrs[n]; },
    hasAttribute: (n) => n in attrs,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    appendChild: (c) => c,
    removeChild: () => {},
    insertBefore: () => {},
    replaceChild: () => {},
    cloneNode: () => makeEl(tag),
    contains: () => false,
    closest: () => null,
    matches: () => false,
    focus: () => {}, blur: () => {}, click: () => {}, scrollIntoView: () => {},
    getBoundingClientRect: () => ({
      left: 0, top: 0, right: 420, bottom: 260, width: 420, height: 260, x: 0, y: 0
    }),
    getContext: () => ctx2d(),
    toDataURL: () => 'data:,'
  };
  return new Proxy(target, {
    get(obj, key) {
      if (key in obj) return obj[key];
      if (typeof key === 'symbol') return undefined;
      // 未声明的属性 → 空函数（app.js 对未知节点/未实现 API 的调用一律忽略）
      return function () { return null; };
    },
    set(obj, key, value) { obj[key] = value; return true; }
  });
}

function makeDoc() {
  const registry = new Map();
  return {
    getElementById(id) {
      if (!registry.has(id)) registry.set(id, makeEl('div'));
      return registry.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
    body: makeEl('body'),
    documentElement: makeEl('html')
  };
}

/* ============================ 加载沙箱 ============================ */

const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Math, JSON, Date, Number, String, Boolean, Array, Object, RegExp, Error,
  isFinite, isNaN, parseFloat, parseInt, Uint8ClampedArray, Float64Array, Map, Set
};
sandbox.window = sandbox;
sandbox.document = makeDoc();
sandbox.navigator = { userAgent: 'node-ui-check', language: 'zh-CN' };
sandbox.devicePixelRatio = 1;
sandbox.requestAnimationFrame = () => 0;
sandbox.cancelAnimationFrame = () => {};
sandbox.addEventListener = () => {};
sandbox.removeEventListener = () => {};
sandbox.location = { href: 'file:///prototype/index.html' };

const ctx = vm.createContext(sandbox);

function loadFile(name) {
  const src = fs.readFileSync(path.join(DIR, name), 'utf8');
  vm.runInContext(src, ctx, { filename: name });
}

loadFile('physics.js');
if (!sandbox.Physics) {
  console.error('UI_CHECK_RESULT: FAIL — physics.js 未能在沙箱里挂出 window.Physics');
  process.exit(1);
}
loadFile('app.js');
if (!sandbox.GAME_DEBUG || typeof sandbox.GAME_DEBUG.uiCheck !== 'function') {
  console.error('UI_CHECK_RESULT: FAIL — app.js 未能在沙箱里挂出 GAME_DEBUG.uiCheck');
  process.exit(1);
}

const DBG = sandbox.GAME_DEBUG;

/* 启动时的默认构型（§13.17.5：默认构型由 Physics.findOptimalConfig 求解，
 *   关口改成 10.0 / 13.1 之后写死的 4/L/L/无三级 会让默认载荷被 F9 拦下）。 */
const DEFAULT_CFG = Object.assign({}, DBG.config);

/* ============================ 断言框架 ============================ */

let pass = 0, fail = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) { pass++; console.log('  PASS  ' + name + '  — ' + detail); }
  else { fail++; failures.push(name + ' — ' + detail); console.log('  FAIL  ' + name + '  — ' + detail); }
}
function section(t) { console.log('\n' + '='.repeat(76) + '\n' + t + '\n' + '='.repeat(76)); }

const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= tol;

/* 干净入轨基准：LEO 200 km 圆轨（物理 §13.4 的验算基线） */
const CLEAN_LEO = { y: 200e3, vx: 7783.0928, vy: 0, dvVec: { x: 0, y: 0 } };
/* 火箭池余量：干净构型入轨后还剩约 3.7 km/s（够窗口内点火） */
const POOL_AFTER_ORBIT = 3.7e3 * 1000;

console.log('《广寒宫任务》UI 自检 · 运行于 ' + new Date().toISOString());

/* ------------------------------------------------------------------ */
section('U1 · 干净入轨 · 窗口内（eff = 1）→ 界面显示的 TLI 需求量');

const u1 = DBG.uiCheck({
  sim: Object.assign({}, CLEAN_LEO),
  dvPoolMs: POOL_AFTER_ORBIT,
  windowOpen: true
});

check('U1-a burnPlan 判定为可解', u1.solvable === true,
  'solvable=' + u1.solvable + ' · eff=' + u1.eff);
check('U1-b 运行时霍曼解 ≈ 3.131 km/s（物理 §13.4 基线 3130.9744 m/s）',
  near(u1.hohmannKm, 3.1309744, 0.002),
  'hohmannDv = ' + (u1.hohmannKm * 1000).toFixed(4) + ' m/s → ' +
  (u1.hohmannKm == null ? '—' : u1.hohmannKm.toFixed(6)) + ' km/s');
check('U1-c 窗口内需求 needKm ≈ 3.131 km/s（eff=1，与霍曼解同值）',
  near(u1.needKm, 3.1309744, 0.002),
  'needKm = ' + u1.needKm.toFixed(6) + ' km/s · needMs = ' + u1.needMs.toFixed(4) + ' m/s');
check('U1-d 显示值与判定值同源：needKm === needMs/1000',
  near(u1.needKm, u1.needMs / 1000, 1e-12),
  'needKm=' + u1.needKm + ' vs needMs/1000=' + (u1.needMs / 1000));
check('U1-e 界面提示文本里出现的是 needKm（3.131），不是别的口径',
  u1.hintText.indexOf('3.131') >= 0,
  'hint = ' + u1.hintText);
check('U1-f TLI 按钮可用（未禁用）', u1.buttonEnabled === true,
  'button = ' + u1.buttonLabel);

/* ------------------------------------------------------------------ */
section('U2 · 干净入轨 · 窗口外（eff = 0.7）→ 界面显示的 TLI 需求量');

const u2 = DBG.uiCheck({
  sim: Object.assign({}, CLEAN_LEO),
  dvPoolMs: POOL_AFTER_ORBIT,
  windowOpen: false
});

check('U2-a 效率取窗口外的 0.7', u2.eff === 0.7, 'eff = ' + u2.eff);
check('U2-b 窗口外需求 needKm ≈ 4.473 km/s（= 3.131 / 0.7）',
  near(u2.needKm, 3.1309744 / 0.7, 0.005),
  'needKm = ' + u2.needKm.toFixed(6) + ' km/s');
check('U2-c 需求量随效率放大、霍曼解本身不变',
  near(u2.baseKm, u1.baseKm, 1e-9) && u2.needKm > u1.needKm,
  'baseKm ' + u2.baseKm.toFixed(6) + ' → needKm ' + u2.needKm.toFixed(6));
check('U2-d 显示值与判定值同源：needKm === needMs/1000',
  near(u2.needKm, u2.needMs / 1000, 1e-12),
  'needKm=' + u2.needKm + ' vs needMs/1000=' + (u2.needMs / 1000));
check('U2-e 界面提示文本里出现的是 needKm（4.473）',
  u2.hintText.indexOf('4.473') >= 0,
  'hint = ' + u2.hintText);

/* ------------------------------------------------------------------ */
section('U3 · 超逃逸（vx = 20000）→ 不崩、按钮禁用、给出可读原因');

const u3 = DBG.uiCheck({
  sim: { y: 200e3, vx: 20000, vy: 0, dvVec: { x: 0, y: 0 } },
  dvPoolMs: POOL_AFTER_ORBIT,
  windowOpen: true
});

check('U3-a 不抛异常、脚本跑到这里就是证据', true, 'uiCheck 正常返回');
check('U3-b 判定为无解', u3.solvable === false,
  'solvable=' + u3.solvable + ' · needKm=' + u3.needKm);
check('U3-c needKm 是 NaN 而不是 0（不编数、不显示 0.0）',
  Number.isNaN(u3.needKm) === true,
  'needKm = ' + u3.needKm + ' · needMs = ' + u3.needMs);
check('U3-d TLI 按钮被禁用', u3.buttonEnabled === false,
  'button = ' + u3.buttonLabel);
check('U3-e 按钮旁给出可读原因（含「无法抵达月球」与 L1 提示）',
  u3.buttonLabel.indexOf('无解') >= 0 &&
  u3.hohmannMsg.indexOf('当前轨道无法抵达月球') >= 0 &&
  u3.hohmannMsg.indexOf('L1') >= 0,
  'label = ' + u3.buttonLabel + ' · msg = ' + u3.hohmannMsg);

/* ------------------------------------------------------------------ */
section('U4 · 走廊带心实飞 → checkCorridor 的 rApo ≈ 384 400 km、offset ≈ 0');

const u4 = DBG.uiCheck({
  sim: Object.assign({}, CLEAN_LEO),
  dvPoolMs: POOL_AFTER_ORBIT,
  windowOpen: true,
  applyHohmann: true
});

const cor = u4.corridor;
check('U4-a 走廊判定有结果', !!cor, cor ? 'reason=' + cor.reason : 'null');
if (cor) {
  check('U4-b 判定为带内', cor.ok === true, 'ok=' + cor.ok + ' · reason=' + cor.reason);
  check('U4-c 远地点 rApo ≈ 384 400 km',
    near(cor.rApo / 1000, 384400, 1.0),
    'rApo = ' + (cor.rApo / 1000).toFixed(2) + ' km');
  check('U4-d 偏移 offset ≈ 0（|offset| < 0.01）',
    Math.abs(cor.offset) < 0.01,
    'offset = ' + cor.offset + ' · offsetPct = ' + cor.offsetPct + ' %');
  check('U4-e 近地点 periAlt ≈ 200 km（距地表高度口径，§13.5）',
    near(cor.periAlt / 1000, 200, 1.0),
    'periAlt = ' + (cor.periAlt / 1000).toFixed(2) + ' km（距地表）');
}

/* ------------------------------------------------------------------ */
section('U5 · 降级路径（物理内核缺 hohmannDv / hohmannDvFrom）→ 必须明确标注，不能静默用错值');

const savedHoh = sandbox.Physics.hohmannDv;
const savedHohFrom = sandbox.Physics.hohmannDvFrom;
delete sandbox.Physics.hohmannDv;
delete sandbox.Physics.hohmannDvFrom;
let u5 = null;
try {
  u5 = DBG.uiCheck({
    sim: Object.assign({}, CLEAN_LEO),
    dvPoolMs: POOL_AFTER_ORBIT,
    windowOpen: true
  });
} finally {
  if (savedHoh) sandbox.Physics.hohmannDv = savedHoh;
  if (savedHohFrom) sandbox.Physics.hohmannDvFrom = savedHohFrom;
}

check('U5-a 不抛异常并标记为降级', u5 && u5.degraded === true,
  'degraded=' + (u5 && u5.degraded) + ' · baseKm=' + (u5 && u5.baseKm));
check('U5-b 降级值回落到锁定锚点 3.1 km/s', u5 && near(u5.baseKm, 3.1, 1e-9),
  'baseKm = ' + (u5 && u5.baseKm));
check('U5-c 界面明确标注「降级」与「物理内核未就绪」',
  u5 && u5.buttonLabel.indexOf('降级') >= 0 &&
  u5.hintText.indexOf('物理内核未就绪') >= 0,
  'label = ' + (u5 && u5.buttonLabel) + ' · hint = ' + (u5 && u5.hintText));
check('U5-d 降级时不得谎称是霍曼解',
  u5 && u5.hintText.indexOf('霍曼解') < 0,
  'hint 里不含「霍曼解」');

/* ------------------------------------------------------------------ */
section('U6 · 裁定 m4：dvVec 未清零时，第一次点 TLI 仍必须能点火成功');

/* 上升段累积的 dvVec（真实实飞量级）：不前置清零会被重复计入 → 速度 14000+ → NaN → 必失败 */
const STALE_DV = { x: 7194.2, y: 4090.3 };
/* 构型必须能带 2.0 t 送到 L2 关口（13.1），否则 F9 会先拦下（那不是被测的东西） */
const TLI_OK_CFG = { boosters: 2, s1: 'M', s2: 'L', s3: 'M', payload: 2.0 };
const u6 = DBG.tliIgnitionCheck({
  sim: { y: 498.7e3, vx: 7222, vy: 0, dvVec: { x: STALE_DV.x, y: STALE_DV.y } },
  dvPoolMs: 620e3,
  windowOpen: true,
  config: TLI_OK_CFG
});

check('U6-a 点火成功（game.burn 建立），不再出现「当前状态无法执行这次点火」',
  u6.ok === true && u6.failCode === null,
  'burn=' + u6.ok + ' · failCode=' + u6.failCode + ' · need=' +
  (u6.need != null ? u6.need.toFixed(1) + ' m/s' : 'null'));
check('U6-b 需求量是有限正数（不是 NaN）',
  Number.isFinite(u6.baseKm) && u6.baseKm > 0,
  'baseKm = ' + u6.baseKm + ' km/s · hohmannKm = ' + u6.hohmannKm);
check('U6-c 点火前快照已建立（tliOrigin）',
  !!u6.tliOrigin && Number.isFinite(u6.tliOrigin.vx),
  'tliOrigin = ' + JSON.stringify(u6.tliOrigin));
check('U6-d dvVec 已清零并从本段重新累积',
  !!u6.dvVec && Math.abs(u6.dvVec.x) < 1e-9 && Math.abs(u6.dvVec.y) < 1e-9,
  'dvVec = ' + JSON.stringify(u6.dvVec) + '（上升段累积量 ' +
  JSON.stringify(STALE_DV) + ' 已丢弃）');

/* ------------------------------------------------------------------ */
section('U7 · 裁定 m5：TLI 默认 pitch = 0（切向），与走廊解同源');

check('U7-a TLI 点火方向为 0°（纯切向）', u6.pitch === 0,
  'pitch = ' + u6.pitch + '°');
check('U7-b TLI 不是制动（retro = false）', u6.retro === false,
  'retro = ' + u6.retro);
/* 切向烧这一个 Δv → 走廊偏移 |offset| ≤ 1%（物理 R15-c 已锁，本处再验一次 UI 口径） */
const u7 = DBG.uiCheck({
  sim: { y: 498.7e3, vx: 7222, vy: 0, dvVec: { x: 0, y: 0 } },
  dvPoolMs: 620e3,
  windowOpen: true,
  applyHohmann: true
});
check('U7-c 切向烧霍曼解 → 走廊偏移 |offset| ≤ 1%',
  u7.corridor && Math.abs(u7.corridor.offsetPct) <= 1.0,
  'offsetPct = ' + (u7.corridor ? u7.corridor.offsetPct : 'null') + ' % · rApo = ' +
  (u7.corridor ? (u7.corridor.rApo / 1000).toFixed(1) + ' km' : 'null'));

/* ------------------------------------------------------------------ */
section('U8 · 裁定 m6 + §13.17.5：默认载荷 2.0 t，默认构型（由物理内核求解）两关都过得去');

const asmDefault = DBG.assemblyCheck({ config: DEFAULT_CFG });
check('U8-a 默认载荷 = 2.0 t',
  asmDefault.defaultPayloadT === 2.0 && asmDefault.config.payload === 2,
  'DEFAULT_PAYLOAD_T = ' + asmDefault.defaultPayloadT + ' · config.payload = ' +
  asmDefault.config.payload);
check('U8-b 环地关口（L1）运力 ≥ 默认载荷 2.0 t',
  asmDefault.capLeo && asmDefault.capLeo.ok !== false &&
  asmDefault.capLeo.payload >= 2.0,
  'capLeo.payload = ' + (asmDefault.capLeo ? asmDefault.capLeo.payload : 'null') + ' t');
check('U8-c 地月关口（L2）运力 ≥ 默认载荷 2.0 t（默认构型开箱可通关）',
  asmDefault.capTli && asmDefault.capTli.ok !== false &&
  asmDefault.capTli.payload >= 2.0,
  'capTli.payload = ' + (asmDefault.capTli ? asmDefault.capTli.payload : 'null') + ' t');
check('U8-d 运力读数只有两档火箭门槛 + 一档登月舱段（13.4 已作废）',
  asmDefault.capLoiKm === 2.8 &&
  asmDefault.capLoiText.indexOf('2.8 km/s') >= 0 &&
  asmDefault.capLoiText.indexOf('登月舱') >= 0,
  'capLoi = ' + asmDefault.capLoiText);
check('U8-e 装配页显示「已挂载落月登陆器 5.4 t（干重 2.0 t + 推进剂 3.4 t）」',
  asmDefault.landerNote.indexOf('5.4 t') >= 0 &&
  asmDefault.landerNote.indexOf('干重 2.0 t') >= 0 &&
  asmDefault.landerNote.indexOf('推进剂 3.4 t') >= 0,
  'landerNote = ' + asmDefault.landerNote);
check('U8-f 登月舱总重与物理内核一致（5.4 t = 5400 kg）',
  near(asmDefault.landerTotalT, 5.4, 1e-9) && near(asmDefault.landerDryT, 2.0, 1e-9) &&
  near(asmDefault.landerPropT, 3.4, 1e-9),
  '总重 ' + asmDefault.landerTotalT + ' t = 干重 ' + asmDefault.landerDryT +
  ' t + 推进剂 ' + asmDefault.landerPropT + ' t');

/* ------------------------------------------------------------------ */
section('U9 · 裁定 k：LOI 推进剂来自 state.prop.lander，末级推进剂不被补油');

const u9 = DBG.landingCheck({
  config: { boosters: 2, s1: 'S', s2: 'L', s3: 'M', payload: 2.0 },
  loi: true, loiSteps: 10, dt: 0.2
});
check('U9-a LOI 段推进剂来自 state.prop.lander（登月舱推进剂递减）',
  u9.ok && u9.loi && u9.loi.lander < u9.landerPropKg,
  'prop.lander ' + u9.landerPropKg + ' → ' + (u9.loi ? u9.loi.lander : 'null') + ' kg');
check('U9-b 末级推进剂未被补油（s2 / s3 不增）',
  u9.ok && u9.loi &&
  u9.loi.s2 <= u9.propBefore.s2 && u9.loi.s3 <= u9.propBefore.s3,
  's2 ' + u9.propBefore.s2 + ' → ' + (u9.loi ? u9.loi.s2 : 'null') +
  ' · s3 ' + u9.propBefore.s3 + ' → ' + (u9.loi ? u9.loi.s3 : 'null'));
check('U9-c LOI 段质量仍是整箭总和（末级还没抛弃）',
  u9.ok && u9.loi && u9.loi.massAfter > u9.landerTotalKg,
  'LOI 质量 ' + (u9.loi ? u9.loi.massAfter : 'null') + ' kg > 舱总重 ' +
  u9.landerTotalKg + ' kg');

/* ------------------------------------------------------------------ */
section('U10 · 裁定 g/i：释放落月登陆器后 game.sim.m == 登月舱总重');

check('U10-a 分离动作成功', u9.ok && u9.released === true, 'released = ' + u9.released);
check('U10-b 分离后质量 == 登月舱总重（读物理内核，不写死）',
  u9.ok && Math.abs(u9.massAfterRelease - u9.landerTotalKg) < 1e-6,
  'massAfterRelease = ' + u9.massAfterRelease + ' kg · 舱总重 = ' +
  u9.landerTotalKg + ' kg');
check('U10-c 分离后 prop.lander == 登月舱推进剂，其余级推进剂清零',
  u9.ok && u9.propAfterRelease.lander === u9.landerPropKg &&
  u9.propAfterRelease.b === 0 && u9.propAfterRelease.s1 === 0 &&
  u9.propAfterRelease.s2 === 0 && u9.propAfterRelease.s3 === 0,
  JSON.stringify(u9.propAfterRelease));

/* ------------------------------------------------------------------ */
section('U11 · 裁定 g：着陆段 2500 m / −25 m/s 起降 → 触地 ≤ 2 m/s，推进剂未耗尽');

const u11 = DBG.landingCheck({
  config: { boosters: 2, s1: 'S', s2: 'L', s3: 'M', payload: 2.0 },
  loi: false, dt: 0.2
});
check('U11-a 着陆段跑完（未触发 F8）',
  u11.ok && !u11.failed,
  'failed = ' + u11.failed + ' · steps = ' + u11.steps);
check('U11-b 触地速度 ≤ 2 m/s',
  u11.ok && Number.isFinite(u11.touchdown) && u11.touchdown <= 2,
  'touchdown = ' + (u11.touchdown != null ? u11.touchdown.toFixed(3) : 'null') + ' m/s');
check('U11-c 推进剂未耗尽（还有剩余）',
  u11.ok && u11.propLeft > 0,
  'propLeft = ' + u11.propLeft + ' kg / ' + u9.landerPropKg + ' kg');
check('U11-d Δv 池仍有剩余',
  u11.ok && u11.poolLeftMs > 0,
  'poolLeft = ' + (u11.poolLeftMs != null ? u11.poolLeftMs.toFixed(0) : 'null') + ' m/s');
check('U11-e 着陆后质量 == 干重 + 剩余推进剂（推进剂烧掉的都算消耗）',
  u11.ok && Math.abs(u11.massLeft - (u11.landerDryKg + u11.propLeft)) < 1,
  'massLeft = ' + u11.massLeft.toFixed(1) + ' kg = 干重 ' + u11.landerDryKg +
  ' kg + 余油 ' + u11.propLeft.toFixed(1) + ' kg');

/* ------------------------------------------------------------------ */
section('U12 · 裁定 g：4 个构型都过着陆段');

const FOUR = [
  { boosters: 2, s1: 'S', s2: 'L', s3: 'M' },
  { boosters: 0, s1: 'L', s2: 'L', s3: 'M' },
  { boosters: 4, s1: 'L', s2: 'L', s3: 'none' },
  { boosters: 4, s1: 'S', s2: 'L', s3: 'L' }
];
FOUR.forEach(function (c) {
  const r = DBG.landingCheck({ config: c, loi: false, dt: 0.2 });
  const label = c.boosters + '/' + c.s1 + '/' + c.s2 + '/' + (c.s3 === 'none' ? '无三级' : '三级 ' + c.s3);
  check('U12 · ' + label + ' 着陆段触地 ≤ 2 m/s 且推进剂未耗尽',
    r.ok && !r.failed && Number.isFinite(r.touchdown) && r.touchdown <= 2 && r.propLeft > 0,
    'touchdown = ' + (r.touchdown != null ? r.touchdown.toFixed(3) : 'null') +
    ' m/s · propLeft = ' + r.propLeft + ' kg · 起飞质量 = ' +
    (r.liftoffMass != null ? r.liftoffMass.toFixed(0) : 'null') + ' kg');
});

/* ------------------------------------------------------------------ */
section('U13 · 裁定 m/o：13.4 不在火箭 Δv 门槛处；全站无豆腐块符号');

const SRC = ['index.html', 'app.js', 'style.css'].map(function (f) {
  return { f: f, s: fs.readFileSync(path.join(DIR, f), 'utf8') };
});
/* 豆腐块字符集：✓(2713) ✗(2717) ✕(2715) ⛽(26FD) ⏳(23F3) ↗(2197) ⟲(27F2) ⚠(26A0) */
const TOFU = ['\u2713', '\u2717', '\u2715', '\u26FD', '\u23F3', '\u2197', '\u27F2', '\u26A0'];
SRC.forEach(function (o) {
  const hits = TOFU.filter(function (c) { return o.s.indexOf(c) >= 0; });
  check('U13-a ' + o.f + ' 无豆腐块符号（√ / × / ○ / ↑ 规范）', hits.length === 0,
    hits.length ? ('仍存在 ' + hits.map(c => 'U+' + c.charCodeAt(0).toString(16)).join(', ')) : '0 处');
});
const thresholdHits = [];
SRC.forEach(function (o) {
  o.s.split('\n').forEach(function (line, i) {
    if (line.indexOf('13.4') < 0) return;
    const t = line.trim();
    // 允许：注释行（/* * //）与规格章节引用（§13.4）
    if (/^(\/\*|\*|\/\/)/.test(t) || t.indexOf('§13.4') >= 0) return;
    thresholdHits.push(o.f + ':' + (i + 1) + ' ' + t);
  });
});
check('U13-b 13.4 不出现在任何代码行（只允许出现在注释 / 规格引用里）',
  thresholdHits.length === 0,
  thresholdHits.length ? thresholdHits.join(' | ') : '0 处代码引用');
check('U13-c 火箭 Δv 门槛只有 9.4 与 12.5（第三档是登月舱 2.8 km/s）',
  near(asmDefault.capLoiKm, 2.8, 1e-9) &&
  /9\.4/.test(asmDefault.capLeoText + ' ' + asmDefault.capTliText + ' ' + asmDefault.landerNote) === false,
  'capLoi = ' + asmDefault.capLoiKm + ' km/s');

/* ------------------------------------------------------------------ */
section('U14 · P1-1：窗口内但 Δv 不够 → danger 态 + 差额文案');

const u14 = DBG.uiCheck({
  sim: Object.assign({}, CLEAN_LEO),
  dvPoolMs: 500,                       // 只有 0.5 km/s，远不够 3.13 km/s
  windowOpen: true
});
check('U14-a 窗口内但油不够 → 按钮进入 Δv 不足态',
  u14.buttonEnabled === true && u14.buttonLabel.indexOf('Δv 不足') >= 0,
  'label = ' + u14.buttonLabel);
check('U14-b 文案给出差额（差 X km/s），不再谎称「够用」',
  u14.hintText.indexOf('差 ') >= 0 && u14.hintText.indexOf('够用') < 0,
  'hint = ' + u14.hintText);

/* ------------------------------------------------------------------ */
section('U15 · P1-2：任何燃烧期间「反转制动」锁定');

const u15 = DBG.tliIgnitionCheck({
  sim: Object.assign({}, CLEAN_LEO),
  dvPoolMs: POOL_AFTER_ORBIT,
  windowOpen: true,
  config: TLI_OK_CFG
});
check('U15-a TLI 点火后反转制动被禁用（TLI 是顺行加速）',
  u15.ok && u15.retroDisabled === true,
  'burn=' + u15.ok + ' · retroDisabled=' + u15.retroDisabled);

/* ------------------------------------------------------------------ */
section('U16 · P1-4：「最轻可行方案」无解 ≠ 物理内核能力不足');

const asmNoSol = DBG.assemblyCheck({
  config: { boosters: 0, s1: 'S', s2: 'S', s3: 'none', payload: 12.0 }
});
check('U16-a 无解时写「该关口下无可行构型」，不写「物理内核能力不足」',
  asmNoSol.optimalNote.indexOf('无可行构型') >= 0 &&
  asmNoSol.optimalNote.indexOf('物理内核能力不足') < 0,
  'optimalNote = ' + asmNoSol.optimalNote);

/* ------------------------------------------------------------------ */
section('U17 · 裁定 m8：建议的 pitch（起飞俯仰角）与 tliPitch（TLI 点火方向）分离');

const u17 = DBG.adviceCheck('F10');
check('U17-a F10 建议给出 tliPitch = 0（切向加速）',
  u17.ok && u17.tliPitch === 0,
  'tliPitch = ' + u17.tliPitch);
check('U17-b F10 建议的起飞俯仰角**不是 0**（否则重飞就是 F3 起飞即坠毁）',
  u17.ok && u17.pitch !== 0,
  'pitch = ' + u17.pitch + '°');
const u17b = DBG.adviceCheck('F6');
check('U17-c F6 建议也给出 tliPitch = 0，且起飞俯仰角不为 0',
  u17b.ok && u17b.tliPitch === 0 && u17b.pitch !== 0,
  'pitch = ' + u17b.pitch + '° · tliPitch = ' + u17b.tliPitch);

/* ------------------------------------------------------------------ */
section('U18 · 裁定 m10：评级分母按玩家实际完成的关口取');

const u18 = DBG.ratingCheck({ level: 3, payload: 2.0 });
const u18b = DBG.ratingCheck({ level: 1, payload: 2.0 });
check('U18-a L3 完成 → 分母取 12.5 关口的实飞最轻解',
  u18.ok && near(u18.gateDv, 12.5, 1e-9) && u18.optMass > 0,
  'gateDv = ' + u18.gateDv + ' km/s · 最轻解 = ' +
  (u18.optMass ? u18.optMass.toFixed(1) : 'null') + ' t');
check('U18-b L1 完成 → 分母取 9.4 关口的实飞最轻解（不跨关口比）',
  u18b.ok && near(u18b.gateDv, 9.4, 1e-9) && u18b.optMass > 0,
  'gateDv = ' + u18b.gateDv + ' km/s · 最轻解 = ' +
  (u18b.optMass ? u18b.optMass.toFixed(1) : 'null') + ' t');
check('U18-c 两档分母不同（跨关口比会被压成同一个 C 档）',
  u18b.optMass !== u18.optMass,
  'L1 分母 ' + u18b.optMass + ' t vs L3 分母 ' + u18.optMass + ' t');

/* ------------------------------------------------------------------ */
section('汇总');
console.log('  通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('\n  —— 主理人要看的数 ——');
console.log('  1) 干净入轨 · 窗口内 · 界面显示的 TLI 需求量 = ' +
  (u1.needKm == null ? 'NaN' : u1.needKm.toFixed(3)) + ' km/s' +
  '（霍曼解 ' + u1.hohmannKm.toFixed(6) + ' km/s，eff=' + u1.eff + '）');
console.log('  2) 干净入轨 · 窗口外 · 界面显示的 TLI 需求量 = ' +
  (u2.needKm == null ? 'NaN' : u2.needKm.toFixed(3)) + ' km/s' +
  '（霍曼解 ' + u2.baseKm.toFixed(6) + ' km/s，eff=' + u2.eff + '）');
console.log('  3) 超逃逸状态 = ' +
  'needKm=' + u3.needKm + '（NaN，不编数）· 按钮禁用=' + (!u3.buttonEnabled) +
  ' · 原因="' + u3.hohmannMsg + '"');
console.log('  4) 走廊带心实飞 = ' +
  (cor ? ('rApo=' + (cor.rApo / 1000).toFixed(1) + ' km · offset=' + cor.offset +
    ' · ok=' + cor.ok) : '无结果'));
console.log('  5) 裁定 m4 · 第一次点 TLI = ' +
  (u6.ok ? ('点火成功 · need=' + u6.need.toFixed(1) + ' m/s · pitch=' + u6.pitch + '°')
    : ('失败 failCode=' + u6.failCode)));
console.log('  6) 裁定 m6 · 默认载荷 ' + asmDefault.defaultPayloadT + ' t · ' +
  '9.4 关口运力 ' + (asmDefault.capLeo ? asmDefault.capLeo.payload : '—') + ' t · ' +
  '12.5 关口运力 ' + (asmDefault.capTli ? asmDefault.capTli.payload : '—') + ' t');
console.log('  7) 裁定 g/i · 分离后 game.sim.m = ' + u9.massAfterRelease +
  ' kg（登月舱总重 ' + u9.landerTotalKg + ' kg）');
console.log('  8) 裁定 g · 着陆触地 ' + (u11.touchdown != null ? u11.touchdown.toFixed(3) : '—') +
  ' m/s · 推进剂剩 ' + u11.propLeft + ' kg · Δv 池剩 ' +
  (u11.poolLeftMs != null ? u11.poolLeftMs.toFixed(0) : '—') + ' m/s');

if (fail) {
  console.log('\n  失败明细：');
  failures.forEach(f => console.log('   - ' + f));
  console.log('\nUI_CHECK_RESULT: FAIL');
  process.exit(1);
} else {
  console.log('\nUI_CHECK_RESULT: ALL_PASS');
  process.exit(0);
}
