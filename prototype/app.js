/* ============================================================================
 * 广寒宫任务 · UI / 交互 / 状态机 (app.js)
 * ----------------------------------------------------------------------------
 * 职责：HTML 骨架之外的全部界面逻辑。只通过固定接口调用：
 *   window.Physics  : CONFIG / calcDeltaV / createState / makeCfg / stepPhysics /
 *                     predict / classify / selfTest
 *   window.AudioEngine: ensureStarted / init / startMusic / stopMusic / setMuted /
 *                     isMuted / setPhase / sfx
 * 红线：不写第二套积分公式。上升、TLI、LOI、着陆的所有推力/质量/阻力积分
 *       全部通过 Physics.stepPhysics 完成；预判曲线直接取 Physics.predict().samples。
 *       月球段只是「初始条件 + 窗口计时」的教学化编排，见 startLanding() 注释。
 * ============================================================================ */
(function () {
  'use strict';

  /* -------------------------- 0. 工具与全局状态 -------------------------- */
  var $ = function (id) { return document.getElementById(id); };
  var clamp = function (v, lo, hi) { return Math.max(lo, Math.min(hi, v)); };
  var num = function (v, fallback) { return Number.isFinite(v) ? v : (fallback || 0); };
  var km = function (v) { return game.unit === 'km' ? num(v) : num(v) / 1000; };       // 长度 → km
  var kms = function (v) { return game.unit === 'km' ? num(v) : num(v) / 1000; };      // 速度 → km/s
  var fmt = function (v, n) { return (Number.isFinite(v) ? v : 0).toFixed(n == null ? 2 : n); };
  var signed = function (v, n) { return (v >= 0 ? '+' : '') + fmt(v, n == null ? 0 : n); };

  /* 默认载荷（裁定 m6 · 规格 §13.16/§13.17.5）：6.0 t → 2.0 t。
   *   物理线 Phase 2.5 裁定 (r) 把关口改成 L1 = 10.0 / L2 = 13.1（含重力损失的**实飞** Δv 需求），
   *   旧的 9.4 / 12.5 是「无重力损失的理论值」，作废。
   *   新关口下**默认构型必须跟着换**：4/L/L/无三级 在 L2 关口的运力只剩 0.66 t，
   *   默认载荷 2.0 t 会被 F9 直接拦下（开箱即死）。所以默认构型不再写死 ——
   *   启动时由 Physics.findOptimalConfig(2.0, GATES.cislunar) 求解（它自带实飞验证），
   *   实测得到 2/M/L/三级M（质量 419.4 t、L2 运力 2.30 t、实飞余量 +0.172 km/s）。
   *   载荷上限 12 t（超限会被 F9 拦下，装配页明示）。 */
  var DEFAULT_PAYLOAD_T = 2.0;
  /* 降级兜底构型 —— **不是真源**。仅在物理内核不可用时让界面不崩；
   *   正常路径一律由 Physics.findOptimalConfig 求解（见 resolveDefaultConfig）。 */
  var DEFAULT_CONFIG_FALLBACK = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };

  var game = {
    screen: 'screen-title',          // screen-title | screen-assembly | screen-flight | screen-result
    view: 'cockpit',                 // cockpit | starmap
    flightPhase: 'ascent',           // ascent | leo | tli | coast | loi | lunar | landing
    config: { boosters: 4, s1: 'L', s2: 'L', s3: 'none', payload: DEFAULT_PAYLOAD_T },
    cfg: null,
    landingCfg: null,
    sim: null,
    dvInfo: null,
    totalDvMs: 0,                      // 由 startFlightCore 从物理内核 calcDeltaV 读入；读不到就阻止发射（不编数）
    unit: 'm',                       // 由首帧速度自动判定，兼容 m / km 两种物理单位
    cmd: { pitch: 90, throttle: 0, retro: false },
    lastThrottle: 100,
    ignitionDone: false,
    autopilot: false,
    autoBrake: false,
    timeScale: 1,
    raf: 0,
    lastFrame: 0,
    trail: [],
    history: [],
    prediction: null,
    lastPredAt: -999,
    lastSampleAt: -999,
    orbitAngle: 0,
    window: { open: false, tLeft: 0 },
    moonDistance: 3.84e8,            // m，仅用于星图可视化
    burn: null,
    landingStarted: false,           // 一次性锁：GAME_DEBUG.setPhase 乱序也不能重进动力下降
    pendingAdvice: null,             // 「一键应用建议」保存到这里，下一局开始时再套用
    failCode: null,
    failReason: null,                 // 失败归因（P1-3）：F6 分 池见底 / 推进剂耗尽 / Δv 不够 / 时长超限
    landed: false,
    lastEventCount: 0,
    muted: false,
    toastTimer: 0,

    /* ---- Phase 2 新增状态（规格 phase2-spec.md） ---- */
    level: 1,                        // 关口标记层 1|2|3（§3.2）
    landerReleased: false,           // 落月登陆器是否已分离（§5.2）
    corridor: null,                  // 走廊判定结果（§4.4）：{ok,offset,offsetPct,rApo,rPeri,a,e,reason}
    tliOrigin: null,                 // TLI 点火前的 LEO 状态快照（走廊要素基准）
    tliHohmannKm: null,              // TLI 点火瞬间的运行时霍曼解（km/s，未除效率）
    coast: null,                     // 滑行段开普勒状态 {a,e,M,n}（§4.6）
    gateStats: { orbitDvErr: null, tliUsedKm: null, loiUsedKm: null, touchdown: null },
    optimal: null,                   // 最轻可行构型（§1.7 findOptimalConfig 的结果）
    landerPoolTotalMs: 2800,         // 探测器自带推进剂总预算（LOI 0.9 + 着陆 1.9）
    loiCfg: null,                     // LOI 段的 cfg = 登月舱自己的（裁定 k）
    adviceTliPitch: null,             // 失败建议里的 TLI 点火方向（裁定 m8）——与起飞俯仰角分开
    guidanceCutoff: false,            // 参考转弯的末端关机状态（Phase 2.5 裁定 p）
    smartPilot: false,                // 一键智能：飞行中由 guidance 调方向 / 推力（T3-P7）
    proMode: false,                   // T3-P8：默认三步向导；true = 专业模式（T3-P7 全界面）
    paused: false,                    // 顶栏暂停（T3-P7）
    holdOK: false,                    // 长按确认临时凭据（危险操作）
    landingSelfCheck: null,           // 自检钩子：非空时 landingTick 只记录触地、不触发 succeed/fail
    dialDragging: false
  };

  /* -------------------------- 1. 外部接口安全包装 -------------------------- */
  function P() { return window.Physics || null; }
  function A() { return window.AudioEngine || null; }
  /* 关口阈值只读物理内核的 CONFIG（UI 不复制第二个数字真源）
   *   火箭账本的两级关口一律取 **CONFIG.GATES.leo / CONFIG.GATES.cislunar**
   *   —— Phase 2.5 裁定 (r) 已把它们改成 L1 = 10.0 / L2 = 13.1（含重力损失的实飞 Δv 需求），
   *   旧的 9.4 / 12.5 是「无重力损失的理论值」，作废。UI 不写死任何一个关口数字。
   *   GATES 缺失 → 退回 THRESH（向后兼容）→ 再缺失才用降级兜底（此时界面会标注能力不足）。 */
  function thresholds() {
    var p = P();
    var g = (p && p.CONFIG && p.CONFIG.GATES) || {};
    var t = (p && p.CONFIG && p.CONFIG.THRESH) || {};
    return {
      orbit: num(g.leo != null ? g.leo : t.orbit, 10.0),
      cislunar: num(g.cislunar != null ? g.cislunar : t.cislunar, 13.1),
      loi: num(t.loi, 0.9),
      landing: num(t.landing, 1.9)
    };
  }
  /* 降级兜底关口 —— **不是真源**。只在物理内核完全不可用时让界面不崩，
   *   任何正常路径都必须走 thresholds() 读 Physics.CONFIG.GATES。 */
  function gatesReady() {
    var p = P();
    return !!(p && p.CONFIG && (p.CONFIG.GATES || p.CONFIG.THRESH));
  }
  function classifyConfig() {
    var p = P();
    return (p && p.CONFIG && p.CONFIG.CLASSIFY) || {
      ORBIT_ALT: 200000, ORBIT_V: 7800, ORBIT_V_TOL: 600, ORBIT_GAMMA_TOL_DEG: 15
    };
  }

  /* -------------------------- 1b. Phase 2 能力检测 --------------------------
   * 物理内核（physics-eng）正在并行演进，Phase 2 的新接口可能尚未就绪。
   * UI 侧统一走 hasPhys() 特性检测：接口缺失时优雅降级（显示「物理内核能力不足」）
   * 而不是抛错拖垮整局。规格 §11 明确要求这一层防线。
   */
  function hasPhys(name) {
    var p = P();
    return !!(p && typeof p[name] === 'function');
  }
  // 物理内核的枚举白名单：UI 只读，不复制第二份真源；缺失时用 Phase 1 的保守值兜底
  function boosterOptions() {
    var p = P();
    var o = p && p.CONFIG && p.CONFIG.BOOSTER_OPTIONS;
    return (Array.isArray(o) && o.length) ? o : [0, 2, 4];
  }
  function sizeOptions() {
    var p = P();
    var o = p && p.CONFIG && p.CONFIG.SIZES;
    return (Array.isArray(o) && o.length) ? o : ['S', 'M', 'L'];
  }
  function s3Options() {
    var p = P();
    var o = p && p.CONFIG && p.CONFIG.S3_OPTIONS;
    return (Array.isArray(o) && o.length) ? o : ['none', 'S', 'M', 'L'];
  }
  /* 载荷范围（规格 §13.17.5）：上限 40 t → **12 t**。
   *   物理内核给的是物理可行域（1.0–40.0 t），UI 另加一层**教学约束**：
   *   12 t 以上的载荷对任何构型都会被 F9（过重）拦下，放出来只会让玩家撞墙。
   *   超限不是「非法输入」而是「必定失败」，所以装配页要**明示后果**（见 refreshAssembly）。 */
  var PAYLOAD_UI_MAX_T = 12;
  function payloadRange() {
    var p = P();
    var r = p && p.CONFIG && p.CONFIG.PAYLOAD_RANGE;
    var physMax = num(r && r.max, 40.0);
    return {
      min: num(r && r.min, 1.0),
      max: Math.min(physMax, PAYLOAD_UI_MAX_T),
      physMax: physMax,
      step: num(r && r.step, 0.5)
    };
  }
  function corridorConfig() {
    var p = P();
    return (p && p.CONFIG && p.CONFIG.CORRIDOR) || null;
  }
  // 构型白名单校验：boosters/s1/s2/s3 取自物理内核枚举，payload 落在 PAYLOAD_RANGE 内
  function isValidConfig(c) {
    if (!c || typeof c !== 'object') return false;
    var r = payloadRange();
    var pay = Number(c.payload);
    if (c.payload !== undefined && c.payload !== null) {
      if (!Number.isFinite(pay) || pay < r.min - 1e-9 || pay > r.max + 1e-9) return false;
    }
    if (c.s3 !== undefined && c.s3 !== null && s3Options().indexOf(c.s3) < 0) return false;
    return boosterOptions().indexOf(Number(c.boosters)) >= 0 &&
      sizeOptions().indexOf(c.s1) >= 0 &&
      sizeOptions().indexOf(c.s2) >= 0;
  }

  function audio(method) {
    var a = A();
    if (a && typeof a[method] === 'function') {
      try { return a[method].apply(a, Array.prototype.slice.call(arguments, 1)); } catch (e) { return null; }
    }
    return null;
  }
  function sfx(name) { audio('sfx', name); }
  function setAudioPhase(phase) { audio('setPhase', phase); }
  function startAudio() {
    var a = A();
    if (!a || typeof a.ensureStarted !== 'function') { audio('startMusic'); return; }
    try {
      var r = a.ensureStarted();
      if (r && typeof r.then === 'function') {
        r.then(function () { audio('startMusic'); }).catch(function () { /* 静默降级 */ });
      } else { audio('startMusic'); }
    } catch (e) { audio('startMusic'); }
  }
  function noticeOnTitle() {
    if (!P()) {
      $('title-notice').hidden = false;
      $('title-notice').textContent = '物理内核 physics.js 尚未加载，发射按钮暂不可用。';
    }
  }

  /* -------------------------- 2. 屏幕与提示 -------------------------- */
  function showScreen(id) {
    ['screen-title', 'screen-assembly', 'screen-flight', 'screen-result'].forEach(function (s) {
      $(s).classList.toggle('is-active', s === id);
    });
    game.screen = id;
  }
  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(game.toastTimer);
    game.toastTimer = setTimeout(function () { el.hidden = true; }, 2600);
  }

  function buildStars() {
    ['screen-title', 'screen-result'].forEach(function (id) {
      var host = $(id).querySelector('.void-stars');
      if (!host || host.childElementCount) return;
      for (var i = 0; i < 46; i++) {
        var s = document.createElement('span');
        var x = (Math.sin(i * 12.9898) * 43758.5453) % 1;
        var y = (Math.sin(i * 78.233) * 12345.6789) % 1;
        s.style.left = (Math.abs(x) * 100).toFixed(2) + '%';
        s.style.top = (Math.abs(y) * 100).toFixed(2) + '%';
        s.style.opacity = (0.18 + Math.abs(y) * 0.45).toFixed(2);
        host.appendChild(s);
      }
    });
  }

  /* -------------------------- 3. 拼装页 -------------------------- */
  function selectSegment(containerId, value) {
    var box = $(containerId);
    Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
      b.classList.toggle('is-selected', b.getAttribute('data-value') === String(value));
      b.setAttribute('aria-pressed', b.getAttribute('data-value') === String(value) ? 'true' : 'false');
    });
  }

  /* 运力读数：全部由物理内核给出（规格 §1.7 / §1.8），UI 不自己算 Δv 或运力 */
  function capacityOf(targetDvKm) {
    if (!hasPhys('maxPayload')) return null;
    try {
      var r = P().maxPayload(game.config, targetDvKm, {});
      if (!r || !Number.isFinite(r.payload)) return null;
      return r;
    } catch (e) { return null; }
  }
  function optimalConfigFor(payloadT, targetDvKm) {
    if (!hasPhys('findOptimalConfig')) return null;
    try {
      var r = P().findOptimalConfig(payloadT, targetDvKm, {});
      if (!r || !r.config || !isValidConfig(r.config)) return null;
      return r;
    } catch (e) { return null; }
  }
  /* 裁定 m10：评级基准按玩家**实际完成的关口**取 —— 不能跨关口比。
   *   L1（环地轨道）→ 分母 = 9.4 关口的实飞可达最轻解
   *   L2/L3（地月转移 / 绕月落月）→ 分母 = 12.5 关口的实飞可达最轻解
   * 跨关口比会把「好火箭」和「勉强能飞的火箭」都压进 C 档，区分度全丢。
   * S/A/B/C 档位本身不变（§13.8：S≤1.05 / A≤1.15 / B≤1.35 / C>1.35）。 */
  function ratingGateDvFor(level) {
    var T = thresholds();
    return (clamp(num(level, 3), 1, 3) >= 2) ? T.cislunar : T.orbit;
  }
  /* 「最轻可行构型」必须按**实飞口径**求解，不能只满足 12.5 这个账本锚点。
   *   锚点 12.5 = 入轨 9.4 + TLI 3.1；而真实物理：参考转弯入轨只要 ~9.22，
   *   但入轨高度在 400+ km，运行时切向脉冲要 ~3.49 —— 真实门槛约 12.7。
   *   只按 12.5 选出来的「最轻可行构型」实飞会差 ~0.2 km/s，点 TLI 必 F6。
   * 这里按「实飞参考飞法预演 + 运行时霍曼解」实测算真实缺口，
   * 再让物理内核按**真实门槛**重选，最多重算 3 轮。 */
  function optimalConfigReal(payloadT) {
    var T = thresholds();
    var opt = optimalConfigFor(payloadT, T.cislunar);
    if (!opt) return null;
    var gate = T.cislunar;
    for (var i = 0; i < 3; i++) {
      var real = realFlightNeed(opt.config);
      if (!real.ok || !Number.isFinite(real.requiredKm)) break;
      if (real.marginKm >= 0) break;                       // 实飞余量够了
      if (real.requiredKm <= gate + 1e-6) break;          // 门槛没抬升 → 不动
      gate = real.requiredKm;
      var opt2 = optimalConfigFor(payloadT, gate);
      if (!opt2) break;
      opt = opt2;
    }
    opt.realGateKm = gate;
    opt.realFlight = realFlightNeed(opt.config);
    return opt;
  }

  /* 默认构型（规格 §13.17.5 · Phase 2.5 裁定 r）
   *   关口改成 L1 = 10.0 / L2 = 13.1 之后，旧的写死构型 4/L/L/无三级 在 L2 关口的
   *   运力只剩 0.66 t —— 默认载荷 2.0 t 会被 F9 直接拦下，开箱即死。
   *   所以默认构型**不再写死**，改由物理内核按「默认载荷 + L2 关口」求解：
   *   Physics.findOptimalConfig(2.0, GATES.cislunar)（自带实飞验证，返回 ORBIT_OK 的构型）。
   *   实测 → 2/M/L/三级M（质量 419.4 t、L2 运力 2.30 t、实飞余量 +0.172 km/s）。
   *   内核不可用 → 退回降级兜底构型（此时发射按钮本来就是禁用的）。 */
  function resolveDefaultConfig() {
    var payload = DEFAULT_PAYLOAD_T;
    var T = thresholds();
    try {
      var opt = optimalConfigFor(payload, T.cislunar);
      if (opt && opt.config) {
        var c = {
          boosters: Number(opt.config.boosters),
          s1: opt.config.s1,
          s2: opt.config.s2,
          s3: opt.config.s3 || 'none',
          payload: payload
        };
        if (isValidConfig(c)) return c;
      }
    } catch (e) { /* 降级到兜底构型 */ }
    return {
      boosters: DEFAULT_CONFIG_FALLBACK.boosters,
      s1: DEFAULT_CONFIG_FALLBACK.s1,
      s2: DEFAULT_CONFIG_FALLBACK.s2,
      s3: DEFAULT_CONFIG_FALLBACK.s3,
      payload: payload
    };
  }
  function s3Label(v) {
    // 三级档位必须写全（设计文档「引用纪律：构型必须写全四段」）：
    // 'M 级' 会被读成「M 级助推器」，这里统一成「三级 M」/「无三级」。
    return (v && v !== 'none') ? ('三级 ' + v) : '无三级';
  }

  function refreshAssembly() {
    var c = game.config;
    selectSegment('seg-boosters', c.boosters);
    selectSegment('seg-s1', c.s1);
    selectSegment('seg-s2', c.s2);
    selectSegment('seg-s3', c.s3);
    $('rocket-assembly').setAttribute('class', 'rocket-svg cfg-' + c.boosters + (c.s3 === 'none' ? ' no-s3' : ''));
    $('rocket-config-label').textContent = c.boosters + ' BOOSTERS / ' + c.s1 + ' / ' + c.s2 +
      ' / ' + (c.s3 === 'none' ? 'NO S3' : c.s3);
    $('payload-value').textContent = fmt(num(c.payload, DEFAULT_PAYLOAD_T), 1) + ' t';

    /* 已挂载登月登陆器（裁定 i）：7.8 t 是玩家额外背的，必须写出来 */
    var lnote = $('lander-payload-note');
    var Lp = landerParams();
    if (lnote) {
      if (!Lp) {
        lnote.textContent = '已挂载落月登陆器 — 物理内核能力不足（读不到 CONFIG.PARTS.lander）';
      } else {
        lnote.textContent = '已挂载落月登陆器 ' + fmt((Lp.dry + Lp.prop) / 1000, 1) +
          ' t（干重 ' + fmt(Lp.dry / 1000, 1) + ' t + 推进剂 ' + fmt(Lp.prop / 1000, 1) +
          ' t）—— 这部分重量由你扛，运力要一起算';
      }
    }

    /* 载荷上限提示（规格 §13.17.5）：上限 12 t。
     *   超限不是「非法输入」而是「必定被 F9 拦下」—— 所以这里把后果写出来。 */
    var capNote = $('payload-cap-note');
    if (capNote) {
      var pr = payloadRange();
      capNote.textContent = '载荷范围 ' + fmt(pr.min, 1) + '–' + fmt(pr.max, 1) +
        ' t —— 超过该关口运力会被 F9 拦下（点 TLI 必定失败）';
    }

    var p = P();
    if (!p || typeof p.calcDeltaV !== 'function') {
      $('assembly-notice').hidden = false;
      $('assembly-notice').textContent = '物理内核尚未就绪，运力读数不可用。';
      $('btn-launch').disabled = true;
      return;
    }
    var d = p.calcDeltaV(c) || {};
    game.dvInfo = d;
    var total = num(d.totalDv, 0);
    $('dv-total').textContent = fmt(total, 2);
    $('dv-b1').textContent = fmt(num(d.boosterDv), 2);
    $('dv-b2').textContent = fmt(num(d.stage1Dv), 2);
    $('dv-b3').textContent = fmt(num(d.stage2Dv), 2);
    $('dv-b4').textContent = fmt(num(d.stage3Dv), 2);
    $('dv-mass').textContent = fmt(num(d.liftoffMass), 0) + ' t';
    $('dv-twr').textContent = fmt(num(d.twr), 2);
    $('dv-marker').style.left = clamp(total / 14 * 100, 0, 100).toFixed(2) + '%';

    /* --- 三档账本（规格 §13.15 裁定 m：13.4 作废 · §13.17.5 裁定 r：关口读物理内核）---
     * L1 环地轨道 = 火箭 Δv ≥ T.orbit（Physics.CONFIG.GATES.leo，现在是 10.0）
     * L2 地月转移 = 火箭 Δv ≥ T.cislunar（Physics.CONFIG.GATES.cislunar，现在是 13.1）
     * L3 绕月落月 = **登月舱自带推进** 2.8 km/s（LOI 0.9 + 着陆 1.9）——与载荷无关，
     *   所以第三格不再是「环月运力」，13.4 = 12.5 + 0.9 是旧口径残留，已作废。
     *   两个火箭关口的数字**一律读物理内核**，UI 不再写死 9.4 / 12.5。 */
    var T = thresholds();
    var payload = num(c.payload, DEFAULT_PAYLOAD_T);
    var gates = [
      { id: 'leo', dv: T.orbit },
      { id: 'tli', dv: T.cislunar }
    ];
    gates.forEach(function (g) {
      var cell = $('cap-' + g.id);
      var cap = capacityOf(g.dv);
      if (!cap) {
        cell.className = 'capacity-cell is-unknown';
        $('cap-' + g.id + '-value').textContent = '—';
        $('cap-' + g.id + '-status').textContent = '物理内核能力不足';
        return;
      }
      var maxT = num(cap.payload, 0);
      if (cap.ok === false) {
        // 这枚构型连 0 吨都送不到该关口 —— 不显示「max 0.0 t」（会误导成"再加一级就行"）
        cell.className = 'capacity-cell is-unknown';
        $('cap-' + g.id + '-value').textContent = '—';
        $('cap-' + g.id + '-status').textContent = '这枚火箭本身就送不到这个关口';
        return;
      }
      $('cap-' + g.id + '-value').textContent = fmt(maxT, 1) + ' t';
      if (payload > maxT + 0.05) {
        cell.className = 'capacity-cell is-over';
        $('cap-' + g.id + '-status').textContent = '× 过重 · 超 ' + fmt(payload - maxT, 1) + ' t';
      } else {
        cell.className = 'capacity-cell is-ok';
        $('cap-' + g.id + '-status').textContent = '√ 可达';
      }
    });
    // 第三档：登月舱段（2.8 km/s 固定账本）
    var lc = $('cap-loi');
    var LL = landerParams();
    if (!LL) {
      lc.className = 'capacity-cell is-unknown';
      $('cap-loi-value').textContent = '—';
      $('cap-loi-status').textContent = '物理内核能力不足';
    } else {
      lc.className = 'capacity-cell is-ok';
      $('cap-loi-value').textContent = fmt(T.loi + T.landing, 1) + ' km/s';
      $('cap-loi-status').textContent = '登月舱自带推进 · 与载荷无关';
    }

    /* --- 过重横幅（§2）---
     * 拦截依据只取「实际飞行关口」：入轨 T.orbit 与奔月 T.cislunar（都读物理内核）。
     * 环月档 13.4 已作废（裁定 m）：第三档是**登月舱自带推进** 2.8 km/s，与载荷无关，
     * 所以不存在「环月运力」这一档，也不用它拦截发射。 */
    var blocked = null;
    [{ dv: T.orbit, name: '入轨关口' }, { dv: T.cislunar, name: '奔月关口' }].forEach(function (g) {
      var cap = capacityOf(g.dv);
      if (!blocked && cap && payload > num(cap.payload, 0) + 1e-9) {
        blocked = { name: g.name, dv: g.dv, maxT: num(cap.payload, 0) };
      }
    });
    var banner = $('overweight-banner');
    if (blocked) {
      /* 裁定 m6：过重横幅必须给出**具体数字** —— 哪个关口、最多能带多少、实际带了多少。
       * 只说「必定失败」玩家不知道怎么改。 */
      banner.hidden = false;
      banner.innerHTML = '! 过重 · 当前构型在 <span class="mono">' + fmt(blocked.dv, 1) +
        ' km/s</span> 关口最多带 <span class="mono">' + fmt(blocked.maxT, 1) +
        ' t</span>，你带了 <span class="mono">' + fmt(payload, 1) +
        ' t</span>（超 <span class="mono">' + fmt(payload - blocked.maxT, 1) +
        ' t</span>）—— 该关口必定失败（F9），请加助推器 / 换大一级或减载';
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }

    /* --- 最轻可行构型（§1.7 / §7.1）---
     * 用**实飞口径**求解（optimalConfigReal）：只满足 12.5 锚点的构型实飞会差
     * ~0.2 km/s，点 TLI 必 F6 —— 那不叫「可行」。 */
    var opt = optimalConfigReal(payload);
    game.optimal = opt;
    var note = $('optimal-note');
    if (!opt) {
      note.hidden = false;
      /* P1-4：「无解」与「内核没就绪」是两回事，不能把前者说成后者。
       *   内核没提供 findOptimalConfig → 能力不足；
       *   内核提供了但这个关口真的没有可行构型 → 无解。 */
      note.innerHTML = hasPhys('findOptimalConfig')
        ? '最轻可行构型：<b>该关口下无可行构型</b> —— 在 <span class="mono">' + fmt(T.cislunar, 1) +
          ' km/s</span> 关口，当前载荷 <span class="mono">' + fmt(payload, 1) +
          ' t</span> 没有任何构型能送到（请减轻载荷或换更小的级）'
        : '最轻可行构型：<b>物理内核能力不足</b> —— Physics.findOptimalConfig 未就绪，暂无法给出最轻方案';
    } else {
      var optMass = num(opt.liftoffMass, 0);
      var myMass = num(d.liftoffMass, 0);
      var diff = myMass - optMass;
      note.hidden = false;
      note.innerHTML = '最轻可行构型：<b>' + opt.config.boosters + ' / ' + opt.config.s1 + ' / ' + opt.config.s2 +
        ' / ' + s3Label(opt.config.s3) + '</b> · 起飞质量 <b>' + fmt(optMass, 1) + ' t</b> · Δv ' +
        fmt(num(opt.totalDv), 3) + ' km/s · TWR ' + fmt(num(opt.twr), 2) + '<br>本构型起飞质量 <b>' +
        fmt(myMass, 1) + ' t</b> —— 比最轻可行方案' +
        (diff >= 0 ? '多带 <b>' + fmt(diff, 1) + ' t</b>' : '还轻 <b>' + fmt(-diff, 1) + ' t</b>');
    }

    var verdict = $('dv-verdict');
    /* 判定口径（裁定 m4 之后）：拼装页的「可奔月」必须用**实飞真值**，
     *   = 参考飞法入轨后的真实余量 − 当前轨道状态的运行时霍曼解。
     * 能力闸门（tliGate = T.cislunar − T.orbit = 13.1 − 10.0 = 3.1，裁定 r 口径）
     * 只是**能力闸门**，不是 TLI 需求量（运力矩阵 / F9 过重判定同一口径）；
     * TLI **需求量**用运行时霍曼解 hohmannDvFrom(state)（与走廊判定同源）。
     * 两者差 ~0.2 km/s —— 用锚点判会乐观，导致玩家点 TLI 必 F6。 */
    var tliGate = T.cislunar - T.orbit;
    var est = estimateByReference(c);
    var left = est.leftAfterOrbitKm;
    var real = realFlightNeed(c);
    verdict.classList.remove('is-red', 'is-yellow', 'is-green');
    if (!est.orbitOk) {
      verdict.classList.add('is-red');
      verdict.textContent = '按参考飞法未能入轨 · 已花 ' + fmt(total - left, 2) +
        ' km/s（参考飞法预估）';
    } else if (real.ok && real.marginKm < 0) {
      // 实飞口径余量为负：运力够（12.5 关口过得去），但 Δv 不够点 TLI
      verdict.classList.add('is-red');
      verdict.textContent = 'Δv 不够 · 还差 ' + fmt(-real.marginKm, 2) +
        ' km/s（参考飞法实飞：入轨后余 ' + fmt(real.leftKm, 2) +
        ' km/s，当前轨道霍曼解要 ' + fmt(real.hohmannKm, 2) +
        ' km/s）—— 换更小的三级 / 减载，或点「推荐配置」';
    } else if (left < tliGate) {
      verdict.classList.add('is-yellow');
      verdict.textContent = '仅可入轨 · 奔月还差 ' + fmt(tliGate - left, 2) +
        ' km/s（参考飞法预估）';
    } else {
      verdict.classList.add('is-green');
      verdict.textContent = '可奔月 √ · 余量 +' + fmt(
        real.ok ? real.marginKm : (left - tliGate), 2) +
        ' km/s（参考飞法实飞：入轨后余 ' + fmt(left, 2) +
        ' km/s' + (real.ok ? '，运行时霍曼解 ' + fmt(real.hohmannKm, 2) + ' km/s' : '') + '）';
    }
    $('btn-launch').disabled = false;
    $('assembly-notice').hidden = true;
  }

  function setConfigValue(key, value) {
    game.config[key] = (key === 'boosters') ? Number(value) : value;
    sfx('click');
    refreshAssembly();
  }
  // 载荷步进器：步进 0.5 t，范围 1.0–40.0 t（读物理内核 PAYLOAD_RANGE）
  function stepPayload(dir) {
    var r = payloadRange();
    var next = clamp(num(game.config.payload, DEFAULT_PAYLOAD_T) + dir * r.step, r.min, r.max);
    next = Math.round(next * 1000) / 1000;
    if (next === num(game.config.payload, DEFAULT_PAYLOAD_T)) {
      toast(dir > 0 ? '载荷已达上限 ' + fmt(r.max, 1) + ' t' : '载荷已达下限 ' + fmt(r.min, 1) + ' t');
      return;
    }
    game.config.payload = next;
    sfx('click');
    refreshAssembly();
  }

  /* 读取元素的可读文本：DOM 里有的节点用 innerHTML 写、有的用 textContent 写，
   * 自检脚本要两种都能读到。 */
  function elText(id) {
    var el = $(id);
    if (!el) return '';
    var html = String(el.innerHTML || '');
    var txt = String(el.textContent || '');
    if (html) return html.replace(/<[^>]*>/g, '');
    return txt;
  }

  /* -------------------------- 4. 状态机：发射与各段推进 -------------------------- */
  function refPitch(t) {
    if (t < 6) return 90;
    if (t < 55) return 90 + (55 - 90) * (t - 6) / 49;
    if (t < 150) return 55 + (15 - 55) * (t - 55) / 95;
    if (t < 260) return 15 + (0 - 15) * (t - 150) / 110;
    return 0;
  }

  /* BUG-03：拼装页仪表按「参考飞法离线预演」的真实结局判定。
   * 复用同一个 Physics.stepPhysics / classify，绝不写第二套积分公式；
   * 只在本地用 createState 建一个临时 state 跑 600 仿真秒，不触碰真实飞行状态。
   * 裁定 m4 之后还必须把**预演末态**带出来 —— 真实霍曼解要从这个末态反解，
   * 否则拼装页显示的「可奔月」仍然是旧锚点（12.5 − 9.4）算出来的假账。
   * Phase 2.5 裁定 (p)：预演必须走 **Physics.guidance** 的 pitch + throttle
   *   （末段圆化制导 + 末端关机），与实飞「参考转弯」逐帧同律；
   *   只取 pitch、永远满油门会冲成「近地点埋进地下的假轨道」。
   * Phase 2.5 裁定 (q)：入轨判据只认 **Physics.classify 的 ORBIT_OK**
   *   （高度 ≥ 200 km **且** 近地点在地表以上）——
   *   旧的「|v − 7800| ≤ 600 且 |γ| ≤ 15°」会把假椭圆判成入轨，已作废。 */
  function estimateByReference(config) {
    var out = { orbitOk: false, leftAfterOrbitKm: 0, endState: null, periAltKm: null };
    var p = P();
    if (!p || typeof p.makeCfg !== 'function' || typeof p.createState !== 'function' ||
        typeof p.stepPhysics !== 'function' || typeof p.classify !== 'function') return out;
    try {
      var cfg = p.makeCfg(config, {});
      var s = p.createState(config, cfg) || {};
      // 步长必须与实飞上升段一致（simulate() 里 dt=0.5），否则预演与实飞会有
      // 积分离散差、在判定阈值附近出现"仪表说绿、实飞说黄"的错位（4/M/M 即差 0.017）。
      var EST_DT = 0.5;
      var guard = 0;
      while (num(s.t) <= 600 && guard++ < 1300) {
        // 与实飞「参考转弯」同一个控制律（Physics.guidance：pitch + throttle）
        var gd = guidanceOf(s, cfg);
        var cmd = { pitch: gd.pitch, throttle: (gd.throttle == null ? 100 : gd.throttle) };
        p.stepPhysics(s, cmd, cfg, EST_DT);
        var verdict = String(p.classify(s, cfg) || '').toUpperCase();
        if (verdict === 'ORBIT_OK') {
          out.orbitOk = true;
          out.leftAfterOrbitKm = num(s.dvPool) / 1000;
          out.endState = { y: num(s.y, 0), vx: num(s.vx, 0), vy: num(s.vy, 0) };
          break;
        }
        // 末端关机（guidance 主动收油）→ 这就是真入轨点，判定若还没到也按入轨处理
        if (gd.throttle === 0) {
          out.orbitOk = true;
          out.leftAfterOrbitKm = num(s.dvPool) / 1000;
          out.endState = { y: num(s.y, 0), vx: num(s.vx, 0), vy: num(s.vy, 0) };
          break;
        }
        if (verdict === 'CRASH' || verdict === 'FUEL_DEPLETED' || verdict === 'ESCAPE') break;
      }
    } catch (e) { /* 构型非法时退回「未能入轨」，由启动校验兜底 */ }
    return out;
  }

  /* 真实飞行口径的 Δv 账（裁定 m4 之后拼装页必须用这个，不是旧锚点）
   *   入轨实耗 = 总 Δv − 入轨后余量（由参考飞法预演得到）
   *   霍曼解   = Physics.hohmannDvFrom(预演末态, {0,0}) —— 与 checkCorridor 同源
   *   余量     = 入轨后余量 − 霍曼解（负数 = 实飞点火会烧穿）
   * Phase 2.5：优先直接调 **Physics.fliesToOrbitDetail** —— 它与物理内核
   *   「推荐配置」的实飞验证是同一套（guidance + 末端关机 + dt=1），
   *   UI 不再自己另起一套预演；内核没提供时才退回本地 estimateByReference。 */
  function realFlightNeed(config) {
    var out = { ok: false, orbitCostKm: 0, hohmannKm: NaN, leftKm: 0, marginKm: NaN, requiredKm: NaN };
    var p = P();
    /* 构型必须**补齐载荷**再算 —— Physics.findOptimalConfig 返回的 config 里没有
     * payload 字段，漏掉就会用 CONFIG.PAYLOAD_DEFAULT（6 t）去预演，
     * 算出一个「完全不同的火箭」的账（实测：2/S/L/三级 S 直接判成无法入轨）。 */
    var c = {
      boosters: num(config && config.boosters, 0),
      s1: config && config.s1,
      s2: config && config.s2,
      s3: (config && config.s3) || 'none',
      payload: num(config && config.payload, num(game.config.payload, DEFAULT_PAYLOAD_T))
    };
    var total = num(game.dvInfo && game.dvInfo.totalDv, 0);
    var est = null;
    if (hasPhys('fliesToOrbitDetail')) {
      // 与物理内核同源：直接拿实飞明细（末端关机点 = 真入轨点）
      try {
        var d = p.fliesToOrbitDetail(c, c.payload, {}, 2400);
        if (d && d.verdict === 'ORBIT_OK' && d.state) {
          est = {
            orbitOk: true,
            leftAfterOrbitKm: num(d.poolLeft, 0),
            endState: { y: num(d.state.y, 0), vx: num(d.state.vx, 0), vy: num(d.state.vy, 0) }
          };
          out.periAltKm = num(d.periAlt, 0) / 1000;
          out.orbitCostKm = num(d.orbitCost, 0);
        }
      } catch (e) { est = null; }
    }
    if (!est) {
      est = estimateByReference(c);
      if (est && est.orbitOk) out.orbitCostKm = 0;   // 本地预演不给入轨耗，用总账反推
    }
    if (!est || !est.orbitOk || !est.endState) return out;
    if (!hasPhys('hohmannDvFrom')) {
      // 内核没有同源入口 → 退回旧锚点口径，并明确标注（不假装是真实值）
      var T0 = thresholds();
      out.ok = true;
      out.degraded = true;
      out.leftKm = est.leftAfterOrbitKm;
      out.hohmannKm = T0.cislunar - T0.orbit;
      out.marginKm = est.leftAfterOrbitKm - out.hohmannKm;
      out.requiredKm = total;
      return out;
    }
    var hh = NaN;
    try {
      var v = p.hohmannDvFrom(est.endState, { x: 0, y: 0 });
      if (Number.isFinite(v)) hh = v / 1000;
    } catch (e) { hh = NaN; }
    if (!Number.isFinite(hh)) return out;      // 预演末态无霍曼解 → 交回锚点兜底
    out.ok = true;
    if (!(out.orbitCostKm > 0)) out.orbitCostKm = total - est.leftAfterOrbitKm;
    out.leftKm = est.leftAfterOrbitKm;
    out.hohmannKm = hh;
    out.marginKm = est.leftAfterOrbitKm - hh;
    out.requiredKm = out.orbitCostKm + hh;     // 真实总 Δv 门槛
    return out;
  }

  /* BUG-03 速度域参考律：pitch 由 Physics.referencePitch(state) 按当前速率给出。
   * 仪表预演与「参考转弯」实飞必须用同一个控制律；本地 refPitch(t) 仅在物理侧
   * 尚未提供 referencePitch 时作为兜底。 */
  function referencePitchOf(s) {
    var p = P();
    if (p && typeof p.referencePitch === 'function') {
      var v = p.referencePitch(s);
      if (Number.isFinite(v)) return clamp(v, 0, 90);
    }
    return refPitch(num(s && s.t));
  }

  /* 「参考转弯」控制律（规格 §13.17.5 第二部分 · Phase 2.5 裁定 p）
   *   物理内核提供 **Physics.guidance(state, cfg)** → { pitch, throttle }。
   *   throttle 是**节流**：末段圆化制导在「γ 已平且速度已达该高度圆轨速度」时
   *   主动返回 0（末端关机）—— 关机点才是**真近地点**（γ=0 且 v ≥ v_circ ⇒ periAlt > 0）。
   *   旧的开环速度域律只给 pitch、永远满油门，会冲成「近地点埋进地下的假轨道」。
   *   所以参考转弯必须**同时**吃 pitch 和 throttle。
   *   内核尚未提供 guidance → 退回本地速度域参考律（pitch）+ 满油门（无末端关机）。 */
  function guidanceOf(s, cfg) {
    var p = P();
    if (p && typeof p.guidance === 'function') {
      try {
        var g = p.guidance(s, cfg || game.cfg);
        if (g && Number.isFinite(g.pitch)) {
          return {
            pitch: clamp(g.pitch, 0, 90),
            throttle: Number.isFinite(g.throttle) ? clamp(g.throttle, 0, 100) : null,
            source: 'physics'
          };
        }
      } catch (e) { /* 降级到本地律 */ }
    }
    return { pitch: referencePitchOf(s), throttle: null, source: 'fallback' };
  }

  function allPropellantEmpty(s) {
    var pr = s && s.prop;
    if (!pr) return false;
    var EPS = 1e-6;
    if (Array.isArray(pr)) {
      return pr.every(function (v) { return num(v) <= EPS; });
    }
    // Phase 2 §1.3：遍历该构型实际生效的级（三级缺席时不含 s3）
    var cfg = game.landingCfg || game.cfg;
    var keys = (cfg && Array.isArray(cfg.stageKeys) && cfg.stageKeys.length)
      ? cfg.stageKeys
      : ((P() && P().CONFIG && P().CONFIG.STAGE_KEYS) || ['b', 's1', 's2']);
    return keys.every(function (k) { return num(pr[k]) <= EPS; });
  }

  function speed(s) { return Math.hypot(num(s.vx), num(s.vy)); }
  function gamma(s) {
    var v = speed(s);
    return v > 0.001 ? Math.atan2(num(s.vy), num(s.vx)) * 180 / Math.PI : num(game.cmd.pitch);
  }

  function determineUnit() {
    if (game.unit === 'm') return;
    if (game.sim && speed(game.sim) > 100) game.unit = 'm';
  }

  // BUG-04：任何构型异常都不得让页面卡在拼装页且按钮永远失效
  function startFlight() {
    try {
      startFlightCore();
    } catch (e) {
      stopLoop();
      // 恢复默认构型时**保留载荷**（否则会悄悄把玩家选好的载荷丢掉）
      game.config = resolveDefaultConfig();
      game.pendingAdvice = null;
      game.failCode = null;
      refreshAssembly();
      showScreen('screen-assembly');
      toast('配置无效，已恢复默认构型');
    }
  }

  function startFlightCore() {
    var p = P();
    if (!p || typeof p.createState !== 'function') { toast('物理内核尚未就绪，无法发射'); return; }
    // 建议里的构型必须早于 makeCfg/createState 生效，否则新一局仍按旧构型建物理状态
    var advice = game.pendingAdvice;
    game.pendingAdvice = null;
    if (advice && advice.config && !advice.configApplied && isValidConfig(advice.config)) {
      game.config = {
        boosters: Number(advice.config.boosters),
        s1: advice.config.s1,
        s2: advice.config.s2,
        s3: advice.config.s3 || game.config.s3 || 'none',
        payload: Number.isFinite(Number(advice.config.payload))
          ? Number(advice.config.payload)
          : num(game.config.payload, DEFAULT_PAYLOAD_T)
      };
    }
    // BUG-11：Δv 池初值必须按「当前构型」重算，不能沿用旧构型的 game.dvInfo，
    // 否则一键建议改了构型却仍按旧运力起算（0/S/M 的 10.21 而不是 4/L/L 的 13.12）。
    if (typeof p.calcDeltaV === 'function') {
      var freshDv = p.calcDeltaV(game.config);
      if (freshDv) game.dvInfo = freshDv;
    }
    // 取不到 Δv 预算就阻止发射 —— 不编一个来路不明的默认值（曾经硬编码 13.12）。
    var dvTotal = game.dvInfo && game.dvInfo.totalDv;
    if (!Number.isFinite(dvTotal) || dvTotal <= 0) {
      toast('物理内核能力不足 · 读不到本构型的 Δv 预算，已阻止发射');
      return;
    }
    game.totalDvMs = dvTotal * 1000;
    var overrides = {}; // 任务模式：强制锁定物理常量，防止沙盒/着陆配置串味
    game.cfg = (typeof p.makeCfg === 'function') ? p.makeCfg(game.config, overrides) : {};
    game.sim = p.createState(game.config, game.cfg) || {};
    game.sim.dvPool = game.totalDvMs;
    game.rocketDvLeftMs = game.totalDvMs;   // 火箭池最终剩余（用于结算回显）
    game.landerStartMs = 0;
    game.loiUsedMs = 0;
    game.sim.t = num(game.sim.t, 0);
    game.sim.events = Array.isArray(game.sim.events) ? game.sim.events : [];
    game.unit = 'm';
    game.flightPhase = 'ascent';
    game.cmd = { pitch: 90, throttle: 0, retro: false };
    game.lastThrottle = 100;
    game.ignitionDone = false;
    game.autopilot = false;
    game.autoBrake = false;
    game.smartPilot = false;   // T3-P7：新一局从手动开始，一键智能显式再开
    game.paused = false;       // T3-P7：暂停状态不跨局
    game.holdOK = false;
    game.timeScale = 1;
    game.trail = [{ x: num(game.sim.x), y: num(game.sim.y), t: 0 }];
    game.history = [];
    game.prediction = null;
    game.lastPredAt = -999;
    game.lastSampleAt = -999;
    game.orbitAngle = 0;
    game.window = { open: false, tLeft: 0, notified: false };
    game.moonDistance = 3.84e8;
    game.landerPoolMs = 0;               // 探测器自带推进剂（LOI + 着陆共 2.8 km/s）
    game.landerPoolTotalMs = (thresholds().loi + thresholds().landing) * 1000;  // 探测器池总预算
    game.loiCfg = null;
    game.burn = null;
    game.landingStarted = false;
    game.failCode = null;
    game.failReason = null;
    game.landed = false;
    game.lastEventCount = 0;
    game.landingCfg = null;
    /* Phase 2 运行态重置 */
    game.level = 1;
    game.landerReleased = false;
    game.corridor = null;
    game.tliOrigin = null;
    game.tliHohmannKm = null;
    game.coast = null;
    game.gateStats = { orbitDvErr: null, tliUsedKm: null, loiUsedKm: null, touchdown: null };
    if (game.sim.dvVec) game.sim.dvVec = { x: 0, y: 0 };
    // 运行态重置全部完成后再套用建议的控制项，避免被上面的默认值清掉。
    /* 裁定 m8：advice.pitch = **起飞俯仰角**（上升段用）；advice.tliPitch = **TLI 点火方向**。
     *   两者必须分开 —— 把 TLI 的「切向 pitch=0」套到起飞俯仰角上，重飞就是 F3「起飞即坠毁」。 */
    game.adviceTliPitch = null;
    if (advice) {
      if (typeof advice.autopilot === 'boolean') game.autopilot = advice.autopilot;
      if (typeof advice.autoBrake === 'boolean') game.autoBrake = advice.autoBrake;
      if (Number.isFinite(advice.timeScale)) game.timeScale = clamp(advice.timeScale, 1, 20);
      if (Number.isFinite(advice.pitch)) game.cmd.pitch = clamp(advice.pitch, 0, 90);
      if (Number.isFinite(advice.tliPitch)) game.adviceTliPitch = clamp(advice.tliPitch, 0, 90);
    }
    $('overlay-failure').hidden = true;
    $('replay-box').hidden = true;
    syncControls();
    syncTimeButtons();
    setAudioPhase('launch');
    sfx('click');
    showScreen('screen-flight');
    setView('cockpit');
    renderFlight();
    // Phase 2 §2：每一关开始前检查一次运力，命中即 F9（起飞前查入轨关口）
    if (!checkGateCapacity(thresholds().orbit)) { stopLoop(); return; }
    startLoop();
  }

  /* Phase 2 §2 过重判定：payload 超出该构型在该关口的运力 → fail('F9')
   * 关口取「实际飞行口径」：入轨 9.4、奔月 12.5（着陆器自带 0.9+1.9，双池记账）。
   * 运力由物理内核 maxPayload 给出，UI 不自己算。 */
  function checkGateCapacity(gateDvKm) {
    if (!hasPhys('maxPayload')) return true;              // 内核未就绪 → 不拦截
    var cap = capacityOf(gateDvKm);
    if (!cap) return true;
    var pay = num(game.config.payload, DEFAULT_PAYLOAD_T);
    if (pay > num(cap.payload, 0) + 1e-9) {
      game.gateStats.overload = {
        gateDvKm: gateDvKm,
        payload: pay,
        maxPayload: num(cap.payload, 0),
        over: pay - num(cap.payload, 0)
      };
      fail('F9');
      return false;
    }
    return true;
  }

  function startLoop() {
    stopLoop();
    game.lastFrame = 0;
    game.raf = requestAnimationFrame(loop);
  }
  function stopLoop() {
    if (game.raf) cancelAnimationFrame(game.raf);
    game.raf = 0;
  }
  function loop(ts) {
    if (game.screen !== 'screen-flight') { game.raf = 0; return; }
    if (!game.lastFrame) game.lastFrame = ts;
    var realDt = clamp((ts - game.lastFrame) / 1000, 0, 0.12);
    game.lastFrame = ts;
    if (!game.paused) simulate(realDt * game.timeScale);   // T3-P7：暂停只停物理，画面照常刷新
    renderFlight();
    /* T3-P7 回归修复（P0）：三大简化仪表必须逐帧刷新。
     * 只调 renderSimpleUI()（纯显示层、内部已按 id 判空），**不要**在循环里塞
     * syncControls() —— 它会重置 disabled 态与滑杆焦点，有副作用。 */
    renderSimpleUI();
    if (game.screen === 'screen-flight') game.raf = requestAnimationFrame(loop);
  }
  function simulate(simSeconds) {
    var budget = Math.min(simSeconds, 24); // 防止 20x 卡顿后一次性积分过多
    var guard = 0;
    while (budget > 0 && guard++ < 80 && game.screen === 'screen-flight' && !game.failCode) {
      var dt = (game.flightPhase === 'landing') ? 0.2 : 0.5;
      var step = Math.min(dt, budget);
      physicsTick(step);
      budget -= step;
    }
    maybePredict();
  }

  function consumeStageEvents() {
    var events = game.sim && Array.isArray(game.sim.events) ? game.sim.events : [];
    // 只消费真实 state 的新事件；predict() 的深拷贝 events 不参与音效
    for (var i = game.lastEventCount; i < events.length; i++) {
      var e = events[i] || {};
      if (e.type === 'stage') sfx('stage');
    }
    game.lastEventCount = events.length;
  }

  function recordSample() {
    var s = game.sim;
    if (!s || s.t - game.lastSampleAt < 0.5) return;
    game.lastSampleAt = s.t;
    game.trail.push({ x: num(s.x), y: num(s.y), t: num(s.t) });
    game.history.push({
      t: num(s.t), x: num(s.x), y: num(s.y), pitch: game.cmd.pitch,
      throttle: game.cmd.throttle, dv: km(s.dvPool), gamma: gamma(s)
    });
    if (game.trail.length > 1400) game.trail.shift();
    if (game.history.length > 1400) game.history.shift();
  }

  function physicsTick(dt) {
    var p = P();
    var s = game.sim;
    if (!p || !s || typeof p.stepPhysics !== 'function') return;
    determineUnit();
    var verdict = '';
    if (typeof p.classify === 'function') {
      try { verdict = String(p.classify(s, game.cfg) || '').toUpperCase(); } catch (e) { verdict = ''; }
    }

    switch (game.flightPhase) {
      case 'ascent':
        // 点火前火箭停在发射台，不积分、不判定坠毁
        if (!game.ignitionDone && game.cmd.throttle <= 0) return;
        /* 「参考转弯」逐帧取 **Physics.guidance** 的 pitch + throttle
         *   （Phase 2.5 裁定 p）：throttle 会在末段圆化制导判定「已达圆轨速度且 γ 平」
         *   时主动收油到 0（末端关机）—— 关机点才是**真近地点**。
         *   只取 pitch、一直满油门会冲成「近地点埋进地下的假轨道」（旧判据会误判入轨）。
         *   玩家手动接管时（autopilot 关）节流仍归玩家。 */
        /* T3-P7：一键智能 = 每帧用同一条 guidance 覆写方向与推力。
         * 只在上升段生效——TLI 的切向 Δv 与着陆的下降率律各有自己的控制律，
         * 拿上升制导律去覆写会破坏已验收的走廊 / 触地口径。 */
        if (game.autopilot || game.smartPilot) {
          var gd = guidanceOf(s, game.cfg);
          game.cmd.pitch = gd.pitch;
          if (gd.throttle != null) game.cmd.throttle = gd.throttle;
          game.guidanceCutoff = (gd.throttle === 0);
        }
        // 入轨判据只认物理内核的 classify（裁定 q：高度 ≥ 200 km 且近地点在地表以上）
        if (verdict === 'ORBIT_OK') { enterOrbit(); break; }
        if (num(s.y) < -3 && currentTWR(s) <= 1 && s.t < 8) { fail('F1'); break; }
        if (verdict === 'CRASH' || (num(s.y) < -5 && num(s.vy) < 0 && s.t > 5)) { fail('F3'); break; }
        if (verdict === 'FUEL_DEPLETED' || num(s.dvPool) <= 0) { fail('F4'); break; }
        p.stepPhysics(s, game.cmd, game.cfg, dt);
        consumeStageEvents();
        recordSample();
        break;

      case 'leo':
        // 滑行段：不消耗 Δv；角度只是把 physics 给出的速度换算成轨道相位供窗口显示
        s.t = num(s.t) + dt;
        game.orbitAngle += speed(s) / (6371000 + Math.max(0, num(s.y))) * dt;
        var ang = game.orbitAngle % (Math.PI * 2);
        game.window.open = (ang < 0.62 || ang > Math.PI * 2 - 0.4);
        game.window.tLeft = game.window.open ? (0.62 - ang) / Math.max(0.001, speed(s) / 6571000) : 0;
        if (game.window.open && !game.window.notified) {
          game.window.notified = true; sfx('window');
        }
        if (!game.window.open) game.window.notified = false;
        recordSample();
        break;

      case 'tli':
      case 'loi':
        if (game.burn) {
          if (num(s.dvPool) <= 0) {
            game.failReason = 'pool';                    // P1-3：归因 = Δv 池见底
            fail(game.flightPhase === 'tli' ? 'F6' : loiFailCode());
            break;
          }
          // 燃烧消耗只认"本次从当前池实际扣掉的量"：LOI 前已把 s.dvPool 切到探测器池，
          // 因此这里不能再用 totalDvMs - base 反推（会把池切换误计成消耗）。
          var before = num(s.dvPool);
          var beforeTan = num(s.dvVec && s.dvVec.x, 0);
          game.burn.tElapsed = num(game.burn.tElapsed) + dt;
          /* TLI 末帧按剩余需求比例收油门（throttle taper）
           *   走廊只认**切向** Δv（dvVec.x），而且对它极度敏感：
           *   实测多烧 0.34%（11.87 m/s）就把远地点从 384 400 km 推到 439 892 km
           *   （偏移 +14.44%），整步冲过去必然出带 —— 验收要求 |offset| ≤ 1%。
           *   这里只用**上一帧实测到的切向速率**做比例收油（控制律，不是第二套物理公式），
           *   不重算 Δv / 推重比 / 轨道要素；节流只作用于这一步，玩家的油门不被改。 */
          var savedThrottle = game.cmd.throttle;
          if (game.burn.type === 'tli' && game.burn.tanRate > 0.5) {
            var remainTan = game.burn.need - game.burn.tanSpent;
            if (remainTan > 0 && game.burn.tanRate * dt >= remainTan) {
              game.cmd.throttle = clamp(remainTan / (game.burn.tanRate * dt) * 100, 0, 100);
              game.burn.tapered = true;
            }
          }
          p.stepPhysics(s, game.cmd, activeCfg(), dt);
          game.cmd.throttle = savedThrottle;     // taper 只作用于这一步
          var dSpent = Math.max(0, before - num(s.dvPool));
          game.burn.spent += dSpent;
          // 本步的**切向** Δv（走廊判定只看这个；pitch=0 时它与池消耗逐位相等）
          var dTan = Math.max(0, num(s.dvVec && s.dvVec.x, 0) - beforeTan);
          game.burn.tanSpent += dTan;
          // 当前 Δv 速率（m/s 每秒）—— 裁定 m7 的「建议油门」由它推出来
          if (dt > 0) {
            game.burn.rate = dSpent / dt;
            game.burn.tanRate = dTan / dt;
          }
          consumeStageEvents();
          recordSample();
          /* Phase 2 §4：TLI 燃烧期间实时求转移轨道要素，走廊横幅实时更新，
           * 玩家看着它判断点火停在哪里。轨道要素与走廊判定由物理内核给出，UI 不自己算。 */
          if (game.burn.type === 'tli') {
            var cc = corridorOf(game.tliOrigin, s.dvVec);
            if (cc) game.corridor = cc;
          }
          var burnDone = false;
          if (game.burn.type === 'tli') {
            // TLI：需求量已经是运行时霍曼解（落在走廊带心），烧够即自动结束。
            // 注意：不做「冲过上缘就立刻判 F10」的提前中断 —— 窗口外点火效率只有 70%，
            // 需求被放大到 1.43 倍，此时应当先触发 F6（燃料耗尽）而不是抢答 F10。
            burnDone = game.burn.spent >= game.burn.need;
            if (!burnDone && game.cmd.throttle <= 0) burnDone = true;   // 玩家主动关机
          } else {
            burnDone = game.burn.spent >= game.burn.need;
            if (game.cmd.throttle <= 0 && game.burn.spent > 0) burnDone = true;
          }
          if (burnDone) {
            finishBurn();
          } else {
            /* P1-3：把「为什么没烧够」分清楚，失败卡标题与文案随原因变。 */
            var why = '';
            if (num(s.dvPool) <= 1e-6) why = 'pool';                                  // (a) 活动池见底
            else if (allPropellantEmpty(s, activeCfg())) why = 'propellant';         // (b) 所有级推进剂耗尽
            else if (game.burn.spent + num(s.dvPool) < game.burn.need - 1) why = 'insufficient'; // (c) 剩余连池一起也不够
            else if (game.burn.tElapsed > 1200) why = 'timeout';                      // (d) 时长上限
            if (why) {
              game.failReason = why;
              fail(game.burn.type === 'tli' ? 'F6' : loiFailCode());
            }
          }
        } else {
          p.stepPhysics(s, { pitch: game.cmd.pitch, throttle: 0, retro: game.cmd.retro }, activeCfg(), dt);
        }
        break;

      case 'coast':
        // 地月滑行：Phase 2 §4.6 改成真实开普勒运动（航程时间压缩 ×10000）。
        // 轨道要素 (a, e) 来自物理内核的走廊判定结果，UI 只做运动学推进。
        s.t = num(s.t) + dt;
        if (game.coast) {
          var K = game.coast;
          K.M += K.n * dt * TIME_WARP;
          var E = 2 * Math.atan2(Math.sqrt(1 - K.e) * Math.sin(K.M / 2), Math.sqrt(1 + K.e) * Math.cos(K.M / 2));
          var r = K.a * (1 - K.e * Math.cos(E));
          game.moonDistance = Math.max(0, num(corridorConfig() && corridorConfig().R_NOMINAL, 3.844e8) - r);
        } else {
          // 内核未提供轨道要素时的降级：沿用 Phase 1 的距离线性递减示意
          game.moonDistance = Math.max(0, game.moonDistance - speed(s) * dt * 400);
        }
        game.window.open = game.moonDistance < num(corridorConfig() && corridorConfig().R_NOMINAL, 3.844e8) * 0.03;
        if (game.window.open && !game.window.notified) {
          game.window.notified = true;
          sfx('window');
          game.flightPhase = 'loi';      // 近月点窗口开启：开放 LOI 操作
          toast('近月点窗口 GO · 点「反转制动」再点「近月点制动 LOI」');
        }
        recordSample();
        break;

      case 'lunar':
        s.t = num(s.t) + dt;
        recordSample();
        break;

      case 'landing':
        landingTick(dt, p);
        break;
    }
    if (game.screen !== 'screen-flight') stopLoop();
  }

  /* 注意：旧的「按数字判入轨」（|v − 7800| ≤ 600 且 |γ| ≤ 15°）已**作废**（Phase 2.5 裁定 q）：
   *   它会把「远地点仍在 LEO 高度、近地点埋在地表以下」的假椭圆判成入轨
   *   （实测旧判据下 202 个 ORBIT_OK 里真轨道 0 个）。
   *   入轨判据现在只有一条：**Physics.classify 的 ORBIT_OK**
   *   （高度 ≥ 200 km **且** 近地点在地表以上 periAlt > 0）。
   *   这里只保留一个**只读诊断**（不再用于判定），供失败文案与 HUD 显示参考速度。 */
  function orbitSpeedDiagnostic(s) {
    var K = classifyConfig();
    return Math.abs(speed(s) - num(K.ORBIT_V, 7800));
  }
  function enterOrbit() {
    game.flightPhase = 'leo';
    game.sim.throttle = 0;
    game.cmd.throttle = 0;
    game.orbitAngle = 0;
    game.window = { open: false, tLeft: 0, notified: false };
    game.prediction = null;
    // 规格 §4.2：入轨时清零 Δv 矢量，TLI 燃烧从零开始累积
    if (game.sim.dvVec) game.sim.dvVec = { x: 0, y: 0 };
    var K = classifyConfig();
    game.gateStats.orbitDvErr = Math.abs(speed(game.sim) - num(K.ORBIT_V, 7800));
    game.level = 2;
    setAudioPhase('orbit');
    sfx('orbit');
    toast('√ 入轨成功 · 速度约 7.8 km/s，等待近地点窗口');
    var T = thresholds();
    var hhT = tliHohmann();
    var tliNeedKm = (hhT.ready && hhT.km != null) ? hhT.km : (T.cislunar - T.orbit);
    if (num(game.sim.dvPool) < tliNeedKm * 1000) {
      toast('提醒：按当前轨道奔月门票要 ' + fmt(tliNeedKm, 2) + ' km/s，当前余量不够');
    }
  }

  /* Phase 2 §4 走廊：以 TLI 点火前的 LEO 状态 + 累积 Δv 矢量求二体轨道要素。
   * 轨道要素与走廊判定全部由物理内核给出（computeOrbit / checkCorridor），UI 不自己算。
   * 入参用 state 式 {y, vx, vy, dvVec}：v 是点火前的 LEO 速度，dvVec 是燃烧累积的 Δv。 */
  function corridorOf(origin, dvVec) {
    if (!hasPhys('checkCorridor')) return null;
    var s = game.sim || {};
    var o = {
      y: num(origin && origin.y, num(s.y, 0)),
      vx: num(origin && origin.vx, num(s.vx, 0)),
      vy: num(origin && origin.vy, num(s.vy, 0)),
      dvVec: dvVec || s.dvVec || { x: 0, y: 0 }
    };
    try {
      var r = P().checkCorridor(o);
      if (!r || !Number.isFinite(r.offset)) return null;
      return r;
    } catch (e) { return null; }
  }
  // LOI 所需 Δv 随走廊偏移变化（规格 §4.5）：公式在物理内核，UI 不复制
  function loiNeedKmOf() {
    var T = thresholds();
    if (!hasPhys('loiNeedKm')) return T.loi;
    var off = (game.corridor && Number.isFinite(game.corridor.offset)) ? game.corridor.offset : 0;
    try {
      var v = P().loiNeedKm(off);
      return Number.isFinite(v) ? v : T.loi;
    } catch (e) { return T.loi; }
  }
  /* TLI 需求量（主理人裁定 §13.3/§13.4）：走真实二体轨道的运行时霍曼解，
   * 不再使用 12.5−9.4=3.1 的硬编码锚点 —— 烧 3.1 km/s 远地点只有 28.7 万公里，
   * 必然出带（偏移 −1.69），玩家照界面做也 100% 卡关。
   * 物理接口缺失时优雅降级回锁定锚点；接口可用但返回 NaN 时禁用点火并说明原因。 */
  /* L1 入轨速度偏差的合格线（规格 §7 三关口评级表：|v − 7.8| ≤ 60 m/s）。
   * 只用于失败提示文案，不参与任何物理判定、不参与任何 Δv 计算。 */
  var L1_TOL_MS = 60;

  /* TLI 需求量（裁定 m4 · 规格 §13.16）
   * 口径必须与 Physics.checkCorridor **同源**：「点火前速度 + 本段 Δv 矢量」。
   *   - 点火前（LEO 段）：origin = 当前轨道状态，dvVec = {0,0}（本段没有推进）
   *   - 燃烧中/点火后：origin = game.tliOrigin（点火前快照），dvVec = 本段累积量
   * 绝不能把上升段累积的 game.sim.dvVec 混进来 —— 那会把速度算成 14000+ m/s
   * （超过逃逸速度）→ 判非椭圆 → hohmannDv 返回 NaN → 第一次点 TLI 必失败。
   * 物理线已提供同源入口 Physics.hohmannDvFrom(origin, dvVec)（R16 锁死口径），
   * 优先用它；内核未提供时退回老接口 hohmannDv(state)。 */
  function tliHohmann() {
    if (!hasPhys('hohmannDvFrom') && !hasPhys('hohmannDv')) {
      var Td = thresholds();
      return { ready: false, km: null, msg: '物理内核能力不足 · TLI 需求量暂按关口差值 ' +
        fmt(Td.cislunar - Td.orbit, 2) + ' km/s 计算' };
    }
    var v = null;
    try {
      var s0 = game.sim || {};
      var burning = !!game.tliOrigin;
      var origin = burning
        ? game.tliOrigin
        : { y: num(s0.y, 0), vx: num(s0.vx, 0), vy: num(s0.vy, 0) };
      var dv = burning ? (s0.dvVec || { x: 0, y: 0 }) : { x: 0, y: 0 };
      if (hasPhys('hohmannDvFrom')) {
        v = P().hohmannDvFrom(origin, dv);
      } else {
        v = P().hohmannDv(s0);   // 降级路径：老接口（口径由内核自行处理）
      }
    } catch (e) { v = null; }
    if (!Number.isFinite(v) || v <= 0) {
      return {
        ready: true, km: null,
        msg: '当前轨道无法抵达月球 · 请在 L1 把入轨偏差压进 ±' + L1_TOL_MS + ' m/s'
      };
    }
    return { ready: true, km: v / 1000, msg: '' };
  }
  // LOI 失败时的失败码：所需制动量超过探测器自带推进剂 → F11（近月制动不足），否则 F7
  function loiFailCode() {
    var T = thresholds();
    var poolKm = num(game.landerPoolMs, (T.loi + T.landing) * 1000) / 1000;
    var needKm = loiNeedKmOf() / (game.window.open ? 1 : 0.6);
    return needKm > poolKm ? 'F11' : 'F7';
  }
  // 滑行段航程时间压缩倍率（规格 §4.6，教学用）
  var TIME_WARP = 10000;

  /* F6 教学强化：点火前把「需要多少 / 还剩多少 / 差多少」算清楚，
   * 让窗口外点火变成「可预见的教学时刻」，而不是「莫名其妙就挂了」。
   * 效率锚点 0.7(TLI) / 0.6(LOI) 是 design/flight-sequence.md、physics-model.md、
   * failure-tutorial.md 三处锁定的教学值，这里只读不改。
   * needKm 与 startBurn 的 burn.need 完全同源（同一公式、同一常数），
   * 保证界面显示的差额与真实判定不会出现两套口径。 */
  function burnPlan(type) {
    var T = thresholds();
    var eff = game.window.open ? 1 : (type === 'tli' ? 0.7 : 0.6);
    var baseKm = null;
    var solvable = true;
    var degraded = false;
    if (type === 'tli') {
      var hh = tliHohmann();
      if (!hh.ready) {
        // 物理内核未就绪 → 降级回锁定锚点（仍然可玩，不崩）。
        // 但必须让界面明确标注这是降级教学值，不能静默冒充成霍曼解（degraded 标记）。
        baseKm = (T.cislunar - T.orbit);
        degraded = true;
      } else if (hh.km == null) {
        // 物理侧判定当前轨道无霍曼解 → 不给需求量（needMs 保持 NaN，绝不流入燃烧判定）
        baseKm = null;
        solvable = false;
      } else {
        baseKm = hh.km;
      }
    } else {
      baseKm = loiNeedKmOf();
    }
    var availKm = (type === 'tli')
      ? num(game.sim && game.sim.dvPool, 0) / 1000      // 火箭池：LEO 滑行不消耗
      : (T.loi + T.landing);                            // 探测器自带推进剂
    // 需求量的表达式顺序与原 startBurn 完全一致（先 ×1000 再 ÷eff），
    // 保证「界面显示的差额」与「燃烧判定用的 need」是同一个浮点数。
    // 无解时 needMs = NaN：调用方必须先看 solvable，禁止把 NaN 送进燃烧循环。
    var needMs = solvable ? (baseKm * 1000) / eff : NaN;
    var needKm = solvable ? needMs / 1000 : NaN;
    return {
      type: type,
      eff: eff,
      baseKm: baseKm,
      solvable: solvable,
      degraded: degraded,
      needMs: needMs,
      needKm: needKm,
      availKm: availKm,
      gapKm: solvable ? (needKm - availKm) : NaN,
      open: !!game.window.open
    };
  }

  /* LEO 段上下文按钮文案（TLI 需求量的唯一出口）：
   * 显示值 = plan.needKm（已除以效率），与燃烧判定用的 plan.needMs 是同一个浮点数；
   * plan.baseKm 是运行时霍曼解（除以效率之前的原始需求量），单独标注清楚。
   * updateContextButton 与 prototype/_ui_check.js 共用这一份，保证「显示 = 判定」。 */
  function tliContext(plan, hh) {
    if (!plan.solvable) {
      // 物理侧判定当前轨道无霍曼解 → 禁用点火并写明原因（不让玩家点了没反应）
      return {
        label: '地月转移点火 TLI · 当前轨道无解',
        enabled: false, danger: false,
        text: hh.msg || '当前轨道无法抵达月球'
      };
    }
    var label = '地月转移点火 TLI';
    var text, danger = false;
    if (plan.degraded) {
      // 降级路径：物理内核没有 hohmannDv，需求量退回锁定锚点 3.1 km/s。
      // 必须在界面上写明这是降级教学值，不能让玩家以为这是真实霍曼解。
      label = '地月转移点火 TLI · 降级教学值';
      text = '! 物理内核未就绪（缺 Physics.hohmannDv），已降级为教学值 ' +
        fmt(plan.baseKm, 2) + ' km/s（真实值需按当前轨道反解）。' +
        '当前余 ' + fmt(plan.availKm, 2) + ' km/s，需要 ' + fmt(plan.needKm, 3) + ' km/s。';
      return { label: label, enabled: true, danger: true, text: text };
    }
    var hohText = '当前轨道霍曼解 ' + fmt(plan.baseKm, 3) +
      ' km/s（窗口内效率 100%）；实际需燃烧 ' + fmt(plan.needKm, 3) + ' km/s。';
    if (plan.open && plan.gapKm > 0) {
      /* P1-1：窗口内**也要比 Δv 余量** —— 绿灯亮着但油不够，点了照样烧穿。
       * 旧逻辑只看 plan.open 就写「够用」，属于报错结论。 */
      label = '地月转移点火 TLI · Δv 不足';
      text = '近地点窗口 GO（效率 100%）：当前余 ' + fmt(plan.availKm, 2) +
        ' km/s，需要 ' + fmt(plan.needKm, 3) + ' km/s，差 ' + fmt(plan.gapKm, 3) +
        ' km/s —— 窗口是对的，但油不够，点了必定烧穿（F6）。';
      danger = true;
    } else if (plan.open) {
      text = '近地点窗口 GO · 绿灯点亮，沿切向（pitch = 0）点火最省油。' + hohText +
        '当前余 ' + fmt(plan.availKm, 2) + ' km/s，够用。';
    } else if (plan.gapKm > 0) {
      label = '地月转移点火 TLI · Δv 不足';
      text = '窗口外点火效率只有 70%：当前余 ' + fmt(plan.availKm, 2) +
        ' km/s，需要 ' + fmt(plan.needKm, 3) + ' km/s，差 ' +
        fmt(plan.gapKm, 3) + ' km/s —— 等绿灯亮再点。';
      danger = true;
    } else {
      text = '窗口外点火效率只有 70%：当前余 ' + fmt(plan.availKm, 2) +
        ' km/s，需要 ' + fmt(plan.needKm, 3) + ' km/s，够用但不划算 —— 建议等绿灯亮。';
    }
    return { label: label, enabled: true, danger: danger, text: text };
  }

  function startBurn(type) {
    if (game.burn) return;           // BUG-07：燃烧中/重复调用一次性锁
    var T = thresholds();
    /* 裁定 m4：走廊要素基准与 dvVec 清零必须**前置到 burnPlan() 之前**。
     *   - game.tliOrigin = 点火前的 LEO 状态快照（y / vx / vy）
     *   - game.sim.dvVec 清零 —— 本段（TLI）的 Δv 矢量从零开始累积。
     * 顺序反了会让 burnPlan 读到「上升段累积的 dvVec」，把速度算成 14000+ m/s
     * （超过逃逸速度）→ 判非椭圆 → hohmannDv = NaN → 第一次点 TLI 必失败。
     * 物理侧已提供同源入口 hohmannDvFrom(origin, dvVec)，本处快照同时也是它的入参。 */
    if (type === 'tli') {
      game.tliOrigin = { y: num(game.sim.y), vx: num(game.sim.vx), vy: num(game.sim.vy) };
      game.sim.dvVec = { x: 0, y: 0 };
      game.corridor = null;
    }
    if (type === 'tli') {
      // 物理侧判定当前轨道无霍曼解 → 不允许点火（界面已禁用，这里再兜一道）
      var hh = tliHohmann();
      if (hh.ready && hh.km == null) { toast(hh.msg); return; }
    }
    // Phase 2 §2：每一关开始前检查一次该关口运力，过重直接 F9，不允许飞过去再说
    if (!checkGateCapacity(T.cislunar)) return;
    var plan = burnPlan(type);
    // 兜底：无解时 needMs 是 NaN，绝不能让它进入燃烧判定（spent >= NaN 永远为假 → 燃烧永不停）
    if (!plan.solvable) {
      toast((type === 'tli' ? tliHohmann().msg : null) || '当前状态无法执行这次点火');
      return;
    }
    var eff = plan.eff;
    var need = plan.needMs;          // 与改动前 startBurn 的 need 逐位相同
    game.burn = { type: type, need: need, eff: eff, spent: 0, tElapsed: 0, rate: 0,
                  tanSpent: 0, tanRate: 0, tapered: false, plan: plan };
    if (type === 'tli') {
      // 记下这一局的运行时霍曼解（未除效率），失败卡 F10 的「刚好烧多少」用它
      game.tliHohmannKm = Number.isFinite(plan.baseKm) ? plan.baseKm : null;
      game.cmd.retro = false;        // TLI 是顺行加速，不是制动
    }
    if (type === 'loi') {
      // physics-model.md §4：LOI 与着陆由**登月舱**自带推进承担（2.8 km/s），
      // 火箭池在 TLI 后即封存，不再被 LOI 扣减。燃烧前把活动池切到登月舱池。
      game.rocketDvLeftMs = num(game.sim.dvPool);   // TLI 后火箭池余量，约 0.62
      game.sim.dvPool = (T.loi + T.landing) * 1000; // 2.8 km/s
      game.landerPoolMs = num(game.sim.dvPool);
      // 裁定 k：LOI 由登月舱自己点火 —— 活动级切到登月舱，推进剂取自 state.prop.lander。
      // 此时 state.m 仍是「末级 + 玩家货物 + 登月舱」的总和（末级还没抛弃）——
      // 推力由登月舱发动机提供、质量是整箭，物理正确。
      var lc = landerCfg();
      if (lc) {
        game.loiCfg = lc;
        game.sim.stage = 0;
        if (!game.sim.prop) game.sim.prop = { b: 0, s1: 0, s2: 0, s3: 0 };
        var Lp = landerParams();
        if (Lp) game.sim.prop.lander = Lp.prop;
      }
      game.cmd.retro = true;         // 近月制动：推力沿 -v̂ 反向（规格 §5.1）
    }
    game.flightPhase = type;          // 进入 TLI / LOI 燃烧段，由下方 burn 循环推进
    game.cmd.throttle = game.lastThrottle || 100;
    /* 裁定 m5：TLI 必须**沿切向**点火（pitch = 0）。
     *   Physics.hohmannDvFrom 求的就是纯切向脉冲；而沿速度方向（pitch = γ ≈ 6.4°）
     *   点火会把远地点甩出走廊带（实测偏移 +18.14%）—— **判定与执行必须同源**。
     *   玩家仍可在燃烧中调 pitch（角度圆盘一直可用），裁定 m7 的实时走廊偏移负责反馈。
     *   失败建议里的 tliPitch（裁定 m8）优先级最高；默认一律 0 = 切向。 */
    var tliPitch = Number.isFinite(game.adviceTliPitch) ? clamp(game.adviceTliPitch, 0, 90) : 0;
    game.cmd.pitch = (type === 'loi') ? 0 : tliPitch;
    syncControls();
    if (type === 'tli') { setAudioPhase('tli'); sfx('tli'); }
    else { setAudioPhase('loi'); sfx('loi'); }
    // F6 教学强化：点火瞬间把「需要多少 / 现在只有多少」报出来，
    // 玩家点了就是「明知代价仍然点了」，失败时才能接上 F6 的三段式诊断。
    // 显示值一律取 plan.needKm —— 与燃烧判定用的 plan.needMs 是同一个浮点数。
    if (type === 'tli') {
      toast(plan.open
        ? '近地点点火 · TLI 开始，奥伯特效应全额生效（需 ' + fmt(plan.needKm, 3) +
          ' km/s，当前余 ' + fmt(plan.availKm, 2) + ' km/s，够用）'
        : '窗口外点火：效率只有 70%，需要 ' + fmt(plan.needKm, 3) +
          ' km/s（轨道霍曼解 ' + fmt(plan.baseKm, 3) + ' km/s），当前只有 ' +
          fmt(plan.availKm, 2) + ' km/s —— 燃料会耗尽');
    } else {
      toast(plan.open
        ? '近月点逆向制动 · LOI 开始（需 ' + fmt(plan.baseKm, 2) +
          ' km/s，探测器自带 ' + fmt(plan.availKm, 2) + ' km/s，够用）'
        : '窗口外制动：效率 60%，需要 ' + fmt(plan.needKm, 2) +
          ' km/s，探测器自带 ' + fmt(plan.availKm, 2) + ' km/s');
    }
  }
  function finishBurn() {
    var type = game.burn && game.burn.type;
    var spent = game.burn ? num(game.burn.spent) : 0;
    game.burn = null;
    game.cmd.throttle = 0;
    game.window = { open: false, tLeft: 0, notified: false };
    if (type === 'tli') {
      // 走廊判定（规格 §4.4）：远地点落在建议带内且近地点高于 400 km 才算进入转移走廊
      var c = corridorOf(game.tliOrigin, game.sim && game.sim.dvVec);
      if (c) game.corridor = c;
      game.gateStats.tliUsedKm = spent / 1000;
      game.flightPhase = 'coast';
      if (game.corridor && !game.corridor.ok) {
        fail('F10');                 // 偏出走廊（或近地点过低撞地）→ F10
        return;
      }
      game.moonDistance = 3.84e8;
      startCoast();
      toast('√ 地月转移轨道建立 · 目标距离 38 万公里' +
        (game.corridor ? ' · 走廊内 √ 偏移 ' + signed(num(game.corridor.offsetPct), 0) + '%' : ''));
    } else if (type === 'loi') {
      game.flightPhase = 'lunar';
      game.loiUsedMs = spent;               // 本次 LOI 从探测器池实际扣掉的量
      game.landerPoolMs = num(game.sim.dvPool);
      game.landerStartMs = num(game.sim.dvPool); // 着陆段起始池（≈1.9 km/s）
      game.gateStats.loiUsedKm = spent / 1000;
      game.cmd.retro = false;        // 近月制动段结束；着陆段回到垂直反推（pitch 90）
      toast('√ 月球捕获成功 · 先「释放落月登陆器」，再开始动力下降');
    }
    syncControls();
  }

  /* 滑行段开普勒状态（规格 §4.6）：轨道要素 (a, e) 取自物理内核的走廊判定结果，
   * UI 只按平均运动角推进并由真近点角反推半径 r，再由 r 反推 game.moonDistance。 */
  function startCoast() {
    var c = game.corridor;
    if (!c || !Number.isFinite(c.a) || !Number.isFinite(c.e) || !(num(c.a, 0) > 0)) {
      game.coast = null;
      return;
    }
    var p = P();
    var g0 = num(p && p.CONFIG && p.CONFIG.g0, 9.80665);
    var R = num(p && p.CONFIG && p.CONFIG.R, 6371) * 1000;
    var mu = g0 * R * R;
    var a = num(c.a, 0);
    game.coast = {
      a: a,
      e: clamp(num(c.e, 0), 0, 0.999),
      M: 0,                               // 点火点在近地点，真近点角 ≈ 0
      n: Math.sqrt(mu / (a * a * a))      // 平均运动角速度 rad/s
    };
  }

  /* 着陆段说明（重要）：
   * physics.js 只提供局部水平面积分器。这里通过 makeCfg 的 overrides 把 cfg 换成
   * 月球重力/真空，并给同一个 state 设置月面下降的初始条件（高度与下降率），
   * 随后每一帧仍然调用 stepPhysics 完成反推减速。没有任何第二套积分公式。 */
  /* ============ 登月舱 / 着陆器（规格 §13.11 裁定 g · §13.13 裁定 i / k）============
   * 核心（裁定 g）：分离动作必须**真的剥离质量**。着陆器有自己的质量与推力，
   * 不能是「整箭的质量配上面级的推力」——那样必然以 60+ m/s 撞地。
   * 核心（裁定 k）：**LOI（近月制动）也由登月舱承担** —— 真实流程是
   *   火箭把登月舱送入环月轨道 → 登月舱与末级分离 → 登月舱自己点火制动并降落。
   *   所以 LOI 段的活动级就切到登月舱（stageKeys:['lander']），推进剂取自
   *   state.prop.lander，**不再给末级凭空补油**。
   *
   * 参数全部读物理内核（单一真源），缺失时优雅降级，绝不写死、绝不抛错：
   *   CONFIG.PARTS.lander = { dry: 2000, prop: 3400, thrust: 40, isp: 300 }
   *   单位 kg / kg / kN / s；总重 5400 kg；月面 TWR = 40000/(5400×1.62) = 4.57
   *   Δv 能力 = 300×9.80665×ln(5400/2000) = 2922 m/s ≥ 月球段总池 2800 m/s
   *   （§13.15 裁定 m 终值：5.4 t 舱。旧的 3000/4800/7800 口径作废）
   */
  function landerParams() {
    var p = P();
    var L = p && p.CONFIG && p.CONFIG.PARTS && p.CONFIG.PARTS.lander;
    if (!L) return null;                       // 物理内核未提供 → 调用方降级
    var dry = Number(L.dry), prop = Number(L.prop);
    if (!Number.isFinite(dry) || !Number.isFinite(prop)) return null;
    return {
      dry: dry,                                // kg
      prop: prop,                              // kg
      thrust: num(Number(L.thrust), 40),       // kN
      isp: num(Number(L.isp), 300)             // s
    };
  }
  function landerMassKg() {
    var L = landerParams();
    return L ? (L.dry + L.prop) : 0;
  }
  function landerTotalT() {
    var p = P();
    if (p && typeof p.landerTotalT === 'function') {
      try { return num(p.landerTotalT(), 0); } catch (e) { /* 降级 */ }
    }
    return landerMassKg() / 1000;
  }

  /* 着陆段专用 cfg：推力/比冲/干重/推进剂全部换成登月舱自己的那份 */
  function landerCfg() {
    var p = P();
    var L = landerParams();
    if (!L) return null;
    var cfg = null;
    if (p && typeof p.makeLanderCfg === 'function') {
      try { cfg = p.makeLanderCfg({ g0: 1.62, rho0: 0, R: 1737.4, CdA: 0 }); } catch (e) { cfg = null; }
    }
    if (!cfg) {
      cfg = {
        g0: 1.62, R: 1737.4, rho0: 0, H: 1, CdA: 0,
        thrust: [L.thrust, L.thrust, L.thrust, L.thrust],
        isp: [L.isp, L.isp, L.isp, L.isp],
        dry: [L.dry, 0, 0, 0],
        prop0: [L.prop, 0, 0, 0],
        startStage: 0, stageCount: 1, stageKeys: ['lander'],
        s3: 'none', payload: 0
      };
    }
    // 单位校正：物理侧 makeLanderCfg 把 dry/prop0 乘了 1000，而 CONFIG.PARTS.lander
    // 的单位是 kg（干重 2000 kg + 推进剂 3400 kg = 总重 5400 kg）。
    // 这里按 kg 覆写这两个数组，避免推进剂账本变成 3400 t（质量账本会对不上）。
    cfg.dry = [L.dry, 0, 0, 0];
    cfg.prop0 = [L.prop, 0, 0, 0];
    cfg.g0 = 1.62;          // 月面重力 m/s²
    cfg.rho0 = 0;           // 月面真空
    cfg.R = 1737.4;         // 月球半径 km（重力随高度正确衰减）
    cfg.startStage = 0;
    cfg.stageCount = 1;
    cfg.stageKeys = ['lander'];
    return cfg;
  }

  /* 着陆段下降率控制律（规格 §13.11 裁定 g 第 4 条）
   *   目标律：targetRate = clamp(y / 120, 1.5, 25)
   *     —— 随剩余高度收敛的终段律；下限取 1.5（验收线是 ≤2 m/s，留 0.5 余量）。
   *   推力：着陆器自己的推力（cfg.thrust[0]），不是整箭的上面级推力。
   *   悬停油门：hover = m × 1.62 / thrustN（月面重力）。
   *   负反馈：(rate − targetRate) × 18（锁定增益，不随构型漂移）。
   */
  var LANDING_GAIN = 18;
  var LANDING_RATE_MIN = 1.5;
  function landingThrottle(s, cfg) {
    var thrustN = num(cfg && cfg.thrust && cfg.thrust[0], 0) * 1000;   // N（登月舱自己的推力）
    if (!(thrustN > 0)) return 0;
    var rate = -num(s.vy);                                            // 下降率 m/s（正 = 下降）
    var targetRate = clamp(num(s.y) / 120, LANDING_RATE_MIN, 25);
    var hover = clamp(num(s.m) * 1.62 / Math.max(1, thrustN) * 100, 0, 100);
    return clamp(hover + (rate - targetRate) * LANDING_GAIN, 0, 100);
  }

  /* 当前生效的 cfg：LOI 段与着陆段都是登月舱自己的（裁定 k） */
  function activeCfg() {
    if (game.flightPhase === 'loi' && game.loiCfg) return game.loiCfg;
    if (game.flightPhase === 'landing' && game.landingCfg) return game.landingCfg;
    return game.cfg;
  }

  /* 释放落月登陆器 = **物理抛弃末级**（裁定 k 修订 4）
   *   分离后 state.m = 5400 kg（只剩登月舱），玩家货物留在环月轨道 = 到站。 */
  function releaseLander() {
    var L = landerParams();
    var s = game.sim;
    if (!s || !L) return false;
    s.m = L.dry + L.prop;                     // 只剩登月舱
    s.stage = 0;                              // 活动级 = 登月舱
    if (!s.prop) s.prop = { b: 0, s1: 0, s2: 0, s3: 0 };
    s.prop.lander = L.prop;                   // 登月舱推进剂
    s.prop.b = 0; s.prop.s1 = 0; s.prop.s2 = 0; s.prop.s3 = 0;   // 末级随分离一起抛弃
    s.vx = 0;
    return true;
  }

  function startLanding() {
    // BUG-07：阶段检查 + 一次性锁，防止 setPhase 乱序后重复进入把飞船拉回起点
    if (game.flightPhase === 'landing' || game.landingStarted) return;
    game.landingStarted = true;
    var p = P();
    var s = game.sim;
    var L = landerParams();
    // 着陆段 cfg = **登月舱自己的**（裁定 k）：推力/比冲/干重/推进剂全换成舱的
    game.landingCfg = landerCfg();
    s.x = 0; s.y = 2500; s.vx = 0; s.vy = -25;
    s.stage = 0;                                   // 活动级 = 登月舱（不是二级！）
    if (!s.prop) s.prop = { b: 0, s1: 0, s2: 0, s3: 0 };
    if (L) {
      s.prop.lander = L.prop;                     // 登月舱推进剂仍是 3400 kg
      // 质量在「释放落月登陆器」时已剥到 5400 kg；这里只做兜底（万一没经过释放）
      if (Math.abs(num(s.m) - (L.dry + L.prop)) > 1) s.m = L.dry + L.prop;
    }
    // LOI 燃烧前已把活动池切到探测器池（2.8→1.9 km/s），这里不再切换、不再扣减。
    // s.dvPool 保持 LOI 后的探测器池余量；火箭池余量 game.rocketDvLeftMs 已在 LOI 起点封存。
    if (!game.landerStartMs) game.landerStartMs = num(s.dvPool);
    s.alive = true;
    game.flightPhase = 'landing';
    game.trail = [{ x: 0, y: 2500, t: num(s.t) }];
    game.cmd.throttle = 0;
    game.cmd.pitch = 90;
    // game.autoBrake 由「一键应用建议」在 startFlight 阶段设定，进入着陆段时不再重置
    setAudioPhase('landing');
    toast('动力下降开始 · 用反推把下降率压到 2 m/s 以下');
    syncControls();
  }

  function landingTick(dt, p) {
    var s = game.sim;
    var cfg = activeCfg();
    if (game.autoBrake) {
      // 比例控制（控制律，不是第二套物理公式）：悬停油门 + 下降率误差修正
      game.cmd.throttle = landingThrottle(s, cfg);
      syncControls();
    }
    p.stepPhysics(s, game.cmd, cfg, dt);
    var descent = -num(s.vy);
    if (num(s.y) <= 0 && !game.landed) {
      s.y = 0;
      game.gateStats.touchdown = descent;
      // 自检钩子：只记录触地速度，不结算、不弹失败卡（游戏流程完全不受影响）
      if (game.landingSelfCheck) {
        game.landingSelfCheck.done = true;
        game.landingSelfCheck.touchdown = descent;
        game.landingSelfCheck.propLeft = num(s.prop && s.prop.lander, 0);
        game.landingSelfCheck.massLeft = num(s.m, 0);
        game.landingSelfCheck.poolLeftMs = num(s.dvPool, 0);
        game.landingSelfCheck.steps = game.landingSelfCheck.steps;
        return;
      }
      if (descent <= 2) succeed(); else fail('F8');
      return;
    }
    if (num(s.dvPool) <= 0 && descent > 5 && num(s.y) > 0) {
      if (game.landingSelfCheck) {
        game.landingSelfCheck.done = true;
        game.landingSelfCheck.failed = 'F8';
        game.landingSelfCheck.touchdown = descent;
        game.landingSelfCheck.propLeft = num(s.prop && s.prop.lander, 0);
        game.landingSelfCheck.massLeft = num(s.m, 0);
        game.landingSelfCheck.poolLeftMs = num(s.dvPool, 0);
        return;
      }
      fail('F8');
      return;
    }
    recordSample();
  }

  /* -------------------------- 5. 失败与结算 -------------------------- */
  var FAILURES = {
    F1: {
      title: '推重比不足', quote: '「火箭在原地跺脚，不肯上天」',
      one: '火箭在发射台上抖了抖，就是不肯走。',
      two: '推力还没它自己重。就像拎着一袋比你还沉的东西往上提，脚还是会粘在地上。TWR 要大于 1 才飞得起来。',
      three: '加两枚助推器，或把一级换成大号。瞄准 TWR ≥ 1.5，起飞才利索。'
    },
    F2: {
      title: '攻角过大 · 转向损失', quote: '「劲儿都花在拐弯上了」',
      one: '火箭是飞起来了，可速度龟爬，燃料哗哗地漏。',
      two: 'pitch 和 γ 差得太多——你一边往前跑一边侧着身子推墙，劲儿全花在转身上了。这就是转向损失。',
      three: '让 pitch 跟着 γ 慢慢降，别一次把滑块拉到底。攻角压到 10° 以内最省油。'
    },
    F3: {
      title: '起飞即坠毁', quote: '「你把火箭当飞机开了」',
      one: '火箭贴着地面冲出去，十几秒后就亲吻大地。',
      two: '你让它 0° 起飞——贴着地平线推，等于把火箭当飞机开，可它还没长出翅膀；重力是立刻就开始往下拽的。',
      three: '先垂直飞 6 秒钻出稠密大气，再慢慢把 pitch 从 90° 连续压低：90° → 55° → 15° → 0°，中间平滑过渡。'
    },
    F4: {
      title: '燃料耗尽 · 亚轨道落回', quote: '「就差一口气，油先没了」',
      one: '火箭飞起来了，可高度卡在 180 公里附近就往下掉，速度怎么也到不了 7.9。',
      two: '你一直竖着推，重力每一秒都在往下拽——一大截速度就这么白丢了。燃料烧光，还差一口气。',
      three: '起飞 6 秒后开始慢慢压低 pitch：90° → 55° → 15° → 0°，中间平滑过渡，让速度横着长。点「一键应用建议」直接帮你设好参考转弯。'
    },
    F5: {
      title: '入轨但到不了月球', quote: '「地球轨道很漂亮，月球在那边等急了」',
      one: '地球轨道倒是挺漂亮，就是月球在那边等你等得不耐烦。',
      two: function (c) {
        var T = thresholds();
        return '飞得好不好和带得够不够，是两回事。入轨花掉大约 ' + fmt(T.orbit, 1) +
          '，兜里剩下的不够 ' +
          (c.hohmannKm != null ? fmt(c.hohmannKm, 2) : fmt(T.cislunar - T.orbit, 1)) +
          ' 的奔月门票。';
      },
      three: function () {
        var T = thresholds();
        return '把二级换大号，或加助推器，把总 Δv 顶到 ' + fmt(T.cislunar, 1) +
          ' 以上。想留余地就往 ' + fmt(T.cislunar + 0.5, 1) + ' 靠。';
      }
    },
    F6: {
      /* P1-3：F6 也会由「池见底 / 推进剂耗尽 / Δv 不够 / 时长超限」触发，
       * 标题与文案必须按**实际原因**分类，否则归因不准（原来一律写「窗口外点火」）。 */
      title: function (c) {
        return ({
          pool: 'Δv 池烧穿',
          propellant: '推进剂耗尽',
          insufficient: 'Δv 不够 · 点火提前结束',
          timeout: '点火时间超限'
        }[c.reason] || '窗口外点火');
      },
      quote: '「点火是点了，时候不对」',
      one: function (c) {
        return ({
          pool: '油烧完了，可这条轨道还没成型 —— 点火戛然而止。',
          propellant: '推进剂烧光了，可这条轨道还没成型 —— 推力归零，火箭开始掉高度。',
          insufficient: '油还剩着，可就算全烧光也不够到月球 —— 点火提前结束。',
          timeout: '火一直在烧，可这条轨道怎么都建不起来 —— 点火被时限打断。'
        }[c.reason] || '点火是点了，可轨道歪了——你是在窗口外才想起来发力。');
      },
      two: function (c) {
        return ({
          pool: 'Δv 池见底，多半是这次点火的**需求被放大了**：窗口外效率只有 70%，' +
            '同样的轨道霍曼解要烧 1.43 倍的 Δv，池子根本不够烧。',
          propellant: '推进剂先于 Δv 池耗尽 —— 这一级的加注量配不上这次任务，' +
            '推进剂烧完推力就归零，轨道没能建起来。',
          insufficient: 'Δv 池还剩不少，但「剩下的 + 已经烧掉的」也够不到需求量 —— ' +
            '缺口来自效率折扣（窗口外只剩 70%）。',
          timeout: '点火时间超限：既没烧够也没烧穿，多半是姿态角不对 —— Δv 白烧在别的地方。'
        }[c.reason] ||
          '近地点是火箭跑得最快的地方，在这儿推一把最划算（奥伯特效应）。错过窗口效率只剩七成，等于白扔三成油。');
      },
      three: '盯窗口指示器，绿了再点；20× 加速时快到窗口先调回 1×。TLI 点火记得沿切向（pitch = 0）。'
    },
    F7: {
      title: '掠月失之交臂', quote: '「月球从旁边擦肩而过，连招呼都没打」',
      one: '月球从旁边擦肩而过，连招呼都没打。',
      two: '到近月点没刹住车。速度太快，月球抓不住你，只能目送你飞走。捕获只要 0.9 km/s，可你没在窗口点那一脚。',
      three: '近月点绿窗口一到就逆向制动（pitch 调到 0°），点「近月点制动(LOI)」。'
    },
    F8: {
      title: '月面着陆坠毁', quote: '「最后二十米，砰」',
      one: '最后二十米，下降率还是太快——砰。',
      two: '月面没有空气，降落伞在这儿就是块布，只能靠反推把自己刹住。太快触地，腿就折了。',
      three: '提前开反推，把下降率压到 2 米每秒以下再落地。别等高度条见底才慌。'
    },
    /* Phase 2 §6 新增三条：三段式文案原文照抄，X / Y / Z 由实况填入，不留占位符 */
    F9: {
      title: '过重超载', quote: '「货太重了，箭抬不起头」',
      one: '火箭拼得很漂亮，可它就是飞不起来。',
      two: function (c) {
        if (!(c.maxT > 0)) {
          // 运力为 0：这枚构型连空载都到不了这个关口（不写「最多带 0 吨」）
          return '你装的货太重了。这枚火箭本身就送不到这个关口——要送去' + c.gateName +
            '，它连 0 吨都送不到（该关口需要 ' + fmt(c.gateDv, 1) +
            ' km/s 的 Δv）。燃料烧完了，高度上不去，掉回地球。';
        }
        return '你装的货太重了。这枚火箭的运力就这么多——要送去' + c.gateName +
          '，它最多只能带 ' + fmt(c.maxT, 1) + ' 吨，你装了 ' + fmt(c.payload, 1) +
          ' 吨。燃料烧完了，高度上上去不来，掉回地球。';
      },
      three: function (c) {
        if (!(c.maxT > 0)) {
          return '换一枚运力够大的火箭：加助推器、换大一级，或者加一级小型三级。' +
            '这枚构型连空载都到不了这个关口，先把箭体本身换对。';
        }
        return '换个更大的构型（加助推器 / 换大一级），或者把载荷减到 ' + fmt(c.suggestT, 1) +
          ' 吨。载荷是有限额的，不是越大越好。';
      }
    },
    F10: {
      title: '偏出转移走廊', quote: '「它飞过去了，可轨道从旁边绕了过去」',
      one: '它确实飞向了月球，可轨道从旁边绕了过去。',
      two: function (c) {
        return '地月转移有一条"建议走廊"——远地点落在 ' + c.lo + ' 万到 ' + c.hi +
          ' 万公里之间才算数。你烧得太少，飞不到那么远；或者烧得太多，飞过头了；' +
          '也可能角度偏了，变成了椭圆而不是绕到月球。';
      },
      three: function (c) {
        /* 裁定 m5：原文教「沿速度方向烧」是数学上必然出带的 —— 霍曼解求的是**纯切向**脉冲，
         * 沿速度方向（pitch = γ ≈ 6.4°）点火实测偏出 +18.14%。这里改成教切向。 */
        return '在 LEO 等窗口开灯（近地点顺行点火最省油），**沿切向加速（pitch = 0）**，刚好 ' +
          (c.hohmannKm != null ? fmt(c.hohmannKm, 3) + ' km/s' : '界面显示的轨道霍曼解 Δv') +
          '。偏一点远地点就甩出走廊带 —— 沿速度方向烧（pitch ≈ 6°）实测会偏出 +18%。' +
          '别垂直往上顶，那只会抬高高度、不会把远地点送远。';
      }
    },
    F11: {
      title: '近月制动不足', quote: '「到月球了，可它一头栽了过去」',
      one: '到月球了，可它一头栽了过去。',
      two: '近月点速度太高，反推的 Δv 不够把它刹进环月轨道。偏出走廊越远，捕获需要的制动量就越大' +
        '——你在走廊带心烧 0.9 km/s 就够，偏到带缘就要 1.4 km/s。',
      three: '对准建议走廊烧，让远地点落在带心；近月点窗口亮了就点「反转制动」，推力沿速度反方向。'
    }
  };

  /* F9/F10 的实况数字（规格 §6：文案里的 X / Y / Z 由实况填入） */
  function failureContext(code) {
    var T = thresholds();
    var C = corridorConfig();
    var payload = num(game.config.payload, DEFAULT_PAYLOAD_T);
    var over = game.gateStats.overload || null;
    var gateName = over ? (over.gateDvKm === T.orbit ? '环地轨道' : '地月转移轨道') : '环月轨道';
    var maxT = over ? num(over.maxPayload, 0) : 0;
    var suggestT = maxT;
    // 该关口的目标 Δv（km/s）：F9 取实际被拦截的关口，走廊类失败取环月关口
    var gateDv = over ? num(over.gateDvKm, T.cislunar) : T.cislunar;
    if (!over) {
      // 没有拦截记录时（走廊类失败）用当前构型的环月运力兜底
      var cap = capacityOf(T.cislunar);
      if (cap) { maxT = num(cap.payload, 0); suggestT = maxT; }
    }
    // 建议载荷向下取到 0.5 t 步进（与装配页载荷步进器同粒度，避免建议值不可达）
    suggestT = Math.floor(suggestT * 2) / 2;
    // TLI 需求量：优先用点火瞬间记下的那一局的霍曼解；还没点火过就用当前状态实时反解
    var hoh = null;
    if (Number.isFinite(game.tliHohmannKm)) hoh = game.tliHohmannKm;
    else {
      var live = tliHohmann();
      if (live.ready && live.km != null) hoh = live.km;
    }
    var rn = num(C && C.R_NOMINAL, 3.844e8);
    var hw = num(C && C.HALF_WIDTH, 0.15);
    return {
      gateName: gateName,
      gateDv: gateDv,
      maxT: maxT,
      payload: payload,
      suggestT: suggestT,
      // 失败原因（P1-3）：F6 的四种触发原因各对应一个标题与文案；其它失败码为 ''
      reason: game.failReason || '',
      // TLI 点火瞬间按实际 LEO 状态反解的霍曼解（km/s，未除效率）——
      // F10 的「刚好烧多少」必须用玩家自己那一局的真实需求量，不能写死 3.1
      hohmannKm: hoh,
      lo: fmt(rn * (1 - hw) / 1e7, 1),
      hi: fmt(rn * (1 + hw) / 1e7, 1)
    };
  }

  function fail(code) {
    if (game.failCode) return;
    game.failCode = code;
    var f = FAILURES[code] || FAILURES.F4;
    game.cmd.throttle = 0;
    stopLoop();
    sfx('crash');
    setAudioPhase('result');
    var ctx = failureContext(code);
    $('failure-code').textContent = code;
    // 标题也允许按实况归因（F6 的四种触发原因各有一个标题，见 P1-3）
    $('failure-title').textContent = typeof f.title === 'function' ? f.title(ctx) : f.title;
    $('failure-quote').textContent = f.quote;
    $('failure-1').textContent = typeof f.one === 'function' ? f.one(ctx) : f.one;
    $('failure-2').textContent = typeof f.two === 'function' ? f.two(ctx) : f.two;
    $('failure-3').textContent = typeof f.three === 'function' ? f.three(ctx) : f.three;
    var s = game.sim || {};
    var a = num(game.dvInfo && game.dvInfo.twr, 2.35);
    var evidenceThrottle = game.cmd.throttle > 0 ? game.cmd.throttle : game.lastThrottle;
    $('failure-evidence').innerHTML =
      '<div><span>俯仰角 pitch</span><b>' + fmt(game.cmd.pitch, 0) + '°</b></div>' +
      '<div><span>推力 throttle</span><b>' + fmt(evidenceThrottle, 0) + '%</b></div>' +
      '<div><span>剩余 Δv</span><b>' + fmt(km(s.dvPool), 2) + ' km/s</b></div>' +
      '<div><span>推重比 TWR</span><b>' + fmt(a, 2) + '</b></div>' +
      '<div><span>飞行路径角 γ</span><b>' + signed(gamma(s), 0) + '°</b></div>' +
      '<div><span>任务时间</span><b>T+' + fmt(num(s.t), 0) + ' s</b></div>' +
      '<div><span>载荷</span><b>' + fmt(num(game.config.payload, DEFAULT_PAYLOAD_T), 1) + ' t</b></div>' +
      '<div><span>走廊偏移</span><b>' +
      (game.corridor && Number.isFinite(game.corridor.offsetPct)
        ? signed(num(game.corridor.offsetPct), 1) + '%' : '—') + '</b></div>';
    $('overlay-failure').hidden = false;
    $('replay-box').hidden = true;
  }

  function succeed() {
    game.landed = true;
    stopLoop();
    game.cmd.throttle = 0;
    setAudioPhase('result');
    sfx('landing');
    var s = game.sim || {};
    var T = thresholds();
    $('result-title').textContent = '广寒宫月球基地已建立';
    $('result-sub').textContent = '任务完成 · 探测器已在月面软着陆，基地舱段开始运转。';
    $('result-config').textContent = game.config.boosters + ' / ' + game.config.s1 + ' / ' + game.config.s2 +
      ' / ' + s3Label(game.config.s3);
    $('result-dv').textContent = fmt(num(game.dvInfo && game.dvInfo.totalDv), 2) + ' km/s';
    // 三段账本：火箭付 9.4（入轨）+ TLI；LOI 与着陆由**同一台登月舱**两段接力付 2.8
    var rocketUsed = Math.max(0, game.totalDvMs - num(game.rocketDvLeftMs));
    var loiUsed = num(game.loiUsedMs);
    var landerUsed = Math.max(0, num(game.landerStartMs) - num(s.dvPool));
    $('result-rocket').textContent = fmt(rocketUsed / 1000, 2) + ' km/s';
    $('result-loi').textContent = fmt(loiUsed / 1000, 2) + ' km/s';
    $('result-lander').textContent = fmt(landerUsed / 1000, 2) + ' km/s';
    $('result-time').textContent = 'T+' + fmt(num(s.t), 0) + ' s';
    $('result-left').textContent = fmt(km(s.dvPool), 2) + ' km/s';

    /* --- Phase 2 §7.4 + 裁定 i：送达载荷分两行（玩家净载荷 / 含登月舱总载荷） --- */
    var payload = num(game.dvInfo && game.dvInfo.payload, num(game.config.payload, DEFAULT_PAYLOAD_T));
    var totalPayload = num(game.dvInfo && game.dvInfo.totalPayload, payload + landerTotalT());
    var myMass = num(game.dvInfo && game.dvInfo.liftoffMass, 0);
    $('result-payload').textContent = fmt(payload, 1) + ' t（玩家净载荷）';
    $('result-payload-total').textContent = fmt(totalPayload, 1) + ' t（含登月舱）';
    $('result-mass').textContent = fmt(myMass, 1) + ' t';
    /* 裁定 m10：评级基准按玩家**实际完成的关口**取 —— 不能跨关口比。
     *   玩家只过了 L1（环地）→ 分母 = 9.4 关口的实飞可达最轻解
     *   玩家过了 L2/L3（地月转移/绕月落月）→ 分母 = 12.5 关口的实飞可达最轻解
     * 跨关口比会把「好火箭」和「勉强能飞的火箭」都压进 C 档，区分度全丢。
     * S/A/B/C 档位本身不变（§13.8：S≤1.05 / A≤1.15 / B≤1.35 / C>1.35）。 */
    var reachedLevel = levelOf(game.flightPhase);
    var ratingGateDv = ratingGateDvFor(reachedLevel);
    var opt = optimalConfigReal(payload);
    game.optimal = opt;
    if (!opt) {
      /* P1-4：「无解」与「内核没就绪」必须分开说。 */
      $('result-optimal').textContent = hasPhys('findOptimalConfig')
        ? '该关口下无可行构型'
        : '物理内核能力不足';
      $('result-delta').textContent = hasPhys('findOptimalConfig')
        ? '在 ' + fmt(ratingGateDv, 1) + ' km/s 关口，当前载荷 ' + fmt(payload, 1) +
          ' t 没有任何构型能送到'
        : '物理内核能力不足';
    } else {
      $('result-optimal').textContent = fmt(num(opt.liftoffMass), 1) + ' t（' +
        opt.config.boosters + '/' + opt.config.s1 + '/' + opt.config.s2 + '/' + s3Label(opt.config.s3) +
        '）· ' + fmt(ratingGateDv, 1) + ' km/s 关口最轻解';
      var diff = myMass - num(opt.liftoffMass, 0);
      $('result-delta').textContent = diff >= 0
        ? '比最轻可行方案多带 ' + fmt(diff, 1) + ' t'
        : '比最轻可行方案还轻 ' + fmt(-diff, 1) + ' t';
    }

    /* --- 三关口逐项评级（★ 数 + 数值） --- */
    var orbitErr = num(game.gateStats.orbitDvErr, 0);
    var offsetPct = (game.corridor && Number.isFinite(game.corridor.offsetPct)) ? num(game.corridor.offsetPct) : null;
    var tliUsed = num(game.gateStats.tliUsedKm, 0);
    var loiUsedKm = num(game.gateStats.loiUsedKm, 0);
    var touchdown = num(game.gateStats.touchdown, 0);
    $('gate-metric-1').textContent = '入轨速度偏差 ' + fmt(orbitErr, 0) + ' m/s（目标 ≤ 60）';
    $('gate-stars-1').textContent = '★★★'.slice(0, orbitErr <= 60 ? 3 : (orbitErr <= 200 ? 2 : 1));
    $('gate-metric-2').textContent = (offsetPct === null ? '走廊偏移 —' : '走廊偏移 ' + signed(offsetPct, 1) + '%') +
      ' · TLI ' + fmt(tliUsed, 2) + ' km/s';
    var offAbs = offsetPct === null ? 1 : Math.abs(offsetPct) / 15;
    $('gate-stars-2').textContent = '★★★'.slice(0, offAbs <= 0.2 ? 3 : (offAbs <= 0.6 ? 2 : 1));
    $('gate-metric-3').textContent = 'LOI ' + fmt(loiUsedKm, 2) + ' km/s · 触地 ' + fmt(touchdown, 1) + ' m/s（目标 ≤ 2）';
    $('gate-stars-3').textContent = '★★★'.slice(0, (loiUsedKm <= 0.95 && touchdown <= 2) ? 3 :
      ((loiUsedKm <= 1.2 && touchdown <= 2) ? 2 : 1));

    /* --- 综合评级：字母 + 文字解释（规格 §3.3，不能只给字母） --- */
    if (opt && num(opt.liftoffMass, 0) > 0) {
      var ratio = myMass / num(opt.liftoffMass, 0);
      var grade = ratio <= 1.05 ? 'S' : (ratio <= 1.15 ? 'A' : (ratio <= 1.35 ? 'B' : 'C'));
      var explain = {
        S: '起飞质量几乎就是最轻可行方案 —— 同样的运力，你几乎没有多背一公斤。这是工程师级的选型。',
        A: '起飞质量离最轻可行方案只差一点 —— 已经很接近最优了，换掉用不上的级还能再省几十吨。',
        B: '起飞质量比最轻可行方案多背了一些 —— 还能优化：试试更小的助推器组合，或者加一级小型三级代替换大一级的想法。',
        C: '起飞质量明显偏重 —— 这枚箭能到，但背了很多用不上的东西。点「推荐配置」看看最轻可行方案能省多少。'
      }[grade];
      $('result-grade').textContent = grade;
      $('result-grade-text').textContent = explain + '（起飞质量是 ' + fmt(myMass, 1) + ' t，最轻可行 ' +
        fmt(num(opt.liftoffMass), 1) + ' t，比值 ' + fmt(ratio, 2) + '）';
    } else {
      $('result-grade').textContent = '—';
      $('result-grade-text').textContent = '物理内核能力不足：无法计算最轻可行方案，综合评级暂不可用。';
    }

    /* 结语完全按本局实测数据生成 —— 不写死任何「你做对了」的断言
     * （玩家可能只是勉强擦线过关，某些关口只有 1 星）。 */
    var detailParts = [
      '入轨速度偏差 ' + fmt(orbitErr, 0) + ' m/s',
      (offsetPct === null
        ? '走廊偏移未记录'
        : '转移走廊偏移 ' + signed(offsetPct, 1) + '%（' +
          (game.corridor && game.corridor.ok ? '带内 √' : '带外 ×') + '）'),
      'TLI 实耗 ' + fmt(tliUsed, 2) + ' km/s',
      'LOI 实耗 ' + fmt(loiUsedKm, 2) + ' km/s',
      '触地下降率 ' + fmt(touchdown, 1) + ' m/s'
    ];
    $('result-detail').textContent = '本局实测：' + detailParts.join(' · ') + '。';
    $('overlay-failure').hidden = true;
    showScreen('screen-result');
  }

  function applyAdvice() {
    var code = game.failCode;
    if (!code) return;               // 失败卡连点：建议只生成一次，不被后续空点击覆盖
    // BUG-02：建议只存到独立槽位，不直接改运行态（下一局 startFlight 才会被重置）。
    /* 裁定 m8：pitch（起飞俯仰角）与 tliPitch（TLI 点火方向）是**两个字段**。
     *   pitch 默认取 90（垂直爬升）—— 起飞俯仰角 0 会直接 F3「起飞即坠毁」；
     *   TLI 点火方向单独走 tliPitch（切向 = 0），startFlight 只把 advice.pitch 套到起飞。 */
    var advice = {
      config: {
        boosters: game.config.boosters, s1: game.config.s1, s2: game.config.s2,
        s3: game.config.s3 || 'none', payload: num(game.config.payload, DEFAULT_PAYLOAD_T)
      },
      autopilot: false,
      autoBrake: false,
      timeScale: num(game.timeScale, 1),
      pitch: 90,
      tliPitch: null,
      configApplied: false
    };
    if (code === 'F4' || code === 'F5') {
      // 统一走「最轻可行构型」，不硬编码任何具体构型（曾硬编码 4/L/L）：
      // F4 没能入轨 → 目标 Δv = 入轨关口；F5 入轨了但到不了月球 → 目标 Δv = 地月关口。
      var T0 = thresholds();
      var tgt0 = (code === 'F4') ? T0.orbit : T0.cislunar;
      // 地月关口走实飞口径（12.5 锚点会选出实飞 Δv 不够的构型）；入轨关口用锚点即可
      var opt0 = (code === 'F4')
        ? optimalConfigFor(num(game.config.payload, DEFAULT_PAYLOAD_T), tgt0)
        : optimalConfigReal(num(game.config.payload, DEFAULT_PAYLOAD_T));
      if (opt0) {
        advice.config = {
          boosters: opt0.config.boosters, s1: opt0.config.s1, s2: opt0.config.s2,
          s3: opt0.config.s3 || 'none', payload: num(game.config.payload, DEFAULT_PAYLOAD_T)
        };
      }
    }
    if (code === 'F9' || code === 'F10' || code === 'F11') {
      // 过重 / 偏走廊 / 制动不足：给出当前载荷下的「最轻可行构型」，先把余量做出来
      var T = thresholds();
      var target = (code === 'F9')
        ? num(game.gateStats.overload && game.gateStats.overload.gateDvKm, T.cislunar)
        : T.cislunar;
      var opt = (target >= T.cislunar - 1e-9)
        ? optimalConfigReal(num(game.config.payload, DEFAULT_PAYLOAD_T))
        : optimalConfigFor(num(game.config.payload, DEFAULT_PAYLOAD_T), target);
      if (opt) {
        advice.config = {
          boosters: opt.config.boosters, s1: opt.config.s1, s2: opt.config.s2,
          s3: opt.config.s3 || 'none', payload: num(game.config.payload, DEFAULT_PAYLOAD_T)
        };
      } else if (code === 'F9') {
        // 找不到可行构型 → 只能减载荷到该关口运力（向下取到 0.5 t 步进）
        var cap = capacityOf(target);
        if (cap) advice.config.payload = Math.floor(num(cap.payload, 0) * 2) / 2;
      }
    }
    if (code === 'F2' || code === 'F3' || code === 'F4') advice.autopilot = true;
    if (code === 'F6') advice.timeScale = 1;
    /* 裁定 m8：TLI 点火方向单独给 tliPitch = 0（切向）。
     *   F6（窗口外点火）、F10（偏出走廊）、F11（近月制动不足）都要切向加速；
     *   绝不能再写 advice.pitch = 0 —— 那是起飞俯仰角，套上去重飞就是 F3。 */
    if (code === 'F6' || code === 'F7' || code === 'F10' || code === 'F11') {
      advice.tliPitch = 0;
      advice.pitch = 90;
    }
    if (code === 'F8') advice.autoBrake = true;
    game.pendingAdvice = advice;
    game.failCode = null;
    $('overlay-failure').hidden = true;
    showScreen('screen-assembly');
    // BUG-11(b)：建议构型立刻落到 game.config 并刷新拼装页仪表，
    // 保证「屏幕上的构型 / 运力」与「即将套用的建议」一致；
    // 发射时 startFlightCore 还会按当前构型再算一次 Δv，双保险。
    if (advice.config && isValidConfig(advice.config)) {
      game.config = {
        boosters: Number(advice.config.boosters),
        s1: advice.config.s1,
        s2: advice.config.s2,
        s3: advice.config.s3 || game.config.s3 || 'none',
        payload: Number.isFinite(Number(advice.config.payload))
          ? Number(advice.config.payload)
          : num(game.config.payload, DEFAULT_PAYLOAD_T)
      };
      advice.configApplied = true;
      refreshAssembly();
    }
    toast(advice.tliPitch === 0
      ? '建议已应用 · 构型已更新 · TLI 改为切向加速 pitch=0，下次发射自动生效'
      : '建议已应用 · 构型已更新，下次发射自动生效');
  }

  function drawReplay() {
    var host = $('replay-box');
    host.hidden = false;
    var canvas = $('replay-canvas');
    var w = canvas.clientWidth || 400, h = 140;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    var end = game.history.length ? game.history[game.history.length - 1].t : 0;
    var pts = game.history.filter(function (p) { return p.t >= end - 15; });
    if (pts.length < 2) { ctx.fillStyle = '#8BA3C7'; ctx.font = '12px Consolas'; ctx.fillText('暂无足够历史采样', 12, 26); return; }
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    var xmin = Math.min.apply(null, xs), xmax = Math.max.apply(null, xs);
    var ymin = Math.min.apply(null, ys), ymax = Math.max.apply(null, ys);
    if (xmax - xmin < 1) xmax = xmin + 1;
    if (ymax - ymin < 1) ymax = ymin + 1;
    var sx = function (x) { return 20 + (x - xmin) / (xmax - xmin) * (w - 40); };
    var sy = function (y) { return h - 16 - (y - ymin) / (ymax - ymin) * (h - 32); };
    ctx.strokeStyle = '#00D4FF'; ctx.lineWidth = 2; ctx.beginPath();
    pts.forEach(function (p, i) { i ? ctx.lineTo(sx(p.x), sy(p.y)) : ctx.moveTo(sx(p.x), sy(p.y)); });
    ctx.stroke();
    ctx.fillStyle = '#FFB800'; ctx.font = '11px Consolas';
    ctx.fillText('T+' + fmt(pts[0].t, 0) + 's → T+' + fmt(end, 0) + 's（历史采样，不重算物理）', 12, 16);
  }

  /* -------------------------- 6. 预判与 HUD -------------------------- */
  function maybePredict() {
    if (!game.sim || game.screen !== 'screen-flight') return;
    var interval = game.flightPhase === 'ascent' ? 1 : 0.5;
    if (game.sim.t - game.lastPredAt < interval) return;
    game.lastPredAt = num(game.sim.t);
    var p = P();
    if (!p || typeof p.predict !== 'function') return;
    if (game.flightPhase === 'coast' || game.flightPhase === 'lunar' || game.flightPhase === 'landing') {
      game.prediction = null;
      return;
    }
    var Tpred = game.flightPhase === 'ascent' ? 300 : 120;
    var dtp = game.flightPhase === 'ascent' ? 1 : 0.5;
    try {
      game.prediction = p.predict(game.sim, { pitch: game.cmd.pitch, throttle: game.cmd.throttle }, game.cfg, Tpred, dtp) || null;
    } catch (e) { game.prediction = null; }
  }

  var VERDICTS = {
    ORBIT_OK: { icon: '√', text: '入轨成功', cls: 'is-ok' },
    CRASH: { icon: '×', text: '坠毁', cls: 'is-bad' },
    FUEL_DEPLETED: { icon: '○', text: '燃料耗尽', cls: 'is-warn' },
    ESCAPE: { icon: '↑', text: '逃逸奔月', cls: 'is-ok' },
    TLI_READY: { icon: '↑', text: '可达奔月能量', cls: 'is-ok' },
    PENDING: { icon: '○', text: '未定论', cls: '' }
  };
  function renderPrediction() {
    var badge = $('pred-badge');
    var pred = game.prediction;
    var v = pred ? String(pred.verdict || 'PENDING').toUpperCase() : 'PENDING';
    var info = VERDICTS[v] || VERDICTS.PENDING;
    badge.className = 'pred-badge ' + info.cls;
    badge.textContent = '预判：' + info.icon + ' ' + info.text;
    $('pred-detail').textContent = pred
      ? '锁定 pitch ' + fmt(game.cmd.pitch, 0) + '° / throttle ' + fmt(game.cmd.throttle, 0) +
        '% · 预判至 T+' + fmt(num(pred.tEnd), 0) + ' s'
      : '锁定当前 pitch / throttle · 窗口 ' + (game.flightPhase === 'ascent' ? 300 : 120) + ' s';

    var s = game.sim || {};
    var spent = Math.max(0, (game.totalDvMs - num(s.dvPool)) / 1000);
    var future = pred ? clamp(num(pred.dvUsed) / 1000, 0, 99) : 0;
    var after = Math.max(0, num(s.dvPool) / 1000 - future);
    $('dv-identity').textContent = '实飞已花 ' + fmt(spent) + ' / 预判再花 ' + fmt(future) +
      ' / 预判后剩余 ' + fmt(after) + ' km/s';
  }

  function updateContextButton() {
    var btn = $('btn-context');
    var hint = $('context-hint');
    var autopilot = $('btn-autopilot');
    var brake = $('btn-auto-brake');
    autopilot.hidden = game.flightPhase !== 'ascent';
    /* 参考转弯按钮必须显示**节流状态**（规格 §13.17.5）：
     *   末段圆化制导会主动收油到 0（末端关机）—— 那是「已经入轨、正在关机」，
     *   不是卡死。语义用文字写出来，不靠颜色单独传达。 */
    autopilot.textContent = '参考转弯 · ' + (game.autopilot ? '开启' : '关闭') +
      (game.autopilot && game.guidanceCutoff ? ' · 末端关机中' :
        (game.autopilot ? ' · 节流 ' + Math.round(num(game.cmd.throttle, 0)) + '%' : ''));
    autopilot.classList.toggle('is-active', game.autopilot);
    brake.hidden = game.flightPhase !== 'landing';
    brake.textContent = '着陆辅助 · ' + (game.autoBrake ? '开启' : '关闭');
    brake.classList.toggle('is-active', game.autoBrake);

    var label = '等待窗口', enabled = false, text = '', danger = false;
    switch (game.flightPhase) {
      case 'ascent':
        label = '自动分级中';
        text = '起飞先保持 90° 垂直爬升，随后连续压低 pitch：90° → 55° → 15° → 0°，中间平滑过渡，别一次拉到底。';
        break;
      case 'leo': {
        // F6 教学强化：把「需要多少 / 当前多少 / 差多少」直接摆出来，
        // 让窗口外点火成为可预见的教学时刻，而不是事后一句"莫名其妙就挂了"。
        // 文案与数值全部由 tliContext() 生成（与 UI 自检脚本共用同一份）。
        var cTli = tliContext(burnPlan('tli'), tliHohmann());
        label = cTli.label; enabled = cTli.enabled;
        text = cTli.text; danger = cTli.danger;
        break;
      }
      case 'tli': {
        var bb = corridorBounds();
        label = 'TLI 点火中';
        text = '正在消耗同一个 Δv 池：沿切向（pitch = 0）烧到远地点进入建议走廊（' +
          fmt(bb.lo / 1e4, 1) + ' 万 – ' + fmt(bb.hi / 1e4, 1) + ' 万公里），' +
          '下方横幅实时显示走廊偏移，带内时显示「√ 已在走廊带内」。';
        break;
      }
      case 'coast':
        label = '地月滑行中'; text = '滑行段无需点火，等近月点窗口。可切星图看地月位置与建议走廊。';
        break;
      case 'loi': {
        label = '近月点制动 LOI'; enabled = true;
        var planLoi = burnPlan('loi');
        text = planLoi.open
          ? '近月点窗口 GO · 逆向制动 ' + fmt(planLoi.baseKm, 1) + ' km/s。' +
            '探测器自带 ' + fmt(planLoi.availKm, 2) + ' km/s，够用。'
          : '窗口外制动效率 60%，需要 ' + fmt(planLoi.needKm, 2) +
            ' km/s，探测器自带 ' + fmt(planLoi.availKm, 2) + ' km/s。';
        danger = !planLoi.open && planLoi.gapKm > 0;
        break;
      }
      case 'lunar':
        label = game.landerReleased ? '开始动力下降' : '先释放落月登陆器';
        enabled = true;   // 未释放时点击给出 toast 提示，不进入着陆段（规格 §5.2）
        text = game.landerReleased
          ? '月球捕获完成 · 下降段用反推把下降率压到 2 m/s 以下。'
          : '月球捕获完成 · 先点「释放落月登陆器」把着陆器分离出去，再开始动力下降。';
        break;
      case 'landing':
        label = '动力下降中'; text = 'pitch 保持 90° 反推，把下降率压到 2 m/s 以下。';
        break;
    }
    btn.textContent = label;
    btn.disabled = !enabled;
    btn.dataset.action = game.flightPhase;
    hint.textContent = text;
    // 按钮警示态：这次点火注定烧穿 Δv 池，点之前就看出来。
    // 复用 style.css 里已有的 .mc-button--warn（橙色警示），不新增任何 CSS 规则；
    // 语义同时写进按钮文案「· Δv 不足」，不依赖颜色单独传达（无障碍）。
    btn.classList.toggle('mc-button--primary', !danger);
    btn.classList.toggle('mc-button--warn', danger);
  }

  function renderFlight() {
    if (!game.sim) return;
    var s = game.sim;
    $('hud-speed').textContent = fmt(kms(speed(s)), 2);
    $('hud-alt').textContent = fmt(km(s.y), 1);
    $('hud-dv').textContent = fmt(km(s.dvPool), 2);
    $('hud-gamma').textContent = signed(gamma(s), 0);
    $('hud-alpha').textContent = signed(game.cmd.pitch - gamma(s), 0);
    var stageNames = ['助推器', '一级', '二级', '三级'];
    $('hud-stage').textContent = stageNames[num(s.stage, 0)] || ('级 ' + s.stage);
    $('hud-t').textContent = fmt(num(s.t), 0);

    var engine = $('lamp-engine');
    engine.className = 'lamp ' + (game.cmd.throttle > 0 ? 'is-warn' : '');
    engine.innerHTML = '<i></i>' + (game.cmd.throttle > 0 ? 'ENG BURN' : 'ENG IDLE');
    var fuel = $('lamp-fuel');
    var lowFuel = num(s.dvPool) < game.totalDvMs * 0.15;
    fuel.className = 'lamp ' + (lowFuel ? 'is-bad' : 'is-green');
    fuel.innerHTML = '<i></i>' + (lowFuel ? 'FUEL LOW' : 'FUEL GO');

    $('perf-dv').textContent = fmt(km(s.dvPool), 2);
    $('perf-twr').textContent = fmt(currentTWR(s), 2);
    $('perf-isp').textContent = fmt(currentIsp(), 0);
    $('perf-peri').textContent = game.flightPhase === 'ascent' ? '—' : fmt(km(s.y), 0);
    $('perf-apo').textContent = game.flightPhase === 'ascent' ? '—' : fmt(km(s.y) + (game.window.open ? 120 : 0), 0);
    var win = $('perf-window');
    if (game.flightPhase === 'lunar' || game.flightPhase === 'landing') {
      win.textContent = '月面段'; win.style.color = '';
    } else if (game.window.open) {
      win.textContent = 'GO · 可点火'; win.style.color = 'var(--mc-green)';
    } else {
      win.textContent = 'NO-GO · ' + (game.flightPhase === 'coast' ? fmt(game.moonDistance / 1000, 0) + ' km' : '等待');
      win.style.color = 'var(--mc-dim)';
    }

    var bannerText = {
      ascent: '上升段 / ASCENT · 重力转弯', leo: '近地轨道 / LEO · 等待近地点窗口',
      tli: '地月转移点火 / TLI', coast: '地月滑行 / TRANS-LUNAR COAST',
      loi: '近月点制动 / LOI', lunar: '环月轨道 / LUNAR ORBIT', landing: '动力下降 / POWERED DESCENT'
    };
    $('phase-banner').textContent = bannerText[game.flightPhase] || '';
    $('phase-banner').style.borderLeftColor = game.window.open ? '#26DE81' : '#FFB800';
    var dots = $('phase-dots').querySelectorAll('.dot');
    var current = { ascent: 1, leo: 1, tli: 2, coast: 2, loi: 3, lunar: 3, landing: 4 }[game.flightPhase] || 1;
    Array.prototype.forEach.call(dots, function (d) {
      var n = Number(d.getAttribute('data-step'));
      d.classList.toggle('is-current', n === current);
      d.classList.toggle('is-done', n < current);
    });
    /* Phase 2：三关卡进度条 / 走廊横幅 / 进度条 / 滑行时间压缩说明 */
    renderLevelTrack();
    renderCorridorBanner();
    renderTliLive();
    renderProgressBars();
    $('warp-note').hidden = (game.flightPhase !== 'coast');
    renderPrediction();
    updateContextButton();
    drawFlightCanvas();
  }

  /* -------------------------- 6b. Phase 2 渲染层 -------------------------- */
  /* TLI 燃烧期实时走廊反馈（裁定 m7 · 规格 §13.16）
   * 偏移 / 远地点由物理内核实时给出（corridorOf → Physics.checkCorridor），
   * 「还差多少 Δv 到带心」也由物理内核给出（Physics.hohmannDvFrom(origin, dvVec)）。
   * UI 只做显示与建议，**不自己算轨道要素**。
   * 建议油门 = 「要在 1 秒内把剩余 Δv 烧完所需的油门」——
   *   它是物理推导出来的（remaining ÷ 当前 Δv 速率），不是拍脑袋的经验值。 */
  function tliLiveState() {
    var s = game.sim || {};
    var c = game.corridor;
    var applied = Math.abs(num(s.dvVec && s.dvVec.x, 0));      // 本段已烧的切向 Δv（m/s）
    var remain = null;                                          // 还差多少 Δv 到带心（m/s）
    if (hasPhys('hohmannDvFrom') && game.tliOrigin) {
      try {
        var r = P().hohmannDvFrom(game.tliOrigin, s.dvVec || { x: 0, y: 0 });
        remain = Number.isFinite(r) ? r : null;                 // NaN = 已逃逸
      } catch (e) { remain = null; }
    }
    var rate = num(game.burn && game.burn.rate, 0);              // 当前 Δv 速率（m/s 每秒）
    var suggest = null;
    if (remain != null && rate > 1) {
      suggest = clamp(Math.round((remain / rate) * 100), 0, 100);
    }
    var offsetPct = (c && Number.isFinite(c.offsetPct)) ? num(c.offsetPct) : null;
    var escaped = (offsetPct === null && c) || (remain === null && c);
    return {
      applied: applied,
      remain: remain,
      rate: rate,
      suggest: suggest,
      offsetPct: offsetPct,
      rApo: c && Number.isFinite(c.rApo) ? num(c.rApo) : null,
      ok: !!(c && c.ok),
      escaped: !!escaped,
      hasCorridor: !!c,
      // 末帧收油状态（throttle taper）：最后一步按剩余需求比例降油门，
      // 避免整步超调把远地点甩出走廊带（实测超调 0.34% → 偏移 +14.4%）。
      tapered: !!(game.burn && game.burn.tapered),
      tanSpent: num(game.burn && game.burn.tanSpent, 0),
      need: num(game.burn && game.burn.need, 0)
    };
  }
  function renderTliLive() {
    var box = $('corridor-live');
    if (!box) return;
    if (game.flightPhase !== 'tli' || !game.burn) { box.hidden = true; return; }
    var L = tliLiveState();
    var nominal = num(corridorConfig() && corridorConfig().R_NOMINAL, 3.844e8);
    var target = Number.isFinite(game.tliHohmannKm) ? game.tliHohmannKm * 1000 : 0;
    var progress = (target > 0) ? clamp(L.applied / target, 0, 1) : 0;

    box.hidden = false;
    var cls = 'corridor-live';
    var fill = $('corridor-live-fill');
    var head = $('corridor-live-value');
    var foot = $('corridor-live-foot');

    if (L.escaped) {
      cls += ' is-bad';
      head.textContent = '已逃逸 · 远地点无界';
      if (fill) { fill.className = 'prog-fill is-bad'; fill.style.width = '100%'; }
      foot.textContent = '点火太猛或方向不对：这枚火箭已经飞出地球引力束缚，收不回来了。';
    } else if (L.ok) {
      cls += ' is-ok';
      head.textContent = '走廊内 √ 偏移 ' + signed(L.offsetPct, 1) + '%';
      if (fill) { fill.className = 'prog-fill is-ok'; fill.style.width = (progress * 100).toFixed(1) + '%'; }
      foot.textContent = '已在建议走廊带内 · ' +
        (L.tapered ? '末端已按剩余需求收油（避免冲过头）· ' : '') +
        '建议降到 ' + (L.suggest != null ? L.suggest : 20) +
        '% 油门收尾（或直接关机，剩余 Δv 会自动停住）';
    } else if (L.remain != null && L.remain > 0) {
      cls += ' is-unknown';
      head.textContent = '偏出走廊 × 偏移 ' + signed(L.offsetPct, 1) + '% · 还差 ' + fmt(L.remain, 0) + ' m/s 到带心';
      if (fill) { fill.className = 'prog-fill is-warn'; fill.style.width = (progress * 100).toFixed(1) + '%'; }
      foot.textContent = '远地点 ' + (L.rApo != null ? fmt(L.rApo / 1000, 0) : '—') +
        ' km（带心 ' + fmt(nominal / 1000, 0) + ' km）· ' +
        (L.suggest != null && L.suggest >= 100
          ? '保持满油门（还差 ' + fmt(L.remain, 0) + ' m/s）'
          : '建议油门 ≤ ' + (L.suggest != null ? L.suggest : 100) + '%（别烧过头）');
    } else {
      cls += ' is-bad';
      head.textContent = '偏出走廊 × 偏移 ' + signed(L.offsetPct, 1) + '% · 已过冲';
      if (fill) { fill.className = 'prog-fill is-bad'; fill.style.width = (progress * 100).toFixed(1) + '%'; }
      foot.textContent = '远地点 ' + (L.rApo != null ? fmt(L.rApo / 1000, 0) : '—') +
        ' km（带心 ' + fmt(nominal / 1000, 0) + ' km）· 建议立即关机（油门降到 0）';
    }
    box.className = cls;
  }

  // 关口映射（规格 §3.2）：关口只是既有 5 段状态机之上的标记层，不重写状态机
  function levelOf(phase) {
    if (phase === 'ascent' || phase === 'leo') return 1;
    if (phase === 'tli' || phase === 'coast') return 2;
    return 3;
  }
  function renderLevelTrack() {
    var cur = levelOf(game.flightPhase);
    game.level = cur;
    [1, 2, 3].forEach(function (n) {
      var node = document.querySelector('.level-node[data-level="' + n + '"]');
      if (!node) return;
      var cls = 'level-node';
      var txt;
      if (n < cur) { cls += ' is-done'; txt = '√ 已完成'; }
      else if (n === cur) { cls += ' is-current'; txt = '● 当前关口'; }
      else { txt = '○ 未开始'; }
      node.className = cls;
      var st = $('level-state-' + n);
      if (st) st.textContent = txt;
    });
    var links = document.querySelectorAll('.level-track .level-link');
    Array.prototype.forEach.call(links, function (l, i) {
      l.classList.toggle('is-done', (i + 1) < cur);
    });
  }

  function corridorBounds() {
    var C = corridorConfig();
    var rn = num(C && C.R_NOMINAL, 3.844e8);
    var hw = num(C && C.HALF_WIDTH, 0.15);
    return { lo: rn * (1 - hw), hi: rn * (1 + hw), nominal: rn };
  }
  function renderCorridorBanner() {
    var el = $('corridor-banner');
    var c = game.corridor;
    if (!c) { el.hidden = true; return; }
    var b = corridorBounds();
    el.hidden = false;
    var pct = num(c.offsetPct, 0);
    if (c.ok) {
      el.className = 'corridor-banner';
      el.innerHTML = '走廊内 √ 偏移 <span class="mono">' + signed(pct, 0) +
        '%</span> · 远地点 <span class="mono">' + fmt(num(c.rApo, 0) / 1000, 0) +
        ' km</span>（建议走廊 ' + fmt(b.lo / 1000, 0) + ' – ' + fmt(b.hi / 1000, 0) +
        ' km）· 近地点高度 <span class="mono">' +
        (Number.isFinite(c.periAlt) ? fmt(c.periAlt / 1000, 0) : '—') +
        ' km</span>（距地表，护栏 ' +
        fmt(num(corridorConfig() && corridorConfig().MIN_PERI, 100e3) / 1000, 0) + ' km）';
    } else {
      el.className = 'corridor-banner is-bad';
      el.innerHTML = '偏出走廊 × 偏移 <span class="mono">' + signed(pct, 0) +
        '%</span> · ' + (c.reason || '远地点不在建议走廊内');
    }
  }

  function renderProgressBars() {
    var s = game.sim || {};
    // 燃料池口径：上升/转移段用火箭池总预算；近月段活动池已切到探测器自带推进剂，
    // 总预算也随之换成探测器池（2.8 km/s），否则会显示成"只剩 21%"的假象。
    var landerPhase = (game.flightPhase === 'loi' || game.flightPhase === 'lunar' ||
      game.flightPhase === 'landing');
    var total = Math.max(1, landerPhase
      ? num(game.landerPoolTotalMs, (thresholds().loi + thresholds().landing) * 1000)
      : num(game.totalDvMs, 1));
    var left = clamp(num(s.dvPool, 0), 0, total);
    var r = left / total;
    var fill = $('fuel-fill');
    fill.style.width = (r * 100).toFixed(2) + '%';
    fill.className = 'prog-fill' + (r < 0.2 ? ' is-red' : (r < 0.5 ? ' is-yellow' : ''));
    $('fuel-readout').textContent = fmt(left / 1000, 2) + ' / ' + fmt(total / 1000, 2) + ' km/s';

    // 本段还需 Δv 刻度线（TLI / LOI 段标记 need 位置）
    // 取值口径：燃烧中直接用 game.burn.need（就是燃烧判定用的那个浮点数）；
    // 待点火时用 burnPlan('tli').needKm（已除以效率 —— 窗口外 0.7 会放大需求）。
    var needEl = $('fuel-need');
    var needKm = 0, needLabel = '';
    if (game.flightPhase === 'tli' && game.burn) {
      needKm = num(game.burn.need, 0) / 1000; needLabel = 'TLI';
    } else if (game.flightPhase === 'leo') {
      var planT = burnPlan('tli');
      if (planT.solvable) { needKm = planT.needKm; needLabel = 'TLI'; }
    } else if (game.flightPhase === 'loi') {
      needKm = loiNeedKmOf(); needLabel = 'LOI';
    }
    if (needKm > 0) {
      var post = left / 1000 - needKm;
      var pctLeft = clamp((1 - post / (total / 1000)) * 100, 0, 100);
      needEl.hidden = false;
      needEl.style.left = pctLeft.toFixed(2) + '%';
      needEl.classList.toggle('is-short', post < 0);
      $('fuel-foot').textContent = 'Δv 池剩余 / 总预算 · 本段还需 ' + fmt(needKm, 2) +
        ' km/s（' + needLabel + '）' + (post < 0 ? ' · 池内不足' : '');
    } else {
      needEl.hidden = true;
      $('fuel-foot').textContent = 'Δv 池剩余 / 总预算';
    }

    // 速度条：当前 / 本段目标速度（上升段入轨 7.8，LOI 段目标环月速度 1.6）
    var K = classifyConfig();
    var lunarPhase = (game.flightPhase === 'loi' || game.flightPhase === 'lunar' || game.flightPhase === 'landing');
    var target = lunarPhase ? 1.6 : num(K.ORBIT_V, 7800) / 1000;
    var cur = kms(speed(s));
    var sr = clamp(cur / target, 0, 1);
    var sf = $('speed-fill');
    sf.style.width = (sr * 100).toFixed(2) + '%';
    sf.className = 'prog-fill prog-fill--left' + (sr >= 0.9 ? '' : (sr >= 0.6 ? ' is-yellow' : ' is-red'));
    $('speed-readout').textContent = fmt(cur, 2) + ' km/s（目标 ' + fmt(target, 2) + '）';
    $('speed-target').style.left = 'calc(100% - 2px)';
    $('speed-foot').textContent = '当前速度 / 本段目标速度（' + (lunarPhase ? '目标环月速度 1.6 km/s' : '入轨 7.8 km/s') + '）';
  }

  /* 角度圆盘（规格 §7.2 / 美术稿 sketch_11_dial.svg）
   * 几何：屏幕方位角 φ(θ) = 135° + 1.5θ —— 0° 指向左下 135°，90° 指向正上。
   * 指针方向向量 = (cos φ, sin φ)（屏幕坐标 y 向下）。 */
  function dialDir(pitchDeg) {
    var phi = (135 + 1.5 * num(pitchDeg, 0)) * Math.PI / 180;
    return { x: Math.cos(phi), y: Math.sin(phi), phi: phi };
  }
  function dialPoint(geo, pitchDeg, k) {
    var d = dialDir(pitchDeg);
    var r = geo.R * (k == null ? 1 : k);
    return { x: geo.cx + d.x * r, y: geo.cy + d.y * r };
  }
  function dialSuggest() {
    switch (game.flightPhase) {
      case 'ascent': return { from: 20, to: 30, label: '重力转弯 20–30°' };
      case 'leo': case 'tli': case 'coast': case 'loi': return { from: 0, to: 6, label: '沿切向 0°' };
      case 'lunar': case 'landing': return { from: 84, to: 90, label: '垂直反推 90°' };
      default: return { from: 20, to: 30, label: '重力转弯 20–30°' };
    }
  }
  function drawDial() {
    var canvas = $('dial-pitch');
    if (!canvas) return;
    var w = canvas.clientWidth || 220, h = canvas.clientHeight || 220;
    var size = Math.min(w, h);
    var geo = { w: w, h: h, cx: w / 2, cy: h / 2, R: size * 0.40 };
    var pitch = clamp(num(game.cmd.pitch, 90), 0, 90);
    // 只在数值或尺寸变化时重绘，避免每帧重复绘制
    if (game.dialCache && game.dialCache.pitch === pitch &&
        game.dialCache.w === w && game.dialCache.h === h &&
        game.dialCache.phase === game.flightPhase) return;
    game.dialCache = { pitch: pitch, w: w, h: h, phase: game.flightPhase };

    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 底盘
    ctx.beginPath(); ctx.arc(geo.cx, geo.cy, geo.R, 0, Math.PI * 2);
    ctx.fillStyle = '#0F172A'; ctx.fill();
    ctx.strokeStyle = '#1E3A5F'; ctx.lineWidth = 2; ctx.stroke();
    ctx.beginPath(); ctx.arc(geo.cx, geo.cy, geo.R * 0.79, 0, Math.PI * 2);
    ctx.strokeStyle = '#162035'; ctx.lineWidth = 1; ctx.stroke();

    // 危险弧（>70°）与建议扇区（颜色 + 图例文字双重表达）
    var sug = dialSuggest();
    drawDialSector(ctx, geo, 70, 90, 'rgba(255,71,87,0.28)', '#FF4757');
    drawDialSector(ctx, geo, sug.from, sug.to, 'rgba(38,222,129,0.30)', '#26DE81');

    // 刻度：每 10° 细刻度；0/30/60/90 主刻度 + 数字
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (var p = 0; p <= 90; p += 10) {
      var major = (p % 30 === 0);
      var a = dialPoint(geo, p, 1);
      var b = dialPoint(geo, p, major ? 0.90 : 0.95);
      ctx.strokeStyle = major ? '#4A6080' : '#2E4A7A';
      ctx.lineWidth = major ? 1.5 : 1;
      ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(a.x, a.y); ctx.stroke();
      if (major) {
        var lp = dialPoint(geo, p, 1.14);
        ctx.fillStyle = '#8BA3C7';
        ctx.font = '700 11px Consolas, monospace';
        ctx.fillText(p + '°', lp.x, lp.y);
      }
    }

    // 指针
    var tip = dialPoint(geo, pitch, 0.92);
    ctx.strokeStyle = '#FFB800'; ctx.lineWidth = 3.5; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(geo.cx, geo.cy); ctx.lineTo(tip.x, tip.y); ctx.stroke();
    ctx.beginPath(); ctx.arc(tip.x, tip.y, 9, 0, Math.PI * 2);
    ctx.fillStyle = '#FFB800'; ctx.fill();
    ctx.strokeStyle = '#0B1120'; ctx.lineWidth = 2; ctx.stroke();
    ctx.beginPath(); ctx.arc(geo.cx, geo.cy, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#0B1120'; ctx.fill();
    ctx.strokeStyle = '#FFB800'; ctx.lineWidth = 2; ctx.stroke();

    // 中心读数
    ctx.fillStyle = '#FFB800';
    ctx.font = '700 26px Consolas, monospace';
    ctx.fillText(pitch + '°', geo.cx, geo.cy - 10);
    ctx.fillStyle = '#8BA3C7';
    ctx.font = '11px sans-serif';
    ctx.fillText('pitch', geo.cx, geo.cy + 10);

    // 无障碍属性同步（圆盘本身也是一个 slider 语义节点）
    canvas.setAttribute('aria-valuenow', String(pitch));
    canvas.setAttribute('aria-valuemin', '0');
    canvas.setAttribute('aria-valuemax', '90');
    canvas.setAttribute('aria-valuetext', pitch + ' 度（推力方向角）');
    var lg = $('dial-suggest');
    if (lg) lg.textContent = sug.label;
  }
  function drawDialSector(ctx, geo, from, to, fill, stroke) {
    var pa = (135 + 1.5 * from) * Math.PI / 180;
    var pb = (135 + 1.5 * to) * Math.PI / 180;
    var R = geo.R, r = geo.R * 0.79;
    ctx.beginPath();
    ctx.arc(geo.cx, geo.cy, R, pa, pb);
    ctx.arc(geo.cx, geo.cy, r, pb, pa, true);
    ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
    ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke();
  }
  // 指针位置 → pitch（与 φ(θ)=135+1.5θ 互逆）
  function dialPointerPitch(ev) {
    var canvas = $('dial-pitch');
    var rect = canvas.getBoundingClientRect();
    var dx = ev.clientX - (rect.left + rect.width / 2);
    var dy = ev.clientY - (rect.top + rect.height / 2);
    var phi = Math.atan2(dy, dx) * 180 / Math.PI;   // 屏幕坐标 y 向下
    if (phi < 0) phi += 360;
    return clamp(Math.round((phi - 135) / 1.5), 0, 90);
  }
  function setPitch(v) {
    // 注意：range 的 value 是字符串，必须先转数字再取整（num() 对字符串会回落默认值）
    var n = (typeof v === 'number') ? v : parseFloat(v);
    var p = clamp(Math.round(Number.isFinite(n) ? n : 90), 0, 90);
    game.cmd.pitch = p;
    var range = $('pitch-range');
    if (range) range.value = String(p);
    $('pitch-value').textContent = p + '°';
    game.lastPredAt = -999;
    drawDial();
  }

  function currentIsp() {
    var cfg = game.flightPhase === 'landing' ? game.landingCfg : game.cfg;
    var s = game.sim || {};
    var isps = cfg && (cfg.isp || cfg.Isp);
    if (!isps) return 300;
    var i = num(s.stage, 0);
    return num(isps[i] != null ? isps[i] : isps[stageKey(i)], 300);
  }
  function stageKey(i) { return ['b', 's1', 's2', 's3'][i] || 's1'; }
  function currentTWR(s) {
    var cfg = game.flightPhase === 'landing' ? game.landingCfg : game.cfg;
    if (!cfg || !cfg.thrust) return 0;
    var thrusts = cfg.thrust;
    var t = num(thrusts[num(s.stage, 0)] != null ? thrusts[num(s.stage, 0)] : thrusts[stageKey(num(s.stage, 0))]);
    var g = game.flightPhase === 'landing' ? 1.62 : 9.80665;
    return num(s.m, 1) > 0 ? (t * game.cmd.throttle / 100) / (num(s.m) * g) : 0;
  }

  /* -------------------------- 7. Canvas：驾驶舱 / 星图 -------------------------- */
  function setupCanvas(canvas, cssH) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = canvas.clientWidth || 640;
    var h = canvas.clientHeight || cssH || 420;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#111827'; ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#162035'; ctx.lineWidth = 1;
    for (var x = 0; x < w; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (var y = 0; y < h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    return { ctx: ctx, w: w, h: h };
  }

  function predPoints() {
    var pts = game.prediction && Array.isArray(game.prediction.samples) ? game.prediction.samples : [];
    return pts.map(function (p) { return { x: num(p.x), y: num(p.y), t: num(p.t) }; });
  }

  function drawPath(ctx, pts, map, color, dashed, width) {
    if (!pts || pts.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = width || 2;
    ctx.setLineDash(dashed ? [10, 7] : []);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    pts.forEach(function (p, i) {
      var q = map(p);
      if (i === 0) ctx.moveTo(q.x, q.y); else ctx.lineTo(q.x, q.y);
    });
    ctx.stroke();
    ctx.restore();
  }

  function drawRocketMarker(ctx, x, y, angleDeg, scale) {
    var s = scale || 1;
    ctx.save(); ctx.translate(x, y); ctx.rotate(-angleDeg * Math.PI / 180);
    ctx.fillStyle = '#FFFFFF'; ctx.strokeStyle = '#9AA8BC'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, -11 * s); ctx.lineTo(-6 * s, 4 * s); ctx.lineTo(6 * s, 4 * s); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#4A5A72'; ctx.fillRect(-6 * s, 4 * s, 12 * s, 3 * s);
    ctx.fillStyle = '#C1121F'; ctx.fillRect(-5 * s, -7 * s, 4 * s, 3 * s);
    ctx.restore();
  }

  /* 登月舱标记（裁定 k 修订 4）：分离后画面上**只画舱**，不再画整箭 */
  function drawLanderMarker(ctx, x, y) {
    ctx.save(); ctx.translate(x, y);
    ctx.fillStyle = '#E8EEF5'; ctx.strokeStyle = '#9AA8BC'; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, -14); ctx.lineTo(-9, -3); ctx.lineTo(9, -3); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#4A5A72'; ctx.fillRect(-9, -3, 18, 5);        // 舱体
    ctx.fillStyle = '#26DE81'; ctx.fillRect(-3, -10, 6, 3);        // 舷窗
    ctx.strokeStyle = '#26DE81'; ctx.lineWidth = 1.5;              // 着陆腿
    ctx.beginPath();
    ctx.moveTo(-8, 2); ctx.lineTo(-12, 9);
    ctx.moveTo(8, 2); ctx.lineTo(12, 9);
    ctx.stroke();
    ctx.restore();
  }

  function drawFlightCanvas() {
    var canvas = $('canvas-flight');
    var c = setupCanvas(canvas, 420);
    var ctx = c.ctx, w = c.w, h = c.h;
    if (game.view === 'starmap') drawStarmap(ctx, w, h); else drawCockpit(ctx, w, h);
  }

  function drawCockpit(ctx, w, h) {
    var s = game.sim || {};
    var pts = game.trail.concat(predPoints());
    var xs = pts.map(function (p) { return p.x; });
    var ys = pts.map(function (p) { return p.y; });
    var landingView = game.flightPhase === 'landing';
    var xmax = Math.max(landingView ? 2000 : 80000, Math.max.apply(null, xs.concat([0])) * 1.16);
    var ymax = Math.max(landingView ? 3000 : 260000, Math.max.apply(null, ys.concat([0])) * 1.16);
    var map = function (p) {
      return {
        x: 46 + (clamp(p.x, 0, xmax) / xmax) * (w - 78),
        y: h - 48 - (clamp(p.y, 0, ymax) / ymax) * (h - 92)
      };
    };
    // 地表（着陆段为月面）与安全参考线
    ctx.strokeStyle = '#1E3A5F'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(30, h - 40);
    ctx.quadraticCurveTo(w / 2, h - 8, w - 30, h - 40); ctx.stroke();
    ctx.fillStyle = '#4A6080'; ctx.font = '11px Consolas';
    ctx.fillText(landingView ? '月面 / LUNAR SURFACE' : '地表 / SURFACE', 32, h - 22);
    if (!landingView) {
      var orbitY = map({ x: 0, y: 200000 }).y;
      ctx.save(); ctx.strokeStyle = '#4A6080'; ctx.setLineDash([5, 6]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(36, orbitY); ctx.lineTo(w - 26, orbitY); ctx.stroke(); ctx.restore();
      ctx.fillStyle = '#8BA3C7'; ctx.fillText('200 km 入轨高度参考线', w - 170, orbitY - 8);
    }
    // 高度刻度（上升段 km / 着陆段 m）
    for (var i = 1; i <= 4; i++) {
      var yy = map({ x: 0, y: ymax * i / 4 }).y;
      ctx.fillStyle = '#4A6080';
      ctx.fillText(landingView ? fmt(ymax * i / 4, 0) + ' m' : fmt(km(ymax * i / 4), 0) + ' km', 6, yy + 4);
    }
    drawPath(ctx, game.trail, map, '#00D4FF', false, 3);
    drawPath(ctx, predPoints(), map, '#FFB800', true, 2);
    var here = map({ x: num(s.x), y: num(s.y) });
    // Phase 2 §5.1：反转制动时把机头朝向翻转 180°，让「推力沿速度反方向」在画面上看得见
    var markerAngle = game.cmd.retro ? game.cmd.pitch + 180 : game.cmd.pitch;
    // 裁定 k：分离之后画面上只画登月舱，不再画整箭
    if (game.landerReleased) drawLanderMarker(ctx, here.x, here.y);
    else drawRocketMarker(ctx, here.x, here.y, markerAngle, 1);
    if (game.cmd.retro) {
      ctx.fillStyle = '#FF9F43'; ctx.font = '12px Consolas';
      ctx.fillText('← 反转制动 · 推力沿速度反方向', here.x + 16, here.y - 18);
    }
    // Phase 2 §5.2 着陆器分离标记
    if (game.landerReleased) {
      ctx.save();
      ctx.strokeStyle = '#26DE81'; ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(here.x, here.y); ctx.lineTo(here.x + 34, here.y - 22); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#26DE81';
      ctx.beginPath(); ctx.arc(here.x + 36, here.y - 24, 6, 0, Math.PI * 2); ctx.fill();
      ctx.font = '11px Consolas';
      ctx.fillText('登月舱已分离', here.x + 46, here.y - 20);
      ctx.restore();
    }
    ctx.fillStyle = '#00D4FF'; ctx.font = '12px Consolas';
    ctx.fillText('实际航迹', 52, Math.max(90, h - 120));
    ctx.fillStyle = '#FFB800';
    ctx.fillText('- - - 预判航迹', 52, Math.max(110, h - 100));
    var pred = predPoints();
    if (pred.length) {
      var end = map(pred[pred.length - 1]);
      ctx.strokeStyle = '#26DE81'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(end.x, end.y, 8, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#26DE81'; ctx.fillText('预判终点', end.x + 12, end.y - 10);
    }
    if (game.flightPhase === 'landing') {
      ctx.fillStyle = '#FFB800'; ctx.font = '13px Consolas';
      ctx.fillText('月面下降 · 下降率 ' + fmt(-num(s.vy), 1) + ' m/s · 高度 ' + fmt(num(s.y), 0) + ' m', 44, h - 70);
    }
  }

  function drawStarmap(ctx, w, h) {
    var s = game.sim || {};
    var lunarStage = (game.flightPhase === 'coast' || game.flightPhase === 'loi' ||
      game.flightPhase === 'lunar' || game.flightPhase === 'landing');
    /* Phase 2 §4.7 星图带状走廊：以地球为中心的建议走廊带（±15% 两条椭圆夹成）
     * 几何比例沿用美术稿 sketch_13_starmap_corridor.svg：rx 标称 450，ry = rx/3。 */
    var earth = { x: w * 0.24, y: h * 0.66 };
    var rot = -0.18;
    var baseRx = Math.max(60, Math.min((w * 0.78) - earth.x, h * 1.15));
    var moon = { x: earth.x + baseRx * Math.cos(rot), y: earth.y + baseRx * Math.sin(rot) };
    var C = corridorConfig();
    var rn = num(C && C.R_NOMINAL, 3.844e8);
    var hw = num(C && C.HALF_WIDTH, 0.15);
    // 天体
    ctx.fillStyle = '#1E3A5F'; ctx.strokeStyle = '#00D4FF'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(earth.x, earth.y, 34, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#162035';
    ctx.beginPath(); ctx.ellipse(earth.x - 10, earth.y - 10, 14, 7, -0.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#E8F0FE'; ctx.font = '12px sans-serif'; ctx.fillText('地球', earth.x - 14, earth.y + 4);
    ctx.fillStyle = '#8BA3C7'; ctx.strokeStyle = '#E8F0FE'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(moon.x, moon.y, 22, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#162035';
    ctx.beginPath(); ctx.arc(moon.x - 7, moon.y - 6, 4, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(moon.x + 6, moon.y + 7, 3, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0B1120'; ctx.font = '11px sans-serif'; ctx.fillText('月球', moon.x - 12, moon.y + 4);
    ctx.fillStyle = '#4A6080'; ctx.font = '10px Consolas';
    ctx.fillText(lunarStage ? fmt(game.moonDistance / 1000, 0) + ' km' : '3.84e5 km', moon.x - 26, moon.y + 38);

    /* 建议走廊带：两条 ±15% 椭圆夹成的半透明青蓝填充带 */
    var rxOut = baseRx * (1 + hw), ryOut = rxOut / 3;
    var rxIn = baseRx * (1 - hw), ryIn = rxIn / 3;
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(earth.x, earth.y, rxOut, ryOut, rot, 0, Math.PI * 2);
    ctx.ellipse(earth.x, earth.y, rxIn, ryIn, rot, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,212,255,0.16)';
    ctx.fill('evenodd');
    ctx.restore();
    ctx.save();
    ctx.setLineDash([7, 6]); ctx.lineWidth = 1.5; ctx.strokeStyle = '#00D4FF';
    ctx.beginPath(); ctx.ellipse(earth.x, earth.y, rxOut, ryOut, rot, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.ellipse(earth.x, earth.y, rxIn, ryIn, rot, 0, Math.PI * 2); ctx.stroke();
    // 名义椭圆（带心）
    ctx.setLineDash([3, 5]); ctx.strokeStyle = '#8BA3C7';
    ctx.beginPath(); ctx.ellipse(earth.x, earth.y, baseRx, baseRx / 3, rot, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#00D4FF'; ctx.font = '11px sans-serif';
    ctx.fillText('建议走廊 ' + fmt(rn * (1 - hw) / 1000, 0) + ' – ' + fmt(rn * (1 + hw) / 1000, 0) + ' km',
      earth.x + baseRx * 0.18, earth.y - ryOut - 8);

    /* 玩家实际转移椭圆：带内绿色、出带红色（美术稿口径） */
    var pc = game.corridor;
    if (pc && Number.isFinite(pc.rApo) && pc.rApo > 0) {
      var prx = baseRx * (num(pc.rApo, rn) / rn);
      var inBand = !!pc.ok;
      ctx.save();
      ctx.strokeStyle = inBand ? '#26DE81' : '#FF4757';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.ellipse(earth.x, earth.y, prx, prx / 3, rot, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
      // 远地点标记
      var apoX = earth.x + prx * Math.cos(rot);
      var apoY = earth.y + prx * Math.sin(rot);
      ctx.fillStyle = inBand ? '#26DE81' : '#FF4757';
      ctx.beginPath(); ctx.arc(apoX, apoY, 6, 0, Math.PI * 2); ctx.fill();
      ctx.font = '11px Consolas';
      ctx.fillText('实际远地点 ' + fmt(num(pc.rApo, 0) / 1000, 0) + ' km', apoX - 60, apoY - 12);
      ctx.fillText((inBand ? '走廊内 √ 偏移 ' : '偏出走廊 × 偏移 ') + signed(num(pc.offsetPct, 0), 0) + '%', apoX - 60, apoY + 2);
      // 近地点高度标注（物理 §13.5：距地表高度，不是地心半径）
      if (Number.isFinite(pc.periAlt)) {
        var periX = earth.x - prx * Math.cos(rot);
        var periY = earth.y - prx * Math.sin(rot);
        ctx.fillStyle = inBand ? '#26DE81' : '#FF4757';
        ctx.beginPath(); ctx.arc(periX, periY, 4, 0, Math.PI * 2); ctx.fill();
        ctx.font = '11px Consolas';
        ctx.fillText('近地点高度 ' + fmt(num(pc.periAlt, 0) / 1000, 0) + ' km（距地表）',
          periX - 74, periY + 28);
      }
    }

    // 窗口高亮沿轨道用加粗绿段
    if (game.window.open) {
      ctx.save(); ctx.strokeStyle = '#26DE81'; ctx.lineWidth = 5; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.ellipse(earth.x, earth.y, lunarStage ? baseRx : 130, lunarStage ? baseRx / 3 : 74,
        rot, Math.PI * 0.78, Math.PI * 1.06);
      ctx.stroke(); ctx.restore();
      ctx.fillStyle = '#26DE81'; ctx.font = '11px sans-serif';
      ctx.fillText(lunarStage ? '近月点窗口 · GO（加粗绿）' : '近地点窗口 · GO（加粗绿）', 44, h - 48);
    } else {
      ctx.fillStyle = '#4A6080'; ctx.font = '11px sans-serif';
      ctx.fillText('窗口未到（灰虚轨道段）', 44, h - 48);
    }

    // 双轨迹：真实来自历史采样，预判来自 predict().samples
    var maxRange = lunarStage ? 3.84e8 : 6e5;
    var map = function (p) {
      var t = clamp(num(p.x) / maxRange, 0, 1);
      var alt = clamp(num(p.y) / (lunarStage ? 3.84e8 : 6e5), 0, 1);
      return { x: earth.x + t * (moon.x - earth.x) * 0.94, y: earth.y - alt * (earth.y - moon.y) * 0.9 };
    };
    drawPath(ctx, game.trail, map, '#00D4FF', false, 3);
    drawPath(ctx, predPoints(), map, '#FFB800', true, 2);
    var here = map({ x: num(s.x), y: num(s.y) });
    drawRocketMarker(ctx, here.x, here.y, game.cmd.pitch, 0.9);
    ctx.fillStyle = '#00D4FF'; ctx.font = '11px Consolas'; ctx.fillText('实际航迹（实线）', 44, h - 90);
    ctx.fillStyle = '#FFB800'; ctx.fillText('- - - 预判航迹（虚线）', 44, h - 72);
    // 速度矢量：方向来自 γ（标签，非色彩编码）
    var g = gamma(s) * Math.PI / 180;
    ctx.strokeStyle = '#00D4FF'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(here.x, here.y);
    ctx.lineTo(here.x + Math.cos(g) * 42, here.y - Math.sin(g) * 42); ctx.stroke();
    ctx.fillStyle = '#00D4FF'; ctx.font = '10px Consolas'; ctx.fillText('γ 速度方向', here.x + 12, here.y - 46);
    ctx.fillStyle = '#4A6080'; ctx.fillText('ALT ' + fmt(km(s.y), 0) + ' km · V ' + fmt(kms(speed(s)), 2) + ' km/s', 44, 24);
  }

  /* -------------------------- 8a. 大众化操作层（T3-P7 · sketch_19） --------------------------
   * 约束：内部 flightPhase / cmd / 函数名一个都不改，这里只做「显示层映射」。
   * 术语映射：Δv→燃油、throttle→推力、retro→刹车、释放落月登陆器→分离着陆器。
   * 专业遥测留在「详情」里不删，大众化四条带只给当前该按哪个按钮。 */
  function stageAdaptive() {
    var ph = game.flightPhase;
    var stage = 'launch';
    if (ph === 'ascent') stage = 'launch';
    else if (ph === 'leo') stage = 'orbit';
    else if (ph === 'tli' || ph === 'coast') stage = 'moon';
    else stage = 'landing';                       // loi / lunar / landing 都算「着陆」段

    var title, sub;
    switch (ph) {
      case 'ascent':
        if (!game.ignitionDone && game.cmd.throttle <= 0) {
          title = '下一步：点火起飞！';
          sub = '按住下面的红色大按钮 1 秒 —— 其他按钮现在都不用管';
        } else {
          title = '正在爬升 · 看它飞';
          sub = '方向已经自动调好；想自己来，就拖上面的方向圆盘';
        }
        break;
      case 'leo': {
        var c = tliContext(burnPlan('tli'), tliHohmann());
        title = c.enabled ? '下一步：开始奔月！' : '等待地月转移窗口';
        sub = c.enabled
          ? '窗口已亮 —— 点「详情」里的「开始奔月」，或按绿色「一键智能」'
          : '现在点火会浪费燃油 —— 等绿灯亮了再走';
        break;
      }
      case 'tli':
        title = '正在奔月 · 别乱动';
        sub = '沿切向烧，推力已自动调好；下方横幅显示是否还在走廊里';
        break;
      case 'coast':
        title = '滑行去月球 · 不用操作';
        sub = '这一段是长距离滑行，等近月点到了再制动';
        break;
      case 'loi':
        title = '近月制动 · 减速被月球抓住';
        sub = '推力朝后让飞船慢下来，速度降下来才算绕上月球';
        break;
      case 'lunar':
        title = game.landerReleased ? '下一步：开始下降！' : '下一步：分离着陆器！';
        sub = game.landerReleased
          ? '点「详情」里的「开始动力下降」，落速压到 2 m/s 以下'
          : '先点下面的「分离着陆器」，把着陆器从末级上分开';
        break;
      case 'landing':
        title = '正在下降 · 稳住';
        sub = '保持刹车开着，把下降率压到 2 m/s 以下就稳稳落地';
        break;
      default:
        title = '下一步：点火起飞！';
        sub = '按住下面的红色大按钮就行 —— 其他按钮现在都不用管';
    }
    return { stage: stage, title: title, sub: sub };
  }

  /* -------------------------- 8b. T3-P8 三阶段向导 --------------------------
   * 用户口径 3 步：① 送上去 = ascent；② 飞向月球 = leo/tli/coast；
   * ③ 落下去 = loi/lunar/landing。内部 flightPhase 与所有函数名一个不改。
   * 文案由 team-lead / 策划定死，照抄；角度只给建议值，绝不自动写死 cmd.pitch。 */

  /* T3-P9 A1：轨道体检信号。只读物理内核 computeOrbit 的既有输出，
   * UI 只做减法，不写第二套轨道公式、不改任何判据：
   *   periAlt = rPeri - R*1000；vCirc = sqrt(mu / r)；差 = speed - vCirc。
   * 接口缺失或任一值非有限 → null → 界面显示「—」配文字，不编造数值。 */
  function wizardOrbitSignals() {
    var out = { periAlt: null, gamma: null, dvCirc: null };
    var s = game.sim;
    if (!s) return out;
    out.gamma = gamma(s);
    var p = P();
    if (!p || typeof p.computeOrbit !== 'function') return out;
    try {
      var orb = p.computeOrbit({
        y: num(s.y), vx: num(s.vx), vy: num(s.vy),
        dvVec: s.dvVec || { x: 0, y: 0 }
      });
      if (!orb || !Number.isFinite(orb.rPeri) || !Number.isFinite(orb.mu)) return out;
      var R = num(p.CONFIG && p.CONFIG.R, 6371) * 1000;
      out.periAlt = orb.rPeri - R;
      var r = R + Math.max(0, num(s.y));
      if (r > 0) out.dvCirc = speed(s) - Math.sqrt(orb.mu / r);
    } catch (e) { /* 降级：保持 null，界面显示「—」 */ }
    return out;
  }

  function wizardStage() {
    var ph = game.flightPhase;
    var n = (ph === 'ascent') ? 1
      : ((ph === 'leo' || ph === 'tli' || ph === 'coast') ? 2 : 3);
    var title, advice, primary, sub, extra = '', angleLine = '';
    var sig = (n === 1) ? wizardOrbitSignals() : null;
    var gd = (n === 1) ? guidanceOf(game.sim, activeCfg()) : null;
    var cutoff = !!(gd && gd.throttle === 0);                       // A2：末端关机信号
    var overrun = !!(sig && sig.periAlt != null && sig.periAlt <= 0 &&
                     sig.dvCirc != null && sig.dvCirc >= 0);        // A2：冲过头
    if (n === 1) {
      title = '第 1 步 · 送上去';
      if (overrun) {
        advice = '刚才松手晚了，近地点埋地下了，下次早点松。';
      } else if (cutoff) {
        advice = '松手！现在关机就刚好绕住地球，再烧下去就白费了。';
      } else {
        advice = '按住红色大按钮点火，火箭就往上飞。角度先朝天，速度到 2500 以后慢慢往水平扳。';
      }
      primary = (cutoff && !overrun) ? '松手 · 现在关机'
        : (game.cmd.throttle > 0 ? '按住这里 · 关机' : '按住这里 · 点火');
      sub = '按住 1 秒才生效 · 不用管其他按钮';
    } else if (n === 2) {
      title = '第 2 步 · 飞向月球';
      if (ph === 'coast') {
        /* 接近月球的滑行段仍属「第2步」卡片（T3-P8 映射不动），但开始给第3步预告。
         * 定稿第1条：窗口一开 physicsTick 立即切 loi，故这里只处理未到窗口。 */
        advice = '快到月球了，先别刹车，等刹车点亮起来。';
        extra = '现在靠惯性飞，角度和推力先放着，等提示再动手。';
      } else if (game.window.open) {
        advice = '窗口已到，现在点火最省油。';
        var needKm = num(burnPlan('tli').needKm, NaN);
        var fuelKm = num(game.sim && game.sim.dvPool, NaN) / 1000;
        extra = '预计烧 ' + (Number.isFinite(needKm) ? fmt(needKm, 2) : '—') +
          '，燃料还有 ' + (Number.isFinite(fuelKm) ? fmt(fuelKm, 2) : '—') + ' 公里每秒';
      } else {
        var tl = num(game.window.tLeft, NaN);
        advice = (Number.isFinite(tl) && tl > 0)
          ? ('还没到，再等 ' + fmt(Math.round(tl), 0) + ' 秒点火更省油。')
          : '还没到，再绕一会等绿灯';
      }
      primary = '按住这里 · 奔月点火';
      sub = '按住 1 秒才生效 · 点火方向自动切向';
    } else {
      /* T3-P10 第3步：按真实状态机细分子阶段。文案由策划定稿，逐字填入。
       * 叠加优先级：第8条角度句 > 第9条触地主句 > 第7条三态主句；角度句始终叠加。 */
      title = '第 3 步 · 落下去';
      var sim = game.sim || {};
      if (ph === 'loi') {
        var burning = !!(game.burn && game.burn.type === 'loi');
        if (burning) {
          advice = '正在刹车，别松手，看着速度慢慢降下来。';
          extra = '推力已经朝后了，你只管稳住大小，别乱拖角度。';
          primary = '按住这里 · 别松手'; sub = '松开就停，油会白烧';
        } else if (game.window.open) {
          advice = '刹车点亮了，现在按住大按钮，让月球抓住我们。';
          var loiPlan = burnPlan('loi');
          var baseKm = num(loiPlan.baseKm, NaN);
          var gapKm = num(loiPlan.gapKm, NaN);
          extra = '这次大约要烧每秒 ' + (Number.isFinite(baseKm) ? fmt(baseKm, 2) : '—') +
            ' 公里，' + (Number.isFinite(gapKm) && gapKm > 0
              ? '油不太够，先别硬刹。' : '油是够的。');
          primary = '按住这里 · 刹车进环月轨道'; sub = '按住 1 秒才生效';
        } else {
          advice = '还没到刹车点，再等一会儿，早刹要多花油。';
          extra = '看下面的距离数字，越近越要准备好按住按钮。';
          primary = '按住这里 · 刹车进环月轨道'; sub = '还没到点，等亮起来';
        }
      } else if (ph === 'lunar') {
        if (!game.landerReleased) {
          advice = '月球抓住我们了，先点分离着陆器，别急着下降。';
          extra = '货留在轨道上，跟着下去的只有着陆器。';
          primary = '分离着陆器'; sub = '点一下就行';
        } else {
          advice = '着陆器准备好了，点开始降落，再自己调推力。';
          extra = '角度先扳到朝天，用反推慢慢往下压。';
          primary = '开始降落'; sub = '点一下就行';
        }
      } else {
        /* landing：7a/b/c 三态用 0.5s 时间戳节流防绿区边缘抖动；
         * 第9条触地替换 7a/b/c 主句；第8条角度句始终叠加。 */
        var rate = -num(sim.vy, NaN);
        var target = clamp(num(sim.y) / 120, LANDING_RATE_MIN, 25);
        var tier = 'ok';
        if (Number.isFinite(rate)) {
          if (rate > target * 1.3) tier = 'fast';
          else if (rate < LANDING_RATE_MIN * 0.7) tier = 'slow';
        }
        var nowMs = Date.now();
        if (game._advice7Tier && game._advice7Tier !== tier &&
            Number.isFinite(game._advice7At) && nowMs - game._advice7At < 500) {
          tier = game._advice7Tier;                 // 不足 0.5s 保持旧档，防抖
        } else if (game._advice7Tier !== tier) {
          game._advice7Tier = tier;
          game._advice7At = nowMs;
        }
        if (num(sim.y) < 100) {
          advice = '快到地面了，压住速度，慢慢落。';
          extra = '高度不到一百米了，盯着下降率，别看别处。';
        } else if (tier === 'fast') {
          advice = '掉太快了，加大推力，把它压住。';
          extra = '看下降率那根尺，把指针拉回绿区。';
        } else if (tier === 'slow') {
          advice = '太慢了，减小推力，别悬在那儿烧油。';
          extra = '让指针回到绿区，油要留到最后。';
        } else {
          advice = '稳住，就这个速度，别动推力。';
          extra = '指针在绿区，保持住就能稳稳落地。';
        }
        if (Math.abs(num(game.cmd.pitch, 90) - 90) > 15) {
          angleLine = '把角度扳回朝天，不然推不着下降方向。角度朝天，推力才顶得住往下掉。';
        }
        primary = '按住这里 · 关机'; sub = '按住 1 秒才生效';
      }
    }
    return {
      n: n, title: title, advice: advice, primary: primary, sub: sub,
      extra: extra, adviceAngle: angleLine,
      sig: sig, cutoff: cutoff, overrun: overrun
    };
  }

  /* 建议角度用 guidance 的 pitch 作参考，但只显示、不写入 cmd.pitch。 */
  function wizardAngleHint(n) {
    if (n === 1) {
      if (speed(game.sim || {}) >= 2500) {
        var gd = guidanceOf(game.sim, activeCfg());
        return '建议：往水平扳（约 ' + fmt(gd.pitch, 0) + '°）· 自己拖';
      }
      return '建议：朝天（约 90°）· 自己拖';
    }
    if (n === 2) return '建议：水平（0°）· 自己拖';
    return '建议：朝天反推（约 90°）· 自己拖';
  }

  /* 只有「点火 / 关机 / 奔月点火 / 环月刹车」是危险操作，沿用 600ms 长按；
   * 分离与开始降落按一下就走（文案里也没写「按住这里」）。
   * T3-P10：loi 阶段必须纳入长按，否则第3步主按钮会变成普通点击。 */
  function wizardNeedsHold() {
    var n = wizardStage().n;
    return n === 1 || n === 2 ||
      game.flightPhase === 'loi' || game.flightPhase === 'landing';
  }

  /* 主按钮动作全部复用既有入口：startBurn('tli') / startLanding() /
   * ignite() / shutdown() / 释放着陆器原逻辑，调用链一个不改。 */
  function wizardPrimaryAction() {
    var st = wizardStage();
    if (st.n === 1) {
      if (game.cmd.throttle > 0) shutdown(); else ignite();
      return;
    }
    if (st.n === 2) {
      startBurn('tli');                   // 内部仍是切向 pitch=0（裁定 m5），不在此改角度
      return;
    }
    if (game.flightPhase === 'loi') {
      /* T3-P10：环月刹车走既有入口，startBurn('loi') 内部已置 retro=true（§5.1），
       * 不在 UI 里另设方向、不写第二套物理。 */
      startBurn('loi');
      return;
    }
    if (!game.landerReleased) {
      $('btn-release').click();           // 走既有释放逻辑（物理抛弃末级）
      return;
    }
    if (game.flightPhase !== 'landing') {
      startLanding();
      return;
    }
    shutdown();
  }

  function renderWizard() {
    var st = wizardStage();
    var kicker = $('wizard-step-kicker');
    if (kicker) kicker.textContent = '第 ' + st.n + ' 步 / 共 3 步';
    var title = $('wizard-step-title'); if (title) title.textContent = st.title;
    var advice = $('wizard-advice'); if (advice) advice.textContent = st.advice;
    var extraEl = $('wizard-advice-extra');
    if (extraEl) { extraEl.textContent = st.extra || ''; extraEl.hidden = !st.extra; }
    var angleEl = $('wizard-advice-angle');
    if (angleEl) {
      angleEl.textContent = st.adviceAngle || '';
      angleEl.hidden = !st.adviceAngle;
    }
    var sub = $('wizard-primary-sub'); if (sub) sub.textContent = st.sub;
    var primary = $('wizard-primary');
    if (primary) {
      primary.textContent = st.primary;
      primary.classList.toggle('is-danger', wizardNeedsHold() && game.cmd.throttle > 0);
      primary.classList.toggle('is-ready', st.cutoff && !st.overrun);   // A2 关机点高亮
      /* T3-P10 P0 修复 + 定稿：旧逻辑 (n===3 && !landerReleased && phase!=='lunar')
       * 会把 loi 阶段主按钮锁死 —— 玩家无法执行环月制动，直接卡死。
       * 新规则：仅「loi 且窗口未开」灰置等待（副文案「还没到点，等亮起来」）；
       * 窗口一开必须可点，lunar（含未分离）/ landing 一律可点。 */
      primary.disabled = (st.n === 3 && game.flightPhase === 'loi' && !game.window.open);
    }

    /* A1 轨道体检：只在第 1 步显示。任一信号缺失 → 「—」配文字，绝不显示假数字。 */
    var oc = $('wizard-orbit-check');
    if (oc) {
      oc.hidden = st.n !== 1;
      if (st.n === 1) {
        var sig = st.sig || {};
        var periEl = $('wizard-check-peri');
        if (periEl) {
          if (sig.periAlt == null) {
            periEl.textContent = '近地点 —　○ 还在爬升';
          } else if (sig.periAlt > 0) {
            periEl.textContent = '近地点 +' + fmt(sig.periAlt / 1000, 0) + ' 公里　√ 绕住地球了';
          } else {
            periEl.textContent = '近地点埋在地下 ' + fmt(Math.abs(sig.periAlt) / 1000, 0) +
              ' 公里　× 还没绕住';
          }
        }
        var gammaEl = $('wizard-check-gamma');
        if (gammaEl) {
          var gv = Number.isFinite(sig.gamma) ? sig.gamma : null;
          gammaEl.textContent = gv == null
            ? '飞行路径角 —　○ 还在往上冲'
            : '飞行路径角 ' + fmt(gv, 0) + ' 度　' +
              (Math.abs(gv) <= 2 ? '√ 已经平了' : '○ 还在往上冲');
        }
        var vEl = $('wizard-check-vcirc');
        if (vEl) {
          if (sig.dvCirc == null) {
            vEl.textContent = '速度 —　○ 再飞一会';
          } else if (st.cutoff) {
            vEl.textContent = '速度刚刚好　√ 可以松手了';
          } else {
            vEl.textContent = '离圆轨速度还差 ' + fmt(Math.abs(sig.dvCirc), 0) +
              ' 米每秒　○ 再飞一会';
          }
        }
      }
    }

    /* A4 下降率目标带：只在 landing 显示。目标值取既有控制律 clamp(y/120,1.5,25)，
     * 指针用 -vy，UI 只读不算新物理。 */
    var band = $('wizard-descent-band');
    if (band) {
      band.hidden = game.flightPhase !== 'landing';
      if (!band.hidden) {
        var sd = game.sim || {};
        var target = clamp(num(sd.y) / 120, LANDING_RATE_MIN, 25);
        var tEl = $('wizard-descent-target');
        if (tEl) tEl.textContent = '现在目标：每秒降 ' + fmt(target, 1) +
          ' 米，稳住就稳稳落地。';
        var rate = -num(sd.vy, NaN);
        if (!Number.isFinite(rate)) rate = null;
        var needle = $('wizard-descent-needle');
        if (needle) needle.style.left = (rate == null ? 0 : clamp(rate / 25 * 100, 0, 100)) + '%';
        var nowEl = $('wizard-descent-now');
        if (nowEl) nowEl.textContent = '当前下降率 ' +
          (rate == null ? '—' : fmt(rate, 1) + ' 米每秒');
      }
    }

    var angle = $('wizard-angle');
    if (angle) {
      if (document.activeElement !== angle) angle.value = String(game.cmd.pitch);
      var av = $('wizard-angle-value'); if (av) av.textContent = fmt(game.cmd.pitch, 0) + '°';
      var ah = $('wizard-angle-hint'); if (ah) ah.textContent = wizardAngleHint(st.n);
    }
    var tr = $('wizard-thrust-range');
    if (tr) {
      if (document.activeElement !== tr) tr.value = String(game.cmd.throttle);
      var tv = $('wizard-thrust-value'); if (tv) tv.textContent = fmt(game.cmd.throttle, 0) + '%';
    }
    syncProModeUI();
  }

  function bindWizardPrimary() {
    var btn = $('wizard-primary');
    if (!btn || !btn.addEventListener) return;
    var timer = null, fired = false;
    function action() { wizardPrimaryAction(); }
    btn.addEventListener('pointerdown', function (ev) {
      if (btn.disabled || !wizardNeedsHold()) return;
      fired = false; game.holdOK = false;
      btn.classList.add('is-holding');
      try { if (btn.setPointerCapture) btn.setPointerCapture(ev.pointerId); } catch (e) { /* 降级 */ }
      timer = setTimeout(function () {
        timer = null; fired = true; game.holdOK = true;
        btn.classList.remove('is-holding');
        action();
      }, 600);
    });
    function end() {
      var wasPending = !!timer;
      if (timer) { clearTimeout(timer); timer = null; }
      btn.classList.remove('is-holding');
      if (wasPending && !fired && wizardNeedsHold()) toast('再按住一点确认');
    }
    ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture'].forEach(function (evt) {
      btn.addEventListener(evt, end);
    });
    btn.addEventListener('click', function (ev) {
      if (wizardNeedsHold()) {
        if (ev && ev.detail === 0 && !fired) action();   // 键盘直达，无障碍不回退
        fired = false;
        return;
      }
      action();
    });
  }

  function syncProModeUI() {
    var screen = $('screen-flight');
    if (screen) {
      screen.classList.toggle('pro-mode', !!game.proMode);
      screen.classList.toggle('wizard-mode', !game.proMode);
    }
    var b = $('btn-pro-mode');
    if (b) {
      b.textContent = game.proMode ? '专业模式 · 开' : '专业模式 · 关';
      b.setAttribute('aria-pressed', game.proMode ? 'true' : 'false');
      b.classList.toggle('is-active', !!game.proMode);
    }
  }
  function toggleProMode() {
    game.proMode = !game.proMode;
    syncProModeUI();
    sfx('click');
    toast(game.proMode
      ? '专业模式已开启 · 轨迹图 / 圆盘 / 遥测全部恢复'
      : '已回到三步向导 · 只看当前该做的一件事');
  }

  /* 四条带 + 三大仪表 + 五按钮三态，全部由同一个状态源渲染。 */
  function renderSimpleUI() {
    var ad = stageAdaptive();
    var order = ['launch', 'orbit', 'moon', 'landing'];
    var idx = order.indexOf(ad.stage);
    var steps = $('simple-steps');
    if (steps && steps.querySelectorAll) {
      Array.prototype.forEach.call(steps.querySelectorAll('.simple-step'), function (el) {
        var i = order.indexOf(el.getAttribute('data-stage'));
        el.classList.toggle('is-current', i === idx);
        el.classList.toggle('is-done', i >= 0 && i < idx);
      });
    }
    var titleEl = $('next-step-title'); if (titleEl) titleEl.textContent = ad.title;
    var subEl = $('next-step-sub'); if (subEl) subEl.textContent = ad.sub;

    var s = game.sim || {};
    var speedEl = $('simple-speed');
    if (speedEl) speedEl.textContent = fmt(kms(speed(s)), 2);
    var unitEl = $('simple-speed-unit'); if (unitEl) unitEl.textContent = 'km/s';
    var altEl = $('simple-alt'); if (altEl) altEl.textContent = fmt(km(s.y), 1);

    // 燃油读数：上升/奔月用整箭池，LOI/着陆用登月舱池（同一口径，不混账）
    var lunarPool = (game.flightPhase === 'loi' || game.flightPhase === 'landing' ||
      game.flightPhase === 'lunar');
    var pool = lunarPool ? num(game.landerPoolTotalMs, 2800) : num(game.totalDvMs, 1);
    var left = num(s.dvPool, 0);
    var pct = clamp(pool > 0 ? left / pool * 100 : 0, 0, 100);
    var fuelEl = $('simple-fuel'); if (fuelEl) fuelEl.textContent = fmt(pct, 0) + '%';
    var fillEl = $('simple-fuel-fill'); if (fillEl) fillEl.style.width = fmt(pct, 1) + '%';

    // 推力读数与详情里的原生滑杆同源
    var sv = $('simple-throttle-value');
    if (sv) sv.textContent = fmt(num(game.cmd.throttle, 0), 0) + '%';
    var sr = $('throttle-range-simple');
    if (sr && document.activeElement !== sr) sr.value = String(game.cmd.throttle);

    // 三态：active（正在用）/ disabled（灰 + 锁）/ danger（长按确认中）
    var fire = $('btn-ignite');
    if (fire) {
      fire.classList.toggle('is-active', game.cmd.throttle > 0 && !game.burn);
      fire.classList.toggle('is-danger', game.cmd.throttle > 0);
    }
    var retro = $('btn-retro');
    if (retro) {
      retro.classList.toggle('simple-btn--locked', retro.disabled);
      retro.classList.toggle('is-active', !!game.cmd.retro);
    }
    var rel = $('btn-release');
    if (rel) rel.classList.toggle('simple-btn--locked', rel.disabled);
    var smart = $('btn-smart');
    if (smart) smart.classList.toggle('is-active', !!game.smartPilot);
    var pause = $('btn-pause');
    if (pause) {
      pause.textContent = game.paused ? '继续' : '暂停';
      pause.classList.toggle('is-active', game.paused);
      pause.setAttribute('aria-pressed', game.paused ? 'true' : 'false');
    }
    renderWizard();   // T3-P8：三步向导与主按钮也逐帧刷新（loop 已调 renderSimpleUI）
  }

  /* 推力滑杆：简化带与详情带双向同步，内部 cmd.throttle 是唯一状态源。 */
  function setSimpleThrottle(v, fromRange) {
    var n = (typeof v === 'number') ? v : parseFloat(v);
    var pct = clamp(Math.round(Number.isFinite(n) ? n : 0), 0, 100);
    if (pct > 0 && game.cmd.throttle === 0 && !game.ignitionDone) {
      sfx('ignition'); game.ignitionDone = true;
    }
    if (pct > 0) game.lastThrottle = pct;
    game.cmd.throttle = pct;
    var r = $('throttle-range'); if (r) r.value = String(pct);
    var sr = $('throttle-range-simple'); if (sr && !fromRange) sr.value = String(pct);
    var wr = $('wizard-thrust-range'); if (wr && !fromRange) wr.value = String(pct);
    var tv = $('throttle-value'); if (tv) tv.textContent = pct + '%';
    var sv = $('simple-throttle-value'); if (sv) sv.textContent = pct + '%';
    game.lastPredAt = -999;
    syncControls();
  }

  /* 危险操作长按确认：pointerdown 起算 600ms，不足只给提示不执行。
   * 键盘（Enter/Space → click.detail === 0）保留直达通道，无障碍不回退。 */
  function bindDangerHold(id, action, shortMsg) {
    var btn = $(id);
    if (!btn || !btn.addEventListener) return;
    var timer = null, fired = false;
    function begin(ev) {
      if (btn.disabled) return;
      fired = false; game.holdOK = false;
      btn.classList.add('is-holding');
      try { if (btn.setPointerCapture) btn.setPointerCapture(ev.pointerId); } catch (e) { /* 降级 */ }
      timer = setTimeout(function () {
        timer = null; fired = true; game.holdOK = true;
        btn.classList.remove('is-holding');
        action();
      }, 600);
    }
    function end() {
      if (!timer && !fired && !btn.classList.contains('is-holding')) return;
      if (timer) { clearTimeout(timer); timer = null; }
      btn.classList.remove('is-holding');
      if (!fired) toast(shortMsg || '再按住一点确认');
    }
    btn.addEventListener('pointerdown', begin);
    btn.addEventListener('pointerup', end);
    btn.addEventListener('pointercancel', end);
    btn.addEventListener('pointerleave', end);
    btn.addEventListener('lostpointercapture', end);
    btn.addEventListener('click', function (ev) {
      if (ev && ev.detail === 0 && !fired) { action(); return; }
      fired = false;
    });
  }

  /* 一键套用推荐角度：唯一入口 Physics.guidance(state, cfg)（guidanceOf 内部即调它）。
   * TLI/月球段 guidance 是上升制导律，不适用 —— 按裁定 m5 分别落到切向 0° 与垂直反推 90°。 */
  function applyRecommendedAngle() {
    if (game.screen !== 'screen-flight' || !game.sim) {
      toast('先开始飞行，再套用推荐角度');
      return;
    }
    var gd = guidanceOf(game.sim, activeCfg());
    var pitch = gd.pitch;
    var throttle = gd.throttle;
    if (game.flightPhase === 'tli' || game.flightPhase === 'coast' || game.flightPhase === 'leo') {
      pitch = 0;                                     // 霍曼解是纯切向脉冲，判定与执行同源
      throttle = clamp(num(game.cmd.throttle, game.lastThrottle || 100), 0, 100);
    } else if (game.flightPhase === 'loi' || game.flightPhase === 'lunar' ||
               game.flightPhase === 'landing') {
      pitch = 90;                                    // 月球段垂直反推
      throttle = clamp(num(game.cmd.throttle, game.lastThrottle || 100), 0, 100);
    }
    setPitch(pitch);
    game.cmd.throttle = throttle;
    var r = $('throttle-range'); if (r) r.value = String(throttle);
    var tv = $('throttle-value'); if (tv) tv.textContent = fmt(throttle, 0) + '%';
    game.lastPredAt = -999;
    sfx('click');
    toast('已套用推荐角度 ' + fmt(pitch, 0) + '° · 推力 ' + fmt(throttle, 0) + '%' +
      (gd.source === 'physics' ? '' : '（物理内核降级）'));
    syncControls();
  }

  /* 一键智能：飞行中由 guidance 持续调方向 / 推力（装配页仍走原「推荐配置」按钮，不变）。 */
  function toggleSmartPilot() {
    if (game.screen !== 'screen-flight') return;
    game.smartPilot = !game.smartPilot;
    if (game.smartPilot) {
      if (game.flightPhase === 'ascent') game.autopilot = true;
      if (game.flightPhase === 'landing') game.autoBrake = true;
      toast('一键智能已开启 · 方向与推力交给引导律');
    } else {
      toast('一键智能已关闭 · 手动接管');
    }
    sfx('click');
    updateContextButton();
    syncControls();
  }

  /* 刹车开关（内部仍是 cmd.retro）：P1-2 任何燃烧期间都锁，TLI 顺行时点反转会打崩走廊。 */
  function toggleRetro() {
    if (game.burn) {
      toast((game.burn.type === 'loi' ? '近月制动燃烧中' : 'TLI 燃烧中') +
        ' · 刹车已锁定开启');
      return;
    }
    game.cmd.retro = !game.cmd.retro;
    syncControls();
    sfx('click');
    toast(game.cmd.retro
      ? '刹车已开启 · 推力沿速度反方向，用来减速（推力大于 0 时生效）'
      : '刹车已关闭 · 推力回到方向角指定方向');
  }

  function togglePause() {
    game.paused = !game.paused;
    toast(game.paused ? '已暂停 · 时间停住了' : '继续飞行');
    sfx('click');
    renderSimpleUI();
  }

  function retryFlight() {
    game.paused = false;
    $('overlay-failure').hidden = true;
    game.failCode = null;
    startFlight();
  }

  /* -------------------------- 8. 控件绑定与初始化 -------------------------- */
  function syncControls() {
    $('pitch-range').value = String(game.cmd.pitch);
    $('throttle-range').value = String(game.cmd.throttle);
    $('pitch-value').textContent = fmt(game.cmd.pitch, 0) + '°';
    $('throttle-value').textContent = fmt(game.cmd.throttle, 0) + '%';
    var coast = (game.flightPhase === 'leo' || game.flightPhase === 'coast' || game.flightPhase === 'lunar');
    $('pitch-range').disabled = coast;
    $('throttle-range').disabled = coast;
    $('btn-ignite').disabled = coast;
    $('btn-shutdown').disabled = coast;
    /* 术语映射（显示层）：点火/关机按钮里是 SVG + 文字节点，不能再整体写 textContent
     *   （会把火焰图标冲掉）。只改文字节点，内部状态名与函数名不动。 */
    var igniteLabel = $('ignite-label');
    if (igniteLabel) igniteLabel.textContent = game.cmd.throttle > 0 ? '关机' : (game.ignitionDone ? '再次点火' : '点火');
    else $('btn-ignite').textContent = game.cmd.throttle > 0 ? '关机' : (game.ignitionDone ? '再次点火' : '点火');
    var igniteSub = $('ignite-sub');
    if (igniteSub) igniteSub.textContent = game.cmd.throttle > 0 ? '长按确认 · 关掉发动机' : '再按一次 = 关机（长按确认）';

    /* Phase 2 §5.1 反转制动：aria-pressed 同步，警示态用已有的 .mc-button--warn（橙），
     * 语义同时写进按钮文案，不靠颜色单独传达。显示层术语 = 「刹车」。 */
    var retro = $('btn-retro');
    var retroOn = !!game.cmd.retro;
    retro.setAttribute('aria-pressed', retroOn ? 'true' : 'false');
    var brakeLabel = retro.querySelector ? retro.querySelector('.simple-btn-label') : null;
    if (brakeLabel) brakeLabel.textContent = '刹车';
    else retro.textContent = '刹车 · ' + (retroOn ? '开' : '关');
    var brakeSub = $('brake-sub');
    if (brakeSub) brakeSub.textContent = retroOn ? '刹车已开 · 长按关闭' : '长按确认 · 环月后点亮';
    retro.classList.toggle('mc-button--warn', retroOn);
    retro.classList.toggle('is-active', retroOn);
    /* T3-P7：底部按钮带常驻，不能整块 hidden —— 不用管的状态用灰 + 锁表达。
     * 任何燃烧期间仍锁（TLI 顺行加速时点反转会把走廊判定打崩，裁定 P1-2）；
     * 环月后（loi / lunar / landing）点亮。 */
    retro.disabled = !!game.burn || !(
      game.flightPhase === 'loi' || game.flightPhase === 'lunar' || game.flightPhase === 'landing'
    );

    /* Phase 2 §5.2 释放落月登陆器（显示层术语 = 「分离着陆器」） */
    var rel = $('btn-release');
    rel.hidden = false;   // sketch_19：五按钮常驻，灰置 = 现在不用管
    var releaseLabel = $('release-label');
    if (releaseLabel) releaseLabel.textContent = game.landerReleased ? '着陆器已分离 √' : '分离着陆器';
    else rel.textContent = game.landerReleased ? '着陆器已分离 √' : '分离着陆器';
    var releaseSub = $('release-sub');
    if (releaseSub) releaseSub.textContent = game.landerReleased ? '已完成' : '环月后可用';
    rel.disabled = !!game.landerReleased;

    // T3-P7：简化推力带与详情滑杆共用 cmd.throttle 这一个状态源
    var simpleThrottleValue = $('simple-throttle-value');
    if (simpleThrottleValue) simpleThrottleValue.textContent = fmt(game.cmd.throttle, 0) + '%';
    var simpleThrottleRange = $('throttle-range-simple');
    if (simpleThrottleRange && document.activeElement !== simpleThrottleRange) {
      simpleThrottleRange.value = String(game.cmd.throttle);
    }

    renderSimpleUI();
    drawDial();
  }
  function syncTimeButtons() {
    Array.prototype.forEach.call($('time-buttons').querySelectorAll('button'), function (b) {
      b.classList.toggle('is-active', Number(b.getAttribute('data-scale')) === game.timeScale);
    });
  }
  function setView(view) {
    game.view = view;
    $('btn-view').classList.toggle('is-active', view === 'cockpit');
    $('btn-view-map').classList.toggle('is-active', view === 'starmap');
    $('perf-panel').hidden = (view !== 'starmap');
    if (game.screen === 'screen-flight') drawFlightCanvas();
  }
  // BUG-10：按钮文案/aria 单一出口，toggleMute 与 GAME_DEBUG.setMuted 共用
  function syncMuteUI() {
    var next = !!game.muted;
    var text = '声音 · ' + (next ? '关' : '开');
    ['btn-mute-title', 'btn-mute-assembly'].forEach(function (id) {
      $(id).textContent = text;
      $(id).setAttribute('aria-pressed', next ? 'true' : 'false');
    });
    $('btn-mute-flight').textContent = next ? '♪̸' : '♪';
    $('btn-mute-flight').setAttribute('aria-pressed', next ? 'true' : 'false');
  }
  function toggleMute() {
    var next = !(A() && typeof A().isMuted === 'function' ? !!A().isMuted() : game.muted);
    game.muted = next;
    audio('setMuted', next);
    syncMuteUI();
  }
  function ignite() {
    if (game.cmd.throttle > 0) return;
    game.cmd.throttle = game.lastThrottle || 100;
    if (!game.ignitionDone) { sfx('ignition'); game.ignitionDone = true; }
    syncControls();
  }
  function shutdown() {
    game.lastThrottle = game.cmd.throttle || game.lastThrottle;
    game.cmd.throttle = 0;
    syncControls();
  }

  function bind() {
    // 标题页
    $('btn-start').addEventListener('click', function () {
      startAudio();
      setAudioPhase('menu');
      sfx('click');
      refreshAssembly();
      showScreen('screen-assembly');
      setAudioPhase('assembly');
    });
    ['btn-mute-title', 'btn-mute-assembly', 'btn-mute-flight'].forEach(function (id) {
      $(id).addEventListener('click', toggleMute);
    });

    // 拼装页
    [['seg-boosters', 'boosters'], ['seg-s1', 's1'], ['seg-s2', 's2'], ['seg-s3', 's3']].forEach(function (pair) {
      $(pair[0]).addEventListener('click', function (ev) {
        var b = ev.target.closest('button[data-value]');
        if (b) setConfigValue(pair[1], b.getAttribute('data-value'));
      });
    });
    $('payload-minus').addEventListener('click', function () { stepPayload(-1); });
    $('payload-plus').addEventListener('click', function () { stepPayload(1); });
    $('btn-recommend').addEventListener('click', function () {
      // Phase 2 §7.1：推荐配置 = 当前载荷下的「最轻可行构型」（不再是硬编码 4/L/L）
      var T = thresholds();
      var opt = optimalConfigReal(num(game.config.payload, DEFAULT_PAYLOAD_T));
      if (!opt) {
        toast('物理内核能力不足 · 无法计算最轻可行构型');
        return;
      }
      game.config = {
        boosters: Number(opt.config.boosters),
        s1: opt.config.s1,
        s2: opt.config.s2,
        s3: opt.config.s3 || 'none',
        payload: num(game.config.payload, DEFAULT_PAYLOAD_T)
      };
      sfx('click'); refreshAssembly();
      var rf = opt.realFlight;
      toast('已套用最轻可行构型 · 起飞质量 ' + fmt(num(opt.liftoffMass), 1) + ' t · Δv ' +
        fmt(num(opt.totalDv), 2) + ' km/s' +
        (rf && rf.ok ? ' · 实飞余量 +' + fmt(rf.marginKm, 2) + ' km/s' : ''));
    });
    $('btn-formula').addEventListener('click', function () {
      var n = $('formula-note');
      n.hidden = !n.hidden;
      this.setAttribute('aria-expanded', n.hidden ? 'false' : 'true');
      sfx('click');
    });
    $('btn-launch').addEventListener('click', startFlight);

    // 飞行控制
    $('pitch-range').addEventListener('input', function () {
      setPitch(this.value);
    });
    // 圆盘拖拽（Phase 2 §7.2）：指针可拖动，与隐藏的原生 range 双向同步（同一个状态两个入口）
    (function bindDial() {
      var canvas = $('dial-pitch');
      if (!canvas) return;
      canvas.setAttribute('tabindex', '0');
      var dragging = false;
      function onMove(ev) {
        if (!dragging) return;
        ev.preventDefault();
        setPitch(dialPointerPitch(ev));
      }
      function onUp(ev) {
        if (!dragging) return;
        dragging = false;
        game.dialDragging = false;
        try { canvas.releasePointerCapture(ev.pointerId); } catch (e) { /* 指针已释放 */ }
      }
      canvas.addEventListener('pointerdown', function (ev) {
        dragging = true;
        game.dialDragging = true;
        try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* 降级：不影响拖动 */ }
        ev.preventDefault();
        setPitch(dialPointerPitch(ev));
      });
      canvas.addEventListener('pointermove', onMove);
      canvas.addEventListener('pointerup', onUp);
      canvas.addEventListener('pointercancel', onUp);
      canvas.addEventListener('keydown', function (ev) {
        var step = ev.shiftKey ? 10 : 1;
        var p = num(game.cmd.pitch, 90);
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowRight') { setPitch(p + step); ev.preventDefault(); }
        else if (ev.key === 'ArrowDown' || ev.key === 'ArrowLeft') { setPitch(p - step); ev.preventDefault(); }
        else if (ev.key === 'Home') { setPitch(0); ev.preventDefault(); }
        else if (ev.key === 'End') { setPitch(90); ev.preventDefault(); }
      });
    })();
    $('throttle-range').addEventListener('input', function () {
      var v = Number(this.value);
      if (v > 0 && game.cmd.throttle === 0 && !game.ignitionDone) { sfx('ignition'); game.ignitionDone = true; }
      if (v > 0) game.lastThrottle = v;
      game.cmd.throttle = v;
      $('throttle-value').textContent = fmt(v, 0) + '%';
      game.lastPredAt = -999;
    });
    /* T3-P7 危险操作：点火/关机、刹车都要 pointerdown ≥600ms 长按确认。
     * 键盘通道（click.detail === 0）直达，无障碍不回退；内部 cmd 一个不改。 */
    bindDangerHold('btn-ignite', function () {
      if (game.cmd.throttle > 0) shutdown(); else ignite();
    }, '再按住一点确认');
    bindDangerHold('btn-shutdown', shutdown, '再按住一点确认关机');
    // Phase 2 §5.1 反转制动开关（显示层术语 = 刹车）
    bindDangerHold('btn-retro', toggleRetro, '再按住一点确认刹车');
    // T3-P7 大众化操作带（sketch_19）：四条带 + 推荐角度 + 一键智能 + 暂停/重试 + 推力 ±
    $('btn-apply-angle').addEventListener('click', applyRecommendedAngle);
    $('btn-smart').addEventListener('click', toggleSmartPilot);
    $('btn-pause').addEventListener('click', togglePause);
    $('btn-retry').addEventListener('click', retryFlight);
    $('btn-throttle-minus').addEventListener('click', function () {
      setSimpleThrottle(num(game.cmd.throttle, 0) - 10); sfx('click');
    });
    $('btn-throttle-plus').addEventListener('click', function () {
      setSimpleThrottle(num(game.cmd.throttle, 0) + 10); sfx('click');
    });
    $('throttle-range-simple').addEventListener('input', function () {
      setSimpleThrottle(this.value, true);
    });
    // T3-P8 三步向导（默认界面）：只保留一个角度滑杆 + 一个推力滑杆 + 当前主按钮
    $('btn-pro-mode').addEventListener('click', toggleProMode);
    bindWizardPrimary();
    $('wizard-angle').addEventListener('input', function () { setPitch(this.value); });
    $('wizard-thrust-range').addEventListener('input', function () { setSimpleThrottle(this.value, true); });
    $('wizard-thrust-minus').addEventListener('click', function () {
      setSimpleThrottle(num(game.cmd.throttle, 0) - 10); sfx('click');
    });
    $('wizard-thrust-plus').addEventListener('click', function () {
      setSimpleThrottle(num(game.cmd.throttle, 0) + 10); sfx('click');
    });
    $('wizard-apply-angle').addEventListener('click', applyRecommendedAngle);
    $('time-buttons').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-scale]');
      if (!b) return;
      game.timeScale = Number(b.getAttribute('data-scale'));
      syncTimeButtons(); sfx('click');
    });
    $('btn-view').addEventListener('click', function () { setView('cockpit'); sfx('click'); });
    $('btn-view-map').addEventListener('click', function () { setView('starmap'); sfx('click'); });
    $('btn-autopilot').addEventListener('click', function () {
      game.autopilot = !game.autopilot;
      if (game.autopilot) { game.cmd.pitch = referencePitchOf(game.sim); }
      updateContextButton(); sfx('click');
    });
    $('btn-auto-brake').addEventListener('click', function () {
      game.autoBrake = !game.autoBrake;
      updateContextButton(); sfx('click');
    });
    $('btn-context').addEventListener('click', function () {
      var action = this.getAttribute('data-action');
      if (action === 'leo') startBurn('tli');
      else if (action === 'loi') startBurn('loi');
      else if (action === 'lunar') {
        // Phase 2 §5.2：没释放着陆器就不许进入动力下降
        if (!game.landerReleased) {
          toast('先释放落月登陆器，再开始动力下降');
          return;
        }
        startLanding();
      }
    });
    // Phase 2 §5.2 释放落月登陆器（裁定 k：物理抛弃末级）
    $('btn-release').addEventListener('click', function () {
      if (game.landerReleased || game.flightPhase !== 'lunar') return;
      if (!releaseLander()) {
        toast('物理内核能力不足 · 拿不到登月舱参数，无法完成分离');
        return;
      }
      game.landerReleased = true;
      sfx('stage');
      toast('登月舱已与末级分离 · 玩家货物留在环月轨道（到站）· ' +
        'LOI 与着陆由同一台舱的两段接力完成（自带推进 2.8 km/s）');
      syncControls();
      renderFlight();
    });

    // 失败卡 / 结算页
    $('btn-failure-retry').addEventListener('click', function () {
      $('overlay-failure').hidden = true;
      game.failCode = null;
      startFlight();
    });
    $('btn-failure-advice').addEventListener('click', applyAdvice);
    $('btn-failure-assembly').addEventListener('click', function () {
      $('overlay-failure').hidden = true;
      game.failCode = null; stopLoop(); refreshAssembly(); showScreen('screen-assembly');
      setAudioPhase('assembly');
    });
    $('btn-failure-replay').addEventListener('click', drawReplay);
    $('btn-result-retry').addEventListener('click', startFlight);
    $('btn-result-assembly').addEventListener('click', function () {
      stopLoop(); refreshAssembly(); showScreen('screen-assembly'); setAudioPhase('assembly');
    });

    document.addEventListener('keydown', function (ev) {
      if (game.screen !== 'screen-flight') return;
      if (ev.key === 'm' || ev.key === 'M') {
        setView(game.view === 'cockpit' ? 'starmap' : 'cockpit');
      } else if (ev.code === 'Space' && game.flightPhase === 'ascent') {
        ev.preventDefault();
        if (game.cmd.throttle > 0) shutdown(); else ignite();
      }
    });
    window.addEventListener('resize', function () {
      if (game.screen === 'screen-flight') drawFlightCanvas();
      if (!$('replay-box').hidden) drawReplay();
      game.dialCache = null;          // 尺寸变了，圆盘要重绘
    });
  }

  /* -------------------------- 9. 对外调试对象 -------------------------- */
  window.GAME_DEBUG = {
    get state() { return game.sim; },
    get phase() { return game.screen + '/' + game.flightPhase; },
    get view() { return game.view; },
    get config() { return { boosters: game.config.boosters, s1: game.config.s1, s2: game.config.s2, s3: game.config.s3, payload: game.config.payload }; },
    get cmd() { return { pitch: game.cmd.pitch, throttle: game.cmd.throttle, retro: !!game.cmd.retro }; },
    get timeScale() { return game.timeScale; },
    get dv() { return game.dvInfo; },
    get prediction() { return game.prediction; },
    get history() { return game.history; },
    get failure() { return game.failCode; },
    get landed() { return game.landed; },
    get autopilot() { return game.autopilot; },
    get autoBrake() { return game.autoBrake; },
    get burn() { return game.burn; },
    get rocketDvLeftMs() { return game.rocketDvLeftMs; },
    get landerPoolMs() { return game.landerPoolMs; },
    get landerStartMs() { return game.landerStartMs; },
    get loiUsedMs() { return game.loiUsedMs; },
    get pendingAdvice() { return game.pendingAdvice; },
    /* ---- Phase 2 新增（只增不改，旧接口语义保持不变） ---- */
    get level() { return game.level; },
    get landerReleased() { return game.landerReleased; },
    get retro() { return !!game.cmd.retro; },
    get corridor() { return game.corridor; },
    get optimal() { return game.optimal; },
    get gateStats() { return game.gateStats; },
    get moonDistance() { return game.moonDistance; },
    setConfig: function (c) {
      if (!c || typeof c !== 'object') { toast('配置无效，已忽略'); return; }
      var boosters = boosterOptions();
      var sizes = sizeOptions();
      var s3s = s3Options();
      var allowed = { boosters: boosters, s1: sizes, s2: sizes, s3: s3s, payload: [null] };
      var next = {
        boosters: game.config.boosters, s1: game.config.s1, s2: game.config.s2,
        s3: game.config.s3 || 'none', payload: num(game.config.payload, DEFAULT_PAYLOAD_T)
      };
      var bad = false;
      Object.keys(c).forEach(function (k) {
        if (!(k in allowed)) return;                 // 未知键静默忽略
        var v = c[k];
        if (k === 'boosters') {
          v = Number(v);
          if (allowed.boosters.indexOf(v) < 0) bad = true;
        } else if (k === 'payload') {
          v = Number(v);
          if (!Number.isFinite(v)) bad = true;
        } else if (allowed[k].indexOf(v) < 0) bad = true;
        if (!bad) next[k] = v;
      });
      // 物理侧若提供 validateConfig，再兜一层校验
      var p = P();
      if (!bad && p && typeof p.validateConfig === 'function') {
        bad = !p.validateConfig(next).valid;
      }
      if (bad || !isValidConfig(next)) { toast('配置无效，已忽略'); return; }
      game.config = next;
      refreshAssembly();
    },
    start: startFlight,
    setMuted: function (v) {
      game.muted = !!v;
      audio('setMuted', game.muted);
      syncMuteUI();
    },
    tick: function (seconds) { simulate(num(seconds, 1)); renderFlight(); },
    setPhase: function (p) { game.flightPhase = p; syncControls(); },
    /* UI 自检钩子（只增不改）：供 prototype/_ui_check.js 直接驱动真实的
     * burnPlan() / tliHohmann() / tliContext() / corridorOf()，
     * 保证自检脚本里的每个数字都来自真实调用，而不是另写一份实现。
     * 只读写状态，不参与任何游戏逻辑。 */
    uiCheck: function (opts) {
      opts = opts || {};
      if (opts.sim) {
        game.sim = Object.assign({}, game.sim || {}, opts.sim);
        if (!game.sim.dvVec) game.sim.dvVec = { x: 0, y: 0 };
      }
      if (typeof opts.dvPoolMs === 'number' && game.sim) game.sim.dvPool = opts.dvPoolMs;
      if (typeof opts.windowOpen === 'boolean') {
        game.window = { open: opts.windowOpen, tLeft: 0, notified: false };
      }
      var hh = tliHohmann();
      var pl = burnPlan('tli');
      var cx = tliContext(pl, hh);
      var corridor = null;
      if (opts.applyHohmann) {
        // 走廊带心实飞：按运行时霍曼解顺行点火后的走廊判定（UI 真实路径 corridorOf）
        var dv = Number.isFinite(hh.km) ? hh.km * 1000 : NaN;
        var origin = { y: num(game.sim.y), vx: num(game.sim.vx), vy: num(game.sim.vy) };
        corridor = corridorOf(origin, { x: dv, y: 0 });
      }
      return {
        hohmannReady: hh.ready,
        hohmannKm: hh.km,
        hohmannMsg: hh.msg,
        eff: pl.eff,
        baseKm: pl.baseKm,
        needKm: pl.needKm,
        needMs: pl.needMs,
        solvable: pl.solvable,
        degraded: pl.degraded,
        availKm: pl.availKm,
        gapKm: pl.gapKm,
        open: pl.open,
        buttonLabel: cx.label,
        buttonEnabled: cx.enabled,
        hintText: cx.text,
        corridor: corridor
      };
    },
    /* 着陆段自检钩子（只增不改）：从「火箭状态 → LOI → 分离 → 动力下降」跑真实链路，
     * 每一步都调 app.js 自己的 releaseLander() / startLanding() / landingTick()，
     * 物理全部走 Physics.stepPhysics。自检脚本不重写任何一份控制律或积分公式。 */
    landingCheck: function (opts) {
      opts = opts || {};
      var p = P();
      if (!p) return { ok: false, reason: '物理内核不可用' };
      /* 自检必须从**干净状态**开始：上一段自检留下的 failCode 会让本段
       *   的 landingTick 循环在第一帧就 break（看起来像「着陆段跑不完」）。 */
      game.failCode = null;
      game.failReason = null;
      game.burn = null;
      game.corridor = null;
      var L = landerParams();
      if (!L) return { ok: false, reason: '物理内核未提供 CONFIG.PARTS.lander' };
      var dt = num(opts.dt, 0.2);
      var maxSteps = num(opts.maxSteps, 80000);
      var cfgIn = opts.config || null;

      /* 1) 火箭初始状态（可选构型） */
      var liftoffMass = null;
      if (cfgIn) {
        if (typeof p.makeCfg !== 'function' || typeof p.createState !== 'function') {
          return { ok: false, reason: '物理内核缺少 makeCfg / createState' };
        }
        var rcfg = p.makeCfg(cfgIn, {});
        var st = p.createState(cfgIn, rcfg);
        if (!st) return { ok: false, reason: '物理内核无法建立该构型的初始状态' };
        game.cfg = rcfg;
        game.sim = st;
        liftoffMass = num(st.m, 0);
      } else if (!game.sim) {
        return { ok: false, reason: '没有可用的物理状态' };
      }
      var s = game.sim;
      var propBefore = {
        lander: num(s.prop && s.prop.lander, 0),
        b: num(s.prop && s.prop.b, 0),
        s1: num(s.prop && s.prop.s1, 0),
        s2: num(s.prop && s.prop.s2, 0),
        s3: num(s.prop && s.prop.s3, 0)
      };

      /* 2) LOI：活动级切到登月舱，推进剂取自 state.prop.lander（裁定 k） */
      var loi = null;
      if (opts.loi !== false) {
        var lc = landerCfg();
        if (!lc) return { ok: false, reason: '物理内核无法构造登月舱 cfg' };
        game.loiCfg = lc;
        s.stage = 0;
        if (!s.prop) s.prop = { b: 0, s1: 0, s2: 0, s3: 0 };
        s.prop.lander = L.prop;
        var mBeforeLoi = num(s.m, 0);
        var cmdLoi = { pitch: 0, throttle: 100, retro: true };
        var steps = num(opts.loiSteps, 10);
        for (var i = 0; i < steps; i++) p.stepPhysics(s, cmdLoi, lc, dt);
        loi = {
          massBefore: mBeforeLoi,
          massAfter: num(s.m, 0),
          lander: num(s.prop.lander, 0),
          b: num(s.prop.b, 0), s1: num(s.prop.s1, 0),
          s2: num(s.prop.s2, 0), s3: num(s.prop.s3, 0)
        };
      }

      /* 3) 分离 = 物理抛弃末级 */
      var released = releaseLander();
      var massAfterRelease = num(s.m, 0);
      var propAfterRelease = {
        lander: num(s.prop && s.prop.lander, 0),
        b: num(s.prop && s.prop.b, 0), s1: num(s.prop && s.prop.s1, 0),
        s2: num(s.prop && s.prop.s2, 0), s3: num(s.prop && s.prop.s3, 0)
      };

      /* 4) 动力下降 */
      game.landed = false;
      game.landingStarted = false;
      game.flightPhase = 'lunar';
      game.autoBrake = true;
      game.landingSelfCheck = { done: false, touchdown: null, failed: null, steps: 0 };
      s.dvPool = num(opts.poolMs, (thresholds().loi + thresholds().landing) * 1000);
      startLanding();
      var guard = 0;
      while (!game.landingSelfCheck.done && guard++ < maxSteps) {
        landingTick(dt, p);
        game.landingSelfCheck.steps++;
        if (game.failCode) { game.landingSelfCheck.failed = game.failCode; break; }
      }
      var sc = game.landingSelfCheck;
      game.landingSelfCheck = null;
      game.autoBrake = false;
      return {
        ok: true,
        landerTotalKg: L.dry + L.prop,
        landerDryKg: L.dry,
        landerPropKg: L.prop,
        liftoffMass: liftoffMass,
        loi: loi,
        propBefore: propBefore,
        released: released,
        massAfterRelease: massAfterRelease,
        propAfterRelease: propAfterRelease,
        touchdown: sc.touchdown,
        failed: sc.failed,
        propLeft: sc.propLeft,
        massLeft: sc.massLeft,
        poolLeftMs: sc.poolLeftMs,
        steps: sc.steps
      };
    },
    /* 装配页读数自检钩子：两档运力 + 登月舱段 + 最轻可行构型 + 默认载荷 */
    assemblyCheck: function (opts) {
      opts = opts || {};
      var T = thresholds();
      if (opts.config) {
        game.config = {
          boosters: Number(opts.config.boosters), s1: opts.config.s1, s2: opts.config.s2,
          s3: opts.config.s3 || 'none', payload: num(opts.config.payload, DEFAULT_PAYLOAD_T)
        };
        refreshAssembly();
      }
      var L = landerParams();
      return {
        defaultPayloadT: DEFAULT_PAYLOAD_T,
        gates: { orbit: T.orbit, cislunar: T.cislunar, loi: T.loi, landing: T.landing },
        config: Object.assign({}, game.config),
        landerTotalT: landerTotalT(),
        landerDryT: L ? L.dry / 1000 : null,
        landerPropT: L ? L.prop / 1000 : null,
        capLeo: capacityOf(T.orbit),
        capTli: capacityOf(T.cislunar),
        capLoiKm: T.loi + T.landing,
        optimal: game.optimal,
        liftoffMass: num(game.dvInfo && game.dvInfo.liftoffMass, 0),
        totalDv: num(game.dvInfo && game.dvInfo.totalDv, 0),
        landerNote: elText('lander-payload-note'),
        optimalNote: elText('optimal-note'),
        banner: elText('overweight-banner'),
        verdict: elText('dv-verdict'),
        capLeoText: elText('cap-leo-value') + ' / ' + elText('cap-leo-status'),
        capTliText: elText('cap-tli-value') + ' / ' + elText('cap-tli-status'),
        capLoiText: elText('cap-loi-value') + ' / ' + elText('cap-loi-status')
      };
    },
    /* TLI 点火自检钩子（只增不改）：直接调真实的 startBurn('tli')，
     * 用来验「第一次点 TLI 就能点火成功」「默认 pitch = 0」「dvVec 已前置清零」。 */
    tliIgnitionCheck: function (opts) {
      opts = opts || {};
      var p = P();
      if (!p) return { ok: false, reason: '物理内核不可用' };
      game.sim = Object.assign({}, game.sim || {}, opts.sim || {});
      if (!game.sim.dvVec) game.sim.dvVec = { x: 0, y: 0 };
      game.sim.dvPool = num(opts.dvPoolMs, 3700e3);
      game.window = { open: opts.windowOpen !== false, tLeft: 0, notified: false };
      game.burn = null;
      game.flightPhase = 'leo';
      game.landerReleased = false;
      game.failCode = null;
      game.failReason = null;
      game.cmd = { pitch: 90, throttle: 0, retro: false };
      game.lastThrottle = 100;
      game.tliOrigin = null;
      game.tliHohmannKm = null;
      game.corridor = null;
      game.adviceTliPitch = null;
      /* 构型入参两种写法都收（向后兼容）：扁平的 opts.boosters/s1/s2/s3/payload
       *   与整体式 opts.config —— 后者更好读，且不改变旧调用方的行为。 */
      var cfgIn = opts.config || {};
      game.config = {
        boosters: num(opts.boosters != null ? opts.boosters : cfgIn.boosters, 2),
        s1: opts.s1 || cfgIn.s1 || 'S',
        s2: opts.s2 || cfgIn.s2 || 'L',
        s3: opts.s3 || cfgIn.s3 || 'M',
        payload: num(opts.payload != null ? opts.payload : cfgIn.payload, DEFAULT_PAYLOAD_T)
      };
      startBurn('tli');
      syncControls();
      return {
        ok: !!game.burn,
        pitch: game.cmd.pitch,
        retro: !!game.cmd.retro,
        retroDisabled: !!$('btn-retro').disabled,
        need: game.burn ? game.burn.need : null,
        baseKm: game.burn ? game.burn.plan.baseKm : null,
        eff: game.burn ? game.burn.eff : null,
        tliOrigin: game.tliOrigin ? Object.assign({}, game.tliOrigin) : null,
        dvVec: game.sim.dvVec ? Object.assign({}, game.sim.dvVec) : null,
        failCode: game.failCode,
        hohmannKm: game.tliHohmannKm
      };
    },
    /* 主线任务自检钩子（只增不改 · 新增）：跑**真实**的「上升 → 入轨 → 窗口内 TLI 点火
     *   → 燃烧 → 走廊判定」全链路，每一步都调 app.js 自己的 physicsTick()，
     *   物理全部走 Physics.stepPhysics / classify / checkCorridor。
     *   用途：钉死验收硬标准「TLI 切向点火后走廊偏移 |offset| ≤ 1%」——
     *   这一条依赖末帧收油门（throttle taper），必须用**真实燃烧循环**才能验出来。 */
    missionCheck: function (opts) {
      opts = opts || {};
      var p = P();
      if (!p) return { ok: false, reason: '物理内核不可用' };
      game.failCode = null;
      game.failReason = null;
      game.burn = null;
      game.corridor = null;
      game.landingStarted = false;
      game.landed = false;
      var cfgIn = opts.config || { boosters: 2, s1: 'M', s2: 'L', s3: 'M', payload: DEFAULT_PAYLOAD_T };
      game.config = {
        boosters: num(cfgIn.boosters, 2), s1: cfgIn.s1 || 'M', s2: cfgIn.s2 || 'L',
        s3: cfgIn.s3 || 'M', payload: num(cfgIn.payload, DEFAULT_PAYLOAD_T)
      };
      if (typeof p.calcDeltaV === 'function') {
        var dv = p.calcDeltaV(game.config);
        if (dv) game.dvInfo = dv;
      }
      game.totalDvMs = num(game.dvInfo && game.dvInfo.totalDv, 0) * 1000;
      game.cfg = (typeof p.makeCfg === 'function') ? p.makeCfg(game.config, {}) : {};
      game.sim = p.createState(game.config, game.cfg) || {};
      game.sim.dvPool = game.totalDvMs;
      game.sim.events = Array.isArray(game.sim.events) ? game.sim.events : [];
      game.flightPhase = 'ascent';
      game.cmd = { pitch: 90, throttle: 100, retro: false };
      game.lastThrottle = 100;
      game.ignitionDone = true;
      game.autopilot = true;

      /* --- 1) 上升段（真实 physicsTick：guidance 的 pitch + throttle） --- */
      var dt = num(opts.dt, 0.5);
      var steps = 0;
      var orbit = null;
      while (game.flightPhase === 'ascent' && steps++ < num(opts.maxSteps, 4000)) {
        physicsTick(dt);
        if (game.failCode) break;
      }
      var ascent = {
        phase: game.flightPhase,
        t: num(game.sim && game.sim.t, 0),
        y: num(game.sim && game.sim.y, 0),
        v: speed(game.sim || {}),
        poolLeftKm: num(game.sim && game.sim.dvPool, 0) / 1000,
        cutoff: !!game.guidanceCutoff,
        failCode: game.failCode
      };
      if (game.flightPhase !== 'leo') {
        return { ok: false, reason: '未入轨（phase=' + game.flightPhase + '）', ascent: ascent };
      }
      /* --- 2) 窗口内点 TLI --- */
      game.window = { open: true, tLeft: 0, notified: false };
      startBurn('tli');
      if (!game.burn) {
        return { ok: false, reason: 'TLI 点火失败（failCode=' + game.failCode + '）', ascent: ascent };
      }
      var need = game.burn.need;
      var burnRef = game.burn;          // finishBurn 只把 game.burn 置空，不改对象本身
      /* --- 3) 燃烧段（真实 physicsTick：含末帧 throttle taper） --- */
      var bsteps = 0;
      while (game.burn && bsteps++ < num(opts.burnSteps, 20000)) {
        physicsTick(dt);
        if (game.failCode) break;
      }
      var cor = game.corridor;
      return {
        ok: !game.failCode,
        ascent: ascent,
        need: need,
        spent: burnRef ? num(burnRef.spent, 0) : null,
        tanSpent: burnRef ? num(burnRef.tanSpent, 0) : null,
        tapered: burnRef ? !!burnRef.tapered : false,
        burnSteps: bsteps,
        dvVec: game.sim && game.sim.dvVec ? Object.assign({}, game.sim.dvVec) : null,
        corridor: cor ? {
          ok: cor.ok, offset: cor.offset, offsetPct: cor.offsetPct,
          rApo: cor.rApo, rPeri: cor.rPeri, periAlt: cor.periAlt, reason: cor.reason
        } : null,
        failCode: game.failCode
      };
    },
    /* 失败建议自检钩子（只增不改）：跑真实的 applyAdvice()，
     * 用来验「起飞俯仰角 pitch」与「TLI 点火方向 tliPitch」是两个字段。 */
    adviceCheck: function (code) {
      game.cmd.pitch = 12;                       // 模拟失败瞬间的俯仰角
      game.config = {
        boosters: 2, s1: 'S', s2: 'L', s3: 'M', payload: DEFAULT_PAYLOAD_T
      };
      game.gateStats = { orbitDvErr: null, tliUsedKm: null, loiUsedKm: null, touchdown: null };
      applyAdvice();
      var a = game.pendingAdvice;
      return {
        ok: !!a,
        pitch: a ? a.pitch : null,
        tliPitch: a ? a.tliPitch : null,
        config: a ? a.config : null,
        autopilot: a ? a.autopilot : null
      };
    },
    /* 评级基准自检钩子（只增不改）：走 succeed() 用的同一个 ratingGateDvFor()。 */
    ratingCheck: function (opts) {
      opts = opts || {};
      var gateDv = ratingGateDvFor(opts.level);
      var payload = num(opts.payload, DEFAULT_PAYLOAD_T);
      var opt = optimalConfigFor(payload, gateDv);
      return {
        ok: !!opt,
        level: clamp(num(opts.level, 3), 1, 3),
        gateDv: gateDv,
        optMass: opt ? num(opt.liftoffMass, 0) : null,
        optConfig: opt ? opt.config : null
      };
    },
    /* 实飞口径自检钩子（只增不改）：暴露参考飞法预演 + 运行时霍曼解的真实账。 */
    realFlightCheck: function (opts) {
      opts = opts || {};
      var cfg = opts.config || game.config;
      var payload = num(opts.payload, num(opts.config && opts.config.payload,
        num(game.config.payload, DEFAULT_PAYLOAD_T)));
      game.config = {
        boosters: Number(cfg.boosters), s1: cfg.s1, s2: cfg.s2,
        s3: cfg.s3 || 'none', payload: payload
      };
      refreshAssembly();
      var real = realFlightNeed(game.config);
      var optReal = optimalConfigReal(payload);
      var optAnchor = optimalConfigFor(payload, thresholds().cislunar);
      return {
        real: real,
        optimalReal: optReal ? {
          config: optReal.config, liftoffMass: num(optReal.liftoffMass, 0),
          totalDv: num(optReal.totalDv, 0), realGateKm: optReal.realGateKm,
          realFlight: optReal.realFlight
        } : null,
        optimalAnchor: optAnchor ? {
          config: optAnchor.config, liftoffMass: num(optAnchor.liftoffMass, 0),
          totalDv: num(optAnchor.totalDv, 0)
        } : null,
        verdict: $('dv-verdict').textContent,
        optimalNote: elText('optimal-note')
      };
    }
  };

  /* -------------------------- 10. 启动 -------------------------- */
  buildStars();
  bind();
  /* 默认构型由物理内核按「默认载荷 + L2 关口」求解（§13.17.5）——
   *   关口改成 10.0 / 13.1 之后，写死的构型会让默认载荷被 F9 拦下（开箱即死）。 */
  game.config = resolveDefaultConfig();
  refreshAssembly();
  noticeOnTitle();
  audio('init');
})();
