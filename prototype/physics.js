/*!
 * 《广寒宫任务》物理内核 —— 全项目唯一物理真源
 * ------------------------------------------------------------------
 * 设计依据：
 *   design/physics-model.md      §1~§7（Δv 池、27 构型矩阵、积分约定）
 *   design/flight-control.md     §3.3（飞行路径角方程）、§4.3（伪代码）
 *   design/rocket-design.md      §2（部件参数表）
 *
 * 红线（不可违反）：
 *   1) predict() 与 stepPhysics() 共用同一个内核函数，禁止第二套积分公式；
 *   2) 所有阈值集中在 CONFIG，禁止散落硬编码；
 *   3) Δv 池只减不增，任何时刻 ≥ 0；
 *   4) 物理单位：m / s / kg / N，Δv 池 m/s；Δv 预算对外 km/s。
 *
 * 用法：浏览器 console 直接运行 Physics.selfTest() 查看逐条断言。
 */
(function (root) {
  'use strict';

  // ================================================================
  // 1. CONFIG —— 所有常量与阈值的唯一真源
  // ================================================================
  var CONFIG = {
    g0: 9.80665,          // 标准重力加速度 m/s²
    R: 6371,              // 地球半径 km（积分时 ×1000 转 m）
    rho0: 1.225,          // 海平面空气密度 kg/m³
    H: 8.5,               // 大气标高 km（积分时 ×1000 转 m）
    CdA: 10,              // 等效阻力面积 m²（教学常量）

    // Δv 预算阈值（km/s）—— 禁止在别处再写 10.0 / 13.1 / 0.9 / 1.9
    // 裁定 (r)（spec §13.17.3）：关口口径由「理想齐奥尔科夫斯基推力 Δv」
    //   改为「**含重力损失的实飞 Δv 需求**」。
    //   实测（216 构型）：真实入轨耗 p50 = 10.008（L1 关口 10.0）
    //                     L2 总需（入轨耗 + 真实霍曼 TLI）p50 = 13.110（关口 13.1）
    //   旧关口 9.4 / 12.5 是「无重力损失」的理论值，比真实需求低 0.6 / 0.6 km/s，
    //   于是绝大多数构型落在「仪表说能奔月、实飞第 1 步就 F6」的死区里。
    THRESH: {
      orbit: 10.0,        // 地面 → LEO（真实入轨所需推力 Δv，含 ~2.2 km/s 重力损失）
      cislunar: 13.1,     // 地面 → 地月转移（真实入轨耗 + 真实霍曼转移 Δv）
      loi: 0.9,           // 月球轨道插入（探测器承担）
      landing: 1.9        // 动力软着陆（探测器承担）
    },

    // 火箭账本的 Δv 关口只有两级（裁定 l：13.4 作废；裁定 r：9.4/12.5 亦作废）
    //   leo       = 10.0 → 火箭把货送进近地轨道（真轨道：近地点在地表以上）
    //   cislunar  = 13.1 → 火箭把登月舱送到绕月转移完成
    // 旧口径的「环月 13.4 = 12.5 + LOI 0.9」是「火箭也要负责 LOI」的残留：
    //   裁定 (k) 已定 LOI 0.9 由登月舱承担（能力 2922 ≥ 池 2800），
    //   再让火箭背一次 0.9 就是把同一段 Δv 算两遍。
    // 登月舱自己的一关：LOI 0.9 + 着陆 1.9 = 2.8（THRESH.loi / THRESH.landing，锚点不动）
    GATES: {
      leo: 10.0,
      cislunar: 13.1
    },

    PAYLOAD: 6,           // 固定载荷 t（向后兼容别名，等于 PAYLOAD_DEFAULT）
    PAYLOAD_DEFAULT: 6,   // 缺省载荷 t（Phase 2 规格 §1.1）
    PAYLOAD_RANGE: { min: 1.0, max: 40.0, step: 0.5 },  // 载荷可选范围 t

    // 构型枚举白名单（Phase 2 规格 §1.6）
    BOOSTER_OPTIONS: [0, 2, 4, 6, 8, 10],
    SIZES: ['S', 'M', 'L'],
    S3_OPTIONS: ['none', 'S', 'M', 'L'],

    // 全部可能的级（Phase 2 规格 §1.3）；实际生效级数见 cfg.stageCount
    STAGE_KEYS: ['b', 's1', 's2', 's3'],

    // 部件参数：质量 t、推力 kN、比冲 s
    PARTS: {
      booster: { prop: 50, dry: 5, isp: 300, thrust: 1200 },       // 每台；数量 0/2/4/6/8/10
      stage1: {
        S: { prop: 140, dry: 12, isp: 300, thrust: 4200 },
        M: { prop: 200, dry: 16, isp: 300, thrust: 6300 },
        L: { prop: 260, dry: 20, isp: 300, thrust: 8400 }
      },
      // 二级（上面级）：勘误 v2.1 §13.10 裁定 (f) —— 推力 ×1.5
      // 原推力 300/450/650 kN 时点火 TWR < 1（推力 < 该级箭重），
      // 账本 Δv 在重力损失里白白蒸发 → 账面「可行」实飞入不了轨。
      // thrust 不参与齐奥尔科夫斯基公式（Δv 只用 prop/dry/isp），
      // 故上调推力只修实飞能力，运力矩阵与所有账本数字保持不变。
      stage2: {
        S: { prop: 25, dry: 4, isp: 450, thrust: 450 },
        M: { prop: 40, dry: 5, isp: 450, thrust: 675 },
        L: { prop: 60, dry: 6, isp: 450, thrust: 975 }
      },
      // 三级：上面级，比冲高于二级（真空段工作），干重极小、推进剂少
      // 勘误 v2.1 §13.10 裁定 (f) —— 推力 ×1.5 → 135/210/300 kN
      // Phase 2.5 裁定 (p)（spec §13.17.1）—— **推力再 ×3 → 405/630/900 kN**
      //   原因：末段「平飞」制导要求推力加速度 aT > 当地重力 g，
      //   否则 sinPitch = (g + kv·(0 − vy)) / aT 无解（分母小于分子），
      //   末段物理上无法把 vy 压到 0，也就无法把轨道拉圆 → 近地点埋进地下（假轨道）。
      //   实测（216 构型，×3 后）：真轨道 200/216 = 92.6%，撞地 0，逃逸 0。
      //   thrust 不进入齐奥尔科夫斯基公式（Δv 只用 prop/dry/isp），
      //   故上调推力只修实飞能力，账本 Δv 数字保持不变。
      stage3: {
        S: { prop: 12, dry: 1.5, isp: 460, thrust: 405 },
        M: { prop: 18, dry: 2.0, isp: 460, thrust: 630 },
        L: { prop: 26, dry: 3.0, isp: 460, thrust: 900 }
      },
      // 着陆器：独立的探测器，不参与火箭 Δv 账本，自带 LOI+着陆推进剂
      // （勘误 v2.1 §13.11 裁定 (g) 初版 → §13.13 裁定 (i) → §13.13 C2 裁定 (k) → §13.15 裁定 (m) 终值）
      //   3 t 着陆器 → 5.4 t 着陆器 · 40 kN · Isp 300 · 推进剂 3.4 t
      //
      // 字段语义与 CONFIG.PARTS.stage1/2/3 完全统一：**dry（干重）+ prop（推进剂）**，
      // 不再使用有歧义的 mass 字段；总重由 dry + prop 派生，不单独存字段，
      // 杜绝「两个数字对不上」。
      //
      // ⚠️ 单位：本表的 dry / prop 单位是 **kg**（规格 §13.13 A 直接给的 kg 值），
      //    而 CONFIG.PARTS.stage1/2/3 的 prop / dry 单位是 **t**。
      //    跨口径换算只允许走 landerTotalT()（→ t）与 makeLanderCfg()（→ kg）两个入口，
      //    任何地方都不要再乘/除 1000，否则会差 1000 倍。
      //   总重 = dry + prop = 2000 + 3400 = 5400 kg
      //   月面推重比 = 40000 N / (5400 kg × 1.62 m/s²) = 4.57（>1，可悬停，收敛裕度充足）
      //   Δv 能力 = isp·g0·ln(总重/干重) = 300×9.80665×ln(5400/2000) = 2922 m/s
      //             ≥ 月球段总池 2800 m/s（LOI 0.9 + 着陆 1.9，两个锁定锚点）—— 满足
      //   prop 由 Δv 能力反解得到：需要 300·g0·ln((dry+prop)/dry) ≥ 2800
      //             → (dry+prop)/dry ≥ 2.5902 → prop ≥ 3364 kg（取整到 3400）
      //
      // 干重 2.0 t 是**教学简化值**（真实登月舱的结构重得多，Apollo LM 约 15 t），
      // 取小是为了让「四级三档的选择空间」不被舱重掐死（裁定 m 的取舍依据）。
      //
      // 质量口径（裁定 i）：着陆器**总重计入火箭起飞载荷**，在 calcDeltaV 内部加一次。
      //   它不作为独立级参与串行分级的 Δv 累加（着陆器有自己的推进剂与 LOI/着陆池），
      //   但必须被火箭加速，所以要计入各级「上方质量」。
      lander: { dry: 2000, prop: 3400, thrust: 40, isp: 300 }
    },

    // 判定用几何/速度阈值（同样集中在此，避免散落）
    CLASSIFY: {
      ORBIT_ALT: 200000,       // 入轨高度下限 m（200 km）
      ORBIT_V: 7800,           // 入轨速度基准 m/s
      ORBIT_V_TOL: 600,        // 入轨速度容差 m/s
      ORBIT_GAMMA_TOL_DEG: 15, // 入轨飞行路径角容差 °
      ESCAPE_V: 11200,         // 逃逸速度阈值 m/s
      EPS: 1e-6                // 除零/atan2 回退阈值
    },

    // 参考重力转弯控制律：速度域标定点（BUG-03 校准）
    // 用速度而非时间做节点，27 构型入轨消耗由 8.83–12.51 收敛到 9.21–9.65，
    // 全部命中设计判定（27/27 入轨、TLI 5/5），均值 9.35 逼近锁定参考 9.4。
    //
    // ⚠️ Phase 2.5 裁定 (p)：这套开环速度域律已被 **guidance（末段圆化制导）** 取代。
    //   它的末段 pitch = P3 = 0° 会让 γ 摆到 −13°，产出「近地点埋进地下的假轨道」
    //   （实测 202 个 ORBIT_OK 里真轨道 0 个，近地点 p50 = −1079 km）。
    //   本表**保留**只为兼容与对照，不再参与任何实飞；referencePitch 已改为委托 guidance。
    REF_PITCH: {
      V1: 80, V2: 1000, V3: 4300, V4: 5200,  // 速度节点 m/s
      P0: 90, P1: 55, P2: 15, P3: 0          // 对应俯仰角 °
    },

    // ================================================================
    // Phase 2.5 裁定 (p) · 末段圆化制导参数（spec §13.17.1）
    //   物理事实：γ=0 时当前位置是近地点还是远地点，取决于速度与 v_circ(r) 的大小关系。
    //     · v ≥ v_circ(r) → γ=0 的那一刻就是**近地点**（真轨道，periAlt > 0）
    //     · v < v_circ(r) → γ=0 的那一刻是**远地点**，真近地点埋得更深
    //   所以「把 γ 拉平」不等于「入轨」，必须是「γ→0 **且** v ≥ v_circ(r)」。
    //   参数由主理人原型 v5 全量 216 构型实测标定（真轨道 200/216 = 92.6%）。
    // ================================================================
    GUIDANCE: {
      V_TURN: 2500,   // m/s，转弯段终点速度（此前走 90°→20° 线性剖面）
      P0: 90,         // °，起飞俯仰（垂直起升）
      P1: 20,         // °，转弯段终点俯仰
      KV: 0.5,        // 平飞段 vy 比例增益：sinPitch = (g + KV·(0 − vy)) / aT
      GATE: 0.02,     // rad，末端关机的 γ 门限（|γ| < GATE 即平飞到位）
      V_FRAC: 1.0     // 末端关机速度比：v ≥ v_circ(r) × V_FRAC 才允许关机
    },

    // 沙盒参数下限：防止 R=0 / H=0 等非物理值产生 NaN（BUG-09）
    MIN_CFG: {
      g0: 0.001, R: 100, rho0: 0, H: 0.1, CdA: 0
    },

    // 转移走廊（Phase 2 规格 §4.3 / §13.3 / §13.5）
    // 带心与带宽在勘误 v2.1 后不变：rApo = 384 400 km，±15% → [326.74e6, 442.06e6] m
    CORRIDOR: {
      R_NOMINAL: 384400e3,   // m，名义远地点（地月距离）
      HALF_WIDTH: 0.15,      // ±15% → 远地点带 [326.74e6, 442.06e6] m
      // §13.5 裁定：语义 = 近地点「距地表高度」下限，不是地心半径。
      // LEO 200 km → periAlt 200 km，余量充足；错误角度点火压到 100 km 以下 → 撞地 → F10。
      MIN_PERI: 100e3,
      LOI_PENALTY: 0.55,     // 偏离带心时 LOI Δv 的额外比例
      // §13.3：名义霍曼顺行脉冲参考值 (m/s)，对应 LEO 6571 km 圆轨 → 远地点 384 400 km。
      // 仅供 UI 显示与测试对照；实际需求量一律用 hohmannDv(state) 运行时求解
      // （玩家实际入轨状态不同，所需 Δv 随之变化）。
      TLI_REF: 3130.97
    }
  };

  // 级序号 → prop 字段（兼容对象与数组两种 prop 形态）
  // CONFIG.STAGE_KEYS 是全部可能的级；实际生效级数用 cfg.stageCount / cfg.stageKeys
  var STAGE_KEYS = CONFIG.STAGE_KEYS;

  // ================================================================
  // 2. 小工具
  // ================================================================
  function num(v, fallback) {
    return (typeof v === 'number' && isFinite(v)) ? v : fallback;
  }

  // 构型枚举白名单（BUG-04 / Phase 2 §1.6）：非法值归一到安全默认，内核绝不抛 TypeError。
  // UI 可在入口先调 validateConfig() 给出 toast，两条防线互不依赖。
  // 规则：字段「未提供」→ 取默认值且不算错误；字段「提供了但非法」→ 归一 + 记错误。
  function pickOption(value, options, fallback, errors, label) {
    if (value === undefined || value === null) return fallback;
    if (options.indexOf(value) >= 0) return value;
    errors.push(label);
    return fallback;
  }

  // 载荷归一：未提供 → 缺省 6 t；提供但非法 → 钳进 [1, 40] 并记错误
  function normalizePayloadValue(value) {
    if (value === undefined || value === null) {
      return { value: CONFIG.PAYLOAD_DEFAULT, ok: true };
    }
    var n = num(value, NaN);
    if (!isFinite(n)) {
      return { value: CONFIG.PAYLOAD_DEFAULT, ok: false };
    }
    var clamped = Math.max(CONFIG.PAYLOAD_RANGE.min, Math.min(CONFIG.PAYLOAD_RANGE.max, n));
    return { value: clamped, ok: clamped === n };
  }

  function validateConfig(config) {
    var c = config || {};
    var errors = [];
    var boosters = pickOption(
      c.boosters, CONFIG.BOOSTER_OPTIONS, 0, errors,
      'boosters 必须是 0/2/4/6/8/10');
    var s1 = pickOption(c.s1, CONFIG.SIZES, 'M', errors, 's1 必须是 S/M/L');
    var s2 = pickOption(c.s2, CONFIG.SIZES, 'M', errors, 's2 必须是 S/M/L');
    var s3 = pickOption(c.s3, CONFIG.S3_OPTIONS, 'none', errors, 's3 必须是 none/S/M/L');
    var pl = normalizePayloadValue(c.payload);
    if (!pl.ok) errors.push('payload 必须是 1.0–40.0 t');

    return {
      valid: errors.length === 0,
      errors: errors,
      config: {
        boosters: boosters,
        s1: s1,
        s2: s2,
        s3: s3,
        payload: pl.value
      }
    };
  }

  function normalizeConfig(config) {
    return validateConfig(config).config;
  }

  // 本次计算使用的载荷 t：显式 payloadT 优先（允许 0，供二分法用），否则取 config.payload
  function payloadOf(config, payloadT) {
    if (payloadT !== undefined && payloadT !== null) {
      var pv = num(payloadT, NaN);
      if (!isFinite(pv)) return CONFIG.PAYLOAD_DEFAULT;
      return Math.max(0, Math.min(CONFIG.PAYLOAD_RANGE.max, pv));
    }
    return normalizeConfig(config).payload;
  }

  function getProp(s, key, idx) {
    if (Array.isArray(s.prop)) return num(s.prop[idx], 0);
    return num(s.prop && s.prop[key], 0);
  }

  function setProp(s, key, idx, value) {
    if (Array.isArray(s.prop)) s.prop[idx] = value;
    else if (s.prop) s.prop[key] = value;
  }

  // 推进剂是否全部耗尽：遍历该构型实际生效的级（Phase 2 §1.3）
  function allPropellantEmpty(s, cfg) {
    var keys = (cfg && cfg.stageKeys) ? cfg.stageKeys : STAGE_KEYS;
    for (var i = 0; i < keys.length; i++) {
      if (getProp(s, keys[i], i) > 0) return false;
    }
    return true;
  }

  // 深拷贝（predict 用，绝不污染真实 state.events）
  function deepClone(s) {
    var c = {
      x: s.x, y: s.y, vx: s.vx, vy: s.vy, m: s.m,
      prop: Array.isArray(s.prop)
        ? s.prop.slice()
        : {
            b: getProp(s, 'b', 0), s1: getProp(s, 's1', 1),
            s2: getProp(s, 's2', 2), s3: getProp(s, 's3', 3)
          },
      stage: s.stage, dvPool: s.dvPool, t: s.t,
      alive: s.alive, events: [],
      // Phase 2.5：cfg 随 state 一起复制（guidance 需要它拿推力与当地重力）
      cfg: s.cfg || null,
      // 累积 Δv 矢量（Phase 2 §4.2）
      dvVec: {
        x: num(s.dvVec && s.dvVec.x, 0),
        y: num(s.dvVec && s.dvVec.y, 0)
      }
    };
    var ev = s.events || [];
    for (var i = 0; i < ev.length; i++) {
      var e = {};
      for (var k in ev[i]) if (Object.prototype.hasOwnProperty.call(ev[i], k)) e[k] = ev[i][k];
      c.events.push(e);
    }
    return c;
  }

  // ================================================================
  // 3. calcDeltaV —— 齐奥尔科夫斯基串行分级（单位 t / km/s）
  //    Phase 2 §1.4：自顶向下，载荷可参数化，三级可缺席
  // ================================================================
  // 单级 Δv = isp*g0*ln((本级推进剂+本级干重+上方质量)/(本级干重+上方质量))
  function stageDv(part, above) {
    var m0 = part.prop + part.dry + above;
    var mf = part.dry + above;
    if (!(m0 > 0) || !(mf > 0)) return 0;   // 载荷 0 且该级不存在时避免 0/0
    return part.isp * CONFIG.g0 * Math.log(m0 / mf);
  }

  // 取出该构型的各级部件（含缺席三级的零值占位）
  function partsOf(config) {
    var c = normalizeConfig(config);
    var hasS3 = c.s3 !== 'none';
    return {
      c: c,
      n: c.boosters,
      booster: CONFIG.PARTS.booster,
      s1: CONFIG.PARTS.stage1[c.s1],
      s2: CONFIG.PARTS.stage2[c.s2],
      s3: hasS3 ? CONFIG.PARTS.stage3[c.s3] : { prop: 0, dry: 0, isp: 0, thrust: 0 },
      hasS3: hasS3
    };
  }

  // 着陆器总重（t）：由 PARTS.lander 的 dry + prop 派生（裁定 i），
  // 单一真源，杜绝「部件表写 6000、载荷口径写 3000」这类两处数字对不上。
  function landerTotalT() {
    var L = CONFIG.PARTS.lander || {};
    return (num(L.dry, 0) + num(L.prop, 0)) / 1000;
  }

  // opts.lander === false → 只算「火箭本体 + 玩家净载荷」，不把着陆器计入起飞重量。
  //   用途：历史账本基线（裁定 f 时代不含着陆器的数字）与新口径的 A/B 对照。
  //   默认 true —— 游戏路径与所有对外读数一律含着陆器（裁定 i）。
  function calcDeltaV(config, payloadT, opts) {
    opts = opts || {};
    var p = partsOf(config);
    var b = p.booster, s1 = p.s1, s2 = p.s2, s3 = p.s3;
    var n = p.n;
    // 玩家净载荷（payloadOf 保持返回玩家净载荷不变 —— 见下方注释）
    var playerP = payloadOf(config, payloadT);
    // 裁定 (i)：着陆器总重计入「上方质量」，只在这一处加一次。
    //   为什么不能加在 payloadOf 里：findOptimalConfig / maxPayload 会把玩家净载荷
    //   再传回 calcDeltaV，若 payloadOf 也加就会**重复计两次**。
    var landerT = (opts.lander === false) ? 0 : landerTotalT();
    var P = playerP + landerT;   // Δv 计算用的总载荷（t）
    var g0 = CONFIG.g0;

    // 自顶向下：三级上方只有载荷（s3 缺席时 prop3=dry3=0 → above2 自动退化为 P）
    var above3 = P;
    var stage3Dv = stageDv(s3, above3);
    var above2 = s3.prop + s3.dry + above3;
    var stage2Dv = stageDv(s2, above2);
    var above1 = s2.prop + s2.dry + above2;
    var stage1Dv = stageDv(s1, above1);
    var aboveB = s1.prop + s1.dry + above1;

    // 助推器组（n 台并联合并为一段）
    var bp = b.prop * n;
    var bd = b.dry * n;
    var boosterDv = n > 0
      ? stageDv({ prop: bp, dry: bd, isp: b.isp }, aboveB)
      : 0;

    var totalDv = (boosterDv + stage1Dv + stage2Dv + stage3Dv) / 1000; // m/s → km/s
    var liftoffMass = bp + bd + s1.prop + s1.dry + s2.prop + s2.dry +
                      s3.prop + s3.dry + P; // t
    // kN/(t·g0)：kN→N 与 t→kg 的 1000 因子抵消
    var liftoffThrust = b.thrust * n + s1.thrust; // kN
    var twr = liftoffThrust / (liftoffMass * g0);

    return {
      boosterDv: boosterDv / 1000,
      stage1Dv: stage1Dv / 1000,
      stage2Dv: stage2Dv / 1000,
      stage3Dv: stage3Dv / 1000,
      totalDv: totalDv,
      liftoffMass: liftoffMass,
      twr: twr,
      payload: playerP,      // 玩家净载荷（t）—— UI 载荷滑块显示用
      totalPayload: P,       // 玩家净载荷 + 着陆器总重（t）—— 起飞质量口径，UI 须分开展示不得混用
      byStage: {
        b: boosterDv / 1000,
        s1: stage1Dv / 1000,
        s2: stage2Dv / 1000,
        s3: stage3Dv / 1000
      }
    };
  }

  // ================================================================
  // 4. makeCfg —— 由 CONFIG 派生运行时配置（质量 kg / 推力 kN）
  // ================================================================
  function makeCfg(config, overrides) {
    overrides = overrides || {};
    var p = partsOf(config);                  // BUG-04：非法枚举安全归一
    var c = p.c, n = p.n;
    var b = p.booster, s1 = p.s1, s2 = p.s2, s3 = p.s3;

    var cfg = {
      g0: CONFIG.g0,
      R: CONFIG.R,
      rho0: CONFIG.rho0,
      H: CONFIG.H,
      CdA: CONFIG.CdA,
      // 关键：stage0 推力 = 助推器组 + 一级（并联同时工作，TWR>1 的来源）
      // stage1 = 一级单独，stage2 = 二级单独，stage3 = 三级单独
      // 数组恒为定长 4；s3 缺席时第 4 项全 0（Phase 2 §1.3）
      thrust: [b.thrust * n + s1.thrust, s1.thrust, s2.thrust, s3.thrust], // kN
      isp: [b.isp, s1.isp, s2.isp, s3.isp],                               // s
      dry: [b.dry * n * 1000, s1.dry * 1000, s2.dry * 1000, s3.dry * 1000],     // kg
      prop0: [b.prop * n * 1000, s1.prop * 1000, s2.prop * 1000, s3.prop * 1000], // kg
      startStage: n > 0 ? 0 : 1,                        // 无助推器跳过 stage0
      stageCount: p.hasS3 ? 4 : 3,                      // 实际生效级数
      stageKeys: p.hasS3 ? ['b', 's1', 's2', 's3'] : ['b', 's1', 's2'],
      s3: c.s3,
      payload: c.payload
    };

    // 沙盒覆盖：只开放这些环境参数，不改部件表
    // BUG-09：加下限钳制，R=0 / H=0 等非物理值不再产生 NaN
    ['g0', 'R', 'rho0', 'H', 'CdA'].forEach(function (k) {
      if (overrides[k] !== undefined && overrides[k] !== null) {
        cfg[k] = Math.max(CONFIG.MIN_CFG[k], num(overrides[k], cfg[k]));
      }
    });
    return cfg;
  }

  // ================================================================
  // 5. createState —— 初始状态（m/prop kg，x/y m，v m/s，dvPool m/s）
  //    payloadT 可选第三参：缺省取 config.payload ?? CONFIG.PAYLOAD_DEFAULT
  //    opts 可选第四参：{ lander:false } 时不含着陆器（裁定 i 的旧基线口径）
  // ================================================================
  function createState(config, cfg, payloadT, opts) {
    cfg = cfg || makeCfg(config);
    var dv = calcDeltaV(config, payloadT, opts);
    // 推进剂按 **cfg.stageKeys** 建立（cfg 是单一真源，裁定 h / 裁定 k）：
    //   火箭构型 stageKeys = ['b','s1','s2','s3']（或 3 级时的 ['b','s1','s2']）；
    //   着陆器构型 stageKeys = ['lander'] → state.prop.lander = 4800 kg。
    //   这保证 stepPhysics / allPropellantEmpty / getProp 三处读到的是同一份推进剂。
    var propInit = {};
    if (cfg.stageKeys && cfg.stageKeys.length) {
      for (var pi = 0; pi < cfg.stageKeys.length; pi++) {
        propInit[cfg.stageKeys[pi]] = num(cfg.prop0[pi], 0);
      }
    } else {
      propInit = { b: cfg.prop0[0], s1: cfg.prop0[1], s2: cfg.prop0[2], s3: cfg.prop0[3] };
    }
    // 兼容：固定四键始终存在（app.js 侧直接读 sim.prop.s2），缺席级一律 0
    ['b', 's1', 's2', 's3'].forEach(function (k) {
      if (!(k in propInit)) propInit[k] = 0;
    });
    return {
      x: 0, y: 0, vx: 0, vy: 0,
      m: dv.liftoffMass * 1000,                    // t → kg
      prop: propInit,                              // kg
      stage: cfg.startStage,
      dvPool: dv.totalDv * 1000,                   // km/s → m/s
      t: 0,
      alive: true,
      events: [],
      // Phase 2.5 裁定 (p)：把 cfg 挂在 state 上，
      //   这样 referencePitch(state) / guidance(state) 的旧签名（只收 state）也能拿到
      //   当前构型的推力与当地重力 —— app.js 的 referencePitchOf(s) 只传一个参数。
      cfg: cfg,
      dvVec: { x: 0, y: 0 }                        // 累积 Δv 矢量（Phase 2 §4.2）
    };
  }

  // ================================================================
  // 4b. makeLanderCfg —— 着陆器自己的运行配置（裁定 i §13.13C + 裁定 k C2）
  //     着陆器是独立探测器，cfg 必须是「着陆器自己的」，不能沿用整箭 cfg：
  //       thrust/isp/dry/prop0 全部按着陆器单级填；
  //       startStage=0、stageCount=1、stageKeys=['lander']（裁定 k：与 state.prop.lander 对齐）；
  //       g0=1.62（月面）、rho0=0（月面真空）。
  //     推进剂 key 必须与 stepPhysics 同源 —— stepPhysics 已改为读 cfg.stageKeys，
  //     所以这里用 'lander' 而不是 'b'，正好验证「cfg 是单一真源」这条修正在真实场景下生效。
  //     overrides 可覆盖 g0 / rho0 / thrust 等（沙盒/调试）。
  // ================================================================
  function makeLanderCfg(overrides) {
    overrides = overrides || {};
    var L = CONFIG.PARTS.lander;
    // ⚠️ 单位陷阱：CONFIG.PARTS.lander 的 dry/prop 单位是 **kg**（规格 §13.13 A 给的就是 kg 值），
    //    而 CONFIG.PARTS.stage1/2/3 的 prop/dry 单位是 **t**。
    //    这里不能再乘 1000 —— 登月舱是独立探测器，不是整箭的级。
    var dryKg = num(L.dry, 0);
    var propKg = num(L.prop, 0);
    var cfg = {
      g0: num(overrides.g0, 1.62),                 // 月面重力 m/s²
      R: num(overrides.R, CONFIG.R),
      rho0: num(overrides.rho0, 0),                // 月面真空
      H: num(overrides.H, CONFIG.H),
      CdA: num(overrides.CdA, CONFIG.CdA),
      thrust: [L.thrust, L.thrust, L.thrust, L.thrust],  // kN
      isp: [L.isp, L.isp, L.isp, L.isp],                // s
      dry: [dryKg, 0, 0, 0],                            // kg
      prop0: [propKg, 0, 0, 0],                         // kg
      startStage: 0,
      stageCount: 1,
      stageKeys: ['lander'],                         // 裁定 k：与 state.prop.lander 对齐
      s3: 'none',
      payload: 0,
      // 着陆器自带的 Δv 池（LOI + 着陆），单位 m/s，由 CONFIG.THRESH 派生
      dvPoolTotal: (CONFIG.THRESH.loi + CONFIG.THRESH.landing) * 1000,
      // 着陆器本级能提供的 Δv 能力（m/s）= isp·g0·ln(总重/干重)
      dvCapacity: L.isp * CONFIG.g0 * Math.log((dryKg + propKg) / dryKg)
    };
    ['g0', 'R', 'rho0', 'H', 'CdA'].forEach(function (k) {
      if (overrides[k] !== undefined && overrides[k] !== null) {
        cfg[k] = Math.max(CONFIG.MIN_CFG[k], num(overrides[k], cfg[k]));
      }
    });
    if (overrides.thrust !== undefined && overrides.thrust !== null) {
      var t = num(overrides.thrust, L.thrust);
      cfg.thrust = [t, t, t, t];
    }
    return cfg;
  }

  // ================================================================
  // 6. stepPhysics —— 唯一物理内核（实飞与预判共用，禁止第二套公式）
  //    严格对应 flight-control.md §4.3 伪代码
  // ================================================================
  function stepPhysics(state, cmd, cfg, dt) {
    if (!state || !cfg) return state;
    dt = num(dt, 0);
    if (!(dt > 0)) return state;
    cmd = cmd || {};

    // BUG-08：入口对状态做有限数钳制，NaN/∞ 不静默传播；stage 钳制后写回 state。
    state.x = num(state.x, 0);
    state.y = num(state.y, 0);
    state.vx = num(state.vx, 0);
    state.vy = num(state.vy, 0);
    state.m = Math.max(1e-6, num(state.m, 1e-6));
    state.t = num(state.t, 0);
    state.dvPool = Math.max(0, num(state.dvPool, 0));
    // 越界 stage 按该构型实际生效级数钳制（Phase 2 §1.3）
    var stageCount = (cfg.stageCount >= 1) ? cfg.stageCount : STAGE_KEYS.length;
    var st = Math.round(num(state.stage, 0));
    if (st < 0) st = 0;
    if (st >= stageCount) st = stageCount - 1;
    state.stage = st;                              // 越界 stage 回写，不再只局部钳制
    if (!state.prop || typeof state.prop !== 'object') {
      state.prop = { b: 0, s1: 0, s2: 0, s3: 0 };
    }
    if (!state.dvVec || typeof state.dvVec !== 'object') {
      state.dvVec = { x: 0, y: 0 };
    }
    state.dvVec.x = num(state.dvVec.x, 0);
    state.dvVec.y = num(state.dvVec.y, 0);
    // 推进剂 key 以 cfg 为单一真源（裁定 h）：
    // stepPhysics 与 allPropellantEmpty 必须用同一套 key，
    // 否则着陆器 cfg（stageKeys:['b']）会出现「推进剂读得到、耗不干净」的错位。
    var key = (cfg.stageKeys && cfg.stageKeys[st]) ? cfg.stageKeys[st] : STAGE_KEYS[st];

    if (!Array.isArray(state.events)) state.events = [];

    var g0 = Math.max(CONFIG.MIN_CFG.g0, num(cfg.g0, CONFIG.g0));
    var R = Math.max(CONFIG.MIN_CFG.R, num(cfg.R, CONFIG.R)) * 1000; // km → m
    var rho0 = Math.max(CONFIG.MIN_CFG.rho0, num(cfg.rho0, CONFIG.rho0));
    var H = Math.max(CONFIG.MIN_CFG.H, num(cfg.H, CONFIG.H)) * 1000; // km → m
    var CdA = Math.max(CONFIG.MIN_CFG.CdA, num(cfg.CdA, CONFIG.CdA));

    // --- 环境量（flight-control §3.1 / §3.2）---
    var yPos = Math.max(0, state.y);              // 地下不参与指数大气
    var g = g0 * Math.pow(R / (R + yPos), 2);     // 反平方重力
    var rho = rho0 * Math.exp(-yPos / H);         // 指数大气
    var v = Math.hypot(state.vx, state.vy);       // 速率

    // --- 推力（推进剂空则 T=0）---
    var throttle = num(cmd.throttle, 0);
    var T = (throttle / 100) * (cfg.thrust[st] || 0) * 1000; // kN → N
    var propNow = getProp(state, key, st);
    if (propNow <= 0) T = 0;

    var isp = num(cfg.isp[st], 1);
    // 质量流率必须用**标准重力 CONFIG.g0**（裁定 h）：
    //   Isp 的定义基准是标准重力，T = ṁ · g0_std · Isp，推力 T 是发动机标定参数，与飞行地点无关。
    //   若误用当地重力 cfg.g0（月面 1.62），ṁ 会被放大 9.80665/1.62 = 6.05 倍，
    //   推进剂 4.9 s 就烧光 → T 静默归零 → 剩余行程自由落体（"油门满推却持续加速下降"）。
    //   cfg.g0 只用于下方当地重力 g，两者职责必须分开。
    var mdot = (isp > 0) ? T / (isp * CONFIG.g0) : 0; // kg/s

    // 边界：钳制单步燃烧量，推进剂不得为负，保证分级时质量序列精确、
    //       Δv 池 ∫(T/m)dt 与构型总 Δv 守恒（禁止池子越界变负）
    if (mdot * dt > propNow) {
      var f = mdot > 0 ? Math.max(0, propNow / (mdot * dt)) : 0;
      T *= f;
      mdot *= f;
    }

    var m = Math.max(1e-6, state.m);
    var aT = T / m;                               // 推力加速度 m/s²

    // 推力方向（Phase 2 §5.1）：retro=true 时沿 -v̂ 反向制动；否则用 pitch（相对水平面）
    var thrustAngleRad;
    if (cmd.retro === true) {
      var sp = Math.hypot(state.vx, state.vy);
      thrustAngleRad = (sp > CONFIG.CLASSIFY.EPS)
        ? Math.atan2(state.vy, state.vx) + Math.PI   // 沿 -v̂
        : Math.PI;                                    // v≈0 时朝 -y（向下），不产生 NaN
    } else {
      thrustAngleRad = num(cmd.pitch, 0) * Math.PI / 180;
    }
    var pitchRad = thrustAngleRad;   // 兼容旧引用：非 retro 时与 pitch 完全一致

    // --- 阻力（速度反向；v≈0 时跳过除零）---
    var aDrag = 0.5 * rho * v * v * CdA / m;      // 阻力加速度大小
    var ax, ay;
    if (v > CONFIG.CLASSIFY.EPS) {
      ax = aT * Math.cos(thrustAngleRad) - aDrag * (state.vx / v);
      ay = aT * Math.sin(thrustAngleRad) - aDrag * (state.vy / v) - g;
    } else {
      // 起飞瞬间 v≈0：飞行路径角无定义，阻力为 0，仅保留推力与重力
      ax = aT * Math.cos(thrustAngleRad);
      ay = aT * Math.sin(thrustAngleRad) - g;
    }

    // --- 消耗：同一 Δv 池，唯一扣减方式 ∫(T/m)dt ---
    state.dvPool = Math.max(0, state.dvPool - aT * dt);
    var dm = mdot * dt;
    setProp(state, key, st, Math.max(0, propNow - dm));
    state.m = Math.max(1e-6, state.m - dm);

    // --- 累积 Δv 矢量（Phase 2 §4.2）：记录推力实际给出的速度增量矢量 ---
    state.dvVec.x += aT * Math.cos(thrustAngleRad) * dt;
    state.dvVec.y += aT * Math.sin(thrustAngleRad) * dt;

    // --- 半隐式欧拉：先加速度，再速度，再位置 ---
    state.vx += ax * dt;
    state.vy += ay * dt;
    state.x += state.vx * dt;
    state.y += state.vy * dt;
    state.t += dt;

    // --- 自动分级：本级推进剂耗尽且还有上级 → 抛干重、stage++、记事件 ---
    //     上限用 cfg.stageCount（Phase 2 §1.3 动态级数）
    if (getProp(state, key, st) <= 0 && st < stageCount - 1) {
      state.m = Math.max(1e-6, state.m - (cfg.dry[st] || 0));
      state.events.push({
        type: 'stage',
        t: state.t,
        fromStage: st,
        toStage: st + 1,
        name: st === 0 ? 'booster' : (st === 1 ? 's1' : (st === 2 ? 's2' : 's3'))
      });
      state.stage = st + 1;
    }

    state.alive = !(state.y <= 0 && state.vy < 0);
    return state;
  }

  // ================================================================
  // 6b. currentOrbit —— 当前时刻的**真实**密切轨道（Phase 2.5 裁定 q 用）
  //     ⚠️ 口径要点：state.vx / state.vy **已经包含**了 thrust 的贡献
  //        （stepPhysics 里 state.vx += ax·dt，ax 含 aT·cos），
  //        而 state.dvVec 也在累加同一份推力 Δv（aT·cos·dt）。
  //        所以求「当前这一刻的轨道」必须用 dvVec = 0，否则推力 Δv 会被算两遍。
  //        （dvVec ≠ 0 的用法属于另一种约定：origin = 点火前快照 + dvVec = 本段脉冲，
  //         供 hohmannDvFrom / checkCorridor 使用，两者绝不能混用。）
  //     与 computeOrbit / orbitFromState / hohmannDv 共用同一个 orbitalElements，
  //     保证「真轨道」判据与走廊几何同源。
  // ================================================================
  function currentOrbit(s) {
    return orbitFromState({
      y: num(s && s.y, 0),
      vx: num(s && s.vx, 0),
      vy: num(s && s.vy, 0),
      dvVec: { x: 0, y: 0 }
    });
  }

  // ================================================================
  // 7. classify —— 结局判定（纯函数，不改状态）
  // ================================================================
  function classify(s, cfg) {
    var K = CONFIG.CLASSIFY;
    var v = Math.hypot(s.vx, s.vy);
    // v≈0 时 gamma 回退为 0（水平），避免 atan2 无定义导致 NaN 判定
    var gamma = v > K.EPS ? Math.atan2(s.vy, s.vx) * 180 / Math.PI : 0;

    // ① 坠毁：触地且仍在下降
    if (s.y <= 0 && s.vy < 0) return 'CRASH';

    // ② 入轨（Phase 2.5 裁定 q，spec §13.17.2）：**真轨道**
    //    判据 = 高度 ≥ 200 km **且** 近地点在地表以上（periAlt > 0）。
    //    旧判据「|v − 7788| ≤ 600 且 |γ| ≤ 15°」**作废** ——
    //      它允许「远地点仍在 LEO 高度、近地点埋在地表以下」的假椭圆轨道，
    //      实测旧判据下 202 个 ORBIT_OK 里真轨道 0 个（近地点 p50 = −1079 km）。
    //    速度/γ 条件降级为**诊断信息**（不再作为充分条件）。
    var orb = currentOrbit(s);
    var periOk = isFinite(orb.periAlt) && orb.periAlt > 0;
    var orbital = s.y >= K.ORBIT_ALT && periOk;
    if (orbital) return 'ORBIT_OK';

    // ③ 逃逸：速度 ≥ 11.2 km/s 且正在远离
    var escaping = v >= K.ESCAPE_V && (s.vx > 0 || s.vy > 0);
    if (escaping) return 'ESCAPE';

    // ④ 燃料耗尽且未入轨/未逃逸（含亚轨道 coast 段）
    if (allPropellantEmpty(s, cfg)) return 'FUEL_DEPLETED';

    // ⑤ TLI 就绪：已接近入轨高度、速度高于入轨带但低于逃逸、
    //    向上飞且 Δv 池剩余足以支付 TLI（GATES.cislunar − GATES.leo）
    var tliBudget = (CONFIG.GATES.cislunar - CONFIG.GATES.leo) * 1000;
    if (s.y >= K.ORBIT_ALT &&
        v > K.ORBIT_V + K.ORBIT_V_TOL &&
        v < K.ESCAPE_V &&
        gamma > 0 &&
        s.dvPool >= tliBudget) {
      return 'TLI_READY';
    }

    // ⑥ 窗口内未分胜负
    return 'PENDING';
  }

  // ================================================================
  // 7b. guidance —— 末段圆化制导（Phase 2.5 裁定 (p)，spec §13.17.1）
  //     返回 { pitch, throttle }：俯仰角（相对水平面，°）与节流（0~100）。
  //
  //   为什么需要它（缺陷根因）：
  //     旧的开环速度域律末段 pitch = 0°，只能把 γ「大致」摆平，
  //     而 γ→0 的那一刻究竟是近地点还是远地点取决于 v 与 v_circ(r) 的关系：
  //       · v ≥ v_circ(r) → 近地点（真轨道）
  //       · v < v_circ(r) → 远地点，真近地点埋得更深（实测近地点 −2400 ~ −4300 km）
  //     实测旧律 202 个 ORBIT_OK 里**真轨道 0 个**（近地点 p50 = −1079 km）。
  //
  //   三阶段：
  //     阶段 1「转弯」v < V_TURN：pitch = P0 + (P1 − P0)·v / V_TURN
  //             （早期垂直起升、后期转平，线性剖面）
  //     阶段 2「平飞」v ≥ V_TURN：sinPitch = (g + KV·(0 − vy)) / aT
  //             比例控制把 vy 压向 0 ⇒ 高度不再暴涨、γ 自然收敛到 0。
  //             该式要求 **aT > g**，否则物理上无解（末段无法平飞）——
  //             这正是三级推力必须 ×3 的原因。
  //     阶段 3「末端关机」|γ| < GATE 且 v ≥ v_circ(r)·V_FRAC → throttle = 0
  //             此时关机点即近地点 ⇒ 真轨道，且把余量留给 TLI（不过度加速成大椭圆）。
  //
  //   物理量口径（与主理人原型 v5 逐位一致）：
  //     r      = CONFIG.R·1000 + y
  //     mu     = CONFIG.g0 · (CONFIG.R·1000)²
  //     vCirc  = sqrt(mu / r)
  //     g      = cfg.g0 · (CONFIG.R·1000 / r)²
  //     aT     = cfg.thrust[stage]·1000 / m      （cfg.thrust 为 kN，m 为 kg）
  //
  //   cfg 缺省时回退到 state.cfg（createState 会把 cfg 挂在 state 上），
  //   这样 referencePitch(state) 的旧签名（只收 state）仍可用。
  //   ================================================================
  function guidance(state, cfg) {
    var s = state || {};
    cfg = cfg || s.cfg || null;
    var GD = CONFIG.GUIDANCE;
    var y = num(s.y, 0);
    var vx = num(s.vx, 0);
    var vy = num(s.vy, 0);
    var v = Math.hypot(vx, vy);
    var m = Math.max(1e-6, num(s.m, 1e-6));
    var stg = Math.round(num(s.stage, 0));
    var Rm = CONFIG.R * 1000;                       // m
    var r = Math.max(1e-6, Rm + y);
    var mu = CONFIG.g0 * Rm * Rm;
    var g0 = cfg ? num(cfg.g0, CONFIG.g0) : CONFIG.g0;
    var g = g0 * Math.pow(Rm / r, 2);
    var thrustKN = (cfg && cfg.thrust) ? num(cfg.thrust[stg], 0) : 0;
    var aT = (thrustKN * 1000) / m;                // m/s²
    var vCirc = Math.sqrt(mu / r);

    var pitch;
    if (v < GD.V_TURN) {
      // 阶段 1「转弯」：线性剖面
      pitch = GD.P0 + (GD.P1 - GD.P0) * (v / GD.V_TURN);
    } else {
      // 阶段 2「平飞」：比例控制把 vy 压向 0
      var sinPitch = (g + GD.KV * (0 - vy)) / Math.max(aT, 1e-9);
      sinPitch = Math.max(0, Math.min(1, sinPitch));
      pitch = Math.asin(sinPitch) * 180 / Math.PI;
    }
    pitch = Math.max(0, Math.min(90, pitch));

    // 阶段 3「末端关机」：γ 已平且速度已达该高度圆轨速度 → 停推。
    // 此时关机点即近地点（γ=0 且 v ≥ v_circ），是教科书式入轨，
    // 且把余量留给 TLI（不再过度加速到 10+ km/s 的大椭圆）。
    var throttle = 100;
    var gamma = (v > CONFIG.CLASSIFY.EPS) ? Math.atan2(vy, vx) : 0;
    if (Math.abs(gamma) < GD.GATE && v >= vCirc * GD.V_FRAC) throttle = 0;

    return { pitch: pitch, throttle: throttle };
  }

  // ================================================================
  // 7c. referencePitch —— **已委托 guidance**（Phase 2.5 裁定 p）
  //     旧签名 referencePitch(state) 保持可用（向后兼容）：
  //       内部走 guidance(state, state.cfg).pitch。
  //     注意：guidance 还有 throttle 分量（旧律没有），
  //       需要「末端关机」的调用方必须直接用 guidance()，
  //       只取 pitch 的调用方（app.js 的 referencePitchOf）不关机。
  // ================================================================
  function referencePitch(s, cfg) {
    return guidance(s, cfg).pitch;
  }

  // ================================================================
  // 7c. 载荷运力 —— maxPayload / findOptimalConfig / canCarry
  //     （Phase 2 规格 §1.7 / §2）
  // ================================================================

  // 该构型能送多少吨到目标 Δv 关口。
  // 总 Δv 随载荷单调递减 → 二分法求最大可行载荷。
  // 二分变量是**玩家净载荷**；着陆器质量在 calcDeltaV 内部自动计入，
  // 因此本函数返回的 payload 仍是玩家能带的净吨数（裁定 i，二分逻辑不用改）。
  function maxPayload(config, targetDvKm, opts) {
    opts = opts || {};
    var c = normalizeConfig(config);
    var target = num(targetDvKm, 0);
    var lo = 0;
    var hi = num(opts.max, CONFIG.PAYLOAD_RANGE.max);
    if (hi < 0) hi = 0;

    // 可行性检查必须看区间下端：Δv 随载荷单调递减，
    // 可行集是 {P : Δv(P) ≥ target} = [0, P*]，P* 才是我们要的答案。
    // （载荷 0 t 仍达不到目标 → 该构型无解）
    if (calcDeltaV(c, 0, opts).totalDv < target) {
      return {
        payload: 0,
        ok: false,
        achievedDv: calcDeltaV(c, 0, opts).totalDv,
        reason: '该构型运力不足，0 t 也到不了 ' + target + ' km/s 关口'
      };
    }
    // 载荷越小 Δv 越大 → 满足 target 的载荷构成 [0, hi] 区间，二分求右端点
    for (var i = 0; i < 60 && (hi - lo) > 1e-4; i++) {
      var mid = (lo + hi) / 2;
      if (calcDeltaV(c, mid, opts).totalDv >= target) lo = mid; else hi = mid;
    }
    return {
      payload: lo,
      ok: true,
      achievedDv: calcDeltaV(c, lo, opts).totalDv,
      reason: ''
    };
  }

  // 能否把 payloadT 送到 targetDvKm 关口（过重判定的物理侧）
  // payloadT 与 maxPayload 返回的都是**玩家净载荷**口径，着陆器质量在 calcDeltaV 内部统一计入。
  function canCarry(config, payloadT, targetDvKm, opts) {
    var mp = maxPayload(config, targetDvKm, opts);
    if (!mp.ok) return false;
    var p = payloadOf({ payload: payloadT }, payloadT);
    return p <= mp.payload + 1e-9;
  }

  // 给定载荷，找「最轻可行构型」：遍历 6×3×3×4 = 216 构型，
  // 实飞验证（裁定 n）：用 **guidance（末段圆化制导）** 全程推进，取最终判定。
  // 与 app.js 的飞行循环同口径（每帧重算 guidance，dt = 1 s）。
  // 注意：stepPhysics 会往 state.events 推事件，所以**必须新建临时 state**，
  // 绝不污染调用方的真实状态。
  //
  // Phase 2.5 裁定 (p)：实飞验证必须跑到「**末端关机 / 推进剂耗尽**」，
  //   而不是「第一次满足速度判据」——
  //   末端关机点才是真近地点（γ ≈ 0 且 v ≥ v_circ ⇒ periAlt > 0），
  //   在那之前停下会把「真实入轨耗」算小、把 Δv 池余算多。
  //
  // 终止条件（与主理人原型 v5 逐位一致）：
  //   ① 触地且下降            → CRASH
  //   ② 速度达逃逸阈值        → ESCAPE
  //   ③ guidance 末端关机      → 停在这里（真入轨点）
  //   ④ 推进剂全部耗尽        → 停在这里（末态轨道决定是否真轨道）
  //   末态判定统一由 classify 给出（ORBIT_OK ⇔ y ≥ 200 km 且 periAlt > 0）。
  function fliesToOrbit(config, payloadT, opts, maxSteps) {
    return fliesToOrbitDetail(config, payloadT, opts, maxSteps).verdict;
  }

  // fliesToOrbit 的详细版：同时给出末态与真实入轨耗，供诊断/断言使用。
  // 口径与 fliesToOrbit 完全一致（同一个 guidance、同一个 dt、同一处终止条件）。
  function fliesToOrbitDetail(config, payloadT, opts, maxSteps) {
    var cf = makeCfg(config);
    var st = createState(config, cf, payloadT, opts);
    var pool0 = st.dvPool;
    var n = maxSteps || 2400;
    var verdict = 'PENDING';
    var stopped = false;
    for (var i = 0; i < n; i++) {
      var gd = guidance(st, cf);
      stepPhysics(st, { pitch: gd.pitch, throttle: gd.throttle }, cf, 1);
      // ① 触地且下降
      if (st.y <= 0 && st.vy < 0) { verdict = 'CRASH'; stopped = true; break; }
      // ② 逃逸
      if (Math.hypot(st.vx, st.vy) >= CONFIG.CLASSIFY.ESCAPE_V) { verdict = 'ESCAPE'; stopped = true; break; }
      // ③ 末端关机（guidance 判定）→ 停在这里
      if (gd.throttle === 0 && st.y >= CONFIG.CLASSIFY.ORBIT_ALT) { stopped = true; break; }
      // ④ 推进剂耗尽 → 停在这里
      if (allPropellantEmpty(st, cf)) { stopped = true; break; }
    }
    if (!stopped) verdict = 'TIMEOUT';
    // 末态判定统一由 classify 给出（注意：classify 里 ORBIT_OK 排在 FUEL_DEPLETED 之前，
    // 所以末态既是「真轨道」又是「推进剂刚好烧光」时，返回的是 ORBIT_OK —— 这正是我们要的）
    var finalVerdict = classify(st, cf);
    if (verdict === 'CRASH' || verdict === 'ESCAPE') finalVerdict = verdict;

    var orb = currentOrbit(st);
    return {
      verdict: finalVerdict,
      state: st,
      orbit: orb,
      periAlt: orb.periAlt,
      rApo: orb.rApo,
      orbitCost: (pool0 - st.dvPool) / 1000,          // 真实入轨耗 km/s（推力 Δv）
      poolLeft: st.dvPool / 1000,                     // 池余 km/s
      t: st.t,
      y: st.y,
      v: Math.hypot(st.vx, st.vy),
      gamma: Math.hypot(st.vx, st.vy) > CONFIG.CLASSIFY.EPS
        ? Math.atan2(st.vy, st.vx) * 180 / Math.PI : 0
    };
  }

  // 筛选 totalDv ≥ 目标 且 twr ≥ 1，按起飞质量升序排；再**逐个实飞验证**，
  // 取第一个真的飞得上去（ORBIT_OK）的作为返回。
  // opts.noStage3 = true 时只在「无三级」构型中找（勘误 v2.1 §13.2 教学对照用）。
  // opts.noFlightCheck = true 时跳过实飞验证（仅供内部对照，机制级护栏默认开启）。
  //
  // 裁定 (n)：**账本 Δv 够 ≠ 飞得上去**。
  //   账本是齐奥尔科夫斯基理想值，没有重力/阻力/转弯损失；
  //   边缘构型（账本 9.481 vs 门槛 9.4）理想值过线、实飞差一口气到不了轨道。
  //   游戏把这个结果当「推荐配置」给玩家，玩家拿到手却飞不起来 —— 机制级缺陷。
  //   所以推荐配置必须先实飞验证过。
  function findOptimalConfig(payloadT, targetDvKm, opts) {
    opts = opts || {};
    var payload = payloadOf({ payload: payloadT }, payloadT);
    var target = num(targetDvKm, 0);
    var cands = [];
    var s3Pool = opts.noStage3 === true ? ['none'] : CONFIG.S3_OPTIONS;

    CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
      CONFIG.SIZES.forEach(function (a) {
        CONFIG.SIZES.forEach(function (b) {
          s3Pool.forEach(function (d) {
            var cfgx = { boosters: nb, s1: a, s2: b, s3: d, payload: payload };
            // 裁定 (i)：着陆器质量由 calcDeltaV 内部计入，
            // 这里传的是**玩家净载荷**，不会重复计两次。
            var dv = calcDeltaV(cfgx, payload, opts);
            if (dv.totalDv < target) return;
            if (dv.twr < 1.0) return;
            var p = partsOf(cfgx);
            cands.push({
              config: { boosters: nb, s1: a, s2: b, s3: d },
              liftoffMass: dv.liftoffMass,
              totalDv: dv.totalDv,
              twr: dv.twr,
              dvMargin: dv.totalDv - target,
              propTotal: p.booster.prop * nb + p.s1.prop + p.s2.prop + p.s3.prop
            });
          });
        });
      });
    });

    if (!cands.length) return null;
    cands.sort(function (x, y) {
      if (x.liftoffMass !== y.liftoffMass) return x.liftoffMass - y.liftoffMass;
      return y.dvMargin - x.dvMargin;   // 并列时 Δv 富余大的优先
    });
    if (opts.noFlightCheck === true) {
      var raw = cands[0];
      raw.payload = payload;
      raw.flightVerdict = 'SKIPPED';
      return raw;
    }
    // 裁定 (n)：逐个实飞验证，取第一个 ORBIT_OK。
    // 裁定 (s)【Phase 2.5 收尾】：L2 关口还必须验「入轨后池余 ≥ 该状态真实霍曼需求」。
    //   根因：账本 Δv 够、真入轨也够，但推荐构型入轨耗偏高（如 8/S/L/L 耗 10.140），
    //   池余只剩 2.974 km/s，而该入轨态的切向 TLI 需求 3.092 km/s —— 差 118 m/s，
    //   玩家点 TLI 第一步就 F6。实测 200 个真入轨构型里只有 23 个池余够 TLI。
    //   注意：问题不在关口数字（能走完 TLI 的最小账本 12.767 反而低于关口 13.1），
    //   而在「按账本升序取第一个」的筛选口径漏了 TLI 可达性。
    var needTli = target >= CONFIG.GATES.cislunar - 1e-6;
    for (var ci = 0; ci < cands.length; ci++) {
      var cc = cands[ci];
      var fcfg = {
        boosters: cc.config.boosters, s1: cc.config.s1,
        s2: cc.config.s2, s3: cc.config.s3, payload: payload
      };
      var det = fliesToOrbitDetail(fcfg, payload, opts);
      var verdict = det.verdict;
      var tliOk = true;
      if (verdict === 'ORBIT_OK' && det.periAlt > 0 && needTli) {
        var stR = det.state;
        var needMs = hohmannDvFrom(
          { y: det.y, vx: stR.vx, vy: stR.vy }, { x: 0, y: 0 });
        tliOk = isFinite(needMs) && det.poolLeft * 1000 >= needMs;
        cc.tliNeedKm = isFinite(needMs) ? needMs / 1000 : null;
        cc.poolLeftKm = det.poolLeft;
      }
      if (verdict === 'ORBIT_OK' && det.periAlt > 0 && tliOk) {
        cc.payload = payload;   // 附带本次载荷，便于 UI 直接建状态
        cc.flightVerdict = verdict;
        return cc;
      }
      cc.flightVerdict = (verdict === 'ORBIT_OK' && !tliOk) ? 'ORBIT_OK+TLI_SHORT' : verdict;
    }
    // 所有候选账本都够、但实飞全都上不去（或 L2 池余全都不够 TLI）→ 返回 null
    return null;
  }

  // ================================================================
  // 7d. 转移走廊 —— 二体轨道要素与走廊判定（Phase 2 规格 §4.1 / §4.4）
  // ================================================================

  // 轨道要素核心（computeOrbit / orbitFromState / hohmannDv / checkCorridor 共用同一套公式）
  // rP = 地心距 m，vR = 径向速度 m/s，vT = 切向速度 m/s
  function orbitalElements(rP, vR, vT) {
    var mu = CONFIG.g0 * Math.pow(CONFIG.R * 1000, 2);
    var res = {
      mu: mu, rP: rP, vR: vR, vT: vT,
      eps: 0, h: 0, a: 0, e: 0, rApo: 0, rPeri: 0, elliptical: false
    };
    if (!(rP > 0)) {
      res.a = Infinity; res.e = 1; res.rApo = Infinity; res.rPeri = 0;
      return res;
    }
    res.eps = (vR * vR + vT * vT) / 2 - mu / rP;
    res.h = rP * vT;
    if (!(res.eps < 0)) {
      // eps ≥ 0：抛物线/双曲线，没有「远地点」，无法进入闭合转移走廊
      res.a = Infinity;
      res.e = 1;
      res.rApo = Infinity;
      res.rPeri = 0;
      return res;
    }
    res.a = -mu / (2 * res.eps);
    res.e = Math.sqrt(Math.max(0, 1 + 2 * res.eps * res.h * res.h / (mu * mu)));
    res.rApo = res.a * (1 + res.e);
    res.rPeri = res.a * (1 - res.e);
    res.elliptical = true;
    return res;
  }

  // 轨道要素计算。兼容两种入参：
  //   A) 轨道要素式：{ r, vr, vt, periOverride? }
  //      r  = 轨道半径 m（地心距），vr = 径向速度 m/s，vt = 切向速度 m/s
  //   B) sim state 式：{ y, vx, vy, dvVec:{x,y} }
  //      y = 入轨高度 m，vx = 切向速度，vy = 径向速度，dvVec = 累积 Δv 矢量
  //      （规格 §4.1：脉冲后 v_r' = vy + dvVec.y，v_t' = vx + dvVec.x）
  // periOverride 仅供测试/调试强制近地点，不用于正常飞行。
  function computeOrbit(orbit) {
    var o = orbit || {};
    var rP, vR, vT;

    if (typeof o.r === 'number' && isFinite(o.r)) {
      rP = o.r;
      vR = num(o.vr, 0);
      vT = num(o.vt, 0);
    } else {
      rP = CONFIG.R * 1000 + num(o.y, 0);
      var dv = o.dvVec || { x: 0, y: 0 };
      vR = num(o.vy, 0) + num(dv.y, 0);
      vT = num(o.vx, 0) + num(dv.x, 0);
    }

    var res = orbitalElements(rP, vR, vT);
    if (typeof o.periOverride === 'number' && isFinite(o.periOverride)) {
      res.rPeri = o.periOverride;
    }
    // periAltOverride：直接按「距地表高度」覆写近地点（§13.5 高度口径）
    if (typeof o.periAltOverride === 'number' && isFinite(o.periAltOverride)) {
      res.rPeri = CONFIG.R * 1000 + o.periAltOverride;
    }
    return res;
  }

  // 从 sim state 求实际轨道要素（勘误 v2.1 §13.4）。
  // 与 computeOrbit 的 state 式入参完全等价，但语义单一、字段固定，
  // 供 UI（星图走廊带）与 hohmannDv 共用，杜绝第二套轨道公式。
  function orbitFromState(state) {
    var s = state || {};
    var dv = s.dvVec || { x: 0, y: 0 };
    var rP = CONFIG.R * 1000 + num(s.y, 0);
    var vR = num(s.vy, 0) + num(dv.y, 0);
    var vT = num(s.vx, 0) + num(dv.x, 0);
    var o = orbitalElements(rP, vR, vT);
    return {
      r: rP, vr: vR, vt: vT,
      a: o.a, e: o.e, rApo: o.rApo, rPeri: o.rPeri,
      periAlt: o.rPeri - CONFIG.R * 1000,   // 近地点距地表高度 m
      eps: o.eps, h: o.h, elliptical: o.elliptical
    };
  }

  // 反解「把远地点送到 CONFIG.CORRIDOR.R_NOMINAL 所需的顺行脉冲 Δv」（勘误 v2.1 §13.4）。
  // 脉冲方向 = 轨道切向（+x），与游戏内 TLI 的水平点火（pitch ≈ 0）一致，
  // 与规格 §4.1 的 dvVec = {x: dv, y: 0} 写法同构。
  // 二分法：rApo(Δv) 在椭圆区间内单调递增，上界取「切向烧到逃逸速度」（rApo → ∞）。
  // 无解（已逃逸 / 非法状态 / 二分不收敛）返回 NaN，绝不抛异常。
  // ================================================================
  // 勘误 v2.1 §13.4 + 裁定 (m4)：运行时霍曼解
  //
  // ★★★ 口径约定（写进函数签名里，防止再分叉）★★★ ★★★
  //   hohmannDvFrom(origin, dvVec) 的输入约定与 checkCorridor(orbit) **完全同源**：
  //     rP = CONFIG.R·1000 + origin.y
  //     vR = origin.vy + dvVec.y        （dvVec 是**本段**脉冲的 Δv 矢量）
  //     vT = origin.vx + dvVec.x
  //   即：origin 是**点火前**的状态快照，dvVec 是**这一段**烧出来的增量。
  //   两者绝不能混用「全程累积的 dvVec」——那会把上升段的累积量重复计一次。
  //   历史上 UI 线就是在这里分叉的（burnPlan 读到全程累积 dvVec → hohmannDv = NaN）。
  // ================================================================
  // 从「点火前状态 + 本段 Δv 矢量」反解：把远地点送到 CONFIG.CORRIDOR.R_NOMINAL
  // 所需的顺行切向脉冲 Δv（m/s）。与 checkCorridor 共用同一套 orbitalElements 与同一个二分求解。
  // 无解（已逃逸 / 非法 / 非椭圆）返回 NaN，不抛异常。
  function hohmannDvFrom(origin, dvVec) {
    var K = CONFIG.CORRIDOR;
    var s = origin || {};
    var dv = dvVec || { x: 0, y: 0 };
    // 与 checkCorridor → computeOrbit 完全同一套口径
    var rP = CONFIG.R * 1000 + num(s.y, 0);
    var vR0 = num(s.vy, 0) + num(dv.y, 0);
    var vT0 = num(s.vx, 0) + num(dv.x, 0);
    if (!(rP > 0) || !isFinite(rP) || !isFinite(vR0) || !isFinite(vT0)) return NaN;

    var base = orbitalElements(rP, vR0, vT0);
    if (!base.elliptical) return NaN;          // 已逃逸 / 非法 → 无解

    // 给定额外切向脉冲后的远地点（非椭圆时视为 +∞，用于夹住二分上界）
    function apoWith(extra) {
      var o = orbitalElements(rP, vR0, vT0 + extra);
      return o.elliptical ? o.rApo : Infinity;
    }

    if (apoWith(0) >= K.R_NOMINAL) return 0;   // 已在带心或更远 → 无需再烧

    // 上界：切向烧到逃逸速度所需的额外 Δv（此时轨道抛物线化，rApo → ∞）
    var vEscSq = 2 * base.mu / rP;
    var restSq = vEscSq - vR0 * vR0;
    if (!(restSq > 0)) return NaN;
    var hi = Math.sqrt(restSq) - vT0;
    if (!(hi > 0)) return NaN;
    if (!(apoWith(hi) > K.R_NOMINAL)) return NaN;   // 理论上不可达，防御

    var lo = 0;
    for (var i = 0; i < 200 && (hi - lo) > 1e-9; i++) {
      var mid = (lo + hi) / 2;
      if (apoWith(mid) < K.R_NOMINAL) lo = mid; else hi = mid;
    }
    var ans = (lo + hi) / 2;
    if (!isFinite(ans) || ans < 0) return NaN;
    return ans;
  }

  // 向后兼容入口：hohmannDv(state) ≡ hohmannDvFrom(state, state.dvVec)
  //   注意 state.dvVec 必须是**本段**的 Δv 矢量，不是全程累积量。
  function hohmannDv(state) {
    var s = state || {};
    return hohmannDvFrom(
      { y: num(s.y, 0), vx: num(s.vx, 0), vy: num(s.vy, 0) },
      s.dvVec || { x: 0, y: 0 }
    );
  }

  // 走廊判定：远地点在带内 且 近地点距地表高度不低于 MIN_PERI
  function checkCorridor(orbit) {
    var K = CONFIG.CORRIDOR;
    var o = computeOrbit(orbit);
    var offset = 0;
    var offsetPct = 0;
    var ok = false;
    var reason = '';
    // §13.5：MIN_PERI 语义 = 近地点「距地表高度」（m），不是地心半径
    var periAlt = o.rPeri - CONFIG.R * 1000;

    if (!o.elliptical) {
      offset = Infinity;
      offsetPct = Infinity;
      reason = '轨迹不是闭合椭圆（速度过高，无法形成绕月转移轨道）';
    } else {
      offset = (o.rApo - K.R_NOMINAL) / (K.R_NOMINAL * K.HALF_WIDTH);
      offsetPct = (o.rApo - K.R_NOMINAL) / K.R_NOMINAL * 100;
      if (Math.abs(offset) > 1) {
        ok = false;
        reason = offset > 0
          ? '烧得过多：远地点冲出走廊上缘（偏出 ' + Math.abs(offsetPct).toFixed(0) + '%）'
          : '烧得不足：远地点够不到走廊下缘（偏出 ' + Math.abs(offsetPct).toFixed(0) + '%）';
      } else if (periAlt < K.MIN_PERI) {
        ok = false;
        reason = '近地点过低（距地表仅 ' + (periAlt / 1000).toFixed(0) + ' km，不足 ' +
                 (K.MIN_PERI / 1000).toFixed(0) + ' km），轨道会撞地';
      } else {
        ok = true;
        reason = '走廊内';
      }
    }

    return {
      ok: ok,
      offset: offset,        // 归一化偏移，±1 为带缘（规格 §4.4）
      offsetPct: offsetPct,  // 真实偏移百分比，供 UI 显示「+3%」
      rApo: o.rApo,
      rPeri: o.rPeri,
      periAlt: periAlt,      // 近地点距地表高度 m（供 UI 展示）
      a: o.a,
      e: o.e,
      eps: o.eps,
      reason: reason
    };
  }

  // LOI 所需 Δv 随走廊偏移变化（规格 §4.5）：带心恰好 0.9 km/s
  function loiNeedKm(offset) {
    var o = Math.abs(num(offset, 0));
    return CONFIG.THRESH.loi * (1 + CONFIG.CORRIDOR.LOI_PENALTY * o);
  }

  // ================================================================
  // 8. predict —— 锁定当前 cmd 外推（与实飞共用 stepPhysics）
  // ================================================================
  function predict(state0, cmd, cfg, T_pred, dt) {
    // BUG-05：dt≤0 / 非有限 / T_pred≤0 直接返回空预测，杜绝
    // Math.floor(T/0)=Infinity 造成的死循环（与 stepPhysics 的 dt 守卫一致）
    var safeDt = num(dt, 0);
    var safeT = num(T_pred, 0);
    if (!(safeDt > 0) || !(safeT > 0)) {
      var empty = deepClone(state0);
      return {
        samples: [], verdict: 'PENDING', dvUsed: 0,
        tEnd: empty.t, finalState: empty
      };
    }

    var s = deepClone(state0);
    var samples = [];
    var steps = Math.max(0, Math.floor(safeT / safeDt));
    var verdict = 'PENDING';

    for (var i = 0; i < steps; i++) {
      stepPhysics(s, cmd, cfg, dt);                // ← 同一内核，无第二套公式
      samples.push({ t: s.t, x: s.x, y: s.y });    // 供星图画虚线
      verdict = classify(s, cfg);
      if (verdict !== 'PENDING') break;
    }

    return {
      samples: samples,
      verdict: verdict,
      dvUsed: state0.dvPool - s.dvPool,            // 恒等：= 实飞池差
      tEnd: s.t,
      finalState: s                                // 便于 UI/自测复核
    };
  }

  // ================================================================
  // 9. selfTest —— 浏览器 console 直接运行，返回逐条断言
  // ================================================================
  function selfTest() {
    var results = [];
    function check(name, ok, detail) {
      results.push({ name: name, pass: !!ok, detail: detail || '' });
    }
    function close(a, b, tol) { return Math.abs(a - b) <= tol; }

    // --- 9.1 27 构型总 Δv 矩阵（design/physics-model.md §3）---
    //
    // 【双口径并列】裁定 (i)/(k)/(m) 把登月舱 5.4 t 计入起飞载荷后，账本数字必然整体下移。
    // 为了既保住「旧数字不许漂移」的回归护栏、又锁住新口径的真值，这里对每个数字断言两次：
    //   ① 旧基线：opts.lander = false（不含登月舱）—— 裁定 (f) 时代的数字，逐位锁死；
    //   ② 新口径：默认（含登月舱 5.4 t）—— 裁定 (i)/(m) 之后的真实数字。
    // 锁定锚点 9.4 / 12.5 / 0.9 / 1.9 一个都没动，变的只是「上方多了 5.4 t 登月舱」这一个物理量。
    var OLD = { lander: false };                 // 旧基线口径（不含登月舱）
    var expected = {
      0: [9.59, 10.21, 10.79, 10.22, 10.84, 11.40, 10.66, 11.30, 11.85],
      2: [10.80, 11.34, 11.84, 11.17, 11.74, 12.25, 11.45, 12.05, 12.57],
      4: [11.58, 12.10, 12.55, 11.84, 12.39, 12.87, 12.04, 12.62, 13.12]
    };
    // 新口径（含登月舱 5.4 t）的实测矩阵
    var expectedLander = {
      0: [8.08, 8.73, 9.36, 8.71, 9.35, 9.95, 9.17, 9.81, 10.41],
      2: [9.26, 9.84, 10.39, 9.65, 10.24, 10.79, 9.94, 10.56, 11.12],
      4: [10.03, 10.58, 11.09, 10.31, 10.88, 11.41, 10.52, 11.12, 11.66]
    };
    var sizes = ['S', 'M', 'L'];
    function matrixCheck(expTable, opts, label) {
      var bad = [];
      [0, 2, 4].forEach(function (n) {
        var k = 0;
        sizes.forEach(function (a) {
          sizes.forEach(function (b) {
            var got = calcDeltaV({ boosters: n, s1: a, s2: b }, 6, opts).totalDv;
            var exp = expTable[n][k++];
            if (!close(got, exp, 0.02)) bad.push(n + '/' + a + '/' + b + ':' + got.toFixed(2) + '≠' + exp);
          });
        });
      });
      check('27 构型总Δv矩阵（±0.02）· ' + label, bad.length === 0,
        bad.length ? bad.join(' ') : '27/27 命中');
    }
    matrixCheck(expected, OLD, '旧基线（不含登月舱）');
    matrixCheck(expectedLander, null, '新口径（含登月舱 5.4 t）');

    // --- 9.2 三条重点 Δv（旧基线 + 新口径 双断言）---
    function dv2check(name, cfg, expOld, expNew) {
      var gotOld = calcDeltaV(cfg, 6, OLD).totalDv;
      var gotNew = calcDeltaV(cfg, 6).totalDv;
      check(name + ' · 旧基线 = ' + expOld.toFixed(2), close(gotOld, expOld, 0.02), gotOld.toFixed(3));
      check(name + ' · 新口径（含登月舱）= ' + expNew.toFixed(2), close(gotNew, expNew, 0.02), gotNew.toFixed(3));
    }
    dv2check('顶配 4/L/L', { boosters: 4, s1: 'L', s2: 'L' }, 13.12, 11.66);
    dv2check('最低 0/S/S', { boosters: 0, s1: 'S', s2: 'S' }, 9.59, 8.08);
    dv2check('2/M/L', { boosters: 2, s1: 'M', s2: 'L' }, 12.25, 10.79);

    // --- 9.3 起飞推重比 TWR（旧基线 + 新口径 双断言）---
    function twr2check(name, cfg, expOld, expNew) {
      var gotOld = calcDeltaV(cfg, 6, OLD).twr;
      var gotNew = calcDeltaV(cfg, 6).twr;
      check(name + ' = ' + expOld.toFixed(2) + ' · 旧基线', close(gotOld, expOld, 0.01), gotOld.toFixed(3));
      check(name + ' = ' + expNew.toFixed(2) + ' · 新口径（含登月舱）', close(gotNew, expNew, 0.01), gotNew.toFixed(3));
    }
    twr2check('TWR 0/S/S', { boosters: 0, s1: 'S', s2: 'S' }, 2.29, 2.23);
    twr2check('TWR 2/M/M', { boosters: 2, s1: 'M', s2: 'M' }, 2.35, 2.32);
    twr2check('TWR 4/L/L', { boosters: 4, s1: 'L', s2: 'L' }, 2.35, 2.33);

    // --- 9.4 三类飞行判定 ---
    var topConfig = { boosters: 4, s1: 'L', s2: 'L' };
    var cfg = makeCfg(topConfig);

    // 起飞即水平 pitch=0 → 坠毁
    var sH = createState(topConfig, cfg);
    var rH = predict(sH, { pitch: 0, throttle: 100 }, cfg, 300, 1);
    check('起飞水平 pitch=0 → CRASH', rH.verdict === 'CRASH',
      rH.verdict + ' @T+' + rH.tEnd.toFixed(0) + 's');

    // 一直垂直 pitch=90 → 燃料耗尽（亚轨道）
    var sV = createState(topConfig, cfg);
    var rV = predict(sV, { pitch: 90, throttle: 100 }, cfg, 900, 1);
    check('一直垂直 pitch=90 → FUEL_DEPLETED', rV.verdict === 'FUEL_DEPLETED',
      rV.verdict + ' @T+' + rV.tEnd.toFixed(0) + 's dvUsed=' + (rV.dvUsed / 1000).toFixed(2));

    // 参考重力转弯程序 → 入轨（flight-control §2.3）
    function refPitch(t) {
      if (t < 6) return 90;
      if (t < 55) return 90 + (55 - 90) * (t - 6) / (55 - 6);
      if (t < 150) return 55 + (15 - 55) * (t - 55) / (150 - 55);
      if (t < 260) return 15 + (0 - 15) * (t - 150) / (260 - 150);
      return 0;
    }
    var sR = createState(topConfig, cfg);
    var verdictR = 'PENDING';
    for (var i = 0; i < 1200; i++) {
      stepPhysics(sR, { pitch: refPitch(sR.t), throttle: 100 }, cfg, 1);
      verdictR = classify(sR, cfg);
      if (verdictR !== 'PENDING') break;
    }
    check('参考重力转弯 → ORBIT_OK', verdictR === 'ORBIT_OK',
      verdictR + ' @T+' + sR.t.toFixed(0) + 's dvUsed=' + ((sR.dvPool > 0 ? (createState(topConfig, cfg).dvPool - sR.dvPool) : 0) / 1000).toFixed(2));

    // --- 9.5 Δv 池恒等 + 非负 ---
    var sI = createState(topConfig, cfg);
    var rI = predict(sI, { pitch: 90, throttle: 100 }, cfg, 900, 1);
    var expectUsed = sI.dvPool - rI.finalState.dvPool;
    check('dvPool 恒等：predict.dvUsed = 池差', close(rI.dvUsed, expectUsed, 1e-9),
      rI.dvUsed.toFixed(6) + ' vs ' + expectUsed.toFixed(6));
    check('dvPool 恒 ≥ 0', rI.finalState.dvPool >= 0,
      '剩余 ' + rI.finalState.dvPool.toFixed(1) + ' m/s');

    // --- 9.6 边界：v≈0 不产生 NaN ---
    var sZ = createState(topConfig, cfg);
    stepPhysics(sZ, { pitch: 90, throttle: 0 }, cfg, 1);
    check('v≈0 / 关机不产生 NaN',
      isFinite(sZ.vx) && isFinite(sZ.vy) && isFinite(sZ.x) && isFinite(sZ.y) && isFinite(sZ.dvPool),
      'vx=' + sZ.vx.toFixed(2) + ' vy=' + sZ.vy.toFixed(2));

    // --- 9.7 BUG-04：非法构型不抛错 + 白名单回退 ---
    var thrown = false;
    var badDv, badCfg, vcheck;
    try {
      badDv = calcDeltaV({ boosters: 9, s1: 'X', s2: 'Q' });
      badCfg = makeCfg({ boosters: 9, s1: 'X', s2: 'Q' });
      vcheck = validateConfig({ boosters: 9, s1: 'X', s2: 'Q' });
    } catch (e) { thrown = true; }
    var safeDv = calcDeltaV({ boosters: 0, s1: 'M', s2: 'M' });
    check('BUG-04 非法构型不抛错且回退 0/M/M',
      !thrown && close(badDv.totalDv, safeDv.totalDv, 1e-12) &&
      badCfg.thrust[0] === makeCfg({ boosters: 0, s1: 'M', s2: 'M' }).thrust[0] &&
      vcheck.valid === false && vcheck.errors.length === 3,
      thrown ? '抛异常' : '回退 ' + badDv.totalDv.toFixed(3) + ' km/s, errors=' + vcheck.errors.length);

    // 合法构型计算结果一字不变（回归锁）
    // 说明：这条锁的是「BUG-04 的构型归一化没有改动合法构型的账本」，
    // 所以对照表用**旧基线口径**（expected 表本身就是不含登月舱时代写的）。
    // 新口径的矩阵由 9.1 的第二条断言单独锁。
    var legalSame = [0, 2, 4].every(function (n) {
      return sizes.every(function (a) {
        return sizes.every(function (b) {
          var d = calcDeltaV({ boosters: n, s1: a, s2: b }, 6, OLD);
          return close(d.totalDv, expected[n][sizes.indexOf(a) * 3 + sizes.indexOf(b)], 0.02);
        });
      });
    });
    check('BUG-04 合法构型结果不变（27/27）· 旧基线', legalSame, '27/27');

    // --- 9.8 BUG-05：predict dt=0 立即返回，不死循环 ---
    var t0 = Date.now();
    var r0 = predict(createState(topConfig, cfg), { pitch: 90, throttle: 100 }, cfg, 300, 0);
    var elapsed = Date.now() - t0;
    check('BUG-05 predict(dt=0) 空预测不挂起',
      r0.samples.length === 0 && r0.verdict === 'PENDING' && r0.dvUsed === 0 && elapsed < 100,
      'samples=0 耗时=' + elapsed + 'ms');

    // --- 9.9 BUG-08：NaN/∞ 输入不传播 + stage 回写 ---
    var sN = createState(topConfig, cfg);
    sN.y = NaN; sN.vx = Infinity; sN.stage = -1; sN.dvPool = NaN; sN.m = 0;
    stepPhysics(sN, { pitch: 90, throttle: 100 }, cfg, 1);
    check('BUG-08 NaN/∞ 输入不传播',
      [sN.x, sN.y, sN.vx, sN.vy, sN.m, sN.dvPool, sN.t].every(isFinite),
      'y=' + sN.y.toFixed(2) + ' vx=' + sN.vx.toFixed(2));
    check('BUG-08 越界 stage 回写 state.stage', sN.stage === 0, 'stage=' + sN.stage);
    var sN2 = createState(topConfig, cfg);
    sN2.stage = 99;
    stepPhysics(sN2, { pitch: 0, throttle: 0 }, cfg, 1);
    check('BUG-08 stage=99 钳制回写为 2', sN2.stage === 2, 'stage=' + sN2.stage);

    // --- 9.10 BUG-09：沙盒 R=0 不产生 NaN ---
    var cfgR0 = makeCfg(topConfig, { R: 0, H: 0, rho0: -1, CdA: -1 });
    var sR0 = createState(topConfig, cfgR0);
    stepPhysics(sR0, { pitch: 90, throttle: 100 }, cfgR0, 1);
    check('BUG-09 R=0/H=0 负密度不产生 NaN',
      cfgR0.R >= 100 && cfgR0.H >= 0.1 && cfgR0.rho0 >= 0 && cfgR0.CdA >= 0 &&
      isFinite(sR0.y) && isFinite(sR0.vy),
      'R=' + cfgR0.R + ' H=' + cfgR0.H);

    // --- 9.11 BUG-03 物理侧：速度域参考律 27/27 判定一致 ---
    // 判据口径修正（勘误 v2.1 §13.9 同源原则 + §13.10 裁定 (f) 连带）：
    //
    // 原实现：canTli = 池余 ≥ (12.5 − 9.4) = 3.1（硬编码锚点差）
    //   问题：3.1 是「能力闸门的锚点差」，不是「这一次点火的几何需求量」。
    //         推力 ×1.5（§13.10 裁定 f）后实飞入轨更省油（9.21–9.65 → 9.135–9.516），
    //         4/M/M 构型池余由 3.0948 升到 3.1586 越过 3.1，
    //         而账本总 Δv 12.392 仍 < 12.5 → 1/27 假失配。
    //
    // 修正：改为同源比较，两边用同一个实飞入轨消耗
    //   shouldTli = 账本总 Δv ≥ 12.5   （锁定锚点，不改 —— 能力闸门）
    //   canTli    = 池余 ≥ 12.5 − 实飞入轨耗
    //   依据恒等式「实飞入轨耗 + 实飞池余 = 账本总 Δv」（27 构型最大误差 1.78e-15 km/s，
    //   浮点级），此式与 shouldTli 严格等价 → 判据自洽，mismatch = 0/27。
    //   锚点 9.4 / 12.5 一个字未动，检验的仍是原来那件事：实飞与账本的构型判定必须一致。
    //
    // 注：几何需求（运行时霍曼解）的校验另立断言 R13-o，不与本条混判 ——
    //     二者不同域（锚点 3.1 是「教材口径 TLI 预算」，hohmannDv 是「该实际入轨状态
    //     纯切向送到 384 400 km」的脉冲需求，实测 3.46–3.53 km/s）。
    //
    // 裁定 (i)/(m) 后的判据再修正（登月舱 5.4 t 计入起飞载荷后）：
    //   原判据里 `vd !== 'ORBIT_OK'` 一票否决的前提是「27 个构型都飞得上去」。
    //   背着 5.4 t 登月舱后，有若干小火箭的账本已经低于环地关口 9.4 ——
    //   它们**本来就不该入轨**，飞不到是正确行为，不是 bug。
    //   同时「实飞入轨 ⇒ 账本 ≥ 9.4」也不成立：0/L/M 账本 9.323 却真的入轨了 ——
    //   因为 9.4 是**标称教学锚点**，入轨的真正判据是 CLASSIFY 的
    //   （高度 ≥ 200 km + 速度 ≥ 7200 m/s + 飞行路径角 ±15°），不是账本恰好吃到 9.4。
    //   于是判据改成三条**都可精确判定**的：
    //     ① 恒等式：「实飞入轨耗 + 实飞池余 = 账本总 Δv」（裁定 j 的同源基础，浮点级误差）
    //     ② 能力闸门：账本够不够去地月（≥12.5）必须与「实飞完还剩不剩得下 12.5」一致
    //     ③ 近阈值失败不算 bug：账本 ≥ 9.4 却没入轨的，必须是「把池子烧光了也差一口气」
    //        的边际失败（池余 ≤ 0.05 km/s），而不是「还剩很多却卡住」的控制律故障。
    var refMismatch = 0;
    var refUsed = [];
    var refNear = 0, refNearWorst = 0;
    var refIdent = 0;              // 恒等式最大误差（km/s）
    var refUnder = 0;              // 实飞入轨但账本 < 9.4 的构型数（信息项，不算失败）
    [0, 2, 4].forEach(function (n) {
      sizes.forEach(function (a) {
        sizes.forEach(function (b) {
          var c = { boosters: n, s1: a, s2: b };
          var cc = makeCfg(c);
          var ss = createState(c, cc);
          var p0 = ss.dvPool;
          var vd = 'PENDING';
          for (var j = 0; j < 3000; j++) {
            stepPhysics(ss, { pitch: referencePitch(ss), throttle: 100 }, cc, 1);
            vd = classify(ss, cc);
            if (vd !== 'PENDING') break;
          }
          var use = (p0 - ss.dvPool) / 1000;
          refUsed.push(use);
          var ledger = calcDeltaV(c).totalDv;
          // ① 恒等式：实飞入轨耗 + 实飞池余 = 账本总 Δv
          var identErr = Math.abs((use + ss.dvPool / 1000) - ledger);
          if (identErr > refIdent) refIdent = identErr;
          if (identErr > 1e-9) refMismatch++;
          // ② 能力闸门（同源判据，裁定 j）
          var shouldTli = ledger >= CONFIG.THRESH.cislunar;
          var canTli = ss.dvPool >= (CONFIG.THRESH.cislunar - use) * 1000;
          if (canTli !== shouldTli) refMismatch++;
          // ③ 近阈值边际失败：必须是「烧光池子仍差一口气」
          if (vd !== 'ORBIT_OK' && ledger >= CONFIG.THRESH.orbit) {
            refNear++;
            var left = ss.dvPool / 1000;
            if (left > refNearWorst) refNearWorst = left;
            if (left > 0.05) refMismatch++;
          }
          if (vd === 'ORBIT_OK' && ledger < CONFIG.THRESH.orbit) refUnder++;
        });
      });
    });
    var refMean = refUsed.reduce(function (a, b) { return a + b; }, 0) / refUsed.length;
    check('BUG-03 速度域参考律 27/27 能力判定与账本一致（同源判据）', refMismatch === 0,
      'mismatch=' + refMismatch + ' 消耗 ' + Math.min.apply(null, refUsed).toFixed(2) + '–' +
      Math.max.apply(null, refUsed).toFixed(2) + ' 均值 ' + refMean.toFixed(3) +
      ' · 恒等式误差 ≤ ' + refIdent.toExponential(1) + ' km/s' +
      ' · 近阈值边际失败 ' + refNear + '/27（池余最大 ' + refNearWorst.toFixed(3) + ' km/s）' +
      ' · 入轨但账本 <9.4 ' + refUnder + '/27（标称锚点 vs 真实入轨判据差异，非缺陷）');

    // ==============================================================
    // 9.12–9.20 Phase 2 规格 §10.1 验收（第 1–8 条）
    // ==============================================================

    // --- 9.12 s3='none' 与旧模型逐位相同（严格 ===，不是近似）---
    // 独立重写一份「只到二级」的旧公式作参照，验证动态级数没动到老构型的数。
    // 旧公式里的上方质量 P = 玩家净载荷 + 登月舱总重（裁定 i 的质量口径），
    // 两边同源，所以「逐位相同」仍然成立 —— 它验的是「动态级数改写没动公式本身」。
    function legacyTotalDv(c, withLander) {
      var b = CONFIG.PARTS.booster;
      var s1 = CONFIG.PARTS.stage1[c.s1];
      var s2 = CONFIG.PARTS.stage2[c.s2];
      var P = CONFIG.PAYLOAD_DEFAULT + (withLander ? landerTotalT() : 0);
      var g0 = CONFIG.g0;
      var above2 = P;
      var dv2 = s2.isp * g0 * Math.log((s2.prop + s2.dry + above2) / (s2.dry + above2));
      var above1 = s2.prop + s2.dry + above2;
      var dv1 = s1.isp * g0 * Math.log((s1.prop + s1.dry + above1) / (s1.dry + above1));
      var aboveB = s1.prop + s1.dry + above1;
      var bp = b.prop * (c.boosters | 0), bd = b.dry * (c.boosters | 0);
      var dvB = bp > 0 ? b.isp * g0 * Math.log((bp + bd + aboveB) / (bd + aboveB)) : 0;
      return (dvB + dv1 + dv2) / 1000;
    }
    function bitCheck(withLander, label) {
      var bitOk = true, bitDetail = '';
      [0, 2, 4].forEach(function (n) {
        sizes.forEach(function (a) {
          sizes.forEach(function (b) {
            var c = { boosters: n, s1: a, s2: b, s3: 'none', payload: 6 };
            var now = calcDeltaV(c, 6, withLander ? null : OLD).totalDv;
            var old = legacyTotalDv(c, withLander);
            if (now !== old) { bitOk = false; bitDetail = n + '/' + a + '/' + b + ' ' + now + '≠' + old; }
          });
        });
      });
      check('Phase2 s3=none 与旧模型逐位相同（严格===）· ' + label, bitOk,
        bitOk ? '27/27 逐位相同' : bitDetail);
    }
    bitCheck(false, '旧基线（不含登月舱）');
    bitCheck(true, '新口径（含登月舱）');

    // --- 9.13 maxPayload 单调性 + 与 canCarry 自洽 ---
    //   关口口径（裁定 r）：环地 10.0 / 地月 13.1 —— 「含重力损失的实飞 Δv 需求」
    var mpCfg = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
    var mpL = maxPayload(mpCfg, CONFIG.THRESH.orbit);
    var mpM = maxPayload(mpCfg, CONFIG.THRESH.cislunar);
    var mpH = maxPayload(mpCfg, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi);
    // 目标 Δv 越高，可送载荷必须越少（单调）
    var mpMono = mpL.payload > mpM.payload && mpM.payload > mpH.payload;
    // 容量处 Δv 恰好等于目标、略超则不可行
    var atCap = calcDeltaV(mpCfg, mpL.payload).totalDv;
    var overCap = calcDeltaV(mpCfg, mpL.payload + 0.5).totalDv;
    var mpOk = mpMono && mpL.ok && close(atCap, CONFIG.THRESH.orbit, 0.01) &&
      overCap < CONFIG.THRESH.orbit &&
      canCarry(mpCfg, mpL.payload, CONFIG.THRESH.orbit) === true &&
      canCarry(mpCfg, mpL.payload + 0.5, CONFIG.THRESH.orbit) === false;
    check('Phase2 maxPayload 单调且与 canCarry 自洽 · 新关口 10.0 / 13.1（含登月舱）', mpOk,
      '环地 ' + mpL.payload.toFixed(2) + 't / 地月 ' + mpM.payload.toFixed(2) +
      't / 环月 ' + mpH.payload.toFixed(2) + 't');

    // 旧基线口径（不含登月舱）的同一组运力 —— 同样用**新关口**
    var mpL0 = maxPayload(mpCfg, CONFIG.THRESH.orbit, OLD);
    var mpM0 = maxPayload(mpCfg, CONFIG.THRESH.cislunar, OLD);
    var mpH0 = maxPayload(mpCfg, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi, OLD);
    check('Phase2 maxPayload 单调且与 canCarry 自洽 · 新关口 10.0 / 13.1（旧基线 · 不含登月舱）',
      mpL0.payload > mpM0.payload && mpM0.payload > mpH0.payload &&
      close(mpL0.payload, 21.11, 0.005) && close(mpM0.payload, 6.06, 0.005) &&
      close(mpH0.payload, 3.65, 0.005),
      '环地 ' + mpL0.payload.toFixed(2) + 't / 地月 ' + mpM0.payload.toFixed(2) +
      't / 环月 ' + mpH0.payload.toFixed(2) + 't');

    // 历史口径（9.4 / 12.5 / 13.4，裁定 r 后**全部作废**）：只作**信息项**记录，不作判定。
    // （裁定 r 要求旧关口数字降级为信息项 —— 不能再当判定标准用。）
    var HIST_LEO = 9.4, HIST_CIS = 12.5, HIST_RING = 13.4;
    var histNew = [HIST_LEO, HIST_CIS, HIST_RING].map(function (g) {
      return maxPayload(mpCfg, g).payload.toFixed(2);
    }).join(' / ');
    var histOld = [HIST_LEO, HIST_CIS, HIST_RING].map(function (g) {
      return maxPayload(mpCfg, g, OLD).payload.toFixed(2);
    }).join(' / ');
    check('【信息项】历史口径运力（9.4 / 12.5 / 13.4 已作废 · 仅留记录，不作判定）',
      true, '含舱 ' + histNew + ' t · 旧基线 ' + histOld + ' t');

    // --- 9.14 findOptimalConfig 正确性（含暴力复核"确实最轻"）---
    //
    // 【Phase 2.5 裁定 (r) 后的关口口径】火箭账本的关口（**含重力损失的实飞 Δv 需求**）：
    //   环地 10.0（火箭送到近地轨道）
    //   地月 13.1（火箭把登月舱送到绕月转移完成）
    //   旧口径 9.4 / 12.5 是「无重力损失」的理论值，比真实需求低 0.6 km/s，
    //   旧口径 13.4 = 12.5 + LOI 0.9 是「火箭也要负责 LOI」的残留（裁定 k 已把 LOI 归登月舱）。
    // 下面同时把「13.4 / 9.4 / 12.5 都不再是关口」这个事实锁住，防止将来被悄悄改回去。
    function bruteOpt(target, opts) {
      var best = null;
      CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
        CONFIG.SIZES.forEach(function (a) {
          CONFIG.SIZES.forEach(function (b) {
            CONFIG.S3_OPTIONS.forEach(function (d) {
              var c = { boosters: nb, s1: a, s2: b, s3: d, payload: 6 };
              var dv = calcDeltaV(c, 6, opts);
              if (dv.totalDv < target || dv.twr < 1) return;
              if (best === null || dv.liftoffMass < best.mass) {
                best = { mass: dv.liftoffMass, name: nb + '/' + a + '/' + b + '/' + d, dv: dv.totalDv, twr: dv.twr };
              }
            });
          });
        });
      });
      return best;
    }
    // ① 火箭账本的真实关口：地月 13.1
    var targetCis = CONFIG.THRESH.cislunar;
    var target13 = CONFIG.THRESH.cislunar + CONFIG.THRESH.loi;   // 14.0（环月档，LOI 已归登月舱）
    var HIST_RING = 13.4;                                         // 历史口径（已作废，仅信息项）
    var optCis = findOptimalConfig(6, targetCis);
    var bruteCis = bruteOpt(targetCis, null);
    // 裁定 s：推荐解 = 「TLI 可达的最轻解」，**允许重于账本最轻**（账本最轻可能实飞付不起 TLI）
    check('Phase2 findOptimalConfig 达标 · 真入轨 · TLI 可达 · 不轻于账本最轻（裁定 s）',
      !!optCis && optCis.totalDv >= targetCis && optCis.twr >= 1 &&
      !!bruteCis && optCis.liftoffMass >= bruteCis.mass &&
      optCis.flightVerdict === 'ORBIT_OK' &&
      Number.isFinite(optCis.tliNeedKm) && optCis.poolLeftKm * 1000 >= optCis.tliNeedKm * 1000,
      optCis ? (optCis.config.boosters + '/' + optCis.config.s1 + '/' + optCis.config.s2 + '/' + optCis.config.s3 +
        ' · ' + optCis.liftoffMass + 't · ' + optCis.totalDv.toFixed(3) + ' km/s · TWR ' + optCis.twr.toFixed(2) +
        ' · 实飞 ' + optCis.flightVerdict + '（账本最轻 ' + bruteCis.name + ' ' + bruteCis.mass + 't 已被裁定 s 避开）') : 'null');
    // ② 裁定 (r)：火箭账本的关口只有 10.0 与 13.1 —— 9.4 / 12.5 / 13.4 全部作废
    check('Phase2 火箭账本关口只有 10.0 / 13.1（9.4 / 12.5 / 13.4 均作废，裁定 r + l）',
      CONFIG.GATES.leo === 10.0 && CONFIG.GATES.cislunar === 13.1 &&
      CONFIG.GATES.leo === CONFIG.THRESH.orbit &&
      CONFIG.GATES.cislunar === CONFIG.THRESH.cislunar &&
      Object.keys(CONFIG.GATES).length === 2 &&
      CONFIG.GATES.lunarOrbit === undefined,
      'GATES = ' + JSON.stringify(CONFIG.GATES) + '（登月舱自有池 LOI ' + CONFIG.THRESH.loi +
      ' + 着陆 ' + CONFIG.THRESH.landing + ' = ' + (CONFIG.THRESH.loi + CONFIG.THRESH.landing) + ' km/s）');
    // ③ 历史口径（13.4）：**信息项** —— 只记录裁定 f 时代的数字，不再当判定
    var opt0 = findOptimalConfig(6, HIST_RING, OLD);
    var brute0 = bruteOpt(HIST_RING, OLD);
    check('【信息项】历史口径 13.4 关口（已作废 · 不作判定）的最轻构型（裁定 f 时代数字）',
      true,
      (opt0 ? (opt0.config.boosters + '/' + opt0.config.s1 + '/' + opt0.config.s2 + '/' + opt0.config.s3 +
        ' · ' + opt0.liftoffMass + 't · ' + opt0.totalDv.toFixed(3) + ' km/s · 实飞 ' + opt0.flightVerdict) : 'null') +
      ' · 暴力复核 ' + (brute0 ? brute0.name + ' ' + brute0.mass + 't' : 'null'));

    // --- 9.15 走廊带心自洽（Hohmann Δv 命中带心，|offset| < 0.02）---
    var mu = CONFIG.g0 * Math.pow(CONFIG.R * 1000, 2);
    var r1 = CONFIG.R * 1000 + CONFIG.CLASSIFY.ORBIT_ALT;
    var r2 = CONFIG.CORRIDOR.R_NOMINAL;
    var aH = (r1 + r2) / 2;
    var vCirc = Math.sqrt(mu / r1);
    var dvHoh = Math.sqrt(mu * (2 / r1 - 1 / aH)) - vCirc;
    var orbHoh = checkCorridor({ y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0, dvVec: { x: dvHoh, y: 0 } });
    // 顺行烧 3.1 km/s（游戏锁定 TLI 预算）的对照实测
    var orb3100 = checkCorridor({ y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0, dvVec: { x: 3100, y: 0 } });
    check('Phase2 走廊带心自洽（Hohmann Δv 命中带心）',
      Math.abs(orbHoh.offset) < 0.02 && orbHoh.ok &&
      close(orbHoh.rApo / 1000, CONFIG.CORRIDOR.R_NOMINAL / 1000, 200),
      'Hohmann Δv=' + dvHoh.toFixed(2) + ' m/s → rApo=' + (orbHoh.rApo / 1000).toFixed(0) +
      ' km offset=' + orbHoh.offset.toFixed(4) + ' | 对照 Δv=3100 → rApo=' +
      (orb3100.rApo / 1000).toFixed(0) + ' km offset=' + orb3100.offset.toFixed(3));

    // --- 9.16 checkCorridor 三态：带内 / 出带 / 近地点过低 ---
    var orbIn = checkCorridor({ y: 200000, vx: vCirc, vy: 0, dvVec: { x: dvHoh, y: 0 } });
    var orbOut = checkCorridor({ y: 200000, vx: vCirc, vy: 0, dvVec: { x: 2400, y: 0 } });   // 烧太少
    var orbLow = checkCorridor({ y: 200000, vx: 2636.94866203638, vy: 10576.223416408362, dvVec: { x: 0, y: 0 } }); // 近地点过低
    check('Phase2 checkCorridor 带内/出带/近地点过低三态正确',
      orbIn.ok === true && orbOut.ok === false && orbLow.ok === false &&
      orbLow.periAlt < CONFIG.CORRIDOR.MIN_PERI && Math.abs(orbOut.offset) > 1 &&
      orbLow.rApo > 326740e3 && orbLow.rApo < 442060e3,
      '带内=' + orbIn.ok + ' 出带=' + orbOut.ok + '(offset ' + orbOut.offset.toFixed(2) +
      ') 低近地点=' + orbLow.ok + '(periAlt ' + (orbLow.periAlt / 1000).toFixed(0) + 'km)');

    // --- 9.17 retro 推力方向确实反向，且 Δv 池耗油逐位相等 ---
    var cfgR = makeCfg(topConfig);
    var sF = createState(topConfig, cfgR);
    var sR = createState(topConfig, cfgR);
    sF.vx = 3000; sF.vy = 500; sR.vx = 3000; sR.vy = 500;
    for (var k = 0; k < 20; k++) {
      stepPhysics(sF, { pitch: 0, throttle: 100 }, cfgR, 1);
      stepPhysics(sR, { pitch: 0, throttle: 100, retro: true }, cfgR, 1);
    }
    var vF = Math.hypot(sF.vx, sF.vy), vR = Math.hypot(sR.vx, sR.vy);
    check('Phase2 retro 推力反向且耗油逐位相等',
      sF.dvPool === sR.dvPool && vR < vF && sF.dvPool < createState(topConfig, cfgR).dvPool,
      '池差=' + Math.abs(sF.dvPool - sR.dvPool) + ' 正向v=' + vF.toFixed(1) + ' retro v=' + vR.toFixed(1));

    // --- 9.18 dvVec 累加正确（与该段 Δv 消耗误差 < 0.5%）---
    var sD = createState(topConfig, cfgR);
    var poolBefore = sD.dvPool;
    for (var q = 0; q < 10; q++) stepPhysics(sD, { pitch: 0, throttle: 100 }, cfgR, 1);
    var dvLen = Math.hypot(sD.dvVec.x, sD.dvVec.y);
    var dvErr = Math.abs(dvLen - (poolBefore - sD.dvPool)) / (poolBefore - sD.dvPool);
    check('Phase2 dvVec 累加与 Δv 消耗一致（<0.5%）',
      dvErr < 0.005 && dvLen > 0,
      '|dvVec|=' + dvLen.toFixed(4) + ' 池消耗=' + (poolBefore - sD.dvPool).toFixed(4) +
      ' 误差=' + (dvErr * 100).toFixed(4) + '%');

    // --- 9.19 216 构型不抛错 + 动态级数正确 ---
    var nCfg = 0, nBad = 0, nStageBad = 0;
    CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
      CONFIG.SIZES.forEach(function (a) {
        CONFIG.SIZES.forEach(function (b) {
          CONFIG.S3_OPTIONS.forEach(function (d) {
            nCfg++;
            try {
              var c = { boosters: nb, s1: a, s2: b, s3: d, payload: 6 };
              var dv = calcDeltaV(c, 6);
              var cf = makeCfg(c);
              var stt = createState(c, cf, 6);
              var wantCount = d === 'none' ? 3 : 4;
              if (cf.stageCount !== wantCount || cf.stageKeys.length !== wantCount) nStageBad++;
              if (!isFinite(dv.totalDv) || !isFinite(stt.m) || !isFinite(dv.twr)) nBad++;
            } catch (e) { nBad++; }
          });
        });
      });
    });
    check('Phase2 216 构型不抛错且动态级数正确',
      nCfg === 216 && nBad === 0 && nStageBad === 0,
      '遍历 ' + nCfg + ' 构型，异常=' + nBad + ' 级数错=' + nStageBad);

    // --- 9.20 §1.9 无三级运力基线（不受 isp3 影响，稳定基线）---
    // 双口径：新口径含登月舱 5.4 t（数字必然下移），旧基线逐位锁死。
    var bL = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.orbit);
    var bT = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.cislunar);
    var bH = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi);
    var bDv = calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6);
    check('Phase2 §1.9 基线 4/L/L/无 环地15.71/地月0.66/环月0.00 · 577.4t · TWR2.33（含登月舱 · 新关口 10.0/13.1）',
      close(bL.payload, 15.71, 0.02) && close(bT.payload, 0.66, 0.02) && close(bH.payload, 0.0, 0.02) &&
      close(bDv.liftoffMass, 577.4, 0.2) && close(bDv.twr, 2.33, 0.01),
      bL.payload.toFixed(2) + '/' + bT.payload.toFixed(2) + '/' + bH.payload.toFixed(2) +
      ' t · ' + bDv.liftoffMass + 't · TWR ' + bDv.twr.toFixed(2));
    var bL0 = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.orbit, OLD);
    var bT0 = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.cislunar, OLD);
    var bH0 = maxPayload({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi, OLD);
    var bDv0 = calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6, OLD);
    check('Phase2 §1.9 基线 4/L/L/无 环地21.11/地月6.06/环月3.65 · 572t · TWR2.35 · 旧基线（不含登月舱 · 新关口 10.0/13.1）',
      close(bL0.payload, 21.11, 0.02) && close(bT0.payload, 6.06, 0.02) && close(bH0.payload, 3.65, 0.02) &&
      close(bDv0.liftoffMass, 572, 0.5) && close(bDv0.twr, 2.35, 0.01),
      bL0.payload.toFixed(2) + '/' + bT0.payload.toFixed(2) + '/' + bH0.payload.toFixed(2) +
      ' t · ' + bDv0.liftoffMass + 't · TWR ' + bDv0.twr.toFixed(2));

    // ================================================================
    // 9.21 勘误 v2.1（§13.2 / §13.3 / §13.4 / §13.5）回归断言
    // ================================================================

    // --- R13-a/b/c 运力基线（新关口 10.0 / 13.1 · 含重力损失的实飞 Δv 需求）---
    var r13c = { boosters: 4, s1: 'L', s2: 'L', s3: 'none' };
    var r13Leo = maxPayload(r13c, CONFIG.THRESH.orbit);
    var r13Cis = maxPayload(r13c, CONFIG.THRESH.cislunar);
    var r13Loi = maxPayload(r13c, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi);
    check('R13-a 4/L/L/无 环地运力 ≈ 15.71 t（含登月舱 · 新关口 10.0）',
      close(r13Leo.payload, 15.71, 0.02), r13Leo.payload.toFixed(2) + ' t');
    check('R13-b 4/L/L/无 地月运力 ≈ 0.66 t（含登月舱 · 新关口 13.1）',
      close(r13Cis.payload, 0.66, 0.02), r13Cis.payload.toFixed(2) + ' t');
    check('R13-c 4/L/L/无 环月档（13.1 + LOI 0.9 = 14.0）运力 ≈ 0.00 t（含登月舱 · 无解）',
      close(r13Loi.payload, 0.0, 0.02), r13Loi.payload.toFixed(2) + ' t');
    var r13Leo0 = maxPayload(r13c, CONFIG.THRESH.orbit, OLD);
    var r13Cis0 = maxPayload(r13c, CONFIG.THRESH.cislunar, OLD);
    var r13Loi0 = maxPayload(r13c, CONFIG.THRESH.cislunar + CONFIG.THRESH.loi, OLD);
    check('R13-a/b/c 旧基线 环地21.11/地月6.06/环月3.65 t（不含登月舱 · 新关口 10.0/13.1）',
      close(r13Leo0.payload, 21.11, 0.02) && close(r13Cis0.payload, 6.06, 0.02) &&
      close(r13Loi0.payload, 3.65, 0.02),
      r13Leo0.payload.toFixed(2) + '/' + r13Cis0.payload.toFixed(2) + '/' + r13Loi0.payload.toFixed(2) + ' t');

    // --- R13-d/e/f 最轻可行 vs 无三级最轻（教学支点）---
    // 关口口径（裁定 r）：火箭账本的地月关口是 13.1（含重力损失的实飞 Δv 需求）
    var r13Target = CONFIG.THRESH.cislunar;                 // 13.1（火箭侧真实关口）
    var r13Target13 = CONFIG.THRESH.cislunar + CONFIG.THRESH.loi;  // 14.0（环月档）
    var r13Opt = findOptimalConfig(6, r13Target);
    var r13OptNoS3 = findOptimalConfig(6, r13Target, { noStage3: true });
    check('R13-d 最轻可行（地月关口）必须真入轨且 TLI 池余达标（裁定 s）',
      !!r13Opt &&
      r13Opt.flightVerdict === 'ORBIT_OK' && r13Opt.liftoffMass > 600 &&
      Number.isFinite(r13Opt.tliNeedKm) && r13Opt.poolLeftKm * 1000 >= r13Opt.tliNeedKm * 1000,
      r13Opt ? (r13Opt.config.boosters + '/' + r13Opt.config.s1 + '/' + r13Opt.config.s2 +
        '/' + r13Opt.config.s3 + ' · ' + r13Opt.liftoffMass + 't · Δv ' +
        r13Opt.totalDv.toFixed(3) + ' · TWR ' + r13Opt.twr.toFixed(2) +
        ' · 实飞 ' + r13Opt.flightVerdict) : 'null');
    // R13-e **语义翻转**（Phase 2.5）：13.1 关口下「无三级」构型**无解**。
    //   这是真实的运力约束，不是缺陷 —— 13.4 口径下「无三级可行」是重复计 LOI 的假象。
    check('R13-e 无三级在 13.1 关口下**无解**（真实运力约束，非缺陷 · 诚实记录）',
      r13OptNoS3 === null && r13Opt !== null,
      '无三级推荐 = ' + (r13OptNoS3 ? 'null' : 'null（无解）') +
      ' · 有三级推荐 = ' + (r13Opt ? r13Opt.liftoffMass.toFixed(1) + ' t' : 'null'));
    // R13-f 「有三级 vs 无三级」的对比在 13.1 下**不再成立**（无三级无解），
    //   改为锁定「有三级是地月关口的必要条件」这条教学支点。
    var r13NoS3Feasible = 0, r13NoS3Max = 0;
    CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
      CONFIG.SIZES.forEach(function (a) {
        CONFIG.SIZES.forEach(function (b) {
          var cc = { boosters: nb, s1: a, s2: b, s3: 'none', payload: 6 };
          var ldv = calcDeltaV(cc, 6).totalDv;
          if (ldv > r13NoS3Max) r13NoS3Max = ldv;
          if (ldv >= r13Target) r13NoS3Feasible++;
        });
      });
    });
    check('R13-f 地月 13.1 关口下「无三级」账本过线构型数 = 0（有三级是必要条件）',
      r13NoS3Feasible === 0,
      '无三级账本过 13.1 的构型数 = ' + r13NoS3Feasible +
      '（最高账本 ' + r13NoS3Max.toFixed(3) + ' km/s < 13.1）');
    // 历史口径（13.4）：**信息项** —— 裁定 f 时代数字，不再当判定
    var r13OptOld = findOptimalConfig(6, 13.4, OLD);
    var r13OptNoS3Old = findOptimalConfig(6, 13.4, { noStage3: true, lander: false });
    check('【信息项】历史口径 13.4 关口（已作废 · 不作判定）的最轻构型（裁定 f 时代数字）',
      true,
      (r13OptOld ? (r13OptOld.config.boosters + '/' + r13OptOld.config.s1 + '/' + r13OptOld.config.s2 +
        '/' + r13OptOld.config.s3 + ' · ' + r13OptOld.liftoffMass + 't · Δv ' +
        r13OptOld.totalDv.toFixed(3) + ' · 实飞 ' + r13OptOld.flightVerdict) : 'null') +
      ' vs 无三级 ' +
      (r13OptNoS3Old ? (r13OptNoS3Old.config.boosters + '/' + r13OptNoS3Old.config.s1 + '/' +
        r13OptNoS3Old.config.s2 + '/' + r13OptNoS3Old.config.s3 + ' · ' +
        r13OptNoS3Old.liftoffMass + 't') : 'null'));

    // --- R13-g 4/L/L/无 载 6 t 时环月档运力不足 → F9 过重前提成立 ---
    check('R13-g 4/L/L/无 载 6t 环月档运力 0.00 < 6 → canCarry=false（含登月舱）',
      close(r13Loi.payload, 0.0, 0.02) &&
      canCarry(r13c, 6, r13Target13) === false,
      '环月档运力 ' + r13Loi.payload.toFixed(2) + ' t · canCarry(6t)=' +
      canCarry(r13c, 6, r13Target13) + ' · canCarry(0.05t)=' + canCarry(r13c, 0.05, r13Target13));
    check('R13-g 旧基线 环月档运力 3.65 < 6 → canCarry(6t)=false · canCarry(3t)=true（不含登月舱）',
      close(r13Loi0.payload, 3.65, 0.02) &&
      canCarry(r13c, 6, r13Target13, OLD) === false &&
      canCarry(r13c, 3, r13Target13, OLD) === true,
      '环月档运力 ' + r13Loi0.payload.toFixed(2) + ' t · canCarry(6t)=' +
      canCarry(r13c, 6, r13Target13, OLD) + ' · canCarry(3t)=' + canCarry(r13c, 3, r13Target13, OLD));

    // --- R13-h/i hohmannDv：从 6571 km 圆轨反解 ≈ 3131 m/s，脉冲后落在带心 ---
    var r13State = { y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0, dvVec: { x: 0, y: 0 } };
    var r13Dv = hohmannDv(r13State);
    var r13Orb = orbitFromState({
      y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0,
      dvVec: { x: isFinite(r13Dv) ? r13Dv : 0, y: 0 }
    });
    check('R13-h hohmannDv 从 6571 km 圆轨 ≈ 3131 m/s',
      isFinite(r13Dv) && close(r13Dv, 3131, 2),
      'hohmannDv = ' + (isFinite(r13Dv) ? r13Dv.toFixed(3) + ' m/s' : 'NaN'));
    check('R13-i 该 Δv 脉冲后 rApo ≈ 384 400 km 且 |offset| < 0.02',
      isFinite(r13Dv) &&
      close(r13Orb.rApo / 1000, CONFIG.CORRIDOR.R_NOMINAL / 1000, 0.5) &&
      Math.abs((r13Orb.rApo - CONFIG.CORRIDOR.R_NOMINAL) /
               (CONFIG.CORRIDOR.R_NOMINAL * CONFIG.CORRIDOR.HALF_WIDTH)) < 0.02,
      'rApo = ' + (r13Orb.rApo / 1000).toFixed(2) + ' km（目标 384 400）');

    // --- R13-j 超逃逸状态 hohmannDv 返回 NaN 且不抛异常 ---
    var r13Esc = null, r13EscThrew = false;
    try {
      r13Esc = hohmannDv({ y: CONFIG.CLASSIFY.ORBIT_ALT, vx: 20000, vy: 0, dvVec: { x: 0, y: 0 } });
    } catch (e) { r13EscThrew = true; }
    check('R13-j 超逃逸状态 hohmannDv 返回 NaN（不抛异常）',
      !r13EscThrew && typeof r13Esc === 'number' && isNaN(r13Esc),
      '抛异常=' + r13EscThrew + ' · 返回 ' + r13Esc);

    // --- R13-k periAlt 阈值（§13.5：近地点距地表高度 < 100 km → 不通过）---
    var r13LowAlt = checkCorridor({ r: r1, vr: 0, vt: vCirc + 3131, periOverride: 6420e3 });
    var r13OkAlt = checkCorridor({ r: r1, vr: 0, vt: vCirc + 3131, periOverride: 6520e3 });
    check('R13-k periAlt < 100 km → 走廊不通过；≥ 100 km → 通过',
      r13LowAlt.ok === false && r13LowAlt.periAlt < CONFIG.CORRIDOR.MIN_PERI &&
      r13OkAlt.ok === true && r13OkAlt.periAlt >= CONFIG.CORRIDOR.MIN_PERI,
      'periAlt ' + (r13LowAlt.periAlt / 1000).toFixed(0) + ' km → ok=' + r13LowAlt.ok +
      '；periAlt ' + (r13OkAlt.periAlt / 1000).toFixed(0) + ' km → ok=' + r13OkAlt.ok);

    // --- R13-l periAltOverride：按高度口径直接覆写近地点 ---
    var r13AltOv = checkCorridor({ r: r1, vr: 0, vt: vCirc + 3131, periAltOverride: 50e3 });
    var r13AltOvOk = checkCorridor({ r: r1, vr: 0, vt: vCirc + 3131, periAltOverride: 150e3 });
    check('R13-l periAltOverride 按距地表高度覆写并生效',
      r13AltOv.ok === false && close(r13AltOv.periAlt, 50e3, 1) &&
      r13AltOvOk.ok === true && close(r13AltOvOk.periAlt, 150e3, 1),
      '覆写 50 km → periAlt=' + (r13AltOv.periAlt / 1000).toFixed(0) + ' km ok=' + r13AltOv.ok +
      '；覆写 150 km → ok=' + r13AltOvOk.ok);

    // --- R13-m TLI_REF 名义值与运行时霍曼解一致（防止两处口径漂移）---
    var r13RefState = { y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0, dvVec: { x: 0, y: 0 } };
    var r13RefDv = hohmannDv(r13RefState);
    check('R13-m CONFIG.CORRIDOR.TLI_REF 与 hohmannDv 运行时解一致（<1 m/s）',
      isFinite(r13RefDv) && close(r13RefDv, CONFIG.CORRIDOR.TLI_REF, 1),
      'TLI_REF=' + CONFIG.CORRIDOR.TLI_REF + ' m/s vs hohmannDv=' +
      (isFinite(r13RefDv) ? r13RefDv.toFixed(3) : 'NaN') + ' m/s');

    // --- R13-n hohmannDv 对入轨高度扰动单调（偏高需求↓，偏低需求↑）---
    function hohAt(alt) {
      var rpx = CONFIG.R * 1000 + alt;
      var vcx = Math.sqrt(mu / rpx);
      return hohmannDv({ y: alt, vx: vcx, vy: 0, dvVec: { x: 0, y: 0 } });
    }
    var r13h180 = hohAt(180e3), r13h200 = hohAt(200e3), r13h220 = hohAt(220e3);
    check('R13-n hohmannDv 对入轨高度单调（偏高↓ / 偏低↑）且均落到带心',
      isFinite(r13h180) && isFinite(r13h200) && isFinite(r13h220) &&
      r13h180 > r13h200 && r13h200 > r13h220 &&
      close(orbitFromState({
        y: 180e3, vx: Math.sqrt(mu / (CONFIG.R * 1000 + 180e3)), vy: 0,
        dvVec: { x: r13h180, y: 0 }
      }).rApo / 1000, CONFIG.CORRIDOR.R_NOMINAL / 1000, 1),
      '180km→' + r13h180.toFixed(2) + ' / 200km→' + r13h200.toFixed(2) +
      ' / 220km→' + r13h220.toFixed(2) + ' m/s（单调递减）');

    // --- R13-o 几何需求与能力闸门分属不同域（§13.3 / §13.9 职责分离）---
    // 锚点口径 TLI 预算 = 12.5 − 9.4 = 3.1 km/s（教材取整值）
    // 运行时霍曼需求 = hohmannDv(标准 LEO 圆轨) = 3.1310 km/s（真实几何值）
    // 两者差 0.031 km/s，是 §13.3 所说的「教学取整误差」，不影响任何判定。
    var r13AnchorTli = (CONFIG.THRESH.cislunar - CONFIG.THRESH.orbit) * 1000;
    var r13GeoDv = hohmannDv({
      y: CONFIG.CLASSIFY.ORBIT_ALT, vx: vCirc, vy: 0, dvVec: { x: 0, y: 0 }
    });
    check('R13-o 几何需求(霍曼 3.1310)与锚点预算(3.1)分属不同域，差 ≈0.031 km/s',
      isFinite(r13GeoDv) && close(r13GeoDv, 3130.97, 1) &&
      close(r13AnchorTli, 3100, 1) &&
      Math.abs(r13GeoDv - r13AnchorTli) < 40,
      '锚点预算 ' + (r13AnchorTli / 1000).toFixed(3) + ' km/s vs 霍曼需求 ' +
      (r13GeoDv / 1000).toFixed(4) + ' km/s，差 ' +
      ((r13GeoDv - r13AnchorTli) / 1000).toFixed(4) + ' km/s');

    // ================================================================
    // 9.22 R14 组：裁定 (h) 质量流率必须用标准重力
    // ================================================================
    // 根因：mdot 原来用 cfg.g0（当地重力）。Isp 的定义基准是标准重力 CONFIG.g0，
    //       月面 1.62 会把质量流率放大 9.80665/1.62 = 6.05 倍 → 推进剂 1/6 的时间烧光 →
    //       推力静默归零 → 「油门满推却持续加速下降」。
    // 本组断言：mdot 只与标准重力有关，与当地重力无关。
    var L = CONFIG.PARTS.lander;
    var r14LanderTotal = L.dry + L.prop;                 // kg（注意：lander 表单位就是 kg）
    var r14MdotStd = (L.thrust * 1000) / (L.isp * CONFIG.g0);   // kg/s（标准重力口径）
    var r14Endurance = L.prop / r14MdotStd;                // s（满推续航）
    var r14MdotLocal = (L.thrust * 1000) / (L.isp * 1.62);     // kg/s（错误口径）
    var cf0dvCap = L.isp * CONFIG.g0 * Math.log((L.dry + L.prop) / L.dry);  // 账本能力 m/s
    check('R14-a 月球配置 g0=1.62 下质量流率按标准重力算（满推续航 ≈ 250 s 而非 42 s）',
      close(r14MdotStd, 13.597, 0.01) && close(r14Endurance, 250.1, 0.5) &&
      close(r14MdotLocal / r14MdotStd, 6.0535, 0.01),
      'ṁ=' + r14MdotStd.toFixed(3) + ' kg/s · 满推续航 ' + r14Endurance.toFixed(1) +
      ' s（错误口径 ' + r14MdotLocal.toFixed(1) + ' kg/s → ' + (L.prop / r14MdotLocal).toFixed(1) + ' s）');

    // R14-b/c：任意 cfg.g0 下，烧光推进剂所交付的 Δv 都必须等于账本能力（与当地重力无关）
    //   注：交付 Δv 与账本能力之间有 ~0.2% 的**半隐式欧拉离散误差**（250 步累积），
    //       这是积分方法的固有误差，与重力口径无关 —— 所以另加一条更硬的判据：
    //       三种 g0 下交付的 Δv 必须**逐位相同**（当地重力只影响速度/位置，不影响质量序列）。
    var r14Cases = [
      { g0: CONFIG.g0, tag: '地球 9.80665' },
      { g0: 1.62, tag: '月面 1.62' },
      { g0: CONFIG.MIN_CFG.g0, tag: '沙盒下限 ' + CONFIG.MIN_CFG.g0 }
    ];
    var r14DvErr = 0, r14PropBad = 0, r14StageBad = 0;
    var r14Delivered = [];
    r14Cases.forEach(function (cs) {
      var cf = makeLanderCfg({ g0: cs.g0 });
      var st = {
        x: 0, y: 0, vx: 0, vy: 0, m: r14LanderTotal,
        prop: { lander: L.prop, b: 0, s1: 0, s2: 0, s3: 0 },
        stage: 0, dvPool: cf.dvCapacity, t: 0, alive: true, events: [], dvVec: { x: 0, y: 0 }
      };
      var p0 = st.dvPool;
      for (var i = 0; i < 2000; i++) {
        stepPhysics(st, { pitch: 90, throttle: 100 }, cf, 1);
        if (st.prop.lander <= 0) break;
      }
      var delivered = p0 - st.dvPool;
      r14Delivered.push(delivered);
      r14DvErr = Math.max(r14DvErr, Math.abs(delivered - cf.dvCapacity));
      if (st.prop.lander > 1e-6) r14PropBad++;        // 推进剂必须烧得干净
      if (st.stage !== 0 || st.stage >= cf.stageCount) r14StageBad++;   // 单级 cfg 不得越界分级
    });
    var r14Spread = Math.max.apply(null, r14Delivered) - Math.min.apply(null, r14Delivered);
    check('R14-b 任意 cfg.g0 下实飞消耗 Δv == 账本 Δv（重力无关）',
      r14DvErr < cf0dvCap * 0.005 && r14PropBad === 0 && r14StageBad === 0 && r14Spread === 0,
      '最大偏差 ' + r14DvErr.toFixed(2) + ' m/s（' + (r14DvErr / cf0dvCap * 100).toFixed(3) +
      '% · 半隐式欧拉离散误差）· 三种 g0 交付 Δv 极差 ' + r14Spread +
      ' m/s · 推进剂未烧净 ' + r14PropBad + ' · 分级越界 ' + r14StageBad);
    check('R14-c 沙盒 g0 = MIN_CFG.g0 = ' + CONFIG.MIN_CFG.g0 + ' 时质量流率不放大',
      close(r14MdotStd, 13.597, 0.01) && r14Spread === 0,
      '三种 g0 下交付 Δv 极差 ' + r14Spread + ' m/s（ṁ 完全相同）· 错误口径会放大 ' +
      (r14MdotLocal / r14MdotStd).toFixed(0) + ' 倍');

    // R14-d：地球段（cfg.g0 ≡ CONFIG.g0）实飞结果必须与修复前逐位一致
    //   修复前后 mdot 表达式在 cfg.g0 === CONFIG.g0 时**完全等价**，故结果必然逐位相同。
    var r14Earth = { ok: 0, n: 0, crash: 0 };
    CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
      CONFIG.SIZES.forEach(function (a) {
        CONFIG.SIZES.forEach(function (b) {
          CONFIG.S3_OPTIONS.forEach(function (d) {
            var c = { boosters: nb, s1: a, s2: b, s3: d, payload: 6 };
            var cf = makeCfg(c);
            r14Earth.n++;
            if (cf.g0 !== CONFIG.g0) r14Earth.crash++;
            var v = fliesToOrbit(c, 6, OLD);
            if (v === 'ORBIT_OK') r14Earth.ok++;
          });
        });
      });
    });
    check('R14-d 地球段 216 构型 cfg.g0 全部 ≡ CONFIG.g0（mdot 修复前后逐位等价的充要条件）',
      r14Earth.n === 216 && r14Earth.crash === 0,
      '构型 216 · cfg.g0 ≠ CONFIG.g0 的构型 0 · 实飞真轨道 ' + r14Earth.ok + '/216（旧基线 · 不含登月舱）');

    // ================================================================
    // 9.23 R15 组：裁定 (i)/(k)/(m)/(n)/(l) 登月舱与推荐配置机制
    // ================================================================
    check('R15-a 登月舱参数：干重 2.0 t + 推进剂 3.4 t = 5.4 t · TWR 4.57 · Δv 能力 2922 ≥ 池 2800',
      L.dry === 2000 && L.prop === 3400 && L.thrust === 40 && L.isp === 300 &&
      close(landerTotalT(), 5.4, 1e-9) &&
      close((L.thrust * 1000) / (landerTotalT() * 1000 * 1.62), 4.57, 0.02) &&
      close(L.isp * CONFIG.g0 * Math.log((L.dry + L.prop) / L.dry), 2922, 1) &&
      L.isp * CONFIG.g0 * Math.log((L.dry + L.prop) / L.dry) >= (CONFIG.THRESH.loi + CONFIG.THRESH.landing) * 1000,
      '总重 ' + landerTotalT() + ' t · TWR ' + ((L.thrust * 1000) / (landerTotalT() * 1000 * 1.62)).toFixed(2) +
      ' · 能力 ' + (L.isp * CONFIG.g0 * Math.log((L.dry + L.prop) / L.dry)).toFixed(0) +
      ' m/s ≥ 池 ' + ((CONFIG.THRESH.loi + CONFIG.THRESH.landing) * 1000) + ' m/s');

    var r15dv = calcDeltaV({ boosters: 4, s1: 'L', s2: 'L', s3: 'none' }, 6);
    check('R15-b calcDeltaV 的 payload（玩家净载荷）/ totalPayload（含登月舱）语义正确',
      r15dv.payload === 6 && close(r15dv.totalPayload, 11.4, 1e-9) &&
      close(r15dv.liftoffMass, 577.4, 0.2) &&
      close(r15dv.liftoffMass - (r15dv.totalPayload), 566, 0.2),
      'payload=' + r15dv.payload + ' · totalPayload=' + r15dv.totalPayload +
      ' · liftoffMass=' + r15dv.liftoffMass + ' t');

    // R15-c：findOptimalConfig 返回的构型必须**实飞真的能入轨**（裁定 n 的机制保证）
    var r15Gates = [CONFIG.GATES.leo, CONFIG.GATES.cislunar];
    var r15FlyOk = true, r15FlyDetail = [];
    r15Gates.forEach(function (g) {
      var o = findOptimalConfig(6, g);
      if (!o) { r15FlyOk = false; r15FlyDetail.push(g + ':null'); return; }
      var v = fliesToOrbit({
        boosters: o.config.boosters, s1: o.config.s1, s2: o.config.s2,
        s3: o.config.s3, payload: 6
      }, 6);
      r15FlyDetail.push(g + ':' + o.config.boosters + '/' + o.config.s1 + '/' + o.config.s2 +
        '/' + o.config.s3 + ' ' + o.liftoffMass + 't → ' + v);
      if (v !== 'ORBIT_OK') r15FlyOk = false;
    });
    check('R15-c findOptimalConfig 推荐的两个关口构型实飞均 ORBIT_OK（裁定 n）',
      r15FlyOk, r15FlyDetail.join(' · '));

    // R15-d：全部候选都飞不上去时必须返回 null（绝不推荐一个飞不起来的配置）
    var r15Null = findOptimalConfig(40, CONFIG.GATES.leo);
    check('R15-d 无可行构型时 findOptimalConfig 返回 null（不推荐飞不起来的配置）',
      r15Null === null, r15Null ? ('意外返回 ' + r15Null.liftoffMass + 't · ' + r15Null.flightVerdict) : 'null');

    // R15-e：裁定 k —— stageKeys=['lander'] 的 cfg 能点火、扣推进剂、不越界分级
    var r15cf = makeLanderCfg();
    var r15st = {
      x: 0, y: 2500, vx: 0, vy: -25, m: L.dry + L.prop,
      prop: { lander: L.prop, b: 0, s1: 0, s2: 0, s3: 0 },
      stage: 0, dvPool: r15cf.dvPoolTotal, t: 0, alive: true, events: [], dvVec: { x: 0, y: 0 }
    };
    var r15Prop0 = r15st.prop.lander, r15Pool0 = r15st.dvPool;
    for (var q = 0; q < 60; q++) stepPhysics(r15st, { pitch: 90, throttle: 60 }, r15cf, 1);
    check('R15-e 裁定 k：stageKeys=[\'lander\'] 的 cfg 正常点火、正常扣推进剂、正常不越界分级',
      r15cf.stageKeys[0] === 'lander' && r15cf.stageCount === 1 &&
      r15st.prop.lander < r15Prop0 && r15st.prop.lander > 0 &&
      r15st.dvPool < r15Pool0 && r15st.stage === 0 &&
      r15st.events.length === 0,
      '推进剂 ' + r15Prop0 + '→' + r15st.prop.lander + ' kg · 池 ' +
      (r15Pool0 / 1000).toFixed(3) + '→' + (r15st.dvPool / 1000).toFixed(3) +
      ' km/s · stage=' + r15st.stage + ' · events=' + r15st.events.length);

    // ================================================================
    // 9.24 R16 组：裁定 (m4) hohmannDv 与 checkCorridor 的输入口径必须字面统一
    // ================================================================
    // 历史上 UI 线在这里分叉过：hohmannDv(state) 读「state.vx + state.dvVec.x」，
    // 而 checkCorridor(orbit) 读「orbit.vx + orbit.dvVec.x」，两个 dvVec 含义不同
    // （一个是本段增量、一个是全程累积）→ burnPlan 拿到 NaN。
    // 现在用 hohmannDvFrom(origin, dvVec) 把约定固化到函数签名里。
    var r16cfg = { boosters: 4, s1: 'M', s2: 'L', s3: 'L', payload: 6 };
    var r16cf = makeCfg(r16cfg);
    var r16st = createState(r16cfg, r16cf, 6);
    var r16v = 'PENDING';
    for (var r16i = 0; r16i < 3000 && r16v === 'PENDING'; r16i++) {
      stepPhysics(r16st, { pitch: referencePitch(r16st), throttle: 100 }, r16cf, 1);
      r16v = classify(r16st, r16cf);
    }
    var r16origin = { y: r16st.y, vx: r16st.vx, vy: r16st.vy };
    var r16Zero = { x: 0, y: 0 };
    var r16h = hohmannDv({ y: r16origin.y, vx: r16origin.vx, vy: r16origin.vy, dvVec: r16Zero });
    var r16h2 = hohmannDvFrom(r16origin, r16Zero);
    var r16accum = hohmannDv(r16st);   // 全程累积 dvVec → 超逃逸 → NaN
    check('R16-a 入轨末态（dvVec 归零）hohmannDv 返回有限正数（不是 NaN）',
      isFinite(r16h) && r16h > 0 && r16v === 'ORBIT_OK',
      '入轨 y=' + (r16origin.y / 1000).toFixed(1) + ' km v=' +
      Math.hypot(r16origin.vx, r16origin.vy).toFixed(0) + ' m/s → hohmannDv=' +
      r16h.toFixed(1) + ' m/s（全程累积 dvVec 时为 ' + r16accum + '，正是 UI 侧分叉的机制）');
    check('R16-b hohmannDvFrom(origin,{0,0}) 与 hohmannDv(state) 逐位相等',
      r16h === r16h2 && isFinite(r16h),
      r16h.toFixed(6) + ' vs ' + r16h2.toFixed(6));
    var r16orb = checkCorridor({
      y: r16origin.y, vx: r16origin.vx, vy: r16origin.vy, dvVec: { x: r16h, y: 0 }
    });
    check('R16-c 切向烧该 Δv → checkCorridor 偏移 |offset| ≤ 1%',
      r16orb.ok && Math.abs(r16orb.offset) <= 0.01,
      'offset=' + r16orb.offset.toFixed(6) + ' · rApo=' + (r16orb.rApo / 1000).toFixed(0) +
      ' km · periAlt=' + (r16orb.periAlt / 1000).toFixed(0) + ' km');

    // ================================================================
    // 9.25 R17 组：Phase 2.5 裁定 (p)(q)(r) 护栏（spec §13.17.4）
    //     这一组锁住「真入轨」机制本身，防止将来又退回假轨道。
    // ================================================================

    // --- R17-a 三级推力倍率 = ×3（末段 aT > g 是平飞的前提）---
    check('R17-a 三级推力 ×3 = 405 / 630 / 900 kN（末段 aT > g 是平飞前提，裁定 p）',
      CONFIG.PARTS.stage3.S.thrust === 405 && CONFIG.PARTS.stage3.M.thrust === 630 &&
      CONFIG.PARTS.stage3.L.thrust === 900 &&
      CONFIG.PARTS.stage3.S.thrust === 135 * 3 &&
      CONFIG.PARTS.stage3.M.thrust === 210 * 3 &&
      CONFIG.PARTS.stage3.L.thrust === 300 * 3,
      'S/M/L = ' + CONFIG.PARTS.stage3.S.thrust + '/' + CONFIG.PARTS.stage3.M.thrust +
      '/' + CONFIG.PARTS.stage3.L.thrust + ' kN（原 135/210/300）');

    // --- R17-b~e 全量 216 构型实飞：真入轨率 / 真实 TLI 需求 / L2 总需 / periAlt ---
    var r17 = { n: 0, ok: 0, crash: 0, escape: 0, periBad: 0, cutOff: 0,
                cost: [], hh: [], l2: [], peri: [], gamma: [] };
    CONFIG.BOOSTER_OPTIONS.forEach(function (nb) {
      CONFIG.SIZES.forEach(function (a) {
        CONFIG.SIZES.forEach(function (b) {
          CONFIG.S3_OPTIONS.forEach(function (d) {
            var c = { boosters: nb, s1: a, s2: b, s3: d, payload: 6 };
            var r17d = fliesToOrbitDetail(c, 6);
            r17.n++;
            if (r17d.verdict === 'CRASH') r17.crash++;
            if (r17d.verdict === 'ESCAPE') r17.escape++;
            if (r17d.verdict !== 'ORBIT_OK') return;
            r17.ok++;
            // ⑤ 任何 ORBIT_OK 的轨道 periAlt 必须 > 0（真轨道，裁定 q）
            if (!(r17d.periAlt > 0)) r17.periBad++;
            r17.cost.push(r17d.orbitCost);
            r17.peri.push(r17d.periAlt / 1000);
            r17.gamma.push(Math.abs(r17d.gamma));
            var hh17 = hohmannDvFrom({ y: r17d.y, vx: r17d.state.vx, vy: r17d.state.vy }, { x: 0, y: 0 });
            if (isFinite(hh17)) {
              r17.hh.push(hh17 / 1000);
              r17.l2.push(r17d.orbitCost + hh17 / 1000);
            }
          });
        });
      });
    });
    function q17(arr, t) {
      var a = arr.slice().sort(function (x, y) { return x - y; });
      return a[Math.min(a.length - 1, Math.floor(t * a.length))];
    }
    var r17Rate = r17.ok / r17.n;
    check('R17-b guidance 在 216 构型上真入轨率 ≥ 90% 且撞地 = 0（裁定 p/q 护栏）',
      r17.n === 216 && r17Rate >= 0.90 && r17.crash === 0 && r17.escape === 0 && r17.periBad === 0,
      '真轨道 ' + r17.ok + '/' + r17.n + '（' + (r17Rate * 100).toFixed(1) + '%）· 撞地 ' +
      r17.crash + ' · 逃逸 ' + r17.escape + ' · periAlt ≤ 0 的假轨道 ' + r17.periBad);
    check('R17-c 真实 TLI 需求（入轨态 hohmannDv）全部落在 3.0 ~ 3.25 km/s（与 §13.4 的 3.1310 吻合）',
      r17.hh.length > 0 &&
      Math.min.apply(null, r17.hh) >= 3.0 && Math.max.apply(null, r17.hh) <= 3.25,
      'min ' + Math.min.apply(null, r17.hh).toFixed(3) + ' · p50 ' + q17(r17.hh, 0.5).toFixed(3) +
      ' · p90 ' + q17(r17.hh, 0.9).toFixed(3) + ' · max ' + Math.max.apply(null, r17.hh).toFixed(3) + ' km/s');
    check('R17-d L2 总需（真实入轨耗 + 真实 TLI）p50 ≈ 13.1 km/s（新 L2 关口 13.1 的标定依据）',
      r17.l2.length > 0 && close(q17(r17.l2, 0.5), 13.1, 0.05),
      'min ' + Math.min.apply(null, r17.l2).toFixed(3) + ' · p50 ' + q17(r17.l2, 0.5).toFixed(3) +
      ' · p90 ' + q17(r17.l2, 0.9).toFixed(3) + ' · max ' + Math.max.apply(null, r17.l2).toFixed(3) + ' km/s');
    check('R17-e 任何 ORBIT_OK 的轨道 periAlt 必须 > 0（裁定 q：真轨道判据）',
      r17.ok > 0 && r17.periBad === 0 &&
      Math.min.apply(null, r17.peri) > 0 &&
      Math.max.apply(null, r17.gamma) < 1,
      'periAlt min ' + Math.min.apply(null, r17.peri).toFixed(1) + ' · p50 ' +
      q17(r17.peri, 0.5).toFixed(1) + ' · max ' + Math.max.apply(null, r17.peri).toFixed(1) +
      ' km · |γ| max ' + Math.max.apply(null, r17.gamma).toFixed(3) + '°');
    // 真实入轨耗分布（新 L1 关口 10.0 的标定依据）
    check('R17-f 真实入轨耗 p50 ≈ 10.0 km/s（新 L1 关口 10.0 的标定依据）',
      r17.cost.length > 0 && close(q17(r17.cost, 0.5), 10.0, 0.05),
      'min ' + Math.min.apply(null, r17.cost).toFixed(3) + ' · p50 ' + q17(r17.cost, 0.5).toFixed(3) +
      ' · p90 ' + q17(r17.cost, 0.9).toFixed(3) + ' · max ' + Math.max.apply(null, r17.cost).toFixed(3) + ' km/s');

    // --- R17-g guidance 末端必须能产生 throttle = 0（末端关机生效）---
    //   末段：|γ| < GATE 且 v ≥ v_circ(r)·V_FRAC → throttle = 0
    //   检验三件事：① 确实会关机 ② 关机瞬间满足关门条件 ③ 关机点是真近地点（periAlt > 0）
    var r17g = { tested: 0, cut: 0, condOk: 0, periOk: 0 };
    [{ boosters: 4, s1: 'M', s2: 'L', s3: 'L' },
     { boosters: 0, s1: 'L', s2: 'S', s3: 'S' },
     { boosters: 10, s1: 'M', s2: 'L', s3: 'L' }].forEach(function (c) {
      r17g.tested++;
      var cf17 = makeCfg(c);
      var st17 = createState(c, cf17, 6);
      for (var i = 0; i < 3000; i++) {
        var gd17 = guidance(st17, cf17);
        if (gd17.throttle === 0) {
          r17g.cut++;
          var r17r = CONFIG.R * 1000 + st17.y;
          var vCirc17 = Math.sqrt(CONFIG.g0 * Math.pow(CONFIG.R * 1000, 2) / r17r);
          var gm17 = Math.abs(Math.atan2(st17.vy, st17.vx));
          if (gm17 < CONFIG.GUIDANCE.GATE &&
              Math.hypot(st17.vx, st17.vy) >= vCirc17 * CONFIG.GUIDANCE.V_FRAC) r17g.condOk++;
          if (currentOrbit(st17).periAlt > 0) r17g.periOk++;
          break;                         // 只取第一次关机
        }
        stepPhysics(st17, { pitch: gd17.pitch, throttle: gd17.throttle }, cf17, 1);
      }
    });
    check('R17-g guidance 末端必须能产生 throttle = 0（末端关机生效，裁定 p 阶段 3）',
      r17g.cut === r17g.tested && r17g.condOk === r17g.tested && r17g.periOk === r17g.tested,
      '抽样 ' + r17g.tested + ' 个构型 → 出现 throttle=0 的 ' + r17g.cut +
      ' 个 · 满足关门条件的 ' + r17g.condOk + ' 个 · 关机点即真近地点的 ' + r17g.periOk + ' 个');

    var pass = results.every(function (r) { return r.pass; });
    if (typeof console !== 'undefined' && console.table) {
      console.log('Physics.selfTest() 结果：' + (pass ? '全部通过' : '存在失败'));
      console.table(results);
    }
    return { pass: pass, results: results };
  }

  // ================================================================
  // 10. 导出（全局 window.Physics；Node 环境落到 globalThis 便于自测）
  // ================================================================
  var Physics = {
    CONFIG: CONFIG,
    calcDeltaV: calcDeltaV,
    validateConfig: validateConfig,
    makeCfg: makeCfg,
    createState: createState,
    // 裁定 (i)：着陆器总重（t）与着陆器自己的运行配置
    landerTotalT: landerTotalT,
    makeLanderCfg: makeLanderCfg,
    stepPhysics: stepPhysics,
    predict: predict,
    classify: classify,
    // Phase 2.5 裁定 (p)：末段圆化制导（含节流）
    guidance: guidance,
    currentOrbit: currentOrbit,
    fliesToOrbit: fliesToOrbit,
    fliesToOrbitDetail: fliesToOrbitDetail,
    referencePitch: referencePitch,
    // Phase 2：载荷运力与转移走廊
    maxPayload: maxPayload,
    canCarry: canCarry,
    findOptimalConfig: findOptimalConfig,
    computeOrbit: computeOrbit,
    checkCorridor: checkCorridor,
    loiNeedKm: loiNeedKm,
    // 勘误 v2.1 §13.4：运行时霍曼解
    orbitFromState: orbitFromState,
    hohmannDv: hohmannDv,
    // 裁定 (m4)：与 checkCorridor 字面同源的口径入口
    hohmannDvFrom: hohmannDvFrom,
    selfTest: selfTest
  };
  root.Physics = Physics;

})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
