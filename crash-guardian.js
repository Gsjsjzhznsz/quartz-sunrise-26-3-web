// Quartz Sunrise 26.3 Web — 运行中崩溃与卡死智能识别系统（Crash Guardian）
// 面向普通玩家与开发者：
//   1. 即使游戏画布已全屏展开（#boot-screen 隐藏），崩溃/死锁/OOM/卡死也能在最高层级弹窗提醒；
//   2. 实时监控日志流（rust_oom / futex_wait >10s / panic / device lost / 模组异常）、Worker 退出与崩溃；
//   3. 主动看门狗：监测启动屏（L3 并行加载）超时卡死 & 游戏运行期画面帧率/GPU 停摆；
//   4. 用通俗中文解释故障根因，点名疑似问题模组，并提供「安全模式重启」「禁用问题模组」「调高内存」「切 WebGL2」「单核模式」等一键恢复按钮。
'use strict';

const FATAL_LOG_RE = /thread '[^']+' panicked at|panicked at |\[wasm-boot\] FATAL|Sunrise: (?:startup|resource loader) failed:|futex_wait >\d+s|main thread deadlocked|std::alloc::rust_oom|__rust_alloc_error_handler|进程退出 code=134|Unreachable code should not be executed|GPUDevice.*lost|Surface.*lost/i;

export class CrashGuardian {
  constructor(opts = {}) {
    this._getMemory = opts.getMemory || (() => null);
    this._getMaxPages = opts.getMaxPages || (() => 32768);
    this._getLogText = opts.getLogText || (() => '');
    this._getGpuSummary = opts.getGpuSummary || (() => 'n/a');
    this._isTouch = !!opts.isTouch;
    this._disableMod = opts.disableMod || null; // async (modId) => boolean
    this._wipeAll = opts.wipeAll || null;
    this._onOpenLog = opts.onOpenLog || null;

    this._shown = false;
    this._shownCode = null;
    this._logDebounceTimer = null;
    this._pendingLogTrigger = null;

    // 运行期状态追踪（用于主动卡死检测）
    this._gameStarted = false;
    this._bootPhase = 'init'; // 'init' | 'loading' | 'ready'
    this._lastBootProgressAt = Date.now();
    this._lastFrameAt = Date.now();
    this._lastGpuSub = 0;
    this._lastGpuAdvanceAt = Date.now();
    this._stallToastShown = false;
    this._watchdogTimer = null;
    this._recentModFaults = [];

    this._ensureStyles();
    this._bindGlobalListeners();
  }

  _ensureStyles() {
    if (document.getElementById('sr-cg-style')) return;
    const style = document.createElement('style');
    style.id = 'sr-cg-style';
    style.textContent = `
      #sr-cg-backdrop {
        position: fixed; inset: 0; z-index: 99999;
        background: rgba(7, 11, 18, 0.82);
        backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
        display: none; align-items: center; justify-content: center;
        padding: 16px; box-sizing: border-box;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      #sr-cg-backdrop.open { display: flex; }
      #sr-cg-card {
        width: min(560px, 100%); max-height: 90vh; overflow-y: auto;
        background: linear-gradient(180deg, #161d2b 0%, #101520 100%);
        border: 1px solid rgba(248, 113, 113, 0.38);
        border-radius: 16px; box-shadow: 0 24px 64px rgba(0,0,0,0.65);
        color: #f1f5f9; padding: 20px 22px; box-sizing: border-box;
      }
      #sr-cg-card.warn { border-color: rgba(251, 191, 36, 0.45); }
      .sr-cg-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
      .sr-cg-icon {
        width: 40px; height: 40px; border-radius: 12px; flex-shrink: 0;
        display: flex; align-items: center; justify-content: center; font-size: 20px;
        background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(239, 68, 68, 0.35);
      }
      #sr-cg-card.warn .sr-cg-icon {
        background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.35);
      }
      .sr-cg-title { font-size: 17px; font-weight: 700; line-height: 1.3; margin: 0 0 4px; color: #fff; }
      .sr-cg-badge {
        display: inline-block; font-size: 11px; font-weight: 600; letter-spacing: 0.3px;
        padding: 2px 8px; border-radius: 999px;
        background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.3);
      }
      #sr-cg-card.warn .sr-cg-badge {
        background: rgba(245, 158, 11, 0.18); color: #fcd34d; border-color: rgba(245, 158, 11, 0.3);
      }
      .sr-cg-box {
        background: rgba(255, 255, 255, 0.045); border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 10px; padding: 12px 14px; margin: 10px 0; font-size: 13px; line-height: 1.55;
      }
      .sr-cg-label { font-size: 11px; font-weight: 700; color: #94a3b8; text-transform: uppercase; margin-bottom: 4px; }
      .sr-cg-cause { color: #fde68a; word-break: break-word; }
      .sr-cg-advice { color: #e2e8f0; margin-top: 6px; }
      .sr-cg-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
      .sr-cg-btn {
        appearance: none; border: 1px solid rgba(255,255,255,0.18); border-radius: 10px;
        padding: 10px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
        background: rgba(255,255,255,0.08); color: #f8fafc; transition: transform 0.08s, background 0.15s;
        flex: 1 1 auto; min-width: 140px; text-align: center;
      }
      .sr-cg-btn:active { transform: scale(0.98); }
      .sr-cg-btn.primary {
        background: linear-gradient(135deg, #38bdf8, #0284c7); color: #04131f;
        border-color: rgba(125, 211, 252, 0.8);
      }
      .sr-cg-btn.safe {
        background: linear-gradient(135deg, #34d399, #059669); color: #022c22;
        border-color: rgba(110, 231, 183, 0.85);
      }
      .sr-cg-btn.danger {
        background: rgba(220, 38, 38, 0.82); color: #fff; border-color: rgba(248, 113, 113, 0.6);
      }
      .sr-cg-btn.subtle {
        flex: 0 1 auto; min-width: auto; padding: 8px 12px; font-size: 12px;
        background: rgba(255,255,255,0.05); color: #cbd5e1;
      }
      .sr-cg-sub-actions {
        display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; padding-top: 10px;
        border-top: 1px solid rgba(255,255,255,0.08);
      }
      .sr-cg-detail {
        display: none; margin-top: 10px; padding: 10px; border-radius: 8px;
        background: #090d14; border: 1px solid rgba(255,255,255,0.1);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px; line-height: 1.45; color: #cbd5e1;
        max-height: 180px; overflow: auto; white-space: pre-wrap; word-break: break-all;
      }
      .sr-cg-detail.open { display: block; }
      #sr-cg-toast-wrap {
        position: fixed; top: 52px; right: 12px; z-index: 99990;
        display: flex; flex-direction: column; gap: 8px; max-width: min(360px, calc(100vw - 24px));
        pointer-events: none;
      }
      .sr-cg-toast {
        pointer-events: auto;
        background: rgba(18, 24, 38, 0.94); color: #f8fafc;
        border: 1px solid rgba(251, 191, 36, 0.45); border-radius: 12px;
        padding: 10px 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.45);
        font-size: 12px; line-height: 1.45; backdrop-filter: blur(6px);
      }
      .sr-cg-toast-acts { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
      .sr-cg-toast-btn {
        border: 1px solid rgba(255,255,255,0.2); border-radius: 6px; padding: 4px 9px;
        font-size: 11px; font-weight: 600; cursor: pointer;
        background: rgba(255,255,255,0.1); color: #fff;
      }
      .sr-cg-toast-btn.primary { background: #38bdf8; color: #04131f; border-color: #7dd3fc; }
      #sr-safe-pill {
        position: fixed; top: calc(46px + env(safe-area-inset-top)); left: 8px; z-index: 99980;
        background: rgba(5, 150, 105, 0.92); color: #ecfdf5;
        border: 1px solid rgba(110, 231, 183, 0.6); border-radius: 999px;
        padding: 5px 12px; font-size: 12px; font-weight: 600;
        display: flex; align-items: center; gap: 8px; box-shadow: 0 6px 18px rgba(0,0,0,0.35);
      }
      #sr-safe-pill button {
        border: none; background: rgba(255,255,255,0.2); color: #fff;
        border-radius: 999px; padding: 2px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
      }
    `;
    document.head.appendChild(style);
  }

  _bindGlobalListeners() {
    window.addEventListener('error', (ev) => {
      const msg = String(ev?.message || ev?.error?.message || '');
      if (!msg || /Using exceptions for control flow/i.test(msg)) return;
      if (/ResizeObserver|Script error\.?$/i.test(msg)) return;
      if (FATAL_LOG_RE.test(msg) || /RuntimeError|WebAssembly|out of memory|unreachable/i.test(msg)) {
        this.reportFatal(ev.error || new Error(msg), { source: 'window.error' });
      }
    });

    window.addEventListener('unhandledrejection', (ev) => {
      const msg = String(ev?.reason?.message || ev?.reason || '');
      if (!msg || /Using exceptions for control flow/i.test(msg)) return;
      if (FATAL_LOG_RE.test(msg) || /RuntimeError|WebAssembly|out of memory|unreachable|GPUDevice/i.test(msg)) {
        this.reportFatal(ev.reason instanceof Error ? ev.reason : new Error(msg), { source: 'unhandledrejection' });
      }
    });

    window.addEventListener('sr-mod-fault', (ev) => {
      const d = ev?.detail;
      if (!d) return;
      this._recentModFaults.push(d);
      this.showToast(
        `⚠️ 模组「${d.name || d.id}」${d.phase === 'link' ? '链接失败' : '运行异常已自动隔离'}`,
        String(d.error || '').slice(0, 140),
        d.id
      );
    });
  }

  showSafeModeBanner() {
    if (document.getElementById('sr-safe-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'sr-safe-pill';
    pill.innerHTML = '<span>🛡️ 安全模式（已临时禁用第三方模组与光影）</span>';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '退出安全模式';
    btn.addEventListener('click', () => {
      try { sessionStorage.removeItem('sr_safe_mode'); } catch {}
      const u = new URL(location.href);
      u.searchParams.delete('safemode');
      location.href = u.toString();
    });
    pill.appendChild(btn);
    document.body.appendChild(pill);
  }

  markGameEntered() {
    this._gameStarted = true;
    this._bootPhase = 'loading';
    this._lastBootProgressAt = Date.now();
    this._lastFrameAt = Date.now();
    this._lastGpuAdvanceAt = Date.now();
    this._startWatchdog();
  }

  recordFrame(gpuSubCount) {
    const now = Date.now();
    this._lastFrameAt = now;
    if (typeof gpuSubCount === 'number' && gpuSubCount !== this._lastGpuSub) {
      this._lastGpuSub = gpuSubCount;
      this._lastGpuAdvanceAt = now;
    }
  }

  /**
   * 实时扫描每一行引擎/Worker 日志：追踪启动阶段并即时拦截致命崩溃/死锁/OOM。
   */
  inspectLogLine(line) {
    if (typeof line !== 'string' || !line) return;
    const now = Date.now();

    if (/screen=Title|screen=World|screen=InGame|TitleScreen|Ready MouseInput|world renderer ready|startup handoff/i.test(line)) {
      this._bootPhase = 'ready';
      this._lastBootProgressAt = now;
    } else if (/\[wasm-boot\]|\[wasm-fs\]|\[wasm-vfs\]|\[wasm-mods\]|Sunrise:|live=\d+M/i.test(line)) {
      if (this._bootPhase !== 'ready') this._bootPhase = 'loading';
      this._lastBootProgressAt = now;
    }

    if (/\[hmod-panic\]|\[wasm-mods\]/i.test(line)) {
      if (/\[hmod-panic\]/i.test(line) && !this._hmodPanicToasted) {
        this._hmodPanicToasted = true;
        this.showToast('⚠️ 检测到模组内部异常（已隔离，游戏继续运行）', line.trim().slice(0, 140), null);
      }
      return;
    }
    if (/Recovered from an error:/i.test(line)) {
      if (/fall-through switch|wgpu|webgpu|shader|naga/i.test(line)) {
        if (!this._shaderRecoverToasted) {
          this._shaderRecoverToasted = true;
          this.showToast(
            '⚠️ 光影包着色器与 WebGPU 不兼容（已自动恢复）',
            '该光影使用了 WebGPU 暂未实现的 WGSL 语法，引擎已自动捕获恢复，游戏可继续运行；如需启用该光影可尝试切换光影或 WebGL2 模式。',
            null
          );
        }
      }
      return;
    }
    if (FATAL_LOG_RE.test(line)) {
      this._pendingLogTrigger = this._pendingLogTrigger || line.trim();
      if (this._logDebounceTimer) clearTimeout(this._logDebounceTimer);
      // 等待 400ms 让后续 backtrace/panic 行落入日志，再弹出完整诊断弹窗
      this._logDebounceTimer = setTimeout(() => {
        const trigger = this._pendingLogTrigger;
        this._pendingLogTrigger = null;
        this._logDebounceTimer = null;
        if (trigger) {
          this.reportFatal(new Error(trigger), { source: 'log-watcher' });
        }
      }, 400);
    }
  }

  _startWatchdog() {
    if (this._watchdogTimer) return;
    this._watchdogTimer = setInterval(() => {
      if (this._shown || document.visibilityState === 'hidden') return;
      const now = Date.now();

      // 情况 1：卡在 Sunrise 启动加载屏（L3 并行加载无进展 ≥ 28 秒）
      if (this._bootPhase === 'loading' && now - this._lastBootProgressAt >= 60000) {
        if (!this._stallToastShown) {
          this._stallToastShown = true;
          this.showToast(
            '⏳ 游戏加载已停滞超过 60 秒',
            '常见原因：内存上限偏低或某个 .hmod/.smod 模组阻塞了资源装载。',
            null,
            true
          );
        }
        if (now - this._lastBootProgressAt >= 120000) {
          this.reportFatal(new Error('启动加载长时间无响应（超过 120 秒停留在加载阶段）'), {
            source: 'splash-watchdog',
            nonFatal: true,
          });
        }
        return;
      }

      // 情况 2：已进入游戏但主线程 RAF 帧循环卡住（光影首次编译期放宽至 60 秒，避免重型光影误判假死）
      if (this._bootPhase === 'ready') {
        const stalledMs = now - this._lastFrameAt;
        if (stalledMs >= 14000) {
          const tail = (this._getLogText() || '').slice(-8000);
          const compilingShaders = /shader pack|building its pipelines|CreateRenderPipeline|CompileShaderFXC|Sunrise shaderpack/i.test(tail);
          const limitMs = compilingShaders ? 60000 : 18000;
          if (compilingShaders && !this._shaderToastShown && stalledMs < limitMs) {
            this._shaderToastShown = true;
            this.showToast(
              '⏳ 正在编译光影着色器…',
              '重型光影首次编译可能阻塞画面 20–45 秒，请稍候。',
              null,
              false
            );
          }
          if (stalledMs >= limitMs) {
            this.reportFatal(new Error(`游戏画面已无响应超过 ${Math.round(stalledMs / 1000)} 秒`), {
              source: 'frame-watchdog',
              nonFatal: true,
            });
          }
        } else {
          this._shaderToastShown = false;
        }
      }
    }, 3000);
  }

  diagnose(err) {
    const rawMsg = String((err && err.message) || err || '未知错误');
    const rawStack = String((err && err.stack) || '');
    const logText = this._getLogText() || '';
    const recentLines = logText ? logText.split('\n').slice(-100) : [];
    const recentText = recentLines.join('\n');
    const combined = rawMsg + '\n' + rawStack + '\n' + recentText;

    const mem = this._getMemory();
    const curMb = mem ? ((mem.buffer.byteLength / 1048576) | 0) : 0;
    const maxMb = ((this._getMaxPages() * 65536) / 1048576) | 0;

    // 提取最近一条 Rust panic / OOM 关键行
    let panicLine = '';
    for (let i = recentLines.length - 1; i >= 0; i--) {
      const l = recentLines[i];
      if (/panicked at|thread '.*' panicked|\[wasm-boot\] FATAL|Sunrise: (?:startup|resource loader) failed:|futex_wait >\d+s|rust_oom|__rust_alloc_error_handler/i.test(l)) {
        panicLine = l.trim();
        if (recentLines[i + 1] && !recentLines[i + 1].startsWith('[')) {
          panicLine += ' — ' + recentLines[i + 1].trim();
        }
        break;
      }
    }

    // 尝试定位疑似问题模组 ID
    let suspectMod = null;
    if (this._recentModFaults.length > 0) {
      suspectMod = this._recentModFaults[this._recentModFaults.length - 1].id;
    } else {
      const dupMatch = combined.match(/Duplicate mod id "([a-zA-Z0-9_-]{2,48})"/i);
      if (dupMatch) {
        suspectMod = dupMatch[1];
      } else {
        const modMatch = combined.match(/mod "([a-zA-Z0-9_-]{2,48})"|\[wasm-mods\]\s*[✗!]\s*(?:链接|模组)\s+([a-zA-Z0-9_-]{2,48})|([a-zA-Z0-9_-]{2,48})\.(?:hmod|smod)/i);
        if (modMatch) {
          const candidate = modMatch[1] || modMatch[2] || modMatch[3];
          if (candidate && !/^(sunrise_inventory|sunrise_video_plus|jei|minecraft)$/i.test(candidate)) {
            suspectMod = candidate;
          }
        }
      }
    }

    let code = 'UNKNOWN';
    let title = '游戏运行意外中断';
    let plainExplain = '游戏引擎遇到未预期的错误而停止运行。';
    let cause = panicLine || rawMsg.split('\n')[0].slice(0, 220);
    let advice = '建议先点「安全模式重启」（临时关闭第三方模组与光影）确认能否正常进入游戏。';
    const actions = {
      safeMode: true,
      disableMod: suspectMod,
      raiseMem: false,
      lowerMem: false,
      webgl2: false,
      singleCore: false,
    };

    if (/cross-origin|crossOriginIsolated|SharedArrayBuffer|COOP|COEP/i.test(combined)) {
      code = 'COI_DISABLED';
      title = '浏览器安全隔离环境未就绪';
      plainExplain = '浏览器尚未开启多线程共享内存权限，游戏暂时无法启动。';
      cause = 'SharedArrayBuffer / crossOriginIsolated 未启用。';
      advice = '直接点击「刷新重试」通常即可恢复；若反复出现请清除缓存或换用新版 Safari / Chrome。';
      actions.safeMode = false;
    } else if (/rust_oom|__rust_alloc_error_handler|out of memory|insufficient|memory allocation|allocation.*failed|无法创建共享内存|RangeError.*Memory|memory\.grow|代码 134|code=134/i.test(combined)) {
      code = 'WASM_OOM';
      title = '游戏内存耗尽（OOM 崩溃）';
      plainExplain = `当前分配给游戏的内存上限为 ${maxMb || curMb || 512} MB，加载资源或模组时超出了上限，导致后台线程被系统强制终止。`;
      cause = `内存不足（当前已用 ${curMb} MB / 上限 ${maxMb} MB）` + (panicLine ? ` · ${panicLine.slice(0, 120)}` : '');
      if (maxMb > 0 && maxMb <= 600) {
        advice = '当前 512 MB 上限不足以同时承载游戏和模组！建议点击「提高至 1024 MB 重启」或「安全模式重启」。';
        actions.raiseMem = true;
      } else {
        advice = '建议先点「安全模式重启（关闭模组与光影）」，或关闭其他浏览器标签页后使用「1024 MB 省内存重启」。';
        actions.lowerMem = true;
      }
    } else if (/futex_wait >\d+s|main thread deadlocked|w0-SPIN|w0-JOIN/i.test(combined)) {
      code = 'MAIN_DEADLOCK';
      title = '游戏主线程卡死（死锁超时）';
      plainExplain = '主线程等待后台任务超过 10 秒无响应，已触发保护性中止（常见于切换光影包或重型模组阻塞）。';
      cause = panicLine || '主线程 futex_wait 超过 10 秒死锁保护。';
      advice = '建议点击「安全模式重启」（临时关闭光影与第三方模组），或尝试「单核模式重启」。';
      actions.singleCore = true;
    } else if (/mod load refused|Duplicate mod id|unregistered recipe serializer|recipes? failed to load|block entity type .* is not a block|wasm-mods.*(?:失败|异常|✗)|dylink.*(?:fail|error)|poisoned|\[hmod-panic\]|wire_guest_generated|horizon-mod-api|horizon-mod\.toml|sunrise-mod\.toml|uses\.json/i.test(combined)) {
      code = 'MOD_FAULT';
      const isDup = /Duplicate mod id/i.test(combined);
      title = isDup
        ? (suspectMod ? `模组「${suspectMod}」与内置模组重复` : '检测到重复模组 ID 冲突')
        : (suspectMod ? `模组「${suspectMod}」引发异常` : '模组加载或运行冲突');
      plainExplain = isDup
        ? '您导入的外置模组与引擎内置 AOT 模组 ID 重复，Sunrise 引擎出于安全策略拒绝启动。'
        : '某个 .hmod 或 .smod 模组与当前网页版引擎不兼容，或内部运行出错。';
      cause = isDup
        ? (suspectMod ? `Duplicate mod id "${suspectMod}"（外置模组与内置 AOT 模组重名）` : 'Duplicate mod id（重复模组冲突）')
        : (panicLine || rawMsg.split('\n')[0].slice(0, 200));
      advice = suspectMod
        ? `建议点击「禁用模组「${suspectMod}」并重启」，或使用「安全模式重启」。`
        : '建议点击「安全模式重启（临时关闭全部第三方模组）」。';
    } else if (/worker-exit|worker-crash|进程异常退出|生成请求已发|应答超时|Worker 脚本加载或运行异常|嵌套 Worker .*初始化失败/i.test(combined)) {
      code = 'WORKER_ABORT';
      title = '后台引擎线程初始化或运行失败';
      plainExplain = '负责加载世界/资源的后台线程未能正常启动或意外退出（常见于浏览器标签页线程配额不足或脚本加载中断）。';
      cause = panicLine || rawMsg.split('\n')[0].slice(0, 220);
      advice = '建议直接强刷页面重试，或点击「单核模式重启」以减少后台线程数量。';
      actions.singleCore = true;
    } else if (/启动加载长时间无响应|游戏画面已无响应|分配器.*冻结|楔死/i.test(combined)) {
      code = 'RUNTIME_FREEZE';
      title = '检测到游戏画面卡死 / 长时间无响应';
      plainExplain = '游戏已持续较长时间没有刷新画面或加载进度停滞，通常是后台线程初始化失败、模组冲突或光影卡死导致。';
      cause = rawMsg.split('\n')[0].slice(0, 220);
      advice = '建议强刷重试、点击「安全模式重启」，或点「单核模式重启」。';
      actions.singleCore = true;
    } else if (/WebGPU.{0,24}(?:设备丢失|异常|错误|失败|不支持|device|error|lost|fault|panic|unsupported)|GPUDevice.{0,24}(?:lost|error|destroyed)|device lost|requestDevice.{0,24}(?:fail|error|null)|requestAdapter.{0,24}(?:fail|error|null)|wgpu.*(?:error|panic|Unsupported)|surface.*lost|max_texture_array_layers/i.test(rawMsg + '\n' + panicLine)) {
      code = 'WEBGPU_FAULT';
      title = '图形渲染异常（WebGPU 设备丢失）';
      plainExplain = '当前设备的 WebGPU 显卡驱动出现异常或被系统回收，导致画面中断。';
      cause = panicLine || 'WebGPU 渲染管线异常或设备丢失。';
      advice = '直接点击「切换 WebGL2 兼容模式重启」，可彻底绕过 WebGPU 兼容问题。';
      actions.webgl2 = true;
    } else if (panicLine || /unreachable|RuntimeError/i.test(combined)) {
      code = 'RUST_PANIC';
      title = '游戏引擎内部异常（Panic）';
      plainExplain = '引擎运行到异常状态并主动中止，以防损坏存档。';
      cause = panicLine || rawMsg.split('\n')[0].slice(0, 220);
      advice = '建议先点「安全模式重启」排查模组影响；若仍出现请复制诊断报告反馈。';
      actions.singleCore = true;
    } else if (/Failed to fetch|NetworkError|HTTP 404|HTTP 5\d\d|DecompressionStream|boot\.tar\.gz/i.test(combined)) {
      code = 'NETWORK_ASSET';
      title = '游戏资源下载或解压失败';
      plainExplain = '网络波动或本地缓存不完整，导致引擎文件未能加载完成。';
      cause = rawMsg.split('\n')[0].slice(0, 220);
      advice = '请检查网络后点击「刷新重试」；若持续失败可点击「重置本地缓存」。';
      actions.safeMode = false;
    }

    let gfxPref = 'auto', memPref = 'auto';
    try {
      gfxPref = localStorage.getItem('sr_gfx_backend') || 'auto';
      memPref = localStorage.getItem('sr_wasm_mem_mode') || 'auto';
    } catch {}

    const report = [
      '=== Quartz Sunrise 26.3 Web 崩溃诊断报告 ===',
      `时间: ${new Date().toISOString()}`,
      `分类: [${code}] ${title}`,
      `疑似模组: ${suspectMod || '无'}`,
      `原因: ${cause}`,
      `建议: ${advice}`,
      `环境: UA=${navigator.userAgent}`,
      `硬件: cores=${navigator.hardwareConcurrency || '?'} devMem=${navigator.deviceMemory || '?'}GB touch=${this._isTouch} coi=${!!window.crossOriginIsolated}`,
      `配置: gfxBackend=${gfxPref} wasmMemMode=${memPref} heap=${curMb}/${maxMb}MB`,
      `GPU 探针: ${this._getGpuSummary()}`,
      `原始错误: ${rawMsg}`,
      '--- 最近日志 (末 45 行) ---',
      ...recentLines.slice(-45),
    ].join('\n');

    return { code, title, plainExplain, cause, advice, actions, report, suspectMod };
  }

  reportFatal(err, opts = {}) {
    const diag = this.diagnose(err);
    if (opts.singleCore) diag.actions.singleCore = true;
    // 如果已经弹出同类致命弹窗，不重复覆盖（但非致命告警可被致命错误升级覆盖）
    if (this._shown && this._shownCode === diag.code) return diag;
    if (this._shown && opts.nonFatal) return diag;

    this._shown = true;
    this._shownCode = diag.code;
    this._renderModal(diag, !!opts.nonFatal);
    return diag;
  }

  _renderModal(diag, isWarn) {
    let backdrop = document.getElementById('sr-cg-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'sr-cg-backdrop';
      document.body.appendChild(backdrop);
    }

    const card = document.createElement('div');
    card.id = 'sr-cg-card';
    if (isWarn) card.classList.add('warn');

    const head = document.createElement('div');
    head.className = 'sr-cg-head';
    head.innerHTML = `
      <div class="sr-cg-icon">${isWarn ? '⏳' : '🛑'}</div>
      <div>
        <h3 class="sr-cg-title"></h3>
        <span class="sr-cg-badge"></span>
      </div>
    `;
    head.querySelector('.sr-cg-title').textContent = diag.title;
    head.querySelector('.sr-cg-badge').textContent = `${diag.code}${diag.suspectMod ? ` · 疑似模组: ${diag.suspectMod}` : ''}`;
    card.appendChild(head);

    const box = document.createElement('div');
    box.className = 'sr-cg-box';
    box.innerHTML = `
      <div class="sr-cg-label">发生了什么</div>
      <div class="sr-cg-plain"></div>
      <div class="sr-cg-label" style="margin-top:10px;">技术原因</div>
      <div class="sr-cg-cause"></div>
      <div class="sr-cg-advice"></div>
    `;
    box.querySelector('.sr-cg-plain').textContent = diag.plainExplain;
    box.querySelector('.sr-cg-cause').textContent = diag.cause;
    box.querySelector('.sr-cg-advice').textContent = '💡 ' + diag.advice;
    card.appendChild(box);

    const actionsEl = document.createElement('div');
    actionsEl.className = 'sr-cg-actions';
    const addBtn = (label, onClick, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sr-cg-btn' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    };

    if (diag.actions.disableMod && typeof this._disableMod === 'function') {
      actionsEl.appendChild(addBtn(`🚫 禁用「${diag.actions.disableMod}」并重启`, async () => {
        try { await this._disableMod(diag.actions.disableMod); } catch {}
        location.reload();
      }, 'safe'));
    }

    if (diag.actions.safeMode) {
      actionsEl.appendChild(addBtn('🛡️ 安全模式重启（关闭模组与光影）', () => {
        try { sessionStorage.setItem('sr_safe_mode', '1'); } catch {}
        location.reload();
      }, diag.actions.disableMod ? 'primary' : 'safe'));
    }

    if (diag.actions.raiseMem) {
      actionsEl.appendChild(addBtn('📈 提高内存至 1024 MB 重启', () => {
        try { localStorage.setItem('sr_wasm_mem_mode', '1024'); } catch {}
        location.reload();
      }, 'primary'));
    } else if (diag.actions.lowerMem) {
      actionsEl.appendChild(addBtn('📉 1024 MB 省内存重启', () => {
        try { localStorage.setItem('sr_wasm_mem_mode', '1024'); } catch {}
        location.reload();
      }, 'primary'));
    }

    if (diag.actions.webgl2) {
      actionsEl.appendChild(addBtn('🎨 切换 WebGL2 兼容模式重启', () => {
        try { localStorage.setItem('sr_gfx_backend', 'webgl2'); } catch {}
        location.reload();
      }, 'primary'));
    }

    if (diag.actions.singleCore) {
      actionsEl.appendChild(addBtn('⚙️ 单核模式重启', () => {
        const u = new URL(location.href);
        u.searchParams.set('workers', '1');
        location.href = u.toString();
      }));
    }

    actionsEl.appendChild(addBtn('🔄 刷新重试', () => location.reload(), diag.actions.safeMode ? '' : 'primary'));
    card.appendChild(actionsEl);

    // 底部辅助按钮（复制报告 / 查看详情 / 打开日志 / 忽略继续）
    const sub = document.createElement('div');
    sub.className = 'sr-cg-sub-actions';

    const detailPre = document.createElement('pre');
    detailPre.className = 'sr-cg-detail';
    detailPre.textContent = diag.report;

    sub.appendChild(addBtn('📋 复制诊断报告', async () => {
      try {
        await navigator.clipboard.writeText(diag.report);
        alert('完整崩溃诊断报告已复制到剪贴板。');
      } catch {
        prompt('请手动复制以下诊断报告：', diag.report);
      }
    }, 'subtle'));

    sub.appendChild(addBtn('🔍 展开技术详情', () => {
      detailPre.classList.toggle('open');
    }, 'subtle'));

    if (typeof this._onOpenLog === 'function') {
      sub.appendChild(addBtn('📜 查看完整日志', () => {
        this._onOpenLog();
        backdrop.classList.remove('open');
        this._shown = false;
      }, 'subtle'));
    }

    sub.appendChild(addBtn(isWarn ? '⏳ 忽略并继续等待' : '✕ 暂时关闭提示', () => {
      backdrop.classList.remove('open');
      this._shown = false;
      this._shownCode = null;
      this._lastBootProgressAt = Date.now();
      this._lastFrameAt = Date.now();
      this._stallToastShown = false;
    }, 'subtle'));

    if (typeof this._wipeAll === 'function') {
      sub.appendChild(addBtn('🗑️ 重置全部本地数据', async () => {
        if (window.confirm('确定清空全部 VFS、存档、模组与缓存并重新加载？')) {
          await this._wipeAll();
        }
      }, 'subtle danger'));
    }

    card.appendChild(sub);
    card.appendChild(detailPre);

    backdrop.innerHTML = '';
    backdrop.appendChild(card);
    backdrop.classList.add('open');
  }

  showToast(title, detail, modId = null, offerSafeMode = false) {
    let wrap = document.getElementById('sr-cg-toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'sr-cg-toast-wrap';
      document.body.appendChild(wrap);
    }
    const toast = document.createElement('div');
    toast.className = 'sr-cg-toast';
    const tEl = document.createElement('div');
    tEl.style.fontWeight = '700';
    tEl.textContent = title;
    const dEl = document.createElement('div');
    dEl.style.cssText = 'color:#cbd5e1;margin-top:3px;word-break:break-word;';
    dEl.textContent = detail;
    toast.appendChild(tEl);
    if (detail) toast.appendChild(dEl);

    const acts = document.createElement('div');
    acts.className = 'sr-cg-toast-acts';
    if (modId && typeof this._disableMod === 'function') {
      const b = document.createElement('button');
      b.className = 'sr-cg-toast-btn primary';
      b.textContent = `禁用 ${modId} 并重启`;
      b.onclick = async () => {
        try { await this._disableMod(modId); } catch {}
        location.reload();
      };
      acts.appendChild(b);
    }
    if (offerSafeMode) {
      const b = document.createElement('button');
      b.className = 'sr-cg-toast-btn primary';
      b.textContent = '🛡️ 安全模式重启';
      b.onclick = () => {
        try { sessionStorage.setItem('sr_safe_mode', '1'); } catch {}
        location.reload();
      };
      acts.appendChild(b);
    }
    const closeBtn = document.createElement('button');
    closeBtn.className = 'sr-cg-toast-btn';
    closeBtn.textContent = '知道了';
    closeBtn.onclick = () => toast.remove();
    acts.appendChild(closeBtn);
    toast.appendChild(acts);

    wrap.appendChild(toast);
    setTimeout(() => { try { toast.remove(); } catch {} }, 18000);
  }
}
