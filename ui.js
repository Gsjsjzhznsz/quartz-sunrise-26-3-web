// ============================================================================
// Sunrise Web 壳层 UI（ui.js）— Quartz 风格多主题启动器 + 触屏输入层
// 原生 ES 模块，无框架、无外部资源、界面文本简体中文。
// 保留 100% 游戏内 HUD/触控/SRShell/SREngine 契约，并新增：
//   · 默认展示 Home 页面，点击“启动 Sunrise 26.3”后再加载 WASM 引擎
//   · 5 页导航（主页 / 下载中心 / 模组与资源 / 高级设置 / 运行日志）
//   · 4 套 Quartz 风格主题（aurora / glass / liquid / midnight）
//   · .smod + .hmod 双格式模组管理与启停（sunrise-mods.txt）
//   · Sunrise 高级引擎配置（options.txt / sunrise-graphics.txt / sunrise-extras.txt）
// ============================================================================
'use strict';

import {
  DEFAULT_OPTIONS,
  loadSunriseOptions,
  saveSunriseOptions,
  applyPresetToOptions,
} from './sunrise-options.js?v=d8d3e6b5deaa694a';

/* ───────────────────────────── 小工具与元素 ───────────────────────────── */
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const canvas = $('canvas');
const bootScreen = $('boot-screen');
const pbar = $('pbar');
const pmsg = $('pmsg');
const retryBtn = $('retryBtn');
const hud = $('hud');
const topbar = $('topbar');
const logEl = $('log');
const mainMenu = $('main-menu');
const menuStatus = $('menu-status');
const settingsPanel = $('settings-panel');
const aboutLayer = $('about-layer');
const dialogLayer = $('dialog-layer');
const toastBox = $('toast-container');

const show = (el, disp = 'flex') => { if (el) el.style.display = disp; };
const hide = (el) => { if (el) el.style.display = 'none'; };
function hideLayerPanel(el) { if (el) el.style.display = 'none'; }

/* ───────────────────────────── 壳层设置（localStorage）──────────────────── */
const SETTINGS_KEY = 'sr_shell_settings';
const THEME_KEY = 'sr_theme';
const THEME_COLORS = {
  aurora: '#0e1026',
  glass: '#dbeafe',
  liquid: '#0b1628',
  midnight: '#06070a',
};
const DEFAULTS = { sens: 1, scale: 1, fs: false, ctrl: 'auto' };

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULTS };
    const o = JSON.parse(raw) || {};
    return {
      sens: clamp(Number(o.sens) || DEFAULTS.sens, 0.5, 2),
      scale: clamp(Number(o.scale) || DEFAULTS.scale, 0.5, 1),
      fs: !!o.fs,
      ctrl: ['auto', 'on', 'off'].includes(o.ctrl) ? o.ctrl : 'auto',
    };
  } catch { return { ...DEFAULTS }; }
}
let settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 隐私模式等 */ }
}

function loadTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t && THEME_COLORS[t]) return t;
  } catch {}
  return 'aurora';
}
let currentTheme = loadTheme();

function applyTheme(theme) {
  if (!THEME_COLORS[theme]) theme = 'aurora';
  currentTheme = theme;
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[theme]);
  document.querySelectorAll('[data-qz-theme]').forEach((el) => {
    el.classList.toggle('active', el.dataset.qzTheme === theme);
  });
  try { localStorage.setItem(THEME_KEY, theme); } catch {}
}

/* ───────────────────────────── 运行时状态 ───────────────────────────── */
const state = {
  prog: 0,
  stage: '等待启动…',
  version: '',
  gameRunning: false,
  bootStarted: false,
  bootFailed: false,
  pendingStart: false,
  inGame: false,
  keysDown: new Set(),
  joyId: null,
  lookId: null,
  activePage: 'home',
  resTab: 'mods',
  optTab: 'video',
};
let realEngine = null;
const progressCbs = new Set();
const queuedFiles = [];
let queuedScale = null;

let engineOpts = { ...DEFAULT_OPTIONS };
let optsDirty = false;
const modIdCache = new Map();

/* ───────────────────────────── 日志控制台 ───────────────────────────── */
function syncLogMirror() {
  const mirror = $('qz-log-mirror');
  if (!mirror || !logEl) return;
  mirror.textContent = logEl.textContent || '暂无日志输出。点击主页“启动 Sunrise 26.3”后将在此实时显示引擎日志。';
  mirror.scrollTop = mirror.scrollHeight;
}
function appendLog(line) {
  if (!logEl) return;
  logEl.textContent += String(line) + '\n';
  while (logEl.textContent.length > 60000) logEl.textContent = logEl.textContent.slice(-40000);
  logEl.scrollTop = logEl.scrollHeight;
  if (state.activePage === 'logs') syncLogMirror();
}
function toggleLog() {
  if (!logEl) return;
  logEl.style.display = logEl.style.display === 'block' ? 'none' : 'block';
}

/* ───────────────────────────── 浮动通知 ───────────────────────────── */
function toastImpl(msg) {
  if (!toastBox) return;
  while (toastBox.children.length >= 4) toastBox.firstChild.remove();
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = String(msg);
  toastBox.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 200); }, 2600);
}

/* ───────────────────────────── 菜单状态角标 ───────────────────────────── */
function setMenuStatus(text) { if (menuStatus) menuStatus.textContent = text; }

function syncLaunchButton() {
  const lbl = $('btn-start-label');
  const hint = $('home-launch-hint');
  if (!lbl) return;
  if (state.gameRunning) {
    lbl.textContent = '返回游戏';
    if (hint) hint.textContent = '引擎运行中，点击立即回到游戏画面';
  } else if (state.bootFailed) {
    lbl.textContent = '重新加载页面';
    if (hint) hint.textContent = '启动遇到错误，点击刷新或查看运行日志';
  } else if (state.bootStarted) {
    lbl.textContent = '查看启动进度';
    if (hint) hint.textContent = 'WASM 引擎正在后台加载，可随时切回进度页';
  } else {
    lbl.textContent = '启动 Sunrise 26.3';
    if (hint) hint.textContent = '点击后加载 WASM 引擎并进入游戏';
  }
}

/* ───────────────────────────── SRShell 契约对象 ───────────────────────────── */
const SRShell = {
  setProgress(p, text) {
    let frac = Number(p) || 0;
    if (frac > 1) frac /= 100;
    frac = clamp(frac, 0, 1);
    if (pbar) pbar.style.width = `${(frac * 100).toFixed(1)}%`;
    if (pmsg) {
      pmsg.textContent = String(text ?? state.stage);
      pmsg.className = 'msg';
    }
  },
  log(line) { appendLog(line); },
  showMenu() {
    hide(bootScreen);
    hide(settingsPanel); hideLayerPanel(aboutLayer); hide(dialogLayer);
    show(mainMenu);
    state.inGame = false;
    releaseCtrl();
    syncLaunchButton();
    refreshHomeStats();
  },
  showGame() {
    hide(bootScreen); hide(mainMenu);
    hide(settingsPanel); hideLayerPanel(aboutLayer); hide(dialogLayer);
    if (hud) hud.style.display = 'block';
    if (topbar) topbar.style.display = 'flex';
    state.gameRunning = true;
    state.inGame = true;
    state.pendingStart = false;
    syncLaunchButton();
  },
  showError(title, detail) {
    const t = $('err-title'), d = $('err-detail');
    if (t) t.textContent = String(title || '错误');
    if (d) d.textContent = String(detail || '');
    show(dialogLayer);
    appendLog(`[壳][错误] ${title}${detail ? '：' + detail : ''}`);
  },
  toast(msg) { toastImpl(msg); },
  setVersion(v) {
    state.version = String(v ?? '');
    document.querySelectorAll('.sr-version').forEach((el) => {
      el.textContent = state.version ? `Rust 26.3 · ${state.version}` : 'Rust 26.3 · WASM';
    });
  },
};

/* ───────────────────────────── SREngine 排队桩 ───────────────────────────── */
const engineStub = {
  seedFiles(files) { queuedFiles.push(...Array.from(files || [])); return { queued: queuedFiles.length }; },
  setResolutionScale(x) { queuedScale = clamp(Number(x) || 1, 0.5, 1); },
  onProgress(cb) { if (typeof cb === 'function') progressCbs.add(cb); },
  ready() { return false; },
  __isShellStub: true,
};

function adoptEngine(e) {
  if (!e || e === engineStub || realEngine === e) return;
  realEngine = e;
  let flushed = 0;
  try {
    if (queuedFiles.length && typeof e.seedFiles === 'function') {
      const batch = queuedFiles.slice();
      queuedFiles.length = 0;
      e.seedFiles(batch);
      flushed = batch.length;
    }
    if (queuedScale != null && typeof e.setResolutionScale === 'function') {
      e.setResolutionScale(queuedScale);
      queuedScale = null;
    }
    if (typeof e.onProgress === 'function') for (const cb of progressCbs) e.onProgress(cb);
  } catch (err) {
    appendLog(`[壳] 引擎接管时回放缓存失败：${err && err.message ? err.message : err}`);
  }
  if (flushed) toastImpl(`已导入缓存的 ${flushed} 个资源文件`);
  try { if (typeof e.ready === 'function' && e.ready()) onEngineReady('SREngine.ready()'); } catch {}
  if (state.pendingStart && state.gameRunning) { state.pendingStart = false; SRShell.showGame(); }
}

const __preExisting = window.SREngine;
Object.defineProperty(window, 'SREngine', {
  configurable: true,
  get() { return realEngine || engineStub; },
  set(v) { adoptEngine(v); },
});
if (__preExisting) adoptEngine(__preExisting);

/* ───────────────────────────── 引擎就绪 / 进度信号 ───────────────────────────── */
let progScheduled = false;
function scheduleProgDom() {
  if (progScheduled) return;
  progScheduled = true;
  queueMicrotask(() => {
    progScheduled = false;
    const w = pbar ? (parseFloat(pbar.style.width) || 0) : 0;
    state.prog = clamp(w / 100, 0, 1);
    if (pmsg) state.stage = pmsg.textContent;
    for (const cb of progressCbs) { try { cb(state.prog, state.stage); } catch {} }
    if (state.bootStarted && !state.gameRunning && !state.bootFailed) {
      if (state.stage.includes('已退出')) setMenuStatus('引擎：已退出');
      else setMenuStatus(`引擎：启动中 ${Math.round(state.prog * 100)}%`);
    }
  });
}

function onEngineReady(source) {
  if (state.gameRunning) return;
  state.gameRunning = true;
  setMenuStatus('引擎：运行中');
  syncLaunchButton();
  appendLog(`[壳] 引擎就绪（来源：${source}）`);
  hide(dialogLayer);
  if (state.pendingStart) { state.pendingStart = false; SRShell.showGame(); return; }
  if (!state.inGame) toastImpl('引擎已就绪');
}

function observeEngineSignals() {
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      const t = m.target;
      if (t === pbar || t === pmsg) scheduleProgDom();
      else if (t === retryBtn && retryBtn.style.display === 'block' && !state.bootFailed) {
        state.bootFailed = true;
        setMenuStatus('引擎：启动失败');
        syncLaunchButton();
        SRShell.showError(
          '启动失败',
          (pmsg ? pmsg.textContent : '') + '\n\n可点击“刷新重试”，或切到“运行日志”查看详情。'
        );
      } else if (t === hud && hud.style.display === 'block') {
        onEngineReady('main.js initHud()');
      } else if (t === logEl && state.activePage === 'logs') {
        syncLogMirror();
      }
    }
  });
  if (pbar) mo.observe(pbar, { attributes: true, attributeFilter: ['style'] });
  if (pmsg) mo.observe(pmsg, { childList: true, characterData: true, subtree: true });
  if (retryBtn) mo.observe(retryBtn, { attributes: true, attributeFilter: ['style'] });
  if (hud) mo.observe(hud, { attributes: true, attributeFilter: ['style'] });
  if (logEl) mo.observe(logEl, { childList: true, characterData: true, subtree: true });
}

/* ───────────────────────────── 合成输入事件（100% 保留）────────────────────── */
const KEY_META = {
  Space: { key: ' ', keyCode: 32 }, KeyW: { key: 'w', keyCode: 87 },
  KeyA: { key: 'a', keyCode: 65 }, KeyS: { key: 's', keyCode: 83 },
  KeyD: { key: 'd', keyCode: 68 }, KeyE: { key: 'e', keyCode: 69 },
  KeyT: { key: 't', keyCode: 84 }, KeyQ: { key: 'q', keyCode: 81 },
  KeyF: { key: 'f', keyCode: 70 }, Slash: { key: '/', keyCode: 191 },
  Tab: { key: 'Tab', keyCode: 9 }, Backspace: { key: 'Backspace', keyCode: 8 },
  Enter: { key: 'Enter', keyCode: 13 }, Delete: { key: 'Delete', keyCode: 46 },
  F1: { key: 'F1', keyCode: 112 }, F2: { key: 'F2', keyCode: 113 },
  F3: { key: 'F3', keyCode: 114 }, F5: { key: 'F5', keyCode: 116 },
  F11: { key: 'F11', keyCode: 122 },
  Digit1: { key: '1', keyCode: 49 }, Digit2: { key: '2', keyCode: 50 },
  Digit3: { key: '3', keyCode: 51 }, Digit4: { key: '4', keyCode: 52 },
  Digit5: { key: '5', keyCode: 53 }, Digit6: { key: '6', keyCode: 54 },
  Digit7: { key: '7', keyCode: 55 }, Digit8: { key: '8', keyCode: 56 },
  Digit9: { key: '9', keyCode: 57 },
  ArrowUp: { key: 'ArrowUp', keyCode: 38 }, ArrowDown: { key: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', keyCode: 37 }, ArrowRight: { key: 'ArrowRight', keyCode: 39 },
  ShiftLeft: { key: 'Shift', keyCode: 16 }, ControlLeft: { key: 'Control', keyCode: 17 },
  Escape: { key: 'Escape', keyCode: 27 },
};
const JOY_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD']);

function canvasCenter() {
  const r = canvas.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function emitKey(code, down) {
  if (!canvas) return;
  const meta = KEY_META[code] || { key: '', keyCode: 0 };
  if (window.SRInput) window.SRInput.sendKey(code, meta.key, down, meta.keyCode);
  else canvas.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key: meta.key, bubbles: true }));
  window.dispatchEvent(new CustomEvent('sr-key', { detail: { code, down } }));
}
function keyDown(code) { if (!state.keysDown.has(code)) { state.keysDown.add(code); emitKey(code, true); } }
function keyUp(code) { if (state.keysDown.has(code)) { state.keysDown.delete(code); emitKey(code, false); } }

function emitMouse(button, down) {
  if (!canvas) return;
  const c = canvasCenter();
  if (window.SRInput) {
    window.SRInput.sendPointer(down ? 'pointerdown' : 'pointerup', c.x, c.y, {
      button, buttons: down ? (button === 2 ? 2 : button === 1 ? 4 : 1) : 0,
    });
  } else {
    canvas.dispatchEvent(new MouseEvent(down ? 'mousedown' : 'mouseup', {
      button, bubbles: true, cancelable: true, clientX: c.x, clientY: c.y,
    }));
  }
  window.dispatchEvent(new CustomEvent('sr-mouse', { detail: { button, down } }));
}

function releaseCtrl() {
  for (const code of [...state.keysDown]) keyUp(code);
  if (state.joyId !== null) { state.joyId = null; joyResetKnob(); }
  if (joyBase) joyBase.classList.remove('sprinting');
  document.querySelectorAll('[data-sr-toggle].toggled').forEach((el) => {
    el.classList.remove('toggled');
    el.setAttribute('aria-pressed', 'false');
  });
  state.lookId = null;
  const kbBar = $('kb-bar');
  if (kbBar && kbBar.classList.contains('open')) {
    kbBar.classList.remove('open');
    $('kbBtn')?.classList.remove('toggled');
    try { $('kb-input')?.blur(); } catch {}
  }
}

/* ── 摇杆 ── */
const joy = $('joy');
const joyBase = $('joy-base');
const joyKnob = $('joy-knob');
let joyCx = 0, joyCy = 0, joyR = 44;

function joyResetKnob() { if (joyKnob) joyKnob.style.transform = 'translate(0, 0)'; }

function joyApply(vec) {
  const dz = clamp(0.30 / settings.sens, 0.12, 0.55);
  const want = new Set();
  if (vec.y > dz) want.add('KeyW');
  if (vec.y < -dz) want.add('KeyS');
  if (vec.x < -dz) want.add('KeyA');
  if (vec.x > dz) want.add('KeyD');
  for (const code of JOY_KEYS) (want.has(code) ? keyDown : keyUp)(code);
  const sprintBtnOn = !!document.querySelector('[data-sr-toggle="ControlLeft"].toggled');
  const autoSprint = vec.y > 0.85 && Math.abs(vec.x) < 0.65;
  const sprint = autoSprint || (sprintBtnOn && vec.y > dz);
  (sprint ? keyDown : keyUp)('ControlLeft');
  if (joyBase) joyBase.classList.toggle('sprinting', autoSprint);
  window.dispatchEvent(new CustomEvent('sr-move', { detail: { x: vec.x, y: vec.y, sprint } }));
}

function bindJoystick() {
  if (!joy || !joyBase || !joyKnob) return;
  const round2 = (v) => Math.round(v * 100) / 100;

  const move = (e) => {
    if (e.pointerId !== state.joyId) return;
    let dx = e.clientX - joyCx, dy = e.clientY - joyCy;
    const dist = Math.hypot(dx, dy);
    if (dist > joyR) { dx = (dx / dist) * joyR; dy = (dy / dist) * joyR; }
    joyKnob.style.transform = `translate(${dx}px, ${dy}px)`;
    joyApply({ x: round2(dx / joyR), y: round2(-dy / joyR) });
  };
  const end = (e) => {
    if (e.pointerId !== state.joyId) return;
    state.joyId = null;
    joyResetKnob();
    if (joyBase) joyBase.classList.remove('sprinting');
    joyApply({ x: 0, y: 0 });
  };

  joy.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (state.joyId !== null) return;
    state.joyId = e.pointerId;
    try { joy.setPointerCapture(e.pointerId); } catch {}
    const r = joyBase.getBoundingClientRect();
    joyCx = r.left + r.width / 2;
    joyCy = r.top + r.height / 2;
    joyR = Math.max(20, r.width / 2 - 10);
    move(e);
  });
  joy.addEventListener('pointermove', (e) => { e.stopPropagation(); move(e); });
  joy.addEventListener('pointerup', (e) => { e.stopPropagation(); end(e); });
  joy.addEventListener('pointercancel', (e) => { e.stopPropagation(); end(e); });
  joy.addEventListener('lostpointercapture', (e) => { if (e.pointerId === state.joyId) end(e); });
  joy.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ── 按住型/切换型按键 ── */
function bindHoldKeyButtons() {
  document.querySelectorAll('[data-sr-key]').forEach((el) => {
    const code = el.dataset.srKey;
    const down = (e) => {
      if (el.__srPid !== undefined) return;
      el.__srPid = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch {}
      el.classList.add('active');
      keyDown(code);
      e.preventDefault();
    };
    const up = (e) => {
      if (el.__srPid !== undefined && e.pointerId !== el.__srPid) return;
      el.__srPid = undefined;
      el.classList.remove('active');
      keyUp(code);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  document.querySelectorAll('[data-sr-toggle]').forEach((el) => {
    const code = el.dataset.srToggle;
    el.addEventListener('pointerdown', (e) => {
      const next = !el.classList.contains('toggled');
      el.classList.toggle('toggled', next);
      el.setAttribute('aria-pressed', String(next));
      (next ? keyDown : keyUp)(code);
      e.preventDefault();
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
}

/* ── 点按型按键 ── */
function bindTapKeyButtons() {
  document.querySelectorAll('[data-sr-tap]').forEach((el) => {
    const code = el.dataset.srTap;
    let timer = 0;
    const down = (e) => {
      if (el.__srPid !== undefined) return;
      el.__srPid = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch {}
      keyDown(code);
      timer = setTimeout(() => keyUp(code), 130);
      e.preventDefault();
    };
    const up = (e) => {
      if (el.__srPid !== undefined && e.pointerId !== el.__srPid) return;
      el.__srPid = undefined;
      clearTimeout(timer);
      keyUp(code);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
}

/* ── 滚轮切格按钮（快捷栏上一格 / 下一格） ── */
function bindWheelButtons() {
  document.querySelectorAll('[data-sr-wheel]').forEach((el) => {
    const dir = Number(el.dataset.srWheel) || 0;
    if (!dir) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('active');
      const c = canvasCenter();
      if (window.SRInput) window.SRInput.sendWheel(c.x, c.y, dir);
      setTimeout(() => el.classList.remove('active'), 110);
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
}

/* ── 组合键点按按钮（例如 ControlLeft+KeyQ 丢弃整组） ── */
function bindComboButtons() {
  document.querySelectorAll('[data-sr-combo]').forEach((el) => {
    const parts = (el.dataset.srCombo || '').split('+').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('active');
      for (const code of parts) keyDown(code);
      setTimeout(() => {
        for (let i = parts.length - 1; i >= 0; i--) keyUp(parts[i]);
        el.classList.remove('active');
      }, 110);
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
}

/* ── 扩展按键折叠抽屉 ── */
function bindExtraKeysToggle() {
  const btn = $('extraKeysBtn');
  const panel = $('extra-keys-panel');
  if (!btn || !panel) return;
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const open = !panel.classList.contains('open');
    panel.classList.toggle('open', open);
    btn.classList.toggle('toggled', open);
    btn.setAttribute('aria-expanded', String(open));
  });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ── 触屏软键盘桥接输入条（iOS Safari / Android 呼出系统键盘并实时同步） ── */
function bindKeyboardBridge() {
  const kbBtn = $('kbBtn');
  const kbBar = $('kb-bar');
  const kbInput = $('kb-input');
  if (!kbBtn || !kbBar || !kbInput) return;

  let composing = false;
  const tapSpecial = (code, keepFocus = true) => {
    const meta = KEY_META[code] || { key: code, keyCode: 0 };
    if (window.SRInput) {
      window.SRInput.sendKey(code, meta.key, true, meta.keyCode, { keepFocus });
      window.SRInput.sendKey(code, meta.key, false, meta.keyCode, { keepFocus });
    } else {
      emitKey(code, true);
      emitKey(code, false);
    }
  };

  const openKb = () => {
    kbBar.classList.add('open');
    kbBtn.classList.add('toggled');
    kbInput.value = '';
    // iOS Safari 必须在同步点击手势内调用 focus() 才能弹出系统软键盘
    try { kbInput.focus({ preventScroll: true }); } catch { try { kbInput.focus(); } catch {} }
  };

  const closeKb = () => {
    kbBar.classList.remove('open');
    kbBtn.classList.remove('toggled');
    composing = false;
    kbInput.value = '';
    try { kbInput.blur(); } catch {}
    if (window.SRInput) window.SRInput.focusCanvas();
  };

  kbBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (kbBar.classList.contains('open')) closeKb();
    else openKb();
  });

  kbInput.addEventListener('compositionstart', () => { composing = true; });
  kbInput.addEventListener('compositionend', (e) => {
    composing = false;
    const txt = (e && e.data) || kbInput.value;
    if (txt && window.SRInput?.sendText) {
      window.SRInput.sendText(txt, { keepFocus: true });
    }
    kbInput.value = '';
  });

  kbInput.addEventListener('input', () => {
    if (composing) return;
    const val = kbInput.value;
    if (!val) return;
    if (window.SRInput?.sendText) {
      window.SRInput.sendText(val, { keepFocus: true });
    }
    kbInput.value = '';
  });

  kbInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (composing) return;
    const special = {
      Backspace: 'Backspace',
      Enter: 'Enter',
      Escape: 'Escape',
      Tab: 'Tab',
      Delete: 'Delete',
      ArrowLeft: 'ArrowLeft',
      ArrowRight: 'ArrowRight',
      ArrowUp: 'ArrowUp',
      ArrowDown: 'ArrowDown',
    }[e.key];
    if (!special) return;
    if (special === 'Backspace' && kbInput.value.length > 0) return;
    e.preventDefault();
    if (special === 'Escape') {
      tapSpecial('Escape', false);
      closeKb();
      return;
    }
    tapSpecial(special, true);
  });

  const keepFocusTap = (id, fn) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
  };

  keepFocusTap('kb-bs', () => tapSpecial('Backspace', true));
  keepFocusTap('kb-enter', () => tapSpecial('Enter', true));
  keepFocusTap('kb-esc', () => { tapSpecial('Escape', false); closeKb(); });
  keepFocusTap('kb-close', () => closeKb());

  const pasteBtn = $('kb-paste');
  if (pasteBtn) {
    pasteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const txt = await navigator.clipboard.readText();
        if (txt && window.SRInput?.sendText) {
          window.SRInput.sendText(txt, { keepFocus: true });
          if (typeof toast === 'function') toast('已粘贴到游戏输入框');
        } else if (typeof toast === 'function') {
          toast('剪贴板为空');
        }
      } catch {
        if (typeof toast === 'function') toast('浏览器限制自动读取剪贴板，请直接长按上方输入框粘贴');
        try { kbInput.focus({ preventScroll: true }); } catch {}
      }
    });
  }
}

/* ── 鼠标键按住型 ── */
function bindMouseButtons() {
  document.querySelectorAll('[data-sr-mouse]').forEach((el) => {
    const button = Number(el.dataset.srMouse) || 0;
    const down = (e) => {
      if (el.__srPid !== undefined) return;
      el.__srPid = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch {}
      emitMouse(button, true);
      e.preventDefault();
    };
    const up = (e) => {
      if (el.__srPid !== undefined && e.pointerId !== el.__srPid) return;
      el.__srPid = undefined;
      emitMouse(button, false);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  });
}

/* ── 触屏视角层 ── */
function bindLookLayer() {
  const look = $('look-layer');
  if (!look) return;
  const IN = window.SRInput;
  const send = IN ? IN.sendPointer.bind(IN)
    : (t, x, y) => canvas.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: x, clientY: y }));
  const wheel = IN ? IN.sendWheel.bind(IN) : () => {};
  const locked = () => (IN ? IN.isLocked() : !!document.pointerLockElement);

  const DRAG_PX = 10;
  const LONG_PRESS_MS = 240;
  let id = null, sx = 0, sy = 0, lx = 0, ly = 0, accY = 0;
  let downLocked = false, moved = false, mining = false, pressTimer = 0;

  const clearPressTimer = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = 0; } };

  const inJoyZone = (x, y) => {
    if (!joyBase) return false;
    const r = joyBase.getBoundingClientRect();
    if (!r.width) return false;
    const pad = 26;
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  };

  look.addEventListener('pointerdown', (e) => {
    if (e.target !== look) return;
    if (e.pointerId === state.joyId || inJoyZone(e.clientX, e.clientY)) return;
    if (id !== null) {
      clearPressTimer();
      if (mining) { mining = false; emitMouse(0, false); }
      if (!downLocked) send('pointerup', lx, ly, { button: 0, buttons: 0 });
      id = null;
    }
    id = e.pointerId;
    sx = lx = e.clientX; sy = ly = e.clientY; accY = 0;
    downLocked = locked();
    moved = false;
    mining = false;
    clearPressTimer();
    try { look.setPointerCapture(e.pointerId); } catch {}

    if (downLocked) {
      pressTimer = setTimeout(() => {
        pressTimer = 0;
        if (id !== null && !moved && locked()) {
          mining = true;
          emitMouse(0, true);
        }
      }, LONG_PRESS_MS);
    } else {
      send('pointerdown', e.clientX, e.clientY, { button: 0, buttons: 1 });
    }
    e.preventDefault();
  });

  look.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id || e.pointerId === state.joyId || !canvas) return;
    const dx = e.clientX - lx, dy = e.clientY - ly;
    lx = e.clientX; ly = e.clientY;
    if (!moved && Math.hypot(e.clientX - sx, e.clientY - sy) > DRAG_PX) {
      moved = true;
      clearPressTimer();
    }
    if (downLocked && locked()) {
      if (!dx && !dy) return;
      send('pointermove', e.clientX, e.clientY, {
        button: -1, buttons: mining ? 1 : 0,
        movementX: dx * settings.sens * 1.15, movementY: dy * settings.sens * 1.15,
      });
    } else if (!downLocked) {
      send('pointermove', e.clientX, e.clientY, { button: -1, buttons: 0 });
      accY += dy;
      const rows = Math.trunc(accY / 34);
      if (rows) { accY -= rows * 34; wheel(e.clientX, e.clientY, rows); }
    }
  });

  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    clearPressTimer();
    if (downLocked) {
      if (mining) {
        mining = false;
        emitMouse(0, false);
      } else if (!moved && locked() && e.type === 'pointerup') {
        emitMouse(2, true);
        setTimeout(() => emitMouse(2, false), 45);
      }
    } else {
      send('pointerup', e.clientX, e.clientY, { button: 0, buttons: 0 });
    }
  };
  look.addEventListener('pointerup', end);
  look.addEventListener('pointercancel', end);
  look.addEventListener('lostpointercapture', end);
  look.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ───────────────────────────── 全屏与触控设置 ───────────────────────────── */
function syncFullscreenUi() {
  const isFs = !!document.fullscreenElement;
  const sw = $('set-fs');
  if (sw) sw.setAttribute('aria-checked', String(isFs));
  const fsBtn = $('fsBtn');
  if (fsBtn) {
    fsBtn.title = isFs ? '退出全屏' : '全屏';
    fsBtn.setAttribute('aria-label', isFs ? '退出全屏' : '全屏');
    fsBtn.classList.toggle('toggled', isFs);
  }
}
function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else if (document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().catch(() => toastImpl('进入全屏失败'));
  } else {
    toastImpl('当前浏览器不支持全屏');
  }
}

function applyCtrlVisibility() { document.body.dataset.ctrl = settings.ctrl; }
function applySensitivity() {
  window.dispatchEvent(new CustomEvent('sr-sensitivity', { detail: { value: settings.sens } }));
}

const T = (k, vars) => (globalThis.SRI18n && typeof globalThis.SRI18n.t === 'function')
  ? globalThis.SRI18n.t(k, vars)
  : k;

function syncLangUi() {
  const I = globalThis.SRI18n;
  if (!I) return;
  const setting = I.getSetting();
  const railSel = $('rail-lang-select');
  const setSel = $('set-lang');
  const syncSw = $('set-sync-game-lang');
  if (railSel) railSel.value = setting;
  if (setSel) setSel.value = setting;
  if (syncSw) syncSw.setAttribute('aria-checked', String(I.getSyncGameLang()));
}

function syncSettingsUi() {
  const sens = $('set-sens'), sensOut = $('set-sens-out');
  const ctrl = $('set-ctrl');
  if (sens) sens.value = String(settings.sens);
  if (sensOut) sensOut.textContent = settings.sens.toFixed(2);
  if (ctrl) ctrl.value = settings.ctrl;
  syncLangUi();
  syncFullscreenUi();
  applyCtrlVisibility();
}

function bindShellSettings() {
  const sens = $('set-sens'), ctrl = $('set-ctrl');
  const fsSwitch = $('set-fs'), reset = $('set-reset');
  const wipeAll = async (btn) => {
    const ok = window.confirm(
      '确定要重置所有本地数据（含完整 VFS 虚拟文件系统）吗？\n\n将永久清空：\n• 全部 VFS 虚拟文件系统数据（/tmp/sunrise/ 存档、配置、预读缓存）\n• 已安装的模组、资源包与光影包\n• 引擎高级设置、内存/渲染后端选项、收藏与主题\n• OPFS 与离线缓存（Service Worker 缓存）\n\n操作不可撤销，完成后将自动刷新页面。'
    );
    if (!ok) return;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在清空 VFS…';
    }
    if (typeof window.SRWipeAllData === 'function') {
      await window.SRWipeAllData();
      return;
    }
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
    window.location.reload();
  };
  const wipeBtn1 = $('set-wipe-all');
  const wipeBtn2 = $('opt-wipe-all-btn');
  wipeBtn1?.addEventListener('click', () => wipeAll(wipeBtn1));
  wipeBtn2?.addEventListener('click', () => wipeAll(wipeBtn2));

  sens?.addEventListener('input', () => {
    settings.sens = clamp(parseFloat(sens.value) || 1, 0.5, 2);
    const out = $('set-sens-out');
    if (out) out.textContent = settings.sens.toFixed(2);
    saveSettings();
    applySensitivity();
  });
  fsSwitch?.addEventListener('click', toggleFullscreen);
  ctrl?.addEventListener('change', () => {
    settings.ctrl = ['auto', 'on', 'off'].includes(ctrl.value) ? ctrl.value : 'auto';
    saveSettings();
    applyCtrlVisibility();
    toastImpl(settings.ctrl === 'off' ? '已隐藏触屏控件' : settings.ctrl === 'on' ? '将始终显示触屏控件' : '触屏控件：自动');
  });
  reset?.addEventListener('click', () => {
    settings = { ...DEFAULTS };
    saveSettings();
    applyTheme('aurora');
    if (globalThis.SRI18n) {
      globalThis.SRI18n.setSyncGameLang(true);
      globalThis.SRI18n.setLang('auto');
    }
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    syncSettingsUi();
    applySensitivity();
    toastImpl('已恢复壳层默认设置');
  });

  const onLangSelect = (val) => {
    const I = globalThis.SRI18n;
    if (!I) return;
    const resolved = I.setLang(val);
    const label = I.getLocaleMeta(resolved).label;
    syncLangUi();
    toastImpl(I.getSyncGameLang()
      ? T('lang.synced_hint', { lang: label })
      : T('lang.switched', { lang: label }));
  };
  $('rail-lang-select')?.addEventListener('change', (e) => onLangSelect(e.target.value));
  $('set-lang')?.addEventListener('change', (e) => onLangSelect(e.target.value));
  $('set-sync-game-lang')?.addEventListener('click', () => {
    const I = globalThis.SRI18n;
    if (!I) return;
    const next = !I.getSyncGameLang();
    I.setSyncGameLang(next);
    syncLangUi();
    toastImpl(next ? T('lang.sync_label') + ': ON' : T('lang.sync_label') + ': OFF');
  });

  document.querySelectorAll('[data-qz-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.qzTheme);
    });
  });
}

/* ───────────────────────────── Quartz 5 页导航 ───────────────────────────── */
function switchPage(page) {
  if (!['home', 'accounts', 'saves', 'terracotta', 'download', 'resources', 'settings', 'logs', 'about'].includes(page)) page = 'home';
  state.activePage = page;
  document.querySelectorAll('[data-qz-page]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.qzPage === page);
  });
  document.querySelectorAll('.qz-page').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `qz-page-${page}`);
  });
  if (page === 'download') {
    window.SRMarket?.mountEmbedded?.();
    window.SRMarket?.refreshInstalled?.();
  } else if (page === 'resources') {
    refreshResources();
  } else if (page === 'settings') {
    if (!optsDirty) refreshEngineOptions();
    else renderEngineSettingsPane();
  } else if (page === 'logs') {
    syncLogMirror();
  } else if (page === 'accounts') {
    window.SRAccounts?.refreshUI?.();
  } else if (page === 'saves') {
    window.SRSavesUI?.refreshUI?.();
  } else if (page === 'terracotta') {
    window.SRTerracottaUI?.refreshUI?.();
  } else if (page === 'home') {
    refreshHomeStats();
  }
}

/* ───────────────────────────── Home 状态遥测 ───────────────────────────── */
function updateEnvironmentBadges() {
  const gpuBadge = $('home-gpu-badge');
  if (gpuBadge) {
    const mode = (engineOpts && engineOpts.graphicsBackend) || (localStorage.getItem('sr_gfx_backend') || 'auto');
    gpuBadge.style.cursor = 'pointer';
    gpuBadge.title = '点击切换渲染后端（自动 / 强制 WebGPU / 强制 WebGL2）';
    if (mode === 'webgl2') {
      gpuBadge.textContent = '渲染：WebGL2（强制）⇄';
      gpuBadge.className = 'qz-badge warn';
    } else if (mode === 'webgpu') {
      gpuBadge.textContent = navigator.gpu ? '渲染：WebGPU（强制）⇄' : '渲染：WebGPU（设备不支持）⇄';
      gpuBadge.className = navigator.gpu ? 'qz-badge ok' : 'qz-badge warn';
    } else if (navigator.gpu) {
      gpuBadge.textContent = '渲染：WebGPU（自动）⇄';
      gpuBadge.className = 'qz-badge ok';
    } else {
      gpuBadge.textContent = '渲染：WebGL2（自动回退）⇄';
      gpuBadge.className = 'qz-badge warn';
    }
    if (!gpuBadge.dataset.gfxBound) {
      gpuBadge.dataset.gfxBound = '1';
      gpuBadge.addEventListener('click', async () => {
        const order = ['auto', 'webgpu', 'webgl2'];
        const cur = (engineOpts && engineOpts.graphicsBackend) || (localStorage.getItem('sr_gfx_backend') || 'auto');
        const next = order[(order.indexOf(cur) + 1) % order.length];
        if (engineOpts) engineOpts.graphicsBackend = next;
        try { localStorage.setItem('sr_gfx_backend', next); } catch {}
        try { await saveSunriseOptions(engineOpts); } catch {}
        updateEnvironmentBadges();
        const sel = document.querySelector('[data-opt-key="graphicsBackend"]');
        if (sel) sel.value = next;
      });
    }
  }
  const coiBadge = $('home-coi-badge');
  if (coiBadge) {
    if (window.crossOriginIsolated) {
      coiBadge.textContent = '多线程共享内存已就绪';
      coiBadge.className = 'qz-badge info';
    } else {
      coiBadge.textContent = '正在准备隔离环境…';
      coiBadge.className = 'qz-badge dim';
    }
  }
}

function updateHomeOptionSummary() {
  const el = $('home-opt-summary');
  if (!el) return;
  const shaderPart = engineOpts.pickedShaderPack ? ` · 光影` : '';
  el.textContent = `视距 ${engineOpts.renderDistance} · ${engineOpts.resolutionScale}%${shaderPart}`;
  document.querySelectorAll('[data-qz-preset]').forEach((btn) => {
    const m = btn.dataset.qzPreset;
    const active = (m === 'mobile_smooth' && engineOpts.preset === 'performance')
      || (m === 'balanced' && engineOpts.preset === 'balanced')
      || (m === 'quality' && engineOpts.preset === 'quality');
    btn.classList.toggle('active', active);
  });
}

function groupTopLevel(files) {
  const seen = new Set();
  for (const name of files) {
    if (!name) continue;
    const top = name.includes('/') ? name.slice(0, name.indexOf('/')) : name;
    if (top) seen.add(top);
  }
  return Array.from(seen).sort();
}

function groupModFiles(files) {
  const map = new Map();
  for (const f of files) {
    if (!f || f.includes('/')) continue;
    const low = f.toLowerCase();
    if (!low.endsWith('.smod') && !low.endsWith('.hmod')) continue;
    const ext = low.endsWith('.smod') ? 'smod' : 'hmod';
    const stem = f.slice(0, -5);
    if (!map.has(stem)) map.set(stem, { stem, smod: null, hmod: null });
    map.get(stem)[ext] = f;
  }
  return Array.from(map.values()).sort((a, b) => a.stem.localeCompare(b.stem));
}

async function refreshHomeStats() {
  const F = globalThis.SRFiles;
  if (!F) return;
  try {
    const [modFiles, packFiles, shaderFiles] = await Promise.all([
      F.list(F.dirs.mods).catch(() => []),
      F.list(F.dirs.packs).catch(() => []),
      F.list(F.dirs.shaders).catch(() => []),
    ]);
    const mods = groupModFiles(modFiles);
    const packs = groupTopLevel(packFiles);
    const shaders = groupTopLevel(shaderFiles);
    const modEl = $('home-mod-count');
    const packEl = $('home-pack-count');
    const navBadge = $('nav-res-count');
    if (modEl) modEl.textContent = `${mods.length} 个已装`;
    if (packEl) packEl.textContent = `${packs.length} 资源 / ${shaders.length} 光影`;
    if (navBadge) navBadge.textContent = String(mods.length + packs.length + shaders.length);
  } catch {}
}

/* ───────────────────────────── 本地文件导入 ───────────────────────────── */
function fmtSize(n) {
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function handleFiles(fileList, targetKind) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const total = files.reduce((s, f) => s + f.size, 0);
  const info = $('upload-info');
  if (info) info.textContent = `正在导入 ${files.length} 个文件（共 ${fmtSize(total)}）…`;
  appendLog(`[壳] 本地导入：${files.map((f) => f.name).join('、')}（共 ${fmtSize(total)}）`);

  const F = globalThis.SRFiles;
  if (F && typeof F.importFile === 'function') {
    let ok = 0;
    const errs = [];
    for (const f of files) {
      try {
        await F.importFile(f, targetKind);
        ok++;
      } catch (err) {
        errs.push(`${f.name}: ${err?.message || err}`);
      }
    }
    if (info) {
      info.textContent = errs.length
        ? `成功导入 ${ok}/${files.length} 个文件（${errs[0]}）`
        : `已导入并持久化 ${ok} 个文件 · 共 ${fmtSize(total)}`;
    }
    toastImpl(errs.length ? `导入完成（${ok} 成功，${errs.length} 失败）` : `已导入 ${ok} 个文件，下次启动生效`);
    window.dispatchEvent(new CustomEvent('sr-files-changed'));
    return;
  }

  try { window.SREngine.seedFiles(files); } catch (err) {
    toastImpl(`资源提交失败：${err && err.message ? err.message : err}`);
    return;
  }
  toastImpl(`已缓存 ${files.length} 个文件，启动后自动导入`);
}

function bindUpload() {
  const zone = $('drop-zone');
  const input = $('file-input');
  if (!zone || !input) return;
  zone.addEventListener('click', (e) => { if (e.target !== input) input.click(); });
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
  });
  input.addEventListener('change', () => { handleFiles(input.files); input.value = ''; });
  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (e) => { e.preventDefault(); zone.classList.add('drag'); });
  }
  for (const type of ['dragleave', 'drop']) {
    zone.addEventListener(type, (e) => { e.preventDefault(); zone.classList.remove('drag'); });
  }
  zone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
  });
}

/* ───────────────────────────── 模组与资源管理页 ───────────────────────────── */
async function parseModsEnabledMap() {
  const F = globalThis.SRFiles;
  const map = new Map();
  if (!F) return map;
  try {
    const bytes = await F.read(F.dirs.modsList);
    if (!bytes) return map;
    const text = new TextDecoder().decode(bytes);
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim().toLowerCase();
        if (k.startsWith('mod.')) map.set(k.slice(4), v !== 'false' && v !== '0' && v !== 'off');
      }
    }
  } catch {}
  return map;
}

const modMetaCache = new Map();

function readTomlField(bytes, key) {
  try {
    const text = new TextDecoder().decode(bytes);
    const re = new RegExp('^\\s*' + key + '\\s*=\\s*["\']([^"\'\\r\\n]+)["\']', 'm');
    const m = text.match(re);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

async function resolveModMeta(group) {
  const primary = group.smod || group.hmod;
  if (!primary) return { id: group.stem, name: group.stem, description: '', hasWasm: false };
  if (modMetaCache.has(primary)) return modMetaCache.get(primary);
  const F = globalThis.SRFiles;
  const meta = { id: group.stem, name: group.stem, description: '', hasWasm: false };
  try {
    const bytes = await F.read(F.dirs.mods + primary);
    if (bytes && typeof F.readZipEntries === 'function') {
      const entries = await F.readZipEntries(bytes);
      meta.hasWasm = entries.some((e) => e.name && e.name.toLowerCase().endsWith('.wasm'));
      const manifest = entries.find((e) => e.name === 'sunrise-mod.toml' || e.name === 'horizon-mod.toml');
      if (manifest) {
        const id = typeof F.readTomlId === 'function' ? F.readTomlId(manifest.data) : readTomlField(manifest.data, 'id');
        const name = readTomlField(manifest.data, 'name');
        const desc = readTomlField(manifest.data, 'description');
        if (id) meta.id = id;
        if (name) meta.name = name;
        if (desc) meta.description = desc;
      }
    }
  } catch {}
  modIdCache.set(primary, meta.id);
  modMetaCache.set(primary, meta);
  return meta;
}

async function resolveModId(group) {
  const m = await resolveModMeta(group);
  return m.id;
}

function createResTranslateBtn(nameEl, descEl, origName, origDesc) {
  const btn = document.createElement('button');
  btn.className = 'qz-btn sm';
  btn.type = 'button';
  btn.textContent = T('tr.btn');
  let translated = false;
  btn.addEventListener('click', async () => {
    const I = globalThis.SRI18n;
    if (!I || typeof I.translateText !== 'function') return;
    if (translated) {
      nameEl.textContent = origName;
      if (descEl) descEl.textContent = origDesc;
      translated = false;
      btn.textContent = T('tr.btn');
      btn.classList.remove('active');
      return;
    }
    btn.disabled = true;
    btn.textContent = T('tr.loading');
    try {
      const cleanName = origName.replace(/\.(zip|smod|hmod)$/i, '').replace(/[_-]+/g, ' ');
      const [tName, tDesc] = await Promise.all([
        I.translateText(cleanName),
        origDesc ? I.translateText(origDesc) : Promise.resolve(''),
      ]);
      if (tName || tDesc) {
        if (tName) nameEl.textContent = tName;
        if (descEl && tDesc) descEl.textContent = tDesc;
        translated = true;
        btn.textContent = T('tr.orig');
        btn.classList.add('active');
      } else {
        toastImpl(T('tr.failed'));
        btn.textContent = T('tr.btn');
      }
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

async function refreshResources() {
  const listEl = $('res-list');
  const hintEl = $('res-hint');
  const F = globalThis.SRFiles;
  if (!listEl || !F) return;

  const tab = state.resTab;
  if (hintEl) {
    if (tab === 'mods') hintEl.textContent = T('res.hint_mods');
    else if (tab === 'resourcepacks') hintEl.textContent = T('res.hint_packs');
    else hintEl.textContent = T('res.hint_shaders');
  }

  listEl.innerHTML = `<div class="qz-muted" style="padding:18px;text-align:center">${T('res.loading')}</div>`;

  try {
    if (tab === 'mods') {
      const [modFiles, enabledMap] = await Promise.all([
        F.list(F.dirs.mods).catch(() => []),
        parseModsEnabledMap(),
      ]);
      const groups = groupModFiles(modFiles);
      if (!groups.length) {
        listEl.innerHTML = `<div class="qz-muted" style="padding:26px;text-align:center">${T('res.empty_mods')}</div>`;
        return;
      }
      listEl.innerHTML = '';
      for (const g of groups) {
        const meta = await resolveModMeta(g);
        const modId = meta.id;
        const enabled = enabledMap.has(modId) ? enabledMap.get(modId) : true;
        const hp = globalThis.SRI18n && globalThis.SRI18n.detectHalfPack
          ? globalThis.SRI18n.detectHalfPack(meta)
          : null;

        const row = document.createElement('div');
        row.className = 'qz-res-row' + (hp ? ' mk-card-warn' : '');

        const info = document.createElement('div');
        info.className = 'qz-res-info';
        const displayName = meta.name && meta.name !== g.stem ? `${meta.name} (${g.stem})` : g.stem;
        const nameEl = document.createElement('div');
        nameEl.className = 'qz-res-name';
        nameEl.textContent = displayName;

        let descEl = null;
        if (meta.description) {
          descEl = document.createElement('div');
          descEl.className = 'qz-muted';
          descEl.style.fontSize = '12px';
          descEl.style.marginTop = '2px';
          descEl.textContent = meta.description;
        }

        const badges = document.createElement('div');
        badges.className = 'qz-badges';
        badges.style.marginTop = '4px';
        if (g.smod) {
          const b = document.createElement('span');
          b.className = 'qz-badge ok';
          b.textContent = '.smod';
          badges.appendChild(b);
        }
        if (g.hmod) {
          const b = document.createElement('span');
          b.className = 'qz-badge purple';
          b.textContent = '.hmod';
          badges.appendChild(b);
        }
        const idTag = document.createElement('span');
        idTag.className = 'qz-badge dim';
        idTag.textContent = `ID: ${modId}`;
        badges.appendChild(idTag);
        if (hp) {
          const hb = document.createElement('span');
          hb.className = 'qz-badge warn';
          hb.textContent = T('hp.res_warn');
          hb.title = T('hp.detail_body');
          badges.appendChild(hb);
        }
        const wm = globalThis.SunriseWasmMods;
        const linked = wm && wm.get ? wm.get(modId) : null;
        const wmErrs = wm && wm.errors ? wm.errors() : {};
        if (linked) {
          const wb = document.createElement('span');
          wb.className = linked.poisoned ? 'qz-badge warn' : 'qz-badge ok';
          wb.textContent = linked.poisoned
            ? T('res.wasm_isolated')
            : T('res.wasm_linked', { abi: linked.abiVersion || 1, hooks: linked.hooks.length });
          wb.title = linked.poisoned
            ? (linked.lastError || '运行异常已隔离')
            : `格式: ${linked.abiKind} | 布局: ${linked.layoutHash || '-'} | 钩子: ${linked.hooks.join(', ') || '无'}`;
          badges.appendChild(wb);
        } else if (wmErrs[modId]) {
          const wb = document.createElement('span');
          wb.className = 'qz-badge warn';
          wb.textContent = T('res.wasm_failed');
          wb.title = wmErrs[modId];
          badges.appendChild(wb);
        }
        info.append(nameEl);
        if (descEl) info.append(descEl);
        info.append(badges);

        const ops = document.createElement('div');
        ops.className = 'qz-res-ops';

        const trBtn = createResTranslateBtn(nameEl, descEl, displayName, meta.description || '');

        const sw = document.createElement('button');
        sw.className = 'switch';
        sw.type = 'button';
        sw.role = 'switch';
        sw.setAttribute('aria-checked', String(enabled));
        sw.setAttribute('aria-label', enabled ? '停用模组' : '启用模组');
        sw.innerHTML = '<i></i>';
        sw.addEventListener('click', async () => {
          const next = sw.getAttribute('aria-checked') !== 'true';
          sw.setAttribute('aria-checked', String(next));
          await F.setModEnabled(modId, next);
          toastImpl(`${g.stem} ${next ? 'ON' : 'OFF'}`);
        });

        const del = document.createElement('button');
        del.className = 'qz-btn';
        del.type = 'button';
        del.textContent = T('res.delete');
        del.addEventListener('click', async () => {
          if (g.smod) await F.remove(F.dirs.mods + g.smod);
          if (g.hmod) await F.remove(F.dirs.mods + g.hmod);
          await F.disable(modId);
          toastImpl(`${T('res.delete')}: ${g.stem}`);
          window.dispatchEvent(new CustomEvent('sr-files-changed'));
        });

        ops.append(trBtn, sw, del);
        row.append(info, ops);
        listEl.appendChild(row);
      }
      return;
    }

    const dir = tab === 'resourcepacks' ? F.dirs.packs : F.dirs.shaders;
    const rawFiles = await F.list(dir).catch(() => []);
    const entries = groupTopLevel(rawFiles);
    if (!entries.length) {
      const msg = tab === 'resourcepacks' ? T('res.empty_packs') : T('res.empty_shaders');
      listEl.innerHTML = `<div class="qz-muted" style="padding:26px;text-align:center">${msg}</div>`;
      return;
    }

    listEl.innerHTML = '';
    for (const name of entries) {
      const isDir = rawFiles.some((f) => f.startsWith(name + '/'));
      const row = document.createElement('div');
      row.className = 'qz-res-row';

      const info = document.createElement('div');
      info.className = 'qz-res-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'qz-res-name';
      nameEl.textContent = name;
      const badges = document.createElement('div');
      badges.className = 'qz-badges';
      badges.style.marginTop = '4px';
      const typeB = document.createElement('span');
      typeB.className = 'qz-badge info';
      typeB.textContent = isDir ? T('res.folder_pack') : '.zip';
      badges.appendChild(typeB);

      const isPicked = tab === 'shaderpacks' && engineOpts.pickedShaderPack === name;
      if (isPicked) {
        const actB = document.createElement('span');
        actB.className = 'qz-badge ok';
        actB.textContent = T('res.current_shader');
        badges.appendChild(actB);
      }
      info.append(nameEl, badges);

      const ops = document.createElement('div');
      ops.className = 'qz-res-ops';

      const trBtn = createResTranslateBtn(nameEl, null, name, '');
      ops.appendChild(trBtn);

      if (tab === 'shaderpacks') {
        const pickBtn = document.createElement('button');
        pickBtn.className = isPicked ? 'qz-btn' : 'qz-btn primary';
        pickBtn.type = 'button';
        pickBtn.textContent = isPicked ? T('res.unset_shader') : T('res.set_shader');
        pickBtn.addEventListener('click', async () => {
          engineOpts.pickedShaderPack = isPicked ? '' : name;
          engineOpts = await saveSunriseOptions(engineOpts);
          updateHomeOptionSummary();
          toastImpl(isPicked ? T('res.unset_shader') : `${T('res.current_shader')}: ${name}`);
          refreshResources();
        });
        ops.appendChild(pickBtn);
      }

      const del = document.createElement('button');
      del.className = 'qz-btn';
      del.type = 'button';
      del.textContent = T('res.delete');
      del.addEventListener('click', async () => {
        if (isDir) await F.removePrefix(dir + name + '/');
        else await F.remove(dir + name);
        if (tab === 'shaderpacks' && engineOpts.pickedShaderPack === name) {
          engineOpts.pickedShaderPack = '';
          engineOpts = await saveSunriseOptions(engineOpts);
          updateHomeOptionSummary();
        }
        toastImpl(`已删除 ${name}`);
        window.dispatchEvent(new CustomEvent('sr-files-changed'));
      });
      ops.appendChild(del);

      row.append(info, ops);
      listEl.appendChild(row);
    }
  } catch (err) {
    listEl.innerHTML = `<div class="qz-muted" style="padding:18px;text-align:center">读取失败：${err?.message || err}</div>`;
  }
}

/* ───────────────────────────── 高级设置页（Sunrise Options）────────────────── */
const OPT_SCHEMAS = {
  video: [
    { key: 'renderDistance', type: 'range', label: '渲染视距', min: 2, max: 64, step: 1, fmt: (v) => `${v} 区块` },
    { key: 'simulationDistance', type: 'range', label: '模拟距离', min: 5, max: 32, step: 1, fmt: (v) => `${v} 区块` },
    { key: 'maxFps', type: 'range', label: '最大帧率', min: 10, max: 260, step: 10, fmt: (v) => (v >= 260 ? '不限制' : `${v} FPS`) },
    { key: 'vsync', type: 'switch', label: '垂直同步 (VSync)', desc: '与显示器刷新率同步，减少画面撕裂' },
    { key: 'fov', type: 'range', label: '视野角度 (FOV)', min: 30, max: 110, step: 1, fmt: (v) => `${v}°` },
    { key: 'guiScale', type: 'select', label: '界面缩放', options: [
      ['0', '自动'], ['1', '1x'], ['2', '2x'], ['3', '3x'], ['4', '4x'], ['5', '5x'], ['6', '6x'],
    ], numeric: true },
    { key: 'graphicsPreset', type: 'select', label: '图像品质', options: [
      ['fast', '流畅 (Fast)'], ['fancy', '高品质 (Fancy)'], ['fabulous', '极佳 (Fabulous)'], ['custom', '自定义'],
    ] },
    { key: 'clouds', type: 'select', label: '云层渲染', options: [
      ['false', '关闭'], ['fast', '流畅'], ['true', '高品质'],
    ] },
    { key: 'particles', type: 'select', label: '粒子效果', options: [
      ['0', '全部'], ['1', '较少'], ['2', '最少'],
    ], numeric: true },
    { key: 'smoothLighting', type: 'switch', label: '平滑光照 (AO)', desc: '方块拐角环境光遮蔽' },
    { key: 'entityShadows', type: 'switch', label: '实体阴影', desc: '生物与掉落物脚底阴影' },
    { key: 'mipmapLevels', type: 'range', label: 'Mipmap 级别', min: 0, max: 4, step: 1, fmt: (v) => (v === 0 ? '关闭' : `${v} 级`) },
    { key: 'gamma', type: 'range', label: '画面亮度', min: 0, max: 100, step: 5, toUi: (v) => Math.round(v * 100), fromUi: (v) => v / 100, fmt: (v) => `${v}%` },
    { key: 'lang', type: 'select', label: '游戏语言', options: [
      ['zh_cn', '简体中文 (zh_cn)'], ['zh_tw', '繁體中文 (zh_tw)'], ['en_us', 'English (en_us)'], ['ja_jp', '日本語 (ja_jp)'],
    ] },
  ],
  perf: [
    { key: 'preset', type: 'select', label: '图形预设档位', options: [
      ['full_performance', '极致性能'], ['performance', '性能优先'], ['balanced', '均衡'], ['quality', '画质优先'], ['ultra', '极致画质'], ['custom', '自定义'],
    ] },
    { key: 'resolutionScale', type: 'range', label: '渲染分辨率缩放', min: 50, max: 200, step: 5, fmt: (v) => `${v}%` },
    { key: 'dynamicResolution', type: 'switch', label: '动态分辨率', desc: '帧率下降时自动降低内部分辨率' },
    { key: 'targetFps', type: 'range', label: '动态分辨率目标帧率', min: 30, max: 240, step: 5, fmt: (v) => `${v} FPS` },
    { key: 'lodDistance', type: 'range', label: '远景 LOD 距离', min: 0, max: 512, step: 16, fmt: (v) => (v === 0 ? '关闭' : `${v} 区块`) },
    { key: 'farDetail', type: 'select', label: '远景细节级别', options: [
      ['full', '完整'], ['reduced', '精简'],
    ] },
    { key: 'caveCulling', type: 'switch', label: '洞穴遮挡剔除', desc: '跳过不可见的地下洞穴区块渲染' },
    { key: 'gpuCulling', type: 'select', label: 'GPU 视锥/遮挡剔除', options: [
      ['off', '关闭'], ['auto', '自动'], ['on', '强制开启'],
    ] },
    { key: 'entityCulling', type: 'select', label: '实体剔除', options: [
      ['off', '关闭'], ['sync', '同步'], ['async', '异步（推荐）'],
    ] },
    { key: 'particleCulling', type: 'select', label: '粒子剔除', options: [
      ['off', '关闭'], ['sync', '同步'], ['async', '异步（推荐）'],
    ] },
    { key: 'leafCulling', type: 'select', label: '树叶面剔除', options: [
      ['off', '关闭'], ['hidden', '隐藏内部面'], ['solid', '实心优化'], ['solid_aggressive', '激进实心'], ['hollow', '空心优化'],
    ] },
    { key: 'workers', type: 'range', label: '区块构建工作线程数', min: 0, max: 32, step: 1, fmt: (v) => (v === 0 ? '自动' : `${v} 线程`) },
    { key: 'graphicsBackend', type: 'select', label: '图形渲染后端（WebGPU / WebGL2）', options: [
      ['auto', '自动（优先 WebGPU，不支持回退 WebGL2）'],
      ['webgpu', '强制 WebGPU（高性能）'],
      ['webgl2', '强制 WebGL2（兼容模式 · 避开 WebGPU 卡死）'],
    ] },
    { key: 'wasmMemoryMode', type: 'select', label: 'WASM 内存分配（动态调节）', options: [
      ['auto', '自动适配（推荐 · 按需动态扩容）'],
      ['1024', '省内存上限 1024 MB（低配/Safari）'],
      ['1536', '轻度上限 1536 MB'],
      ['2048', '均衡上限 2048 MB'],
      ['3072', '高配上限 3072 MB（大世界/多模组）'],
      ['4096', '极限上限 4096 MB（桌面浏览器）'],
    ] },
    { key: 'parallelTick', type: 'select', label: '并行 Tick 调度', options: [
      ['off', '关闭'], ['auto', '自动'], ['on', '开启'],
    ] },
    { key: 'batteryMode', type: 'switch', label: '省电模式', desc: '移动端降低功耗与发热' },
    { key: 'batchTranslucent', type: 'switch', label: '半透明合批渲染', desc: '合并水面/玻璃等半透明绘制调用' },
    { key: 'shadowCache', type: 'switch', label: '阴影贴图缓存', desc: '静态地形复用阴影结果提升帧率' },
  ],
  effects: [
    { key: 'pickedShaderPack', type: 'shader_select', label: '当前光影包 (ShaderPack)' },
    { key: 'fxaa', type: 'switch', label: 'FXAA 快速抗锯齿', desc: '低开销边缘平滑' },
    { key: 'taa', type: 'switch', label: 'TAA 时域抗锯齿', desc: '更高画质的帧间抗锯齿' },
    { key: 'upscaling', type: 'select', label: '超分辨率缩放 (Upscaling)', options: [
      ['native', '原生关闭'], ['quality', '质量'], ['balanced', '均衡'], ['performance', '性能'], ['ultraPerformance', '超高性能'],
    ] },
    { key: 'frameGeneration', type: 'select', label: '帧生成', options: [
      ['off', '关闭'], ['fsr3.1', 'FSR 3.1'],
    ] },
    { key: 'hdr', type: 'select', label: 'HDR 高动态范围输出', options: [
      ['off', '关闭'], ['auto', '自动检测'], ['on', '强制开启'],
    ] },
    { key: 'sky', type: 'switch', label: '天空与星辰', desc: '渲染天空盒、太阳与月亮' },
    { key: 'fog', type: 'switch', label: '距离雾效', desc: '平滑过渡远景区块边界' },
    { key: 'weather', type: 'switch', label: '天气特效', desc: '渲染降雨与降雪粒子' },
    { key: 'animatedTextures', type: 'switch', label: '动态材质动画', desc: '水面、岩浆、火焰等帧动画' },
  ],
  extras: [
    { key: 'fullbright', type: 'switch', label: '夜视 / 全亮 (Fullbright)', desc: '无视环境光照，洞穴与夜间清晰可见' },
    { key: 'dynamicLights', type: 'switch', label: '动态光源', desc: '手持火把或发光物品实时照亮周围' },
    { key: 'hideBlockParticles', type: 'switch', label: '隐藏方块破坏粒子', desc: '挖掘时减少粒子遮挡与性能开销' },
    { key: 'sort', type: 'switch', label: '背包与容器一键整理', desc: '启用 Sunrise 内置物品栏整理增强' },
    { key: 'mouseTweaks', type: 'switch', label: '鼠标滚轮与拖拽增强', desc: '支持滚轮单格存取与拖拽快速分配' },
    { key: 'pregen', type: 'switch', label: '区块后台预生成', desc: '提前生成出生点周围区块减少探索卡顿' },
  ],
};

function setOptsDirty(dirty) {
  optsDirty = dirty;
  const tag = $('opt-dirty-tag');
  if (tag) tag.style.display = dirty ? 'inline-flex' : 'none';
}

function renderEngineSettingsPane() {
  const paneEngine = $('opt-pane-engine');
  const paneShell = $('opt-pane-shell');
  if (!paneEngine || !paneShell) return;

  if (state.optTab === 'shell') {
    paneEngine.style.display = 'none';
    paneShell.style.display = 'grid';
    syncSettingsUi();
    return;
  }
  paneShell.style.display = 'none';
  paneEngine.style.display = 'grid';
  paneEngine.innerHTML = '';

  const schema = OPT_SCHEMAS[state.optTab] || [];
  for (const item of schema) {
    const box = document.createElement('div');
    box.className = item.type === 'switch' ? 'qz-opt-item inline' : 'qz-opt-item';

    if (item.type === 'range') {
      const uiVal = item.toUi ? item.toUi(engineOpts[item.key]) : engineOpts[item.key];
      const lbl = document.createElement('div');
      lbl.className = 'qz-opt-label';
      const title = document.createElement('span');
      title.textContent = item.label;
      const out = document.createElement('output');
      out.textContent = item.fmt ? item.fmt(uiVal) : String(uiVal);
      lbl.append(title, out);

      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(item.min);
      input.max = String(item.max);
      input.step = String(item.step);
      input.value = String(uiVal);
      input.addEventListener('input', () => {
        const v = Number(input.value);
        out.textContent = item.fmt ? item.fmt(v) : String(v);
        engineOpts[item.key] = item.fromUi ? item.fromUi(v) : v;
        setOptsDirty(true);
        updateHomeOptionSummary();
      });
      box.append(lbl, input);
    } else if (item.type === 'select' || item.type === 'shader_select') {
      const lbl = document.createElement('div');
      lbl.className = 'qz-opt-label';
      const title = document.createElement('span');
      title.textContent = item.label;
      lbl.appendChild(title);

      const sel = document.createElement('select');
      const opts = item.type === 'shader_select'
        ? [['', '关闭（不使用光影）'], ...(engineOpts.availableShaderPacks || []).map((s) => [s, s])]
        : item.options;
      for (const [val, text] of opts) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = text;
        sel.appendChild(o);
      }
      sel.value = String(engineOpts[item.key] ?? '');
      sel.addEventListener('change', () => {
        engineOpts[item.key] = item.numeric ? Number(sel.value) : sel.value;
        setOptsDirty(true);
        updateHomeOptionSummary();
      });
      box.append(lbl, sel);
    } else if (item.type === 'switch') {
      const lbl = document.createElement('div');
      lbl.className = 'qz-opt-label';
      const title = document.createElement('span');
      title.textContent = item.label;
      lbl.appendChild(title);
      if (item.desc) {
        const d = document.createElement('span');
        d.className = 'qz-muted';
        d.textContent = item.desc;
        lbl.appendChild(d);
      }
      const sw = document.createElement('button');
      sw.className = 'switch';
      sw.type = 'button';
      sw.role = 'switch';
      sw.setAttribute('aria-checked', String(!!engineOpts[item.key]));
      sw.setAttribute('aria-label', item.label);
      sw.innerHTML = '<i></i>';
      sw.addEventListener('click', () => {
        const next = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(next));
        engineOpts[item.key] = next;
        setOptsDirty(true);
        updateHomeOptionSummary();
      });
      box.append(lbl, sw);
    }

    paneEngine.appendChild(box);
  }
}

async function refreshEngineOptions() {
  try {
    engineOpts = await loadSunriseOptions();
    setOptsDirty(false);
    updateHomeOptionSummary();
    if (state.activePage === 'settings') renderEngineSettingsPane();
  } catch (err) {
    appendLog(`[壳] 读取高级选项失败：${err?.message || err}`);
  }
}

async function handlePresetClick(mode) {
  const names = { mobile_smooth: '移动端流畅', balanced: '均衡', quality: '高画质' };
  engineOpts = applyPresetToOptions(engineOpts, mode);
  try {
    engineOpts = await saveSunriseOptions(engineOpts);
    setOptsDirty(false);
    updateHomeOptionSummary();
    if (state.activePage === 'settings') renderEngineSettingsPane();
    toastImpl(`已应用并保存「${names[mode] || mode}」预设`);
  } catch (err) {
    toastImpl(`保存预设失败：${err?.message || err}`);
  }
}

/* ───────────────────────────── 启动引擎 / 菜单按钮 ─────────────────────────── */
function onBtnStart() {
  if (state.gameRunning) { SRShell.showGame(); return; }
  if (state.bootFailed) { location.reload(); return; }

  state.pendingStart = true;
  hide(mainMenu);
  show(bootScreen);

  if (!state.bootStarted) {
    state.bootStarted = true;
    setMenuStatus('引擎：启动中…');
    syncLaunchButton();
    if (typeof window.SRLaunch === 'function') {
      window.SRLaunch();
    } else {
      window.dispatchEvent(new CustomEvent('sr-start', { detail: {} }));
    }
  }
}

function bindMenus() {
  $('btn-start')?.addEventListener('click', onBtnStart);
  $('btn-about')?.addEventListener('click', () => show(aboutLayer));
  $('about-close')?.addEventListener('click', () => hideLayerPanel(aboutLayer));
  aboutLayer?.addEventListener('click', (e) => { if (e.target === aboutLayer) hideLayerPanel(aboutLayer); });

  $('bootLogBtn')?.addEventListener('click', toggleLog);
  $('bootSkipBtn')?.addEventListener('click', () => {
    hide(bootScreen);
    SRShell.showMenu();
    if (state.bootFailed) setMenuStatus('引擎：启动失败');
    else if (!state.gameRunning && state.bootStarted) setMenuStatus('引擎：后台启动中…');
  });

  // 导航与快捷跳转
  document.querySelectorAll('[data-qz-page]').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.dataset.qzPage));
  });
  document.querySelectorAll('[data-qz-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.dataset.qzJump));
  });

  // 性能预设
  document.querySelectorAll('[data-qz-preset]').forEach((btn) => {
    btn.addEventListener('click', () => handlePresetClick(btn.dataset.qzPreset));
  });

  // 模组与资源子标签
  document.querySelectorAll('[data-res-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.resTab = btn.dataset.resTab;
      document.querySelectorAll('[data-res-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      refreshResources();
    });
  });
  $('res-import-btn')?.addEventListener('click', () => $('res-file-input')?.click());
  $('res-file-input')?.addEventListener('change', (e) => {
    const input = e.target;
    const kind = state.resTab === 'shaderpacks' ? 'shaderpacks' : undefined;
    handleFiles(input.files, kind);
    input.value = '';
  });
  $('res-go-dl-btn')?.addEventListener('click', () => switchPage('download'));

  // 高级设置子标签与保存/读取
  document.querySelectorAll('[data-opt-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.optTab = btn.dataset.optTab;
      document.querySelectorAll('[data-opt-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      renderEngineSettingsPane();
    });
  });
  $('opt-save-btn')?.addEventListener('click', async () => {
    try {
      engineOpts = await saveSunriseOptions(engineOpts);
      setOptsDirty(false);
      updateHomeOptionSummary();
      toastImpl('高级配置已保存（下次启动引擎生效）');
    } catch (err) {
      toastImpl(`保存配置失败：${err?.message || err}`);
    }
  });
  $('opt-reload-btn')?.addEventListener('click', async () => {
    await refreshEngineOptions();
    toastImpl('已重新读取本地配置文件');
  });

  // 日志页按钮
  $('logs-copy-btn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(logEl?.textContent || '');
      toastImpl('已复制日志到剪贴板');
    } catch { toastImpl('复制失败，请手动选中复制'); }
  });
  $('logs-clear-btn')?.addEventListener('click', () => {
    if (logEl) logEl.textContent = '';
    syncLogMirror();
    toastImpl('日志已清空');
  });

  // 错误对话框
  $('err-retry')?.addEventListener('click', () => location.reload());
  $('err-close')?.addEventListener('click', () => hide(dialogLayer));

  // HUD 顶栏
  $('fsBtn')?.addEventListener('click', toggleFullscreen);
  $('menuBtn')?.addEventListener('click', () => {
    try { window.SRPersistSave?.(); } catch {}
    SRShell.showMenu();
  });

  document.addEventListener('fullscreenchange', () => {
    settings.fs = !!document.fullscreenElement;
    saveSettings();
    syncFullscreenUi();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseCtrl();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (aboutLayer && aboutLayer.style.display === 'flex') { hideLayerPanel(aboutLayer); return; }
    if (dialogLayer && dialogLayer.style.display === 'flex') hide(dialogLayer);
  });

  window.addEventListener('sr-files-changed', () => {
    refreshHomeStats();
    refreshEngineOptions();
    if (state.activePage === 'resources') refreshResources();
  });
  window.addEventListener('sr-isolated-ready', updateEnvironmentBadges);
}

/* ───────────────────────────── Safari 防缩放（100% 保留）─────────────────── */
function preventSafariZoom() {
  const block = (e) => { e.preventDefault(); };
  document.addEventListener('gesturestart', block, { passive: false });
  document.addEventListener('gesturechange', block, { passive: false });
  document.addEventListener('gestureend', block, { passive: false });

  for (const id of ['look-layer', 'joy', 'actions', 'inv-btn']) {
    const el = $(id);
    if (el) el.addEventListener('touchstart', block, { passive: false });
  }

  let lastTouchEnd = 0;
  document.addEventListener('touchend', (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select')) return;
    const now = Date.now();
    if (now - lastTouchEnd <= 350) e.preventDefault();
    lastTouchEnd = now;
  }, { passive: false });

  document.addEventListener('dblclick', (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('#log, #qz-log-mirror, input, textarea')) return;
    e.preventDefault();
  }, { passive: false });
}

/* ───────────────────────────── 初始化 ───────────────────────────── */
function init() {
  applyTheme(currentTheme);
  preventSafariZoom();
  observeEngineSignals();
  bindJoystick();
  bindHoldKeyButtons();
  bindTapKeyButtons();
  bindMouseButtons();
  bindWheelButtons();
  bindComboButtons();
  bindExtraKeysToggle();
  bindKeyboardBridge();
  bindLookLayer();
  bindShellSettings();
  bindUpload();
  bindMenus();
  syncSettingsUi();
  applySensitivity();
  updateEnvironmentBadges();
  syncLaunchButton();

  // 启动器主页默认显示，加载本地模组/资源与 Sunrise 引擎配置
  show(mainMenu);
  hide(bootScreen);
  refreshHomeStats();
  refreshEngineOptions();

  window.SRShell = SRShell;
  window.dispatchEvent(new CustomEvent('sr-shell-ready', { detail: { shell: SRShell } }));
}

init();

window.addEventListener('sr-wasm-mods-ready', () => { if (state.resTab === 'mods') refreshResources(); });
window.addEventListener('sr-lang-change', () => {
  syncLangUi();
  syncLaunchButton();
  if (state.activePage === 'resources') refreshResources();
  if (state.activePage === 'about') renderAboutEnv();
});


function renderAboutEnv() {
  const grid = $('about-env-grid');
  if (!grid) return;
  const gfxMode = (engineOpts && engineOpts.graphicsBackend) || (localStorage.getItem('sr_gfx_backend') || 'auto');
  const memMode = (engineOpts && engineOpts.wasmMemoryMode) || (localStorage.getItem('sr_wasm_mem_mode') || 'auto');
  const isSafari = /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg|CriOS|FxiOS/i.test(navigator.userAgent);
  const browserLabel = /Edg\//i.test(navigator.userAgent) ? 'Edge'
    : /Firefox\//i.test(navigator.userAgent) ? 'Firefox'
    : isSafari ? 'Safari / WebKit'
    : /Chrome\//i.test(navigator.userAgent) ? 'Chromium / Chrome' : 'Web Browser';
  const wasmLinked = window.SunriseWasmMods ? window.SunriseWasmMods.count() : 0;
  const rows = [
    ['版本标识', 'Quartz Sunrise 26.3 Web (WASM)'],
    ['浏览器引擎', `${browserLabel} (${navigator.platform || 'Web'})`],
    ['跨源隔离 (SAB)', window.crossOriginIsolated ? '已启用 (COOP + COEP)' : '未启用（需刷新/检查 SW）'],
    ['图形渲染模式', `${gfxMode === 'webgl2' ? '强制 WebGL2' : gfxMode === 'webgpu' ? '强制 WebGPU' : '自动'} · 硬件 WebGPU ${navigator.gpu ? '支持' : '不支持'}`],
    ['WASM 动态内存', memMode === 'auto' ? '自动动态调节 (512–4096 MB)' : `手动上限 ${memMode} MB`],
    ['CPU / 设备内存', `${navigator.hardwareConcurrency || '?'} 逻辑核 · ${navigator.deviceMemory ? navigator.deviceMemory + ' GB' : '浏览器未公开'}`],
    ['动态 WASM 模组', wasmLinked > 0 ? `已链接 ${wasmLinked} 个` : '启动游戏时自动链接'],
    ['Service Worker', navigator.serviceWorker && navigator.serviceWorker.controller ? '已激活（离线缓存+隔离头）' : '未控制当前页'],
  ];
  grid.innerHTML = rows.map(([k, v]) =>
    `<div style="padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)">` +
    `<div class="qz-muted" style="font-size:11px">${k}</div>` +
    `<div style="font-weight:600;margin-top:2px;word-break:break-word">${v}</div>` +
    `</div>`
  ).join('');

  const copyBtn = $('about-copy-env-btn');
  if (copyBtn && !copyBtn.dataset.bound) {
    copyBtn.dataset.bound = '1';
    copyBtn.addEventListener('click', async () => {
      const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + `\nUA: ${navigator.userAgent}`;
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = '已复制 ✓';
        setTimeout(() => { copyBtn.textContent = '复制环境信息'; }, 1500);
      } catch {
        prompt('请手动复制环境信息：', text);
      }
    });
  }
  const wipeBtn = $('about-wipe-btn');
  if (wipeBtn && !wipeBtn.dataset.bound) {
    wipeBtn.dataset.bound = '1';
    wipeBtn.addEventListener('click', async () => {
      if (window.confirm('确定要重置所有本地数据（含完整 VFS 虚拟文件系统、存档、模组与缓存）吗？')) {
        wipeBtn.disabled = true;
        wipeBtn.textContent = '正在清空 VFS…';
        if (typeof window.SRWipeAllData === 'function') await window.SRWipeAllData();
        else location.reload();
      }
    });
  }
}

/* ───────────────────── TCP 联机多节点测速优选面板 ───────────────────── */
(function initTcpRelayPanel() {
  const heroBadge = $('home-relay-badge');
  const activeBadge = $('relay-active-badge');
  const benchBtn = $('relay-bench-btn');
  const toggleBtn = $('relay-toggle-btn');
  const drawer = $('relay-drawer');
  const grid = $('relay-node-grid');
  const customInput = $('relay-custom-input');
  const customSave = $('relay-custom-save');
  const autoBtn = $('relay-auto-btn');
  let drawerOpen = false;

  function escHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function renderRelayStatus(st) {
    if (!st) return;
    const ok = st.okCount || 0;
    const total = st.totalCount || 0;
    const rttTxt = st.bestRtt != null ? `${st.bestRtt}ms` : '';
    const isPinned = Boolean(st.pinnedUrl);

    if (benchBtn) {
      benchBtn.disabled = Boolean(st.running);
      benchBtn.textContent = st.running ? '测速中…' : '测速优选';
    }
    if (heroBadge) {
      if (st.running) {
        heroBadge.className = 'qz-badge info';
        heroBadge.textContent = `TCP 联机：测速中 (${ok}/${total})`;
      } else if (ok > 0) {
        heroBadge.className = 'qz-badge ok';
        heroBadge.textContent = `TCP 联机：${rttTxt || '就绪'} (${ok}/${total})`;
      } else if (st.customUrl) {
        heroBadge.className = 'qz-badge info';
        heroBadge.textContent = 'TCP 联机：自定义节点';
      } else {
        heroBadge.className = 'qz-badge warn';
        heroBadge.textContent = `TCP 联机：0/${total} 可用`;
      }
    }
    if (activeBadge) {
      if (st.running) {
        activeBadge.className = 'qz-badge info';
        activeBadge.textContent = `正在并发测速 ${ok}/${total}…`;
      } else if (ok > 0) {
        activeBadge.className = 'qz-badge ok';
        activeBadge.textContent = `${isPinned ? '已锁定' : '当前最优'}：${st.bestName || st.activeUrl} ${rttTxt} (${ok}/${total} 可用)`;
      } else if (st.customUrl) {
        activeBadge.className = 'qz-badge info';
        activeBadge.textContent = `自定义：${st.customUrl}`;
      } else {
        activeBadge.className = 'qz-badge warn';
        activeBadge.textContent = '暂无公共节点响应，可点击重试或填入自定义 Wisp';
      }
    }
    if (customInput && !customInput.matches(':focus') && st.customUrl) {
      customInput.value = st.customUrl;
    }
    if (grid && drawerOpen && Array.isArray(st.nodes)) {
      const sorted = st.nodes.slice().sort((a, b) => {
        if (st.pinnedUrl && a.url === st.pinnedUrl) return -1;
        if (st.pinnedUrl && b.url === st.pinnedUrl) return 1;
        const aOk = a.status === 'ok' && a.rtt != null;
        const bOk = b.status === 'ok' && b.rtt != null;
        if (aOk !== bOk) return aOk ? -1 : 1;
        if (aOk && bOk) return a.rtt - b.rtt;
        return 0;
      });
      grid.innerHTML = sorted.map((n) => {
        const isActive = st.activeUrl === n.url;
        const isPin = st.pinnedUrl === n.url;
        const badge = n.status === 'ok'
          ? `<span class="qz-badge ok">${n.rtt}ms</span>`
          : (n.status === 'testing'
            ? `<span class="qz-badge info">测速中</span>`
            : (n.status === 'fail'
              ? `<span class="qz-badge dim">${escHtml(n.lastErr || '超时')}</span>`
              : `<span class="qz-badge dim">待测</span>`));
        return `<button class="qz-node-item${isActive || isPin ? ' active' : ''}" data-relay-url="${escHtml(n.url)}" title="${escHtml(n.url)}" type="button">
          <span class="qz-node-name">${escHtml(n.name)} <small class="qz-muted">${escHtml(n.region || '')}</small>${isPin ? ' ★' : ''}</span>
          ${badge}
        </button>`;
      }).join('');
      grid.querySelectorAll('[data-relay-url]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const url = btn.dataset.relayUrl;
          window.SRNetRelay?.setPinned?.(url);
          if (typeof toast === 'function') toast(`已切换联机中继节点：${url}`);
        });
      });
    }
  }

  heroBadge?.addEventListener('click', () => {
    drawerOpen = true;
    if (drawer) drawer.style.display = 'block';
    if (toggleBtn) toggleBtn.textContent = '收起列表 ▴';
    renderRelayStatus(window.SRNetRelay?.getStatus?.());
    $('qz-relay-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  toggleBtn?.addEventListener('click', () => {
    drawerOpen = !drawerOpen;
    if (drawer) drawer.style.display = drawerOpen ? 'block' : 'none';
    toggleBtn.textContent = drawerOpen ? '收起列表 ▴' : '节点列表 ▾';
    renderRelayStatus(window.SRNetRelay?.getStatus?.());
  });
  benchBtn?.addEventListener('click', () => window.SRNetRelay?.benchmark?.());
  customSave?.addEventListener('click', () => {
    const val = (customInput?.value || '').trim();
    if (val && !/^wss?:\/\//i.test(val)) {
      if (typeof toast === 'function') toast('请输入以 wss:// 或 ws:// 开头的 Wisp 地址');
      return;
    }
    window.SRNetRelay?.setCustom?.(val);
    if (val) window.SRNetRelay?.benchmark?.();
    if (typeof toast === 'function') toast(val ? '已保存自定义 Wisp 节点并开始测速' : '已清除自定义节点');
  });
  autoBtn?.addEventListener('click', () => {
    window.SRNetRelay?.setPinned?.('');
    window.SRNetRelay?.benchmark?.();
    if (typeof toast === 'function') toast('已恢复自动测速优选最快节点');
  });

  function attach() {
    if (window.SRNetRelay && typeof window.SRNetRelay.onStatus === 'function') {
      window.SRNetRelay.onStatus(renderRelayStatus);
    } else {
      setTimeout(attach, 200);
    }
  }
  attach();
})();
