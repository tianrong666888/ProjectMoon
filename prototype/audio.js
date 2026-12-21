/*
 * 《广寒宫任务》—— 配乐与音效模块 (audio.js)
 * ------------------------------------------------------------------
 * 配乐：真实电影原声曲目《开启新征程》（阿鲲 / 《流浪地球》电影原声大碟）
 *       文件 assets/bgm/wandering-earth.m4a，单文件版由构建脚本以 base64 内联。
 *       重要约束：源站没有 CORS 响应头，因此该曲目必须用独立的 <audio> 元素
 *       直连播放，绝不能接进 Web Audio 图（createMediaElementSource 会因跨源
 *       污染在 Chrome 中直接静音）。
 * 音效：全部由 Web Audio API 实时合成（点火/分级/入轨/TLI/LOI/着陆/坠毁/点击/窗口），
 *       不加载任何外部音频文件。
 * 兜底：真实曲目不可用（缺文件/解码失败/自动播放被拒）时，自动回落到本模块的
 *       程序化合成配乐，任何情况下都不会出现「完全没声音」。
 *
 * 全局导出：window.AudioEngine （IIFE 封装，非 ES module）
 * 详见文件末尾「接口清单与调用顺序」。
 */
(function (global) {
  'use strict';

  // AudioContext 兼容前缀
  var AudioCtx = global.AudioContext || global.webkitAudioContext;

  /* ============================ 音乐常量 ============================ */

  var BPM = 80;                          // 庄严的行进速度
  var STEP_DUR = 60 / BPM / 2;           // 一个八分音符 ≈ 0.375s
  var STEPS_PER_BAR = 8;                 // 4/4 拍，每小节 8 个八分音符
  var BARS_PER_LOOP = 8;                 // 8 小节一循环
  var TOTAL_STEPS = STEPS_PER_BAR * BARS_PER_LOOP; // 64 步 ≈ 24s，无缝循环

  var LOOKAHEAD_MS = 25;                 // 调度器轮询间隔
  var SCHEDULE_AHEAD = 0.15;             // 提前调度窗口（秒）

  var MASTER_VOL = 0.28;                 // 总增益 ≤ 0.3，保护听力、避免刺耳

  // 和弦进行：Dm → Bb → F → C（D 自然小调，庄严恢弘），每和弦持续 2 小节
  // root 为低频根音（Hz），notes 为 pad 中高音区三和弦（Hz）
  var CHORDS = [
    { name: 'Dm', root: 73.42,  notes: [293.66, 349.23, 440.00] }, // D F A
    { name: 'Bb', root: 58.27,  notes: [233.08, 293.66, 349.23] }, // Bb D F
    { name: 'F',  root: 87.31,  notes: [349.23, 440.00, 523.25] }, // F A C
    { name: 'C',  root: 65.41,  notes: [261.63, 329.63, 392.00] }  // C E G
  ];

  // D 自然小调音阶（用于渐进式 arpeggio，与上面四个和弦全部协和）
  var SCALE = [
    293.66, 329.63, 349.23, 392.00, 440.00, // D4 E4 F4 G4 A4
    466.16, 523.25, 587.33, 698.46          // Bb4 C5 D5 F5
  ];
  var ARP_PATTERN = [0, 4, 2, 6, 1, 5, 3, 7]; // 每小节 8 步的音阶索引

  // 各阶段的层强度（0~1）：menu 只有 pad → landing 全层最强
  // pad/bass/pulse/arp/noise 分别对应：弦乐铺底 / 低频心跳 / 节奏脉冲 / 琶音 / 气流
  var PHASES = {
    menu:     { pad: 0.50, bass: 0.00, pulse: 0.00, arp: 0.00, noise: 0.20, cutoff: 700 },
    assembly: { pad: 0.60, bass: 0.20, pulse: 0.15, arp: 0.15, noise: 0.25, cutoff: 950 },
    launch:   { pad: 0.78, bass: 0.85, pulse: 0.70, arp: 0.45, noise: 0.42, cutoff: 1500 },
    orbit:    { pad: 0.72, bass: 0.50, pulse: 0.40, arp: 0.45, noise: 0.30, cutoff: 1300 },
    tli:      { pad: 0.86, bass: 0.82, pulse: 0.72, arp: 0.70, noise: 0.46, cutoff: 1900 },
    loi:      { pad: 0.86, bass: 0.75, pulse: 0.62, arp: 0.78, noise: 0.42, cutoff: 2100 },
    landing:  { pad: 1.00, bass: 1.00, pulse: 0.90, arp: 0.92, noise: 0.55, cutoff: 2600 },
    result:   { pad: 0.80, bass: 0.30, pulse: 0.00, arp: 0.28, noise: 0.20, cutoff: 1100 }
  };

  // 各层的基础音量系数（乘以阶段强度后送入对应 bus）
  var LAYER_BASE = { pad: 0.30, bass: 0.55, pulse: 0.22, arp: 0.16, noise: 0.07 };

  // track 模式（真实电影原声）各阶段的音量：配乐随任务推进而层次变化
  // 注意：真实曲目经 <audio> 元素直连播放，不经过 Web Audio 图（源站无 CORS 头，
  //       走 createMediaElementSource 会因跨源污染静音），故只能用音量而非滤波器调节。
  var TRACK_VOLUMES = {
    menu: 0.30, assembly: 0.35, launch: 0.55, orbit: 0.45,
    tli: 0.60, loi: 0.60, landing: 0.55, result: 0.40
  };
  var TRACK_VOL_DEFAULT = 0.40;
  var TRACK_RAMP_MS = 800; // 音量平滑过渡时长

  /* ============================ 运行状态 ============================ */

  var ctx = null;
  var disposed = false; // dispose() 后为 true；init() 重建成功时复位
  var master = null, musicBus = null, sfxBus = null;
  var padBus = null, bassBus = null, pulseBus = null, arpBus = null, noiseBus = null;
  var padFilter = null, noiseFilter = null, lfo = null, lfoGain = null;
  var noiseBuffer = null, noiseSrc = null;

  var muted = false;
  var musicPlaying = false;
  var currentPhase = 'menu';
  var timerId = null;
  var nextStepTime = 0;
  var stepIndex = 0;
  var liveSources = []; // 正在发声的音乐节点，便于 stopMusic 立即抹掉

  // --- track 模式（真实电影原声）状态 ---
  var trackEl = null;        // <audio> 元素（独立播放，不进 Web Audio 图）
  var trackUrl = null;       // Blob URL（需要 revoke）
  var trackReady = false;    // 元数据就绪、可以播放
  var trackFailed = false;   // 加载失败，只回退一次、不无限重试
  var trackPlaying = false;  // 当前正在用真实曲目播放
  var trackRampTimer = null; // 音量插值定时器
  var trackRampFrom = 0, trackRampTo = 0, trackRampStart = 0;
  var proceduralRunning = false; // 程序化合成调度器是否在跑

  /* ============================ 工具函数 ============================ */

  function now() { return ctx ? ctx.currentTime : 0; }

  // ADSR 包络（指数段用 0.0001 作下限，避免对数到 0 报错）
  function applyEnv(param, t, attack, decay, sustainLevel, hold, release, peak) {
    var floor = 0.0001;
    var sLvl = Math.max(peak * sustainLevel, floor);
    var sustainEnd = t + Math.max(hold, attack + decay);
    param.cancelScheduledValues(t);
    param.setValueAtTime(floor, t);
    param.linearRampToValueAtTime(peak, t + attack);
    param.linearRampToValueAtTime(sLvl, t + attack + decay);
    param.setValueAtTime(sLvl, sustainEnd);
    param.exponentialRampToValueAtTime(floor, sustainEnd + release);
    return sustainEnd + release;
  }

  // 创建一个振荡器 + 包络，连接到 dest，并在结束时自动清理
  function tone(opts) {
    var t = opts.t;
    var dur = opts.dur || 0.2;
    var osc = ctx.createOscillator();
    var g = ctx.createGain();
    osc.type = opts.type || 'sine';
    osc.frequency.setValueAtTime(opts.freq, t);
    if (opts.endFreq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(opts.endFreq, 1), t + dur);
    }
    if (opts.detune) { osc.detune.setValueAtTime(opts.detune, t); }

    var a = opts.attack != null ? opts.attack : 0.01;
    var d = opts.decay != null ? opts.decay : dur * 0.4;
    var s = opts.sustain != null ? opts.sustain : 0.4;
    var r = opts.release != null ? opts.release : dur * 0.5;
    var end = applyEnv(g.gain, t, a, d, s, dur, r, opts.peak || 0.3);

    osc.connect(g);
    g.connect(opts.dest);
    osc.start(t);
    osc.stop(end + 0.02);

    osc.onended = function () {
      try { osc.disconnect(); g.disconnect(); } catch (e) {}
      removeLive(osc);
    };
    if (opts.track !== false) { liveSources.push(osc); }
    return { osc: osc, gain: g };
  }

  function removeLive(node) {
    var i = liveSources.indexOf(node);
    if (i >= 0) { liveSources.splice(i, 1); }
  }

  // 生成一段白噪声缓冲（用于点火轰鸣、气流铺底、分级"咔"声）
  function makeNoiseBuffer() {
    var len = Math.floor(ctx.sampleRate * 2);
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var data = buf.getChannelData(0);
    for (var i = 0; i < len; i++) { data[i] = Math.random() * 2 - 1; }
    return buf;
  }

  // 一次性噪声爆发（音效用），经滤波后接 dest
  function noiseBurst(opts) {
    var t = opts.t;
    var dur = opts.dur || 0.2;
    var src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;
    var filter = ctx.createBiquadFilter();
    filter.type = opts.filterType || 'lowpass';
    filter.frequency.setValueAtTime(opts.freq || 1200, t);
    if (opts.endFreq) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(opts.endFreq, 1), t + dur);
    }
    filter.Q.value = opts.q || 0.7;
    var g = ctx.createGain();
    var a = opts.attack != null ? opts.attack : 0.01;
    var d = opts.decay != null ? opts.decay : dur * 0.5;
    var s = opts.sustain != null ? opts.sustain : 0.3;
    var r = opts.release != null ? opts.release : dur * 0.6;
    var end = applyEnv(g.gain, t, a, d, s, dur, r, opts.peak || 0.4);
    src.connect(filter); filter.connect(g); g.connect(opts.dest);
    src.start(t, Math.random() * 1.5);
    src.stop(end + 0.02);
    src.onended = function () {
      try { src.disconnect(); filter.disconnect(); g.disconnect(); } catch (e) {}
    };
    return src;
  }

  /* ============================ 初始化 ============================ */

  function buildGraph() {
    master = ctx.createGain();
    master.gain.value = muted ? 0 : MASTER_VOL;
    master.connect(ctx.destination);

    musicBus = ctx.createGain();
    musicBus.gain.value = 0.9;
    musicBus.connect(master);

    sfxBus = ctx.createGain();
    sfxBus.gain.value = 0.9;
    sfxBus.connect(master);

    // 音乐各层总线
    padBus = ctx.createGain(); padBus.connect(musicBus);
    bassBus = ctx.createGain(); bassBus.connect(musicBus);
    pulseBus = ctx.createGain(); pulseBus.connect(musicBus);
    arpBus = ctx.createGain(); arpBus.connect(musicBus);
    noiseBus = ctx.createGain(); noiseBus.connect(musicBus);

    // pad 共用低通滤波：截止频率随阶段升高 = "渐强/变明亮"
    padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = PHASES[currentPhase].cutoff;
    padFilter.Q.value = 0.6;
    padFilter.connect(padBus);

    // 缓慢 LFO 轻推滤波器，制造呼吸/推进感（与阶段值叠加，不冲突）
    lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.08;
    lfoGain = ctx.createGain();
    lfoGain.gain.value = 180;
    lfo.connect(lfoGain);
    lfoGain.connect(padFilter.frequency);
    lfo.start();

    // 气流铺底：常驻噪声源 → 低通+高通 → noiseBus
    noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'lowpass';
    noiseFilter.frequency.value = 420;
    var hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 80;
    noiseFilter.connect(hp);
    hp.connect(noiseBus);
    noiseBuffer = makeNoiseBuffer();

    applyPhaseGains(true);
  }

  function init() {
    if (ctx) { return true; }
    if (!AudioCtx) {
      if (global.console) { console.warn('[AudioEngine] 当前浏览器不支持 Web Audio API。'); }
      return false;
    }
    try {
      ctx = new AudioCtx();
      buildGraph();
      disposed = false; // dispose() 后成功重建，复位标志
      ensureTrackPrepared(); // 提前创建 <audio> 并开始加载，缩短首次播放等待
      return true;
    } catch (e) {
      ctx = null;
      if (global.console) { console.warn('[AudioEngine] AudioContext 创建失败：', e); }
      return false;
    }
  }

  // 把某阶段的强度平滑写入各层总线（用 setTargetAtTime，避免突兀切换）
  function applyPhaseGains(immediate) {
    if (!ctx) { return; }
    var p = PHASES[currentPhase] || PHASES.menu;
    var t = now();
    var tc = immediate ? 0.001 : 0.9; // 时间常数：平滑过渡约 1~2 秒
    function set(gainNode, value) {
      if (!gainNode) { return; }
      gainNode.gain.setTargetAtTime(value, t, tc);
    }
    set(padBus, p.pad * LAYER_BASE.pad);
    set(bassBus, p.bass * LAYER_BASE.bass);
    set(pulseBus, p.pulse * LAYER_BASE.pulse);
    set(arpBus, p.arp * LAYER_BASE.arp);
    set(noiseBus, p.noise * LAYER_BASE.noise);
    padFilter.frequency.setTargetAtTime(p.cutoff, t, immediate ? 0.001 : 1.2);
  }

  /* ============================ 音乐调度 ============================ */

  // 调度一个八分音符步：和弦 pad、低频 bass、节奏脉冲、琶音
  function scheduleStep(step, t) {
    var bar = Math.floor(step / STEPS_PER_BAR) % BARS_PER_LOOP;
    var inBar = step % STEPS_PER_BAR;
    var chord = CHORDS[Math.floor(bar / 2) % CHORDS.length]; // 每 2 小节换和弦
    var p = PHASES[currentPhase] || PHASES.menu;

    // --- Pad：每个和弦起始（小节第 0 拍）铺一次，持续约 2 小节 ---
    if (inBar === 0 && bar % 2 === 0) {
      var padHold = STEP_DUR * STEPS_PER_BAR * 2; // 6s
      for (var i = 0; i < chord.notes.length; i++) {
        var f = chord.notes[i];
        // 每个音用 sawtooth + triangle 双振荡器轻微失谐叠加，厚实而温暖
        tone({ type: 'sawtooth', freq: f, detune: -6, t: t, dur: padHold,
               attack: 1.4, decay: 1.0, sustain: 0.72, release: 1.4,
               peak: 0.16, dest: padFilter });
        tone({ type: 'triangle', freq: f, detune: 7, t: t, dur: padHold,
               attack: 1.6, decay: 1.0, sustain: 0.75, release: 1.6,
               peak: 0.13, dest: padFilter });
      }
      // 低八度铺底，增强厚重感
      tone({ type: 'sine', freq: chord.root * 2, t: t, dur: padHold,
             attack: 1.8, decay: 1.0, sustain: 0.6, release: 1.6,
             peak: 0.10, dest: padFilter });
    }

    // --- Bass：每拍（每 2 个八分音符）一次低频心跳脉冲 ---
    if (inBar % 2 === 0) {
      var accent = (inBar === 0) ? 1.0 : 0.72;
      tone({ type: 'sine', freq: chord.root, endFreq: chord.root * 0.94,
             t: t, dur: 0.30, attack: 0.008, decay: 0.14, sustain: 0.5,
             release: 0.16, peak: 0.9 * accent, dest: bassBus });
      tone({ type: 'triangle', freq: chord.root * 2, t: t, dur: 0.22,
             attack: 0.005, decay: 0.10, sustain: 0.3, release: 0.12,
             peak: 0.35 * accent, dest: bassBus });
    }

    // --- Pulse：反拍上的短促中频 stab，推进节奏 ---
    if (p.pulse > 0.05 && inBar % 2 === 1) {
      var pf = chord.notes[inBar % chord.notes.length] * 0.5;
      tone({ type: 'triangle', freq: pf, t: t, dur: 0.10,
             attack: 0.004, decay: 0.05, sustain: 0.18, release: 0.06,
             peak: 0.5, dest: pulseBus });
    }

    // --- Arp：渐进式琶音；强度越高播放越密 ---
    if (p.arp > 0.05) {
      var play = p.arp > 0.6 ? true : (inBar % 2 === 0);
      if (play) {
        var note = SCALE[ARP_PATTERN[inBar] % SCALE.length];
        // 高八度点缀让高潮阶段更闪耀
        if (p.arp > 0.8 && inBar % 4 === 3) { note *= 2; }
        tone({ type: 'triangle', freq: note, t: t, dur: 0.16,
               attack: 0.006, decay: 0.09, sustain: 0.25, release: 0.14,
               peak: 0.7, dest: arpBus });
      }
    }
  }

  function scheduler() {
    if (!ctx || !musicPlaying) { return; }
    while (nextStepTime < ctx.currentTime + SCHEDULE_AHEAD) {
      scheduleStep(stepIndex % TOTAL_STEPS, nextStepTime);
      nextStepTime += STEP_DUR;
      stepIndex++;
    }
  }

  // 启动程序化合成配乐（真实曲目不可用时的兜底路径）
  function startProcedural() {
    if (!ctx || proceduralRunning) { return; }
    proceduralRunning = true;
    stepIndex = 0;
    nextStepTime = ctx.currentTime + 0.06;
    startNoiseBed();
    applyPhaseGains(false);
    scheduler();
    if (timerId != null) { clearInterval(timerId); }
    timerId = setInterval(scheduler, LOOKAHEAD_MS);
  }

  // 停止程序化合成配乐（淡出）
  function stopProcedural() {
    if (!ctx || !proceduralRunning) { proceduralRunning = false; return; }
    proceduralRunning = false;
    if (timerId != null) { clearInterval(timerId); timerId = null; }
    var t = now();
    if (padBus) { padBus.gain.cancelScheduledValues(t); padBus.gain.setTargetAtTime(0, t, 0.08); }
    var arr = liveSources.slice();
    for (var i = 0; i < arr.length; i++) {
      try { arr[i].stop(t + 0.25); } catch (e) {}
    }
    liveSources = [];
    stopNoiseBed();
    // 短暂延时后恢复层强度，供下次 startMusic 使用
    setTimeout(function () {
      if (!musicPlaying && ctx) { applyPhaseGains(false); }
    }, 350);
  }

  function startNoiseBed() {
    if (noiseSrc) { return; }
    noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = noiseBuffer;
    noiseSrc.loop = true;
    noiseSrc.connect(noiseFilter);
    noiseSrc.start(now());
  }

  function stopNoiseBed() {
    if (!noiseSrc) { return; }
    try { noiseSrc.stop(); } catch (e) {}
    try { noiseSrc.disconnect(); } catch (e) {}
    noiseSrc = null;
  }

  /* ------------------- track 模式：播放 / 回落 / 预热 ------------------- */

  var pendingTrackPlay = false;  // track 尚未就绪但已请求播放
  var trackWaitTimer = null;     // 等待 track 就绪的超时兜底

  // 确保 <audio> 元素已创建并开始加载（幂等）
  function ensureTrackPrepared() {
    if (trackEl || trackFailed) { return; }
    prepareTrack(onTrackCanPlay, onTrackError);
  }

  function onTrackCanPlay() {
    if (pendingTrackPlay) {
      pendingTrackPlay = false;
      clearTrackWaitTimer();
      startTrackPlayback();
    }
  }

  function onTrackError() {
    // 只回退一次：不再重试真实曲目，改用程序化合成兜底
    if (pendingTrackPlay) {
      pendingTrackPlay = false;
      clearTrackWaitTimer();
      startProcedural();
    }
  }

  function clearTrackWaitTimer() {
    if (trackWaitTimer) { clearTimeout(trackWaitTimer); trackWaitTimer = null; }
  }

  // 播放真实曲目；失败（自动播放策略拒绝等）时静默回落到程序化合成
  function startTrackPlayback() {
    if (!trackEl || trackFailed) { startProcedural(); return; }
    if (trackPlaying) { return; }
    var p;
    try { p = trackEl.play(); } catch (e) { startProcedural(); return; }
    trackPlaying = true;
    if (p && typeof p.catch === 'function') {
      p.catch(function () {
        // 浏览器自动播放策略拒绝等：静默回落到程序化合成，绝不静音
        if (!trackPlaying) { return; }
        trackPlaying = false;
        trackFailed = true;
        startProcedural();
      });
      // 兜底：部分环境 play() 可能既不 resolve 也不 reject，这里确认其是否真的开始出声，
      // 否则回落到程序化合成，避免"点了开始但一直没声音"。
      if (typeof p.then === 'function') {
        setTimeout(function () {
          if (trackPlaying && trackEl && trackEl.paused && !trackFailed) {
            trackPlaying = false;
            trackFailed = true;
            startProcedural();
          }
        }, 1500);
      }
    }
    // 淡入到当前阶段音量
    rampTrackVolume(TRACK_VOLUMES[currentPhase] != null ? TRACK_VOLUMES[currentPhase] : TRACK_VOL_DEFAULT);
  }

  // 淡出并暂停真实曲目
  function stopTrackPlayback() {
    if (!trackEl) { return; }
    if (trackPlaying) {
      var v = trackEl.volume;
      try {
        trackEl.volume = v;
        rampTrackVolume(0, 150);
        setTimeout(function () {
          if (trackEl && !trackPlaying) { try { trackEl.pause(); } catch (e) {} }
        }, 180);
      } catch (e) {}
    }
    trackPlaying = false;
  }

  // 页面加载后空闲时预热 <audio>（不占用户手势），让点击"开始发射"时曲目已就绪
  function prewarmTrack() {
    if (!hasDOM()) { return; }
    var run = function () { try { ensureTrackPrepared(); } catch (e) {} };
    if (typeof window !== 'undefined' && window.requestIdleCallback) {
      window.requestIdleCallback(run, { timeout: 2000 });
    } else {
      setTimeout(run, 0);
    }
  }

  /* ============================ 音效 ============================ */

  function sfx(name) {
    if (!ctx) { return; } // 未初始化时静默忽略，不影响游戏逻辑
    // 音效即使音乐停止也能播放，因此在 suspended 时尝试恢复
    if (ctx.state === 'suspended' && ctx.resume) { ctx.resume(); }
    var t = now() + 0.005;
    var d = sfxBus;

    switch (name) {
      case 'click':
        // 轻脆的界面点击
        tone({ type: 'triangle', freq: 880, endFreq: 660, t: t, dur: 0.04,
               attack: 0.002, decay: 0.02, sustain: 0.2, release: 0.04,
               peak: 0.35, dest: d, track: false });
        break;

      case 'window':
        // 窗口绿灯：两声明亮上行提示
        tone({ type: 'sine', freq: 660, t: t, dur: 0.07,
               attack: 0.004, decay: 0.04, sustain: 0.3, release: 0.08,
               peak: 0.4, dest: d, track: false });
        tone({ type: 'sine', freq: 990, t: t + 0.09, dur: 0.10,
               attack: 0.004, decay: 0.05, sustain: 0.4, release: 0.12,
               peak: 0.42, dest: d, track: false });
        break;

      case 'ignition':
        // 点火喷射：低频轰鸣渐强 + 气流噪声
        tone({ type: 'sawtooth', freq: 42, endFreq: 88, t: t, dur: 1.1,
               attack: 0.28, decay: 0.2, sustain: 0.75, release: 0.5,
               peak: 0.6, dest: d, track: false });
        tone({ type: 'sine', freq: 55, endFreq: 110, t: t, dur: 1.1,
               attack: 0.25, decay: 0.2, sustain: 0.7, release: 0.55,
               peak: 0.5, dest: d, track: false });
        noiseBurst({ t: t, dur: 1.2, filterType: 'lowpass', freq: 300, endFreq: 1400,
                     attack: 0.3, decay: 0.2, sustain: 0.6, release: 0.5,
                     peak: 0.45, dest: d });
        break;

      case 'stage':
        // 分级：短促"咔"—— 噪声瞬态 + 硬方波点
        noiseBurst({ t: t, dur: 0.06, filterType: 'highpass', freq: 1800,
                     q: 1.2, attack: 0.002, decay: 0.02, sustain: 0.15,
                     release: 0.04, peak: 0.5, dest: d });
        tone({ type: 'square', freq: 220, endFreq: 110, t: t, dur: 0.05,
               attack: 0.002, decay: 0.02, sustain: 0.1, release: 0.04,
               peak: 0.3, dest: d, track: false });
        break;

      case 'orbit':
        // 入轨成功：明亮上行三音（D-F-A）
        [587.33, 698.46, 880.00].forEach(function (f, i) {
          tone({ type: 'triangle', freq: f, t: t + i * 0.10, dur: 0.16,
                 attack: 0.006, decay: 0.07, sustain: 0.4, release: 0.22,
                 peak: 0.42, dest: d, track: false });
          tone({ type: 'sine', freq: f * 2, t: t + i * 0.10, dur: 0.12,
                 attack: 0.005, decay: 0.05, sustain: 0.3, release: 0.18,
                 peak: 0.18, dest: d, track: false });
        });
        break;

      case 'tli':
        // 地月转移点火：推进感上行 + 气流
        tone({ type: 'sawtooth', freq: 70, endFreq: 180, t: t, dur: 0.9,
               attack: 0.18, decay: 0.15, sustain: 0.7, release: 0.45,
               peak: 0.5, dest: d, track: false });
        [349.23, 440.00, 523.25].forEach(function (f, i) {
          tone({ type: 'triangle', freq: f, t: t + 0.12 + i * 0.11, dur: 0.22,
                 attack: 0.01, decay: 0.10, sustain: 0.35, release: 0.25,
                 peak: 0.32, dest: d, track: false });
        });
        noiseBurst({ t: t, dur: 0.9, filterType: 'lowpass', freq: 500, endFreq: 1600,
                     attack: 0.2, decay: 0.15, sustain: 0.5, release: 0.45,
                     peak: 0.32, dest: d });
        break;

      case 'loi':
        // 环月制动：下行收束后稳定（"刹住车"）
        tone({ type: 'triangle', freq: 520, endFreq: 330, t: t, dur: 0.5,
               attack: 0.01, decay: 0.12, sustain: 0.5, release: 0.35,
               peak: 0.4, dest: d, track: false });
        tone({ type: 'sine', freq: 261.63, t: t + 0.28, dur: 0.5,
               attack: 0.02, decay: 0.15, sustain: 0.5, release: 0.45,
               peak: 0.35, dest: d, track: false });
        break;

      case 'landing':
        // 着陆成功：温暖大三和弦（F-A-C-F），缓慢铺开
        [349.23, 440.00, 523.25, 698.46].forEach(function (f, i) {
          tone({ type: 'triangle', freq: f, detune: i % 2 ? 4 : -4,
                 t: t + i * 0.04, dur: 1.4, attack: 0.12, decay: 0.3,
                 sustain: 0.7, release: 0.9, peak: 0.3, dest: d, track: false });
        });
        break;

      case 'crash':
        // 坠毁失败：低沉下行滑音 + 噪声冲击
        tone({ type: 'sawtooth', freq: 220, endFreq: 45, t: t, dur: 0.8,
               attack: 0.005, decay: 0.2, sustain: 0.6, release: 0.4,
               peak: 0.55, dest: d, track: false });
        tone({ type: 'sine', freq: 90, endFreq: 35, t: t, dur: 0.9,
               attack: 0.01, decay: 0.2, sustain: 0.7, release: 0.5,
               peak: 0.5, dest: d, track: false });
        noiseBurst({ t: t, dur: 0.5, filterType: 'lowpass', freq: 1200, endFreq: 120,
                     attack: 0.005, decay: 0.2, sustain: 0.4, release: 0.35,
                     peak: 0.4, dest: d });
        break;

      default:
        // 未知音效名：静默忽略
        break;
    }
  }

  /* ============================ track 模式（真实原声） ============================ */
  /*
   * 真实曲目（assets/bgm/wandering-earth.m4a，阿鲲《开启新征程》/《流浪地球》电影原声）
   * 必须用独立的 <audio> 元素直连播放，不能接进 Web Audio 图：
   * 源站没有 CORS 响应头，createMediaElementSource() 会因跨源污染在 Chrome 里直接静音。
   * 解析顺序：① window.__BGM_B64__（单文件版注入的 base64）→ Blob URL
   *           ② 相对路径 assets/bgm/wandering-earth.m4a（多文件开发版）
   *           ③ 都不行 → 回落到程序化合成配乐（绝不静音）
   */

  function hasDOM() {
    return typeof document !== 'undefined' && !!document.createElement;
  }

  // base64 → Blob URL（不做 data: URI，避免超长 data URI 在部分浏览器解析不稳）
  function base64ToBlobUrl(b64) {
    try {
      var clean = String(b64).replace(/\s+/g, '');
      var bin = atob(clean);
      var len = bin.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) { bytes[i] = bin.charCodeAt(i); }
      var blob = new Blob([bytes], { type: 'audio/mp4' });
      return URL.createObjectURL(blob);
    } catch (e) {
      return null;
    }
  }

  // 解析音频源：返回 {url, revoke} 或 null（表示无可用真实曲目）
  function resolveTrackSource() {
    var b64 = (typeof global !== 'undefined') ? global.__BGM_B64__ : null;
    if (b64 && String(b64).length > 64) {
      var url = base64ToBlobUrl(b64);
      if (url) { return { url: url, revoke: true }; }
    }
    // 相对路径：多文件开发版（file:// 与 http:// 均可直接 <audio> 加载）
    if (hasDOM()) { return { url: 'assets/bgm/wandering-earth.m4a', revoke: false }; }
    return null;
  }

  // 创建 <audio> 元素并开始加载；成功回调 onReady，出错回调 onFail
  function prepareTrack(onReady, onFail) {
    if (!hasDOM()) { if (onFail) { onFail(); } return false; }
    var src = resolveTrackSource();
    if (!src) { if (onFail) { onFail(); } return false; }
    try {
      var el = document.createElement('audio');
      el.preload = 'auto';
      el.loop = true;             // 6:59 的长曲目循环播放，配乐不中断
      el.volume = 0;              // 初始静音，由 rampTrackVolume 平滑淡入
      el.muted = muted;
      el.crossOrigin = null;      // 不设，避免触发 CORS 检查
      el.addEventListener('canplay', function () {
        if (trackReady) { return; }
        trackReady = true;
        trackFailed = false;
        if (onReady) { onReady(); }
      });
      el.addEventListener('error', function () {
        if (trackFailed) { return; }
        trackFailed = true;       // 只回退一次，不无限重试
        if (onFail) { onFail(); }
      });
      el.src = src.url;
      el.load();
      trackEl = el;
      trackUrl = src.revoke ? src.url : null;
      // 挂到文档中（隐藏）：部分浏览器要求 media 元素在 DOM 内才能解码/播放
      try {
        if (document.body && !el.parentNode) {
          el.setAttribute('aria-hidden', 'true');
          el.style.display = 'none';
          document.body.appendChild(el);
        }
      } catch (e) {}
      return true;
    } catch (e) {
      trackFailed = true;
      if (onFail) { onFail(); }
      return false;
    }
  }

  // 音量平滑插值（~0.8s 线性过渡），用于 setPhase 的"配乐随任务推进"层次感
  function rampTrackVolume(target, ms) {
    if (!trackEl) { return; }
    if (trackRampTimer) { clearInterval(trackRampTimer); trackRampTimer = null; }
    var to = Math.max(0, Math.min(1, target));
    var from = trackEl.volume;
    trackRampTo = to;
    if (Math.abs(to - from) < 0.005) { trackEl.volume = to; return; }
    trackRampFrom = from;
    trackRampStart = Date.now();
    var dur = ms || TRACK_RAMP_MS;
    trackRampTimer = setInterval(function () {
      if (!trackEl) {
        if (trackRampTimer) { clearInterval(trackRampTimer); trackRampTimer = null; }
        return;
      }
      var k = (Date.now() - trackRampStart) / dur;
      if (k >= 1) {
        trackEl.volume = trackRampTo;
        if (trackRampTimer) { clearInterval(trackRampTimer); trackRampTimer = null; }
        return;
      }
      trackEl.volume = trackRampFrom + (trackRampTo - trackRampFrom) * k;
    }, 25);
  }

  /* ============================ 对外接口 ============================ */

  var AudioEngine = {
    // 创建 AudioContext 与音频图；可安全重复调用
    init: function () { return init(); },

    // 用户首次交互（点击开始按钮）后调用：初始化 + 恢复 AudioContext
    ensureStarted: function () {
      var ok = init();
      if (!ok) { return Promise.resolve(false); }
      if (ctx.state === 'suspended' && ctx.resume) {
        try {
          var resuming = ctx.resume();
          if (resuming && typeof resuming.then === 'function') {
            // 竞速超时兜底：某些环境（无音频设备/受策略限制）下 resume() 可能永不
            // settle，若不兜底会导致调用方 .then() 永远不执行、配乐无法启动。
            return Promise.race([
              resuming.then(function () { return true; }, function () { return false; }),
              new Promise(function (resolve) {
                setTimeout(function () { resolve(ctx.state === 'running'); }, 1200);
              })
            ]);
          }
        } catch (e) { /* 某些实现 resume 不返回 Promise */ }
      }
      return Promise.resolve(ctx.state === 'running');
    },

    // 开始循环配乐（幂等）：优先真实原声 track，不可用时回落到程序化合成
    startMusic: function () {
      if (!init()) { return; }
      if (ctx.state === 'suspended' && ctx.resume) { ctx.resume(); }
      if (musicPlaying) { return; }
      musicPlaying = true;

      ensureTrackPrepared();
      if (trackFailed) {
        // 真实曲目不可用 → 程序化合成兜底
        startProcedural();
        return;
      }
      if (trackReady) {
        startTrackPlayback();
        return;
      }
      // 曲目尚未就绪：先挂起，等 canplay 后再播；超时则回落到程序化合成
      pendingTrackPlay = true;
      clearTrackWaitTimer();
      trackWaitTimer = setTimeout(function () {
        trackWaitTimer = null;
        if (pendingTrackPlay) {
          pendingTrackPlay = false;
          startProcedural();
        }
      }, 4000);
    },

    // 停止配乐：暂停真实曲目 + 停掉程序化调度器
    stopMusic: function () {
      musicPlaying = false;
      pendingTrackPlay = false;
      clearTrackWaitTimer();
      stopTrackPlayback();
      stopProcedural();
    },

    setMuted: function (value) {
      muted = !!value;
      // 真实曲目经 <audio> 直连播放，不经过 master gain，需单独静音
      if (trackEl) { try { trackEl.muted = muted; } catch (e) {} }
      if (!ctx || !master) { return; }
      master.gain.setTargetAtTime(muted ? 0 : MASTER_VOL, now(), 0.04);
    },

    isMuted: function () { return muted; },

    // 切换阶段：'menu'|'assembly'|'launch'|'orbit'|'tli'|'loi'|'landing'|'result'
    setPhase: function (phase) {
      if (!PHASES[phase]) { return; }
      currentPhase = phase;
      if (trackPlaying && trackEl) {
        // track 模式：只调音量（无 CORS 头，做不到滤波）
        var v = TRACK_VOLUMES[phase] != null ? TRACK_VOLUMES[phase] : TRACK_VOL_DEFAULT;
        rampTrackVolume(v, TRACK_RAMP_MS);
      } else {
        // track 未就绪 / 未播放：按程序化分层逻辑平滑过渡
        applyPhaseGains(false);
      }
    },

    sfx: sfx,

    // 释放所有资源；幂等，之后可再次 init 重建
    dispose: function () {
      if (disposed) { return; } // 已释放则直接返回，避免重复 close
      disposed = true;
      if (timerId != null) { clearInterval(timerId); timerId = null; }
      musicPlaying = false;
      proceduralRunning = false;
      pendingTrackPlay = false;
      clearTrackWaitTimer();
      var arr = liveSources.slice();
      for (var i = 0; i < arr.length; i++) {
        try { arr[i].stop(); } catch (e) {}
      }
      liveSources = [];
      stopNoiseBed();
      if (lfo) { try { lfo.stop(); } catch (e) {} lfo = null; }
      // 释放真实曲目：暂停元素 + 回收 Blob URL
      if (trackEl) {
        try { trackEl.pause(); } catch (e) {}
        try { trackEl.removeAttribute('src'); trackEl.load(); } catch (e) {}
        try { if (trackEl.parentNode) { trackEl.parentNode.removeChild(trackEl); } } catch (e) {}
        trackEl = null;
      }
      if (trackUrl) {
        try { URL.revokeObjectURL(trackUrl); } catch (e) {}
        trackUrl = null;
      }
      trackReady = false;
      trackFailed = false;
      trackPlaying = false;
      if (trackRampTimer) { clearInterval(trackRampTimer); trackRampTimer = null; }
      if (ctx && ctx.state !== 'closed') {
        try {
          var closing = ctx.close();
          if (closing && typeof closing.catch === 'function') {
            closing.catch(function () {}); // 吞掉异步关闭失败，避免未捕获 Promise 异常
          }
        } catch (e) {}
      }
      ctx = null; master = musicBus = sfxBus = null;
      padBus = bassBus = pulseBus = arpBus = noiseBus = null;
      padFilter = noiseFilter = lfoGain = null;
      noiseBuffer = null;
    }
  };

  global.AudioEngine = AudioEngine;

  // 页面加载后即预热真实曲目（只创建 <audio> 并加载，不占用用户手势），
  // 这样用户点击「开始发射」时曲目通常已就绪，可立即播放。
  prewarmTrack();

  /*
   * ======================= 接口清单与调用顺序 =======================
   *
   * 全局对象：window.AudioEngine
   *
   *   init()              初始化 AudioContext 与音频图（可重复调用，幂等）
   *   ensureStarted()      ★ 在「开始按钮」点击回调里首先调用，恢复被浏览器
   *                        暂停的 AudioContext（返回 Promise<boolean>）
   *   startMusic()        开始播放配乐：优先真实曲目（<audio> 直连），
   *                        不可用时自动回落到程序化合成配乐
   *   stopMusic()         停止配乐（暂停真实曲目 + 停程序化调度器）
   *   setPhase(phase)     切换阶段；真实曲目播放中按阶段平滑调整音量，
   *                        未播放真实曲目时按程序化分层调整强度
   *                       phase ∈ menu|assembly|launch|orbit|tli|loi|landing|result
   *   sfx(name)           播放音效：ignition|stage|orbit|tli|loi|landing|crash|click|window
   *   setMuted(bool)      静音开关（同时作用于 <audio> 与 master gain）
   *   isMuted()           查询静音状态
   *   dispose()           释放所有音频资源（含 Blob URL 回收），幂等
   *
   * 配乐来源解析顺序：
   *   ① window.__BGM_B64__（单文件版由 _build_single.py 注入的内嵌 base64）
   *      → atob → Uint8Array → Blob(audio/mp4) → URL.createObjectURL → <audio>.src
   *   ② 相对路径 'assets/bgm/wandering-earth.m4a'（多文件开发版）
   *   ③ 都不行 → 本模块程序化合成配乐兜底（永不静音）
   *
   * 推荐调用顺序（UI 侧）：
   *   1. 页面加载：AudioEngine.init()（可选，ensureStarted 内部会自动调用）
   *   2. 用户点击「开始发射」：
   *        AudioEngine.ensureStarted().then(function(){
   *          AudioEngine.startMusic();
   *          AudioEngine.setPhase('assembly');   // 拼装阶段：音量较轻
   *        });
   *   3. 游戏状态机推进时调用 AudioEngine.setPhase(当前阶段)：
   *        音量层次 menu .30 / assembly .35 / launch .55 / orbit .45
   *                 tli .60 / loi .60 / landing .55 / result .40（~0.8s 平滑插值）
   *   4. 关键节点调用 AudioEngine.sfx('...')：
   *        点火 ignition、分级 stage、入轨 orbit、窗口亮起 window、
   *        TLI/LOI、着陆成功 landing、坠毁 crash、界面点击 click
   *   5. 静音按钮：AudioEngine.setMuted(true/false)；查询用 isMuted()
   *   6. 离开/重开：AudioEngine.stopMusic()；彻底释放用 dispose()
   *
   * 说明：音效由 OscillatorNode / AudioBuffer 噪声实时合成，不加载外部资源。
   *       真实曲目经独立 <audio> 元素播放（无 CORS 头，不可接入 Web Audio 图），
   *       因此 setPhase 只能用音量调节层次，无法使用滤波器。
   * ==================================================================
   */
})(typeof window !== 'undefined' ? window : this);
