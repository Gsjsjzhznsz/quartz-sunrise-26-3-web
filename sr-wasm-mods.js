// Quartz Sunrise 26.3 Web — 浏览器原生 WebAssembly.instantiate 动态链接器与宿主桥
// 支持在浏览器内直接动态链接并实例化 .hmod / .smod 内的 LLVM dylink.0 PIC mod.wasm：
//   1. 纯 JS ZIP 解包（STORE / DEFLATE，兼容 Safari/Chrome/Firefox 原生 DecompressionStream）
//   2. LLVM dylink.0 动态链接器（共享 Memory / Indirect Function Table / GOT.mem / GOT.func）
//   3. Rust v0 符号归一化（跨 rustc nightly 哈希兼容 horizon-wasm-std.wasm / sunrise-wasm-std.wasm）
//   4. 双 ABI 宿主桥：Horizon ABI v1（horizon.host / horizon.host_reply）与 Sunrise Named ABI v2
//   5. 每模组独立沙箱内存与故障隔离（trap 后仅标记该模组 poisoned，不拖垮引擎或其他模组）
'use strict';

const WASM_STD_URL = './wasm-std/horizon-wasm-std.wasm.gz';
const STACK_SIZE = 1024 * 1024; // 1 MiB guest stack
const MAX_MEMORY_PAGES = 4096;  // 256 MiB ceiling per mod group
const MAX_TABLE_ELEMENTS = 65536;

// ─── 1. 通用工具：LEB128 / 对齐 / 解压 / Rust v0 符号归一化 ─────────────────

function alignUp(val, alignPow2) {
  const a = 1 << (alignPow2 || 0);
  return (val + a - 1) & ~(a - 1);
}

/**
 * 归一化 Rust v0 修饰符号中的 crate 哈希（Cs<base62>_）和回溯偏移（B<base62>_），
 * 使不同 rustc nightly 构建的 mod.wasm 与共享的 horizon-wasm-std.wasm 可跨构建精确链接。
 */
export function normalizeRustV0(name) {
  if (!name || !name.startsWith('_R')) return name;
  return name.replace(/Cs[0-9A-Za-z]+_/g, 'Cs_').replace(/B[0-9A-Za-z]*_/g, 'B_').replace(/4SyncNtB_4Send/g, '4SendNtB_4Sync');
}

async function decompressStream(bytes, format) {
  if (typeof DecompressionStream === 'function') {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    } catch (e) {
      if (!(typeof process !== 'undefined' && process.versions && process.versions.node)) {
        throw e;
      }
    }
  }
  // Node.js 测试环境回退
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    const zlib = await import('node:zlib');
    if (format === 'gzip') return new Uint8Array(zlib.gunzipSync(bytes));
    if (format === 'deflate-raw') return new Uint8Array(zlib.inflateRawSync(bytes));
  }
  throw new Error(`当前环境不支持 ${format} 解压`);
}

// ─── 2. 纯 JS ZIP 读取器（提取 manifest / mod.wasm / uses.json）──────────────

/**
 * 从 .hmod / .smod (ZIP) 字节中提取指定条目，不解压无关资产文件。
 * @param {Uint8Array} bytes
 * @param {string[]} wantedNames
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function extractZipEntries(bytes, wantedNames) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const wantSet = new Set(wantedNames);
  const result = new Map();

  // 从末尾向前查找 EOCD (0x06054b50)
  let eocdOff = -1;
  const minOff = Math.max(0, buf.byteLength - 65557);
  for (let i = buf.byteLength - 22; i >= minOff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) return result;

  const totalEntries = dv.getUint16(eocdOff + 10, true);
  const cdOffset = dv.getUint32(eocdOff + 16, true);
  const dec = new TextDecoder('utf-8');

  let pos = cdOffset;
  for (let i = 0; i < totalEntries && pos + 46 <= buf.byteLength; i++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) break;
    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localHeaderOff = dv.getUint32(pos + 42, true);
    const name = dec.decode(buf.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (!wantSet.has(name)) continue;
    if (localHeaderOff + 30 > buf.byteLength) continue;
    if (dv.getUint32(localHeaderOff, true) !== 0x04034b50) continue;

    const lNameLen = dv.getUint16(localHeaderOff + 26, true);
    const lExtraLen = dv.getUint16(localHeaderOff + 28, true);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      result.set(name, raw.slice());
    } else if (method === 8) {
      result.set(name, await decompressStream(raw, 'deflate-raw'));
    }
    if (result.size === wantSet.size) break;
  }
  return result;
}

/**
 * 轻量解析 horizon-mod.toml / sunrise-mod.toml 的关键元数据字段。
 */
export function parseModManifest(tomlText) {
  const meta = { id: '', name: '', version: '', api: '', side: 'both', format: 'smod', toolchain: '' };
  if (!tomlText) return meta;
  let section = '';
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
    if (!kv) continue;
    const [, key, val] = kv;
    if (!section) {
      if (key === 'id') meta.id = val;
      else if (key === 'name') meta.name = val;
      else if (key === 'version') meta.version = val;
      else if (key === 'api') meta.api = val;
      else if (key === 'side') meta.side = val;
    } else if (section === 'wasm') {
      if (key === 'toolchain') meta.toolchain = val;
    }
  }
  return meta;
}

// ─── 3. LLVM dylink.0 自定义节解析器 ────────────────────────────────────────

export function parseDylink0(wasmModule) {
  const secs = WebAssembly.Module.customSections(wasmModule, 'dylink.0');
  if (!secs || !secs.length) {
    throw new Error('缺少 dylink.0 自定义节（非 PIC 动态库模块）');
  }
  const b = new Uint8Array(secs[0]);
  let p = 0;
  function uleb() {
    let r = 0;
    let s = 0;
    while (p < b.length) {
      const byte = b[p++];
      r |= (byte & 0x7f) << s;
      if (!(byte & 0x80)) return r;
      s += 7;
    }
    throw new Error('dylink.0 LEB128 截断');
  }
  const info = { memSize: 0, memAlign: 0, tableSize: 0, tableAlign: 0, needed: [] };
  while (p < b.length) {
    const subId = b[p++];
    const subLen = uleb();
    const end = p + subLen;
    if (subId === 1) {
      // WASM_DYLINK_MEM_INFO
      info.memSize = uleb();
      info.memAlign = uleb();
      info.tableSize = uleb();
      info.tableAlign = uleb();
    } else if (subId === 2) {
      // WASM_DYLINK_NEEDED
      const cnt = uleb();
      const dec = new TextDecoder('utf-8');
      for (let i = 0; i < cnt; i++) {
        const len = uleb();
        info.needed.push(dec.decode(b.subarray(p, p + len)));
        p += len;
      }
    }
    p = end;
  }
  return info;
}

/**
 * 从 mod.wasm 导出符号中提取该模组实现的 Hooks::* 方法名（用于诊断和精准派发）。
 */
function extractExportedHooks(wasmModule) {
  const hooks = new Set();
  for (const exp of WebAssembly.Module.exports(wasmModule)) {
    if (exp.kind !== 'function') continue;
    const m = exp.name.match(/5Hooks\d+([a-z][a-z0-9_]*)/);
    if (m) hooks.add(m[1]);
  }
  return [...hooks].sort();
}

// ─── 4. 单模组隔离 dylink.0 实例（带宿主桥与故障隔离）────────────────────────


// Horizon ABI v1 钩子名称 → wire hook_id 精确映射表（来自 horizon_hook 分发表实测）
// Canonical hook IDs exchanged with Rust `wasm_bridge.rs` (`mod hook_id`).
// Each guest `.hmod` can have its own internal opcode numbering; we probe each
// guest's `*9hook_name(retPtr, op)` export at load time to map hookName -> guestOp.
const CANONICAL_ID_TO_HOOK_NAME = {
  1: 'register',
  9: 'level_tick_pre',
  10: 'server_tick',
  12: 'level_tick_post',
  20: 'register_commands',
  22: 'menu_clicked',
  23: 'menu_closed',
  25: 'right_click_block',
  31: 'attack_entity',
  32: 'run_mod_command',
  41: 'player_tick_post',
  51: 'player_logged_in',
  52: 'player_logged_out',
  57: 'left_click_block',
  59: 'screen_render_post',
  61: 'screen_mouse_button_pressed_pre',
  62: 'screen_mouse_button_released_pre',
  72: 'screen_key_pressed_pre',
  73: 'screen_char_typed_pre',
  74: 'screen_key_pressed_pre',
  77: 'compute_fov',
  91: 'mouse_scrolling',
  92: 'screen_mouse_dragged_pre',
  104: 'living_entity_use_item_start',
  106: 'screen_mouse_scrolled_pre',
  115: 'mouse_button_pre',
  116: 'mouse_button_post',
  120: 'screen_key_released_pre',
  125: 'input_key',
  127: 'screen_mouse_dragged_pre',
  133: 'living_entity_use_item_tick',
  135: 'living_entity_use_item_stop',
  141: 'client_level_load',
  142: 'client_level_unload',
  147: 'gui_layer_pre',
  148: 'gui_layer_post',
  333: 'client_tick_post',
  334: 'client_tick_pre',
  360: 'client_tick_post',
  361: 'client_tick_pre',
  462: 'item_attribute_modifier',
  483: 'player_break_speed',
  486: 'player_destroyed_block',
  497: 'player_break_speed',
  519: 'render_gui_post',
  540: 'key_mapping_pre',
  541: 'left_click_empty',
  542: 'render_gui_pre',
  554: 'right_click_item',
  557: 'player_destroyed_block',
  570: 'screen_render_pre',
  588: 'right_click_item',
  592: 'use_item_on_block',
  595: 'screen_render_pre',
  674: 'render_gui_post',
  675: 'render_gui_pre',
  687: 'right_click_empty',
  737: 'use_item_on_block',
};

// Verified Horizon ABI v1 `horizon_hook(op)` dispatch table (byte-for-byte tested against equivalent.hmod).
const VERIFIED_HORIZON_V1_OP = {
  register: 1,
  level_tick_pre: 9,
  server_tick: 10,
  level_tick_post: 12,
  register_commands: 20,
  menu_clicked: 22,
  menu_closed: 23,
  right_click_block: 25,
  attack_entity: 31,
  run_mod_command: 32,
  player_tick_post: 41,
  player_logged_in: 51,
  player_logged_out: 52,
  left_click_block: 57,
  screen_render_post: 59,
  screen_mouse_button_pressed_pre: 61,
  screen_mouse_button_released_pre: 62,
  screen_char_typed_pre: 73,
  screen_key_pressed_pre: 74,
  compute_fov: 77,
  mouse_scrolling: 91,
  screen_mouse_dragged_pre: 92,
  living_entity_use_item_start: 104,
  screen_mouse_scrolled_pre: 106,
  mouse_button_pre: 115,
  mouse_button_post: 116,
  screen_key_released_pre: 120,
  input_key: 125,
  living_entity_use_item_tick: 133,
  living_entity_use_item_stop: 135,
  client_level_load: 141,
  client_level_unload: 142,
  gui_layer_pre: 147,
  gui_layer_post: 148,
  client_tick_post: 360,
  client_tick_pre: 361,
  item_attribute_modifier: 462,
  player_break_speed: 483,
  player_destroyed_block: 486,
  render_gui_post: 519,
  key_mapping_pre: 540,
  left_click_empty: 541,
  render_gui_pre: 542,
  right_click_item: 554,
  screen_render_pre: 570,
  use_item_on_block: 592,
};

function prependHostSideZero(bytes) {
  const out = new Uint8Array(4 + bytes.byteLength);
  out.set(bytes, 4);
  return out;
}

// ─── Sunrise v2 <-> Horizon v1 Wire Translation Helpers ────────────────────────
const _utf8Dec = new TextDecoder('utf-8', { fatal: false });
const _utf8Enc = new TextEncoder();

function _readStr(bytes, dv, pos) {
  if (pos + 4 > bytes.byteLength) return null;
  const len = dv.getUint32(pos, true);
  if (pos + 4 + len > bytes.byteLength) return null;
  return { str: _utf8Dec.decode(bytes.subarray(pos + 4, pos + 4 + len)), next: pos + 4 + len };
}

function _skipNbtTag(bytes, dv, pos, depth = 0) {
  if (depth > 32 || pos + 4 > bytes.byteLength) return -1;
  const tag = dv.getUint32(pos, true);
  pos += 4;
  switch (tag) {
    case 0: return pos; // End
    case 1: return pos + 1 <= bytes.byteLength ? pos + 1 : -1; // Byte
    case 2: return pos + 2 <= bytes.byteLength ? pos + 2 : -1; // Short
    case 3: case 5: return pos + 4 <= bytes.byteLength ? pos + 4 : -1; // Int / Float
    case 4: case 6: return pos + 8 <= bytes.byteLength ? pos + 8 : -1; // Long / Double
    case 7: { // ByteArray
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4 + n;
      return pos <= bytes.byteLength ? pos : -1;
    }
    case 8: { // String
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4 + n;
      return pos <= bytes.byteLength ? pos : -1;
    }
    case 9: { // List
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4;
      for (let i = 0; i < n; i++) {
        pos = _skipNbtTag(bytes, dv, pos, depth + 1);
        if (pos < 0) return -1;
      }
      return pos;
    }
    case 10: { // Compound
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4;
      for (let i = 0; i < n; i++) {
        const k = _readStr(bytes, dv, pos);
        if (!k) return -1;
        pos = _skipNbtTag(bytes, dv, k.next, depth + 1);
        if (pos < 0) return -1;
      }
      return pos;
    }
    case 11: { // IntArray
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4 + n * 4;
      return pos <= bytes.byteLength ? pos : -1;
    }
    case 12: { // LongArray
      if (pos + 4 > bytes.byteLength) return -1;
      const n = dv.getUint32(pos, true); pos += 4 + n * 8;
      return pos <= bytes.byteLength ? pos : -1;
    }
    default: return -1;
  }
}

function _skipTextStyleV2(bytes, dv, pos, depth = 0) {
  if (depth > 16 || pos + 11 > bytes.byteLength) return -1;
  // 1: color Option<TextColor> (0=Named u32, 1=Rgb u32)
  const hasColor = bytes[pos++]; if (hasColor > 1) return -1;
  if (hasColor) { if (pos + 8 > bytes.byteLength) return -1; pos += 8; }
  // 2: shadow_color Option<u32>
  const hasShadow = bytes[pos++]; if (hasShadow > 1) return -1;
  if (hasShadow) { if (pos + 4 > bytes.byteLength) return -1; pos += 4; }
  // 3..7: bold, italic, underlined, strikethrough, obfuscated (5 Option<bool>)
  for (let i = 0; i < 5; i++) {
    if (pos >= bytes.byteLength) return -1;
    const has = bytes[pos++]; if (has > 1) return -1;
    if (has) { if (pos >= bytes.byteLength) return -1; pos += 1; }
  }
  // 8: insertion Option<String>
  if (pos >= bytes.byteLength) return -1;
  const hasIns = bytes[pos++]; if (hasIns > 1) return -1;
  if (hasIns) { const r = _readStr(bytes, dv, pos); if (!r) return -1; pos = r.next; }
  // 9: click Option<TextClick> (disc u32 + payload)
  if (pos >= bytes.byteLength) return -1;
  const hasClick = bytes[pos++]; if (hasClick > 1) return -1;
  if (hasClick) {
    if (pos + 4 > bytes.byteLength) return -1;
    const cd = dv.getUint32(pos, true); pos += 4;
    if (cd <= 4) { const r = _readStr(bytes, dv, pos); if (!r) return -1; pos = r.next; }
    else if (cd === 5) { if (pos + 4 > bytes.byteLength) return -1; pos += 4; }
    else return -1;
  }
  // 10: hover Option<TextHover>
  if (pos >= bytes.byteLength) return -1;
  const hasHover = bytes[pos++]; if (hasHover > 1) return -1;
  if (hasHover) {
    if (pos + 4 > bytes.byteLength) return -1;
    const hd = dv.getUint32(pos, true); pos += 4;
    if (hd === 0) { // ShowText(Text)
      const t = _parseTextV2(bytes, dv, pos, depth + 1);
      if (!t) return -1;
      pos = t.next;
    } else return -1;
  }
  // 11: font Option<String>
  if (pos >= bytes.byteLength) return -1;
  const hasFont = bytes[pos++]; if (hasFont > 1) return -1;
  if (hasFont) { const r = _readStr(bytes, dv, pos); if (!r) return -1; pos = r.next; }
  // metadata: Tag
  return _skipNbtTag(bytes, dv, pos, depth + 1);
}

function _parseTextV2(bytes, dv, startPos, depth = 0) {
  if (depth > 16 || startPos + 4 > bytes.byteLength) return null;
  let pos = startPos;
  const contentStart = pos;
  const disc = dv.getUint32(pos, true); pos += 4;
  let plain = '';
  let simpleContent = true;
  if (disc === 0) { // Literal(String)
    const r = _readStr(bytes, dv, pos); if (!r) return null;
    plain = r.str; pos = r.next;
  } else if (disc === 1) { // Translatable { key, fallback: Option<String>, arguments: Vec<Text> }
    const k = _readStr(bytes, dv, pos); if (!k) return null;
    plain = k.str; pos = k.next;
    if (pos >= bytes.byteLength) return null;
    const hasFb = bytes[pos++]; if (hasFb > 1) return null;
    if (hasFb) { const fb = _readStr(bytes, dv, pos); if (!fb) return null; plain = fb.str; pos = fb.next; }
    if (pos + 4 > bytes.byteLength) return null;
    const argCount = dv.getUint32(pos, true); pos += 4;
    if (argCount > 0) simpleContent = false;
    for (let i = 0; i < argCount; i++) {
      const a = _parseTextV2(bytes, dv, pos, depth + 1);
      if (!a) return null;
      pos = a.next;
    }
  } else if (disc === 2) { // Keybind(String)
    const r = _readStr(bytes, dv, pos); if (!r) return null;
    plain = r.str; pos = r.next;
  } else if (disc === 3) { // Selector { pattern, separator: Option<Text> }
    const r = _readStr(bytes, dv, pos); if (!r) return null;
    plain = r.str; pos = r.next;
    if (pos >= bytes.byteLength) return null;
    const hasSep = bytes[pos++]; if (hasSep > 1) return null;
    if (hasSep) { simpleContent = false; const sep = _parseTextV2(bytes, dv, pos, depth + 1); if (!sep) return null; pos = sep.next; }
  } else if (disc === 4) { // Score { name, objective }
    const n = _readStr(bytes, dv, pos); if (!n) return null;
    const o = _readStr(bytes, dv, n.next); if (!o) return null;
    plain = n.str; pos = o.next;
  } else {
    return null;
  }
  const styleStart = pos;
  const styleEnd = _skipTextStyleV2(bytes, dv, styleStart, depth + 1);
  if (styleEnd < 0) return null;
  pos = styleEnd;
  if (pos + 4 > bytes.byteLength) return null;
  const childCount = dv.getUint32(pos, true); pos += 4;
  for (let i = 0; i < childCount; i++) {
    const ch = _parseTextV2(bytes, dv, pos, depth + 1);
    if (!ch) return null;
    plain += ch.plain;
    pos = ch.next;
  }
  const metaStart = pos;
  const metaEnd = _skipNbtTag(bytes, dv, metaStart, depth + 1);
  if (metaEnd < 0) return null;
  return {
    next: metaEnd,
    plain,
    simple: simpleContent && childCount === 0,
    contentStart,
    styleEnd,
    metaStart,
    metaEnd,
  };
}

function _encodeV1LiteralText(str) {
  const sb = _utf8Enc.encode(str);
  // [1u32, 0u32, 0u8] + [0u32 (Literal), len u32, sb] + [11 zero opts, 10u32, 0u32] + [10u32, 0u32]
  const out = new Uint8Array(9 + 8 + sb.byteLength + 19 + 8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 1, true);
  dv.setUint32(4, 0, true);
  out[8] = 0;
  dv.setUint32(9, 0, true);
  dv.setUint32(13, sb.byteLength, true);
  out.set(sb, 17);
  const styleMeta = 17 + sb.byteLength + 11;
  dv.setUint32(styleMeta, 10, true);
  dv.setUint32(styleMeta + 4, 0, true);
  dv.setUint32(styleMeta + 8, 10, true);
  dv.setUint32(styleMeta + 12, 0, true);
  return out;
}

function translateTextV2ToV1(bytes, dv, startPos) {
  const parsed = _parseTextV2(bytes, dv, startPos, 0);
  if (!parsed) return null;
  if (parsed.simple) {
    const part1 = bytes.subarray(parsed.contentStart, parsed.styleEnd);
    const part2 = bytes.subarray(parsed.metaStart, parsed.metaEnd);
    const out = new Uint8Array(9 + part1.byteLength + part2.byteLength);
    const odv = new DataView(out.buffer);
    odv.setUint32(0, 1, true);
    odv.setUint32(4, 0, true);
    out[8] = 0;
    out.set(part1, 9);
    out.set(part2, 9 + part1.byteLength);
    return { v1Bytes: out, next: parsed.next };
  }
  return { v1Bytes: _encodeV1LiteralText(parsed.plain), next: parsed.next };
}

function translateScreenViewV2ToV1(reqBytes) {
  const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, reqBytes.byteLength);
  const idR = _readStr(reqBytes, dv, 0);
  if (!idR) return null;
  let pos = idR.next;
  if (pos >= reqBytes.byteLength) return null;
  const hasMenu = reqBytes[pos++];
  if (hasMenu > 1) return null;
  if (hasMenu) {
    const mR = _readStr(reqBytes, dv, pos);
    if (!mR) return null;
    pos = mR.next;
  }
  if (pos >= reqBytes.byteLength) return null;
  const titleTagPos = pos;
  const hasTitle = reqBytes[pos++];
  if (hasTitle > 1) return null;
  let titleV1 = null;
  if (hasTitle) {
    const tr = translateTextV2ToV1(reqBytes, dv, pos);
    if (!tr) return null;
    titleV1 = tr.v1Bytes;
    pos = tr.next;
  }
  // Fixed tail of ScreenView: rect(16) + slots(8) + mouse(8) + partial_tick(4) = 36 bytes
  if (pos + 36 > reqBytes.byteLength) return null;
  const fixedTail = reqBytes.subarray(pos, pos + 36);
  const tailOffset = pos + 36;
  if (!hasTitle) {
    return { svBytes: reqBytes.subarray(0, tailOffset), tailOffset };
  }
  const prefix = reqBytes.subarray(0, titleTagPos + 1);
  const out = new Uint8Array(prefix.byteLength + titleV1.byteLength + 36);
  out.set(prefix, 0);
  out.set(titleV1, prefix.byteLength);
  out.set(fixedTail, prefix.byteLength + titleV1.byteLength);
  return { svBytes: out, tailOffset };
}

const _KEY_NAME_TO_GLFW = {
  escape: 256, enter: 257, tab: 258, backspace: 259, insert: 260, delete: 261,
  right: 262, left: 263, down: 264, up: 265, 'page.up': 266, 'page.down': 267,
  home: 268, end: 269, 'caps.lock': 280, 'scroll.lock': 281, 'num.lock': 282,
  'print.screen': 283, pause: 284, space: 32, apostrophe: 39, comma: 44,
  minus: 45, period: 46, slash: 47, semicolon: 59, equal: 61,
  'left.bracket': 91, backslash: 92, 'right.bracket': 93, 'grave.accent': 96,
  'left.shift': 340, 'left.control': 341, 'left.alt': 342, 'left.win': 343,
  'right.shift': 344, 'right.control': 345, 'right.alt': 346, 'right.win': 347,
  'keypad.enter': 335, 'keypad.decimal': 330, 'keypad.divide': 331,
  'keypad.multiply': 332, 'keypad.subtract': 333, 'keypad.add': 334, 'keypad.equal': 336,
};

function sunriseKeyToGlfw(keyStr) {
  if (!keyStr) return 0;
  let k = keyStr.toLowerCase();
  if (k.startsWith('key.keyboard.')) k = k.slice(13);
  else if (k.startsWith('key')) k = k.slice(3);
  if (_KEY_NAME_TO_GLFW[k] !== undefined) return _KEY_NAME_TO_GLFW[k];
  if (k.length === 1) {
    const c = k.charCodeAt(0);
    if (c >= 97 && c <= 122) return c - 32; // A..Z (65..90)
    if (c >= 48 && c <= 57) return c;       // 0..9 (48..57)
  }
  if (k.startsWith('f') && k.length <= 3) {
    const n = Number(k.slice(1));
    if (n >= 1 && n <= 25) return 289 + n;
  }
  if (k.startsWith('keypad.') && k.length === 8) {
    const d = k.charCodeAt(7) - 48;
    if (d >= 0 && d <= 9) return 320 + d;
  }
  return 0;
}

function adaptHorizonV1Payload(targetOp, incomingId, reqBytes) {
  if (!reqBytes || reqBytes.byteLength === 0) return reqBytes;
  const len = reqBytes.byteLength;
  if (targetOp === 41 && len === 28) {
    return prependHostSideZero(reqBytes);
  }
  if (targetOp === 25 && len >= 90) {
    const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, len);
    const w0 = dv.getUint32(0, true);
    const w1 = dv.getUint32(4, true);
    if (w0 > 1 || w1 > 1) return prependHostSideZero(reqBytes);
  }
  if (targetOp === 592 && incomingId === 737) {
    return prependHostSideZero(reqBytes);
  }
  if (targetOp === 554 && incomingId === 588) {
    return prependHostSideZero(reqBytes);
  }
  // MENU_CLICKED (22) & MENU_CLOSED (23): Sunrise 26.3 prepends `event.menu: String` before
  // `uuid: u128, window: i32, ...`, whereas Horizon v1 starts directly at `uuid: u128`.
  if ((targetOp === 22 || targetOp === 23) && len >= 24) {
    const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, len);
    const strLen = dv.getUint32(0, true);
    const expectedTail = targetOp === 22 ? 32 : 20;
    if (strLen > 0 && strLen < 128 && 4 + strLen + expectedTail === len) {
      return reqBytes.subarray(4 + strLen);
    }
  }
  // PLAYER_DESTROYED_BLOCK (486): Sunrise v2 BlockState is 6B (u32 block + u16 state),
  // whereas Horizon v1 BlockState is 8B (u32 block + u32 state). Widen state u16 -> u32.
  if (targetOp === 486) {
    const src = (incomingId === 557) ? prependHostSideZero(reqBytes) : reqBytes;
    if (src.byteLength >= 23) {
      const out = new Uint8Array(src.byteLength + 2);
      out.set(src.subarray(0, 22), 0);
      // bytes 22..24 stay 0x00, 0x00 (zero-extending u16 state to u32)
      out.set(src.subarray(22), 24);
      return out;
    }
    return src;
  }
  // Screen hooks (59, 570, 61, 62): translate ScreenView.title from Sunrise v2 Text -> Horizon v1 text node table
  if (targetOp === 59 || targetOp === 570 || targetOp === 61 || targetOp === 62) {
    const sv = translateScreenViewV2ToV1(reqBytes);
    if (!sv) return reqBytes;
    const tail = reqBytes.subarray(sv.tailOffset);
    if (sv.svBytes.byteLength === sv.tailOffset) return reqBytes;
    const out = new Uint8Array(sv.svBytes.byteLength + tail.byteLength);
    out.set(sv.svBytes, 0);
    out.set(tail, sv.svBytes.byteLength);
    return out;
  }
  // SCREEN_KEY_PRESSED_PRE (74): translate ScreenView + convert key:String -> u32 GLFW keycode
  if (targetOp === 74) {
    const sv = translateScreenViewV2ToV1(reqBytes);
    if (sv) {
      const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, len);
      const keyR = _readStr(reqBytes, dv, sv.tailOffset);
      if (keyR && keyR.next + 6 <= len) {
        const keyCode = sunriseKeyToGlfw(keyR.str);
        const modifiers = dv.getUint32(keyR.next, true);
        const repeat = reqBytes[keyR.next + 4];
        const cancelled = reqBytes[keyR.next + 5];
        const out = new Uint8Array(sv.svBytes.byteLength + 10);
        const odv = new DataView(out.buffer);
        out.set(sv.svBytes, 0);
        const o = sv.svBytes.byteLength;
        odv.setUint32(o, keyCode, true);
        odv.setUint32(o + 4, modifiers, true);
        out[o + 8] = repeat;
        out[o + 9] = cancelled;
        return out;
      }
    }
    return reqBytes;
  }
  // SCREEN_CHAR_TYPED_PRE (73): translate ScreenView + convert c:u32 -> String + Option(0) + modifiers:u32 + cancelled:u8
  if (targetOp === 73) {
    const sv = translateScreenViewV2ToV1(reqBytes);
    if (sv && sv.tailOffset + 9 <= len) {
      const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, len);
      const cp = dv.getUint32(sv.tailOffset, true);
      const modifiers = dv.getUint32(sv.tailOffset + 4, true);
      const cancelled = reqBytes[sv.tailOffset + 8];
      let chStr = '';
      try { chStr = String.fromCodePoint(cp); } catch {}
      const chBytes = _utf8Enc.encode(chStr);
      const out = new Uint8Array(sv.svBytes.byteLength + 4 + chBytes.byteLength + 6);
      const odv = new DataView(out.buffer);
      out.set(sv.svBytes, 0);
      let o = sv.svBytes.byteLength;
      odv.setUint32(o, chBytes.byteLength, true); o += 4;
      out.set(chBytes, o); o += chBytes.byteLength;
      out[o++] = 0; // field = None
      odv.setUint32(o, modifiers, true); o += 4;
      out[o++] = cancelled;
      return out;
    }
    return reqBytes;
  }
  return reqBytes;
}

function adaptHorizonV1Reply(targetOp, reply, origReqBytes) {
  if (!reply || reply.byteLength === 0) return reply;
  // MENU_CLICKED (22): Horizon v1 returns the 32B event struct [uuid][win][slot][btn][mode] with
  // no Flow header. For custom chest display menus (minecraft:generic_9x*), return Flow::Cancel (1)
  // so Sunrise immediately resyncs the updated menu slots and cursor to the client; for
  // minecraft:inventory, return Flow::Continue (0) so normal inventory clicks still work.
  if (targetOp === 22 && reply.byteLength === 32) {
    let isGenericChest = false;
    if (origReqBytes && origReqBytes.byteLength >= 24) {
      const dv = new DataView(origReqBytes.buffer, origReqBytes.byteOffset, origReqBytes.byteLength);
      const slen = dv.getUint32(0, true);
      if (slen > 0 && slen < 128 && 4 + slen <= origReqBytes.byteLength) {
        const menuName = _utf8Dec.decode(origReqBytes.subarray(4, 4 + slen));
        if (menuName.startsWith('minecraft:generic_9x')) isGenericChest = true;
      }
    }
    return new Uint8Array([isGenericChest ? 1 : 0]);
  }
  // ATTACK_ENTITY (31): Horizon v1 returns [Flow: u32][entity: i32][pos: 24B][cancelled: u8] (33B).
  if (targetOp === 31 && reply.byteLength >= 5) {
    const dv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
    const flow = dv.getUint32(0, true);
    const cancelled = reply[reply.byteLength - 1];
    return new Uint8Array([(flow !== 0 || cancelled !== 0) ? 1 : 0]);
  }
  // USE_ITEM_ON_BLOCK (592): Horizon v1 returns [Flow: u32][cancel_res: u32][cancelled: u8] (9B).
  if (targetOp === 592 && reply.byteLength === 9) {
    const dv = new DataView(reply.buffer, reply.byteOffset, 9);
    const flow = dv.getUint32(0, true);
    const out = reply.subarray(4).slice();
    if (flow !== 0) out[4] = 1;
    return out;
  }
  // Horizon v1 Flow-returning screen _pre hooks return [Flow: u32][...fields...][cancelled: u8],
  // whereas Sunrise wasm_bridge.rs expects [cancelled: u8] (1 byte).
  if (targetOp === 570 || targetOp === 61 || targetOp === 62 || targetOp === 73 || targetOp === 74) {
    if (reply.byteLength >= 5) {
      const dv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
      const flow = dv.getUint32(0, true);
      const cancelled = reply[reply.byteLength - 1];
      return new Uint8Array([(flow !== 0 || cancelled !== 0) ? 1 : 0]);
    }
  }
  // RIGHT_CLICK_BLOCK (25): Horizon v1 returns [Flow: u32][use_block: u32][use_item: u32][cancel_res: u32][cancelled: u8] (17B)
  // Sunrise wasm_bridge.rs expects 13B without the leading Flow u32.
  if (targetOp === 25 && reply.byteLength === 17) {
    const dv = new DataView(reply.buffer, reply.byteOffset, 17);
    const flow = dv.getUint32(0, true);
    const out = reply.subarray(4).slice();
    if (flow !== 0) out[12] = 1;
    return out;
  }
  // RIGHT_CLICK_ITEM (554): Horizon v1 returns [Flow: u32][cancel_res: u32][cancelled: u8] (9B)
  // Sunrise wasm_bridge.rs expects 5B without the leading Flow u32.
  if (targetOp === 554 && reply.byteLength === 9) {
    const dv = new DataView(reply.buffer, reply.byteOffset, 9);
    const flow = dv.getUint32(0, true);
    const out = reply.subarray(4).slice();
    if (flow !== 0) out[4] = 1;
    return out;
  }
  return reply;
}

// Fallback guest opcode table (verified against Horizon ABI v1 789-hook layout)
// used only if a `.hmod` strips its `*9hook_name` symbol.

const HOOK_NAME_ALIASES = {
  render_gui_post: ['render_gui_post', 'gui_render_post'],
  render_gui_pre: ['render_gui_pre', 'gui_render_pre'],
};
const UNIT_REGISTRAR_OPS = new Set([1170, 1171, 1181, 1182, 1187, 1188, 1189, 1206, 1207, 1211, 1213]);

const _CF44_MARKER = new TextEncoder().encode('horizon-mod-api-cf44a09177ecda2c');
function detectHorizonAbiTag(wasmBytes) {
  if (!wasmBytes || wasmBytes.byteLength < _CF44_MARKER.length) return 'c11fdac8';
  const m0 = _CF44_MARKER[0], mlen = _CF44_MARKER.length, end = wasmBytes.byteLength - mlen;
  outer: for (let i = 0; i <= end; i++) {
    if (wasmBytes[i] !== m0) continue;
    for (let j = 1; j < mlen; j++) {
      if (wasmBytes[i + j] !== _CF44_MARKER[j]) continue outer;
    }
    return 'cf44a091';
  }
  return 'c11fdac8';
}

const FALLBACK_HOOK_NAME_TO_OP = {
  register: 1,
  world_lifecycle: 2,
  server_tick: 8,
  level_tick_pre: 9,
  level_tick_post: 10,
  register_commands: 31,
  run_mod_command: 32,
  menu_clicked: 33,
  menu_closed: 34,
  right_click_block: 39,
  attack_entity: 45,
  left_click_block: 57,
  player_tick_pre: 58,
  player_tick_post: 59,
  living_incoming_damage: 61,
  player_logged_in: 69,
  player_logged_out: 70,
  screen_render_post: 91,
  screen_mouse_button_pressed_pre: 93,
  screen_mouse_button_released_pre: 94,
  living_entity_use_item_start: 104,
  screen_mouse_scrolled_pre: 106,
  screen_key_pressed_pre: 108,
  screen_char_typed_pre: 109,
  compute_fov: 112,
  mouse_button_pre: 115,
  mouse_button_post: 116,
  screen_key_released_pre: 120,
  input_key: 125,
  mouse_scrolling: 126,
  screen_mouse_dragged_pre: 127,
  living_entity_use_item_tick: 133,
  living_entity_use_item_stop: 135,
  client_level_load: 141,
  client_level_unload: 142,
  hears_projectile_impacts: 143,
  projectile_impact: 144,
  gui_layer_pre: 147,
  gui_layer_post: 148,
  living_jump: 349,
  client_tick_post: 434,
  client_tick_pre: 435,
  item_attribute_modifier: 526,
  key_mapping_pre: 540,
  left_click_empty: 541,
  player_break_speed: 608,
  player_destroyed_block: 610,
  render_gui_post: 674,
  render_gui_pre: 675,
  right_click_empty: 687,
  right_click_item: 688,
  screen_render_pre: 705,
  use_item_on_block: 737,
};

/**
 * Dynamically probe a guest `.hmod`'s `wire_guest::generated::hook_name(retPtr, op)`
 * export to build an exact `hookName -> guestOp` map for that specific `.hmod` binary.
 */
function probeHorizonHookTable(modInstance, memory) {
  const map = new Map();
  map.set('register', 1);
  if (!modInstance || !memory) return map;
  const exports = modInstance.exports || {};
  let hookNameFn = null;
  for (const [k, v] of Object.entries(exports)) {
    if (typeof v === 'function' && k.includes('9hook_name') && k.includes('wire_guest')) {
      hookNameFn = v;
      break;
    }
  }
  const inFn = exports.horizon_in || exports.sunrise_in;
  if (!hookNameFn || typeof inFn !== 'function') {
    for (const [k, v] of Object.entries(FALLBACK_HOOK_NAME_TO_OP)) map.set(k, v);
    return map;
  }
  try {
    const retPtr = inFn(16) >>> 0;
    const dec = new TextDecoder('utf-8', { fatal: false });
    let emptyStreak = 0;
    for (let op = 1; op < 900; op++) {
      hookNameFn(retPtr, op);
      const dv = new DataView(memory.buffer);
      const ptr = dv.getUint32(retPtr, true);
      const len = dv.getUint32(retPtr + 4, true);
      if (ptr > 0 && len > 0 && len < 128 && ptr + len <= memory.buffer.byteLength) {
        const name = dec.decode(new Uint8Array(memory.buffer, ptr, len));
        if (/^[a-z0-9_]+$/.test(name)) {
          map.set(name, op);
          emptyStreak = 0;
          continue;
        }
      }
      emptyStreak++;
      if (op > 750 && emptyStreak > 40) break;
    }
  } catch {}
  if (map.size <= 1) {
    for (const [k, v] of Object.entries(FALLBACK_HOOK_NAME_TO_OP)) map.set(k, v);
  }
  return map;
}

/**
 * Decode Horizon ABI v1 `callHook(0)` subscription table:
 * `[u32 count, (u32 name_len, utf8 name, i32 priority, u8 receive_cancelled)...]`
 */
function decodeHorizonSubscriptions(bytes, hookNameToOp) {
  const names = [];
  const nameSet = new Set(['register']); // register (1) 始终存在
  const ids = new Set([1]);
  if (!bytes || bytes.byteLength < 4) return { names, nameSet, ids };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8', { fatal: false });
  let off = 0;
  const count = dv.getUint32(off, true);
  off += 4;
  for (let i = 0; i < count && off + 4 <= bytes.byteLength; i++) {
    const slen = dv.getUint32(off, true);
    off += 4;
    if (slen === 0 || off + slen > bytes.byteLength) break;
    const name = dec.decode(bytes.subarray(off, off + slen));
    off += slen;
    // Skip 5-byte listener metadata trailer: priority (i32 LE) + receive_cancelled (u8)
    if (off + 5 <= bytes.byteLength) off += 5;
    names.push(name);
    nameSet.add(name);
    const op = hookNameToOp ? hookNameToOp.get(name) : FALLBACK_HOOK_NAME_TO_OP[name];
    if (op !== undefined) ids.add(op);
  }
  return { names, nameSet, ids };
}

/**
 * Check whether a compiled WebAssembly.Module implements Sunrise Wire ABI v2
 * (standalone wasm32-unknown-unknown module exporting `sr_wire_v2_abi`).
 */
export function isWireV2Module(wasmModule) {
  try {
    return WebAssembly.Module.exports(wasmModule).some(
      (e) => e.name === 'sr_wire_v2_abi' && e.kind === 'function'
    );
  } catch {
    return false;
  }
}

/**
 * Decode Sunrise Wire ABI v2 `sr_wire_v2_subscriptions` payload:
 * `[u32 count, i32 canonical_hook_id...]`
 */
function decodeWireV2Subscriptions(bytes) {
  const names = [];
  const nameSet = new Set();
  const ids = new Set();
  if (bytes && bytes.byteLength >= 4) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = dv.getUint32(0, true);
    let off = 4;
    for (let i = 0; i < count && off + 4 <= bytes.byteLength; i++) {
      const id = dv.getInt32(off, true);
      off += 4;
      ids.add(id);
      const name = CANONICAL_ID_TO_HOOK_NAME[id];
      if (name) {
        names.push(name);
        nameSet.add(name);
      } else {
        names.push(`hook#${id}`);
      }
    }
  }
  return { names, nameSet, ids };
}

export class WasmModInstance {
  constructor(opts) {
    this.id = opts.id;
    this.name = opts.name || opts.id;
    this.version = opts.version || '';
    this.format = opts.format || 'hmod';
    this.side = opts.side || 'both';
    this.fileName = opts.fileName || '';
    this.abiKind = opts.abiKind;       // 'horizon-v1' | 'sunrise-v2'
    this.abiVersion = opts.abiVersion; // e.g. 1
    this.layoutHash = opts.layoutHash; // hex string
    this.memory = opts.memory;
    this.table = opts.table;
    this.stdInstance = opts.stdInstance;
    this.modInstance = opts.modInstance;
    this.modModule = opts.modModule || null;
    this.hooks = opts.hooks || [];
    this.usesCount = opts.usesCount || 0;
    this.memBytes = opts.memBytes || 0;
    this.poisoned = false;
    this.disabledHooks = new Set();
    this.lastError = null;
    this.hostCallCount = 0;
    this.hookCallCount = 0;
    this._pendingReply = null;
    this._onLog = opts.onLog || (() => {});
  }

  /**
   * 通过 guest 的 horizon_in / sunrise_in 申请线性内存并写入输入负载，再调用 horizon_hook / sunrise_hook。
   * @param {number|bigint} op
   * @param {Uint8Array} [inputBytes]
   * @returns {Uint8Array|null}
   */
  callHook(op, inputBytes) {
    if (this.poisoned) return null;
    const exp = this.modInstance.exports;
    if (this.abiKind === 'wire-v2') {
      if (this.disabledHooks && this.disabledHooks.has(Number(op) | 0)) return null;
      const allocFn = exp.sr_wire_v2_alloc;
      const deallocFn = exp.sr_wire_v2_dealloc;
      const hookFn = exp.sr_wire_v2_hook;
      const replyFn = exp.sr_wire_v2_hook_reply;
      if (typeof allocFn !== 'function' || typeof hookFn !== 'function') return null;
      const payload = inputBytes || new Uint8Array(0);
      const reqLen = payload.byteLength >>> 0;
      const outCap = 4096;
      let reqPtr = 0;
      let outPtr = 0;
      let bigPtr = 0;
      let bigLen = 0;
      this._activeHook = Number(op) | 0; this.lastHostOp = -1; this.lastHostStatus = -99; this.lastHostReplyLen = 0;
      try {
        if (reqLen > 0) {
          reqPtr = allocFn(reqLen) >>> 0;
          if (reqPtr) {
            new Uint8Array(this.memory.buffer, reqPtr, reqLen).set(payload);
          }
        }
        outPtr = allocFn(outCap) >>> 0;
        const retLen = hookFn(Number(op) | 0, reqPtr, reqLen, outPtr, outCap) | 0;
        this.hookCallCount++;
        if (retLen < 0) return null;
        if (retLen === 0) return new Uint8Array(0);
        if (retLen <= outCap && outPtr) {
          return new Uint8Array(this.memory.buffer, outPtr, retLen).slice();
        }
        if (typeof replyFn === 'function') {
          bigLen = retLen >>> 0;
          bigPtr = allocFn(bigLen) >>> 0;
          if (bigPtr) {
            const got = replyFn(bigPtr, bigLen) | 0;
            if (got > 0) {
              return new Uint8Array(this.memory.buffer, bigPtr, Math.min(got, bigLen)).slice();
            }
          }
        }
        return new Uint8Array(0);
      } catch (e) {
        const opId = Number(op) | 0;
        if (this.disabledHooks) this.disabledHooks.add(opId);
        this.lastError = String(e?.message || e);
        this._onLog(`[wasm-mods] Wire v2 模组 ${this.id} hook(${opId}) 执行异常 (lastHostOp=${this.lastHostOp} status=${this.lastHostStatus} rlen=${this.lastHostReplyLen})，已仅禁用该钩子（其余功能继续运行）：${this.lastError}`);
        return null;
      } finally {
        if (typeof deallocFn === 'function') {
          try { if (bigPtr && bigLen) deallocFn(bigPtr, bigLen); } catch {}
          try { if (outPtr) deallocFn(outPtr, outCap); } catch {}
          try { if (reqPtr && reqLen) deallocFn(reqPtr, reqLen); } catch {}
        }
      }
    }
    const inFn = exp.horizon_in || exp.sunrise_in;
    const hookFn = exp.horizon_hook || exp.sunrise_hook;
    if (typeof inFn !== 'function' || typeof hookFn !== 'function') return null;

    try {
      const payload = inputBytes || new Uint8Array(0);
      const ptr = inFn(payload.byteLength) >>> 0;
      if (payload.byteLength > 0) {
        new Uint8Array(this.memory.buffer, ptr, payload.byteLength).set(payload);
      }
      if (this.id === 'equivalent' && [20, 22, 23, 25, 32, 554].includes(Number(op))) {
        const side = payload.byteLength >= 4 ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true) : -1;
      }
      const ret = this.abiKind === 'horizon-v1'
        ? hookFn(Number(op) | 0)
        : hookFn(BigInt(op));
      this.hookCallCount++;
      const outPtr = Number((ret >> 32n) & 0xffffffffn) >>> 0;
      const outLen = Number(ret & 0xffffffffn) >>> 0;
      if (outLen === 0xffffffff) {
        let errMsg = `hook(${op}) failed`;
        try {
          const dv = new DataView(this.memory.buffer);
          const mlen = dv.getUint32(outPtr, true);
          if (mlen > 0 && mlen < 4096) {
            errMsg = new TextDecoder('utf-8', { fatal: false }).decode(
              new Uint8Array(this.memory.buffer, outPtr + 4, mlen).slice()
            );
          }
        } catch {}
        if (!this._hookErrCounts) this._hookErrCounts = new Map();
        const ek = `${op}:${errMsg}`;
        const ec = (this._hookErrCounts.get(ek) || 0) + 1;
        this._hookErrCounts.set(ek, ec);
        if (ec === 1 || ec === 100 || ec % 2000 === 0) {
          const suffix = ec > 1 ? `（已重复 ${ec} 次，后续自动折叠）` : '';
          this._onLog(`[wasm-mods] ${this.id} hook(${op}) 返回错误：${errMsg}${suffix}`);
        }
        return null;
      }
      if (outLen === 0) return new Uint8Array(0);
      return new Uint8Array(this.memory.buffer, outPtr, outLen).slice();
    } catch (e) {
      this.poisoned = true;
      this.lastError = String(e?.message || e);
      this._onLog(`[wasm-mods] 模组 ${this.id} 执行异常，已隔离禁用：${this.lastError}`);
      return null;
    }
  }

  getSummary() {
    return {
      id: this.id,
      name: this.name,
      version: this.version,
      format: this.format,
      side: this.side,
      fileName: this.fileName,
      abiKind: this.abiKind,
      abiVersion: this.abiVersion,
      layoutHash: this.layoutHash,
      hooks: this.hooks,
      usesCount: this.usesCount,
      memBytes: this.memBytes,
      poisoned: this.poisoned,
      lastError: this.lastError,
      hostCallCount: this.hostCallCount,
      hookCallCount: this.hookCallCount,
    };
  }
}

/**
 * 动态链接并实例化单个 mod.wasm（与共享编译后的 stdModule 配对组成隔离的 dylink.0 组）。
 */
export function instantiateWasmMod(stdModule, modBytesOrModule, meta, hostBridge) {
  const onLog = hostBridge?.onLog || (() => {});
  const modModule = (modBytesOrModule instanceof WebAssembly.Module)
    ? modBytesOrModule
    : new WebAssembly.Module(modBytesOrModule);
  const stdDy = parseDylink0(stdModule);
  const modDy = parseDylink0(modModule);

  // 布局：栈 [0..STACK_SIZE) → libstd 数据段 → mod 数据段 → 堆 [heapBase..heapEnd)
  let memCursor = STACK_SIZE;
  const stdMemBase = alignUp(memCursor, stdDy.memAlign);
  memCursor = stdMemBase + stdDy.memSize;
  const modMemBase = alignUp(memCursor, modDy.memAlign);
  memCursor = modMemBase + modDy.memSize;
  const heapBase = alignUp(memCursor, 4);

  const initialBytes = heapBase + 4 * 1024 * 1024;
  const initialPages = Math.max(64, Math.ceil(initialBytes / 65536));
  const memory = new WebAssembly.Memory({ initial: initialPages, maximum: MAX_MEMORY_PAGES });

  const stdTableBase = 1;
  const modTableBase = stdTableBase + stdDy.tableSize;
  const initialTable = Math.max(256, modTableBase + modDy.tableSize + 256);
  const table = new WebAssembly.Table({
    initial: initialTable,
    maximum: MAX_TABLE_ELEMENTS,
    element: 'anyfunc',
  });
  const stackPointer = new WebAssembly.Global({ value: 'i32', mutable: true }, STACK_SIZE);

  // GOT.mem 符号表（支持精确名与归一化 Rust v0 名回退）
  const gotMem = new Map();
  const gotMemNorm = new Map();
  function getGotMem(name) {
    if (gotMem.has(name)) return gotMem.get(name);
    const norm = normalizeRustV0(name);
    if (gotMemNorm.has(norm)) return gotMemNorm.get(norm);
    const g = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
    gotMem.set(name, g);
    gotMemNorm.set(norm, g);
    return g;
  }

  getGotMem('__heap_base').value = heapBase;
  getGotMem('__data_end').value = heapBase;
  getGotMem('__heap_end').value = initialPages * 65536;

  // 1) 实例化 libstd.so (horizon-wasm-std.wasm)
  const stdImports = {
    env: {
      memory,
      __indirect_function_table: table,
      __stack_pointer: stackPointer,
      __memory_base: new WebAssembly.Global({ value: 'i32', mutable: false }, stdMemBase),
      __table_base: new WebAssembly.Global({ value: 'i32', mutable: false }, stdTableBase),
    },
    'GOT.mem': {
      __heap_base: getGotMem('__heap_base'),
      __heap_end: getGotMem('__heap_end'),
    },
  };
  const stdInstance = new WebAssembly.Instance(stdModule, stdImports);

  // 2) 从 libstd.so 导出填充 env 与 GOT.mem 符号表
  const envSyms = new Map();
  const envNorm = new Map();
  envSyms.set('memory', memory);
  envSyms.set('__indirect_function_table', table);
  envSyms.set('__stack_pointer', stackPointer);
  envSyms.set('__memory_base', new WebAssembly.Global({ value: 'i32', mutable: false }, modMemBase));
  envSyms.set('__table_base', new WebAssembly.Global({ value: 'i32', mutable: false }, modTableBase));

  let nextFuncSlot = modTableBase + modDy.tableSize;
  const funcSlotCache = new Map();
  function internFunc(fn) {
    if (funcSlotCache.has(fn)) return funcSlotCache.get(fn);
    const slot = nextFuncSlot++;
    if (slot >= table.length) {
      table.grow(Math.max(64, slot - table.length + 1));
    }
    table.set(slot, fn);
    funcSlotCache.set(fn, slot);
    return slot;
  }

  for (const [name, exp] of Object.entries(stdInstance.exports)) {
    const norm = normalizeRustV0(name);
    if (typeof exp === 'function') {
      envSyms.set(name, exp);
      if (!envNorm.has(norm)) envNorm.set(norm, exp);
    } else if (exp instanceof WebAssembly.Global) {
      const addr = stdMemBase + exp.value;
      const g = getGotMem(name);
      g.value = addr;
      if (name === 'sunrise_group_state') getGotMem('horizon_group_state').value = addr;
      if (name === 'horizon_group_state') getGotMem('sunrise_group_state').value = addr;
    }
  }

  // 3) 构建 mod.wasm 导入表（同时兼容 Horizon ABI v1 与 Sunrise Named ABI v2）
  const modImports = {};
  const missing = [];
  let abiKind = 'horizon-v1';
  let pendingReply = new Uint8Array(0);
  let modRef = null;

  const ensureModObj = (m) => (modImports[m] || (modImports[m] = {}));

  for (const imp of WebAssembly.Module.imports(modModule)) {
    if (imp.module === 'env') {
      const val = envSyms.get(imp.name) ?? envNorm.get(normalizeRustV0(imp.name));
      if (val !== undefined) {
        ensureModObj('env')[imp.name] = val;
      } else {
        missing.push(`env.${imp.name}`);
      }
    } else if (imp.module === 'GOT.mem') {
      ensureModObj('GOT.mem')[imp.name] = getGotMem(imp.name);
    } else if (imp.module === 'GOT.func') {
      const fn = envSyms.get(imp.name) ?? envNorm.get(normalizeRustV0(imp.name));
      if (typeof fn === 'function') {
        ensureModObj('GOT.func')[imp.name] = new WebAssembly.Global(
          { value: 'i32', mutable: true },
          internFunc(fn)
        );
      } else {
        missing.push(`GOT.func.${imp.name}`);
      }
    } else if (imp.module === 'horizon' || imp.module === 'sunrise') {
      const target = ensureModObj(imp.module);
      if (imp.name === 'host') {
        // Horizon ABI v1: host(op: i32, ptr: i32, len: i32, out: i32, cap: i32) -> i32
        abiKind = 'horizon-v1';
        target.host = (op, ptr, len, out, cap) => {
          if (modRef) modRef.hostCallCount++;
          const req = len > 0 ? new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice() : new Uint8Array(0);
          const reply = hostBridge?.handleHorizonHost
            ? hostBridge.handleHorizonHost(meta.id, op | 0, req)
            : new Uint8Array(0);
          if (meta.id === 'equivalent' && (!reply || reply.byteLength === 0) && hostBridge?.onLog) {
            if (modRef && !modRef._eqMissOps) modRef._eqMissOps = new Set();
            if (modRef && !modRef._eqMissOps.has(op | 0)) {
              modRef._eqMissOps.add(op | 0);
            }
          }
          if (!reply || reply.byteLength === 0) return 0;
          if (reply.byteLength <= (cap >>> 0)) {
            new Uint8Array(memory.buffer, out >>> 0, reply.byteLength).set(reply);
            return reply.byteLength;
          }
          pendingReply = reply;
          return reply.byteLength;
        };
      } else if (imp.name === 'host_reply') {
        target.host_reply = (out) => {
          const n = pendingReply.byteLength;
          if (n > 0) {
            new Uint8Array(memory.buffer, out >>> 0, n).set(pendingReply);
          }
          pendingReply = new Uint8Array(0);
        };
      } else if (imp.name.startsWith('export:') || imp.name.startsWith('point:')) {
        // Sunrise Named ABI v2 标记导出项：空函数
        abiKind = 'sunrise-v2';
        target[imp.name] = () => {};
      } else if (imp.name.includes(':log#') || imp.name === 'log') {
        abiKind = 'sunrise-v2';
        target[imp.name] = (ptr, len) => {
          if (len > 0) {
            const msg = new TextDecoder('utf-8', { fatal: false }).decode(
              new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0)
            );
            onLog(`[mod:${meta.id}] ${msg}`);
          }
          return 0;
        };
      } else if (imp.name.includes(':release#') || imp.name === 'release') {
        abiKind = 'sunrise-v2';
        target[imp.name] = () => 0;
      } else {
        // Sunrise Named ABI v2 命名宿主调用: (ptr, len, out, cap) -> len
        abiKind = 'sunrise-v2';
        const callName = imp.name;
        target[callName] = (ptr, len, out, cap) => {
          if (modRef) modRef.hostCallCount++;
          const req = len > 0 ? new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice() : new Uint8Array(0);
          const reply = hostBridge?.handleSunriseHost
            ? hostBridge.handleSunriseHost(meta.id, callName, req)
            : new Uint8Array(0);
          if (!reply || reply.byteLength === 0) return 0;
          if (reply.byteLength <= (cap >>> 0)) {
            new Uint8Array(memory.buffer, out >>> 0, reply.byteLength).set(reply);
            return reply.byteLength;
          }
          pendingReply = reply;
          return reply.byteLength;
        };
      }
    } else {
      missing.push(`${imp.module}.${imp.name}`);
    }
  }

  if (missing.length > 0) {
    throw new Error(`未解析的 WASM 导入符号 (${missing.length}): ${missing.slice(0, 6).join(', ')}`);
  }

  // 4) 实例化 mod.wasm 并按 dylink.0 规范顺序执行启动钩子
  const modInstance = new WebAssembly.Instance(modModule, modImports);
  for (const initHook of ['__wasm_start', '__wasm_apply_data_relocs', '__wasm_call_ctors']) {
    if (typeof stdInstance.exports[initHook] === 'function') stdInstance.exports[initHook]();
    if (typeof modInstance.exports[initHook] === 'function') modInstance.exports[initHook]();
  }

  // 5) 探测 ABI 版本与布局指纹
  let abiVersion = 0;
  let layoutHash = '';
  try {
    if (typeof modInstance.exports.horizon_mod_abi === 'function') {
      abiVersion = modInstance.exports.horizon_mod_abi() >>> 0;
    }
    if (typeof modInstance.exports.horizon_layout === 'function') {
      const h = BigInt.asUintN(64, modInstance.exports.horizon_layout());
      layoutHash = h.toString(16).padStart(16, '0');
    }
  } catch (e) {
    onLog(`[wasm-mods] ${meta.id} ABI 探测警告：${e.message || e}`);
  }

  const hooks = extractExportedHooks(modModule);
  modRef = new WasmModInstance({
    id: meta.id,
    name: meta.name,
    version: meta.version,
    format: meta.format,
    side: meta.side,
    fileName: meta.fileName,
    abiKind,
    abiVersion,
    layoutHash,
    memory,
    table,
    stdInstance,
    modInstance,
    modModule,
    hooks,
    usesCount: meta.usesCount || 0,
    memBytes: memory.buffer.byteLength,
    onLog,
  });
  return modRef;
}


export async function instantiateWasmModAsync(stdModule, modBytesOrModule, meta, hostBridge) {
  const onLog = hostBridge?.onLog || (() => {});
  const modModule = (modBytesOrModule instanceof WebAssembly.Module)
    ? modBytesOrModule
    : await WebAssembly.compile(modBytesOrModule);
  const stdDy = parseDylink0(stdModule);
  const modDy = parseDylink0(modModule);

  // 布局：栈 [0..STACK_SIZE) → libstd 数据段 → mod 数据段 → 堆 [heapBase..heapEnd)
  let memCursor = STACK_SIZE;
  const stdMemBase = alignUp(memCursor, stdDy.memAlign);
  memCursor = stdMemBase + stdDy.memSize;
  const modMemBase = alignUp(memCursor, modDy.memAlign);
  memCursor = modMemBase + modDy.memSize;
  const heapBase = alignUp(memCursor, 4);

  const initialBytes = heapBase + 4 * 1024 * 1024;
  const initialPages = Math.max(64, Math.ceil(initialBytes / 65536));
  const memory = new WebAssembly.Memory({ initial: initialPages, maximum: MAX_MEMORY_PAGES });

  const stdTableBase = 1;
  const modTableBase = stdTableBase + stdDy.tableSize;
  const initialTable = Math.max(256, modTableBase + modDy.tableSize + 256);
  const table = new WebAssembly.Table({
    initial: initialTable,
    maximum: MAX_TABLE_ELEMENTS,
    element: 'anyfunc',
  });
  const stackPointer = new WebAssembly.Global({ value: 'i32', mutable: true }, STACK_SIZE);

  // GOT.mem 符号表（支持精确名与归一化 Rust v0 名回退）
  const gotMem = new Map();
  const gotMemNorm = new Map();
  function getGotMem(name) {
    if (gotMem.has(name)) return gotMem.get(name);
    const norm = normalizeRustV0(name);
    if (gotMemNorm.has(norm)) return gotMemNorm.get(norm);
    const g = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
    gotMem.set(name, g);
    gotMemNorm.set(norm, g);
    return g;
  }

  getGotMem('__heap_base').value = heapBase;
  getGotMem('__data_end').value = heapBase;
  getGotMem('__heap_end').value = initialPages * 65536;

  // 1) 实例化 libstd.so (horizon-wasm-std.wasm)
  const stdImports = {
    env: {
      memory,
      __indirect_function_table: table,
      __stack_pointer: stackPointer,
      __memory_base: new WebAssembly.Global({ value: 'i32', mutable: false }, stdMemBase),
      __table_base: new WebAssembly.Global({ value: 'i32', mutable: false }, stdTableBase),
    },
    'GOT.mem': {
      __heap_base: getGotMem('__heap_base'),
      __heap_end: getGotMem('__heap_end'),
    },
  };
  const stdInstance = await WebAssembly.instantiate(stdModule, stdImports);

  // 2) 从 libstd.so 导出填充 env 与 GOT.mem 符号表
  const envSyms = new Map();
  const envNorm = new Map();
  envSyms.set('memory', memory);
  envSyms.set('__indirect_function_table', table);
  envSyms.set('__stack_pointer', stackPointer);
  envSyms.set('__memory_base', new WebAssembly.Global({ value: 'i32', mutable: false }, modMemBase));
  envSyms.set('__table_base', new WebAssembly.Global({ value: 'i32', mutable: false }, modTableBase));

  let nextFuncSlot = modTableBase + modDy.tableSize;
  const funcSlotCache = new Map();
  function internFunc(fn) {
    if (funcSlotCache.has(fn)) return funcSlotCache.get(fn);
    const slot = nextFuncSlot++;
    if (slot >= table.length) {
      table.grow(Math.max(64, slot - table.length + 1));
    }
    table.set(slot, fn);
    funcSlotCache.set(fn, slot);
    return slot;
  }

  for (const [name, exp] of Object.entries(stdInstance.exports)) {
    const norm = normalizeRustV0(name);
    if (typeof exp === 'function') {
      envSyms.set(name, exp);
      if (!envNorm.has(norm)) envNorm.set(norm, exp);
    } else if (exp instanceof WebAssembly.Global) {
      const addr = stdMemBase + exp.value;
      const g = getGotMem(name);
      g.value = addr;
      if (name === 'sunrise_group_state') getGotMem('horizon_group_state').value = addr;
      if (name === 'horizon_group_state') getGotMem('sunrise_group_state').value = addr;
    }
  }

  // 3) 构建 mod.wasm 导入表（同时兼容 Horizon ABI v1 与 Sunrise Named ABI v2）
  const modImports = {};
  const missing = [];
  let abiKind = 'horizon-v1';
  let pendingReply = new Uint8Array(0);
  let modRef = null;

  const ensureModObj = (m) => (modImports[m] || (modImports[m] = {}));

  for (const imp of WebAssembly.Module.imports(modModule)) {
    if (imp.module === 'env') {
      const val = envSyms.get(imp.name) ?? envNorm.get(normalizeRustV0(imp.name));
      if (val !== undefined) {
        ensureModObj('env')[imp.name] = val;
      } else {
        missing.push(`env.${imp.name}`);
      }
    } else if (imp.module === 'GOT.mem') {
      ensureModObj('GOT.mem')[imp.name] = getGotMem(imp.name);
    } else if (imp.module === 'GOT.func') {
      const fn = envSyms.get(imp.name) ?? envNorm.get(normalizeRustV0(imp.name));
      if (typeof fn === 'function') {
        ensureModObj('GOT.func')[imp.name] = new WebAssembly.Global(
          { value: 'i32', mutable: true },
          internFunc(fn)
        );
      } else {
        missing.push(`GOT.func.${imp.name}`);
      }
    } else if (imp.module === 'horizon' || imp.module === 'sunrise') {
      const target = ensureModObj(imp.module);
      if (imp.name === 'host') {
        // Horizon ABI v1: host(op: i32, ptr: i32, len: i32, out: i32, cap: i32) -> i32
        abiKind = 'horizon-v1';
        target.host = (op, ptr, len, out, cap) => {
          if (modRef) modRef.hostCallCount++;
          const req = len > 0 ? new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice() : new Uint8Array(0);
          const reply = hostBridge?.handleHorizonHost
            ? hostBridge.handleHorizonHost(meta.id, op | 0, req)
            : new Uint8Array(0);
          if (meta.id === 'equivalent' && (!reply || reply.byteLength === 0) && hostBridge?.onLog) {
            if (modRef && !modRef._eqMissOps) modRef._eqMissOps = new Set();
            if (modRef && !modRef._eqMissOps.has(op | 0)) {
              modRef._eqMissOps.add(op | 0);
            }
          }
          if (!reply || reply.byteLength === 0) return 0;
          if (reply.byteLength <= (cap >>> 0)) {
            new Uint8Array(memory.buffer, out >>> 0, reply.byteLength).set(reply);
            return reply.byteLength;
          }
          pendingReply = reply;
          return reply.byteLength;
        };
      } else if (imp.name === 'host_reply') {
        target.host_reply = (out) => {
          const n = pendingReply.byteLength;
          if (n > 0) {
            new Uint8Array(memory.buffer, out >>> 0, n).set(pendingReply);
          }
          pendingReply = new Uint8Array(0);
        };
      } else if (imp.name.startsWith('export:') || imp.name.startsWith('point:')) {
        // Sunrise Named ABI v2 标记导出项：空函数
        abiKind = 'sunrise-v2';
        target[imp.name] = () => {};
      } else if (imp.name.includes(':log#') || imp.name === 'log') {
        abiKind = 'sunrise-v2';
        target[imp.name] = (ptr, len) => {
          if (len > 0) {
            const msg = new TextDecoder('utf-8', { fatal: false }).decode(
              new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0)
            );
            onLog(`[mod:${meta.id}] ${msg}`);
          }
          return 0;
        };
      } else if (imp.name.includes(':release#') || imp.name === 'release') {
        abiKind = 'sunrise-v2';
        target[imp.name] = () => 0;
      } else {
        // Sunrise Named ABI v2 命名宿主调用: (ptr, len, out, cap) -> len
        abiKind = 'sunrise-v2';
        const callName = imp.name;
        target[callName] = (ptr, len, out, cap) => {
          if (modRef) modRef.hostCallCount++;
          const req = len > 0 ? new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice() : new Uint8Array(0);
          const reply = hostBridge?.handleSunriseHost
            ? hostBridge.handleSunriseHost(meta.id, callName, req)
            : new Uint8Array(0);
          if (!reply || reply.byteLength === 0) return 0;
          if (reply.byteLength <= (cap >>> 0)) {
            new Uint8Array(memory.buffer, out >>> 0, reply.byteLength).set(reply);
            return reply.byteLength;
          }
          pendingReply = reply;
          return reply.byteLength;
        };
      }
    } else {
      missing.push(`${imp.module}.${imp.name}`);
    }
  }

  if (missing.length > 0) {
    throw new Error(`未解析的 WASM 导入符号 (${missing.length}): ${missing.slice(0, 6).join(', ')}`);
  }

  // 4) 实例化 mod.wasm 并按 dylink.0 规范顺序执行启动钩子
  const modInstance = await WebAssembly.instantiate(modModule, modImports);
  for (const initHook of ['__wasm_start', '__wasm_apply_data_relocs', '__wasm_call_ctors']) {
    if (typeof stdInstance.exports[initHook] === 'function') stdInstance.exports[initHook]();
    if (typeof modInstance.exports[initHook] === 'function') modInstance.exports[initHook]();
  }

  // 5) 探测 ABI 版本与布局指纹
  let abiVersion = 0;
  let layoutHash = '';
  try {
    if (typeof modInstance.exports.horizon_mod_abi === 'function') {
      abiVersion = modInstance.exports.horizon_mod_abi() >>> 0;
    }
    if (typeof modInstance.exports.horizon_layout === 'function') {
      const h = BigInt.asUintN(64, modInstance.exports.horizon_layout());
      layoutHash = h.toString(16).padStart(16, '0');
    }
  } catch (e) {
    onLog(`[wasm-mods] ${meta.id} ABI 探测警告：${e.message || e}`);
  }

  const hooks = extractExportedHooks(modModule);
  modRef = new WasmModInstance({
    id: meta.id,
    name: meta.name,
    version: meta.version,
    format: meta.format,
    side: meta.side,
    fileName: meta.fileName,
    abiKind,
    abiVersion,
    layoutHash,
    memory,
    table,
    stdInstance,
    modInstance,
    modModule,
    hooks,
    usesCount: meta.usesCount || 0,
    memBytes: memory.buffer.byteLength,
    onLog,
  });
  return modRef;
}

function buildWireV2Imports(modModule, meta, hostBridge, state) {
  const imports = {};
  const missing = [];
  const ensureMod = (m) => (imports[m] || (imports[m] = {}));

  for (const imp of WebAssembly.Module.imports(modModule)) {
    if (imp.module === 'sr_wire_v2') {
      const target = ensureMod('sr_wire_v2');
      if (imp.name === 'sr_wire_v2_host') {
        target.sr_wire_v2_host = (op, reqPtr, reqLen, outPtr, outCap) => {
          if (state.modRef) state.modRef.hostCallCount++;
          const mem = state.memory;
          if (!mem) return -2;
          const req = (reqLen >>> 0) > 0
            ? new Uint8Array(mem.buffer, reqPtr >>> 0, reqLen >>> 0).slice()
            : new Uint8Array(0);
          if ((op >>> 0) === 0 && req.byteLength > 0 && state.modRef && state.modRef._onLog) {
            state.modRef._onLog(`[wmod-v2] ${meta.id}: ${new TextDecoder().decode(req)}`);
          }
          const res = hostBridge?.handleWireV2Host
            ? hostBridge.handleWireV2Host(meta.id, op >>> 0, req)
            : { status: -2, bytes: null };
          if (state.modRef) {
            state.modRef.lastHostOp = op >>> 0;
            state.modRef.lastHostStatus = res ? res.status : -99;
            state.modRef.lastHostReplyLen = res && res.bytes ? res.bytes.byteLength : 0;
          }
          if (!res) return -2;
          if (res.status < 0) return res.status | 0;
          const reply = res.bytes;
          if (!reply || reply.byteLength === 0) return 0;
          if (reply.byteLength <= (outCap >>> 0) && (outPtr >>> 0) !== 0) {
            new Uint8Array(mem.buffer, outPtr >>> 0, reply.byteLength).set(reply);
            return reply.byteLength | 0;
          }
          state.pendingReply = reply;
          return reply.byteLength | 0;
        };
      } else if (imp.name === 'sr_wire_v2_host_reply') {
        target.sr_wire_v2_host_reply = (outPtr, outCap) => {
          const mem = state.memory;
          const reply = state.pendingReply;
          state.pendingReply = new Uint8Array(0);
          if (!mem || !reply || reply.byteLength === 0 || (outPtr >>> 0) === 0) return 0;
          const n = Math.min(reply.byteLength, outCap >>> 0);
          if (n > 0) {
            new Uint8Array(mem.buffer, outPtr >>> 0, n).set(reply.subarray(0, n));
          }
          return n | 0;
        };
      } else {
        missing.push(`${imp.module}.${imp.name}`);
      }
    } else {
      missing.push(`${imp.module}.${imp.name}`);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Wire v2 模组存在未解析导入 (${missing.length}): ${missing.slice(0, 6).join(', ')}`);
  }
  return imports;
}

function finalizeWireV2Instance(modModule, modInstance, meta, onLog, state) {
  const exp = modInstance.exports;
  const memory = exp.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('Wire v2 模组未导出线性内存 (memory)');
  }
  state.memory = memory;

  let layoutHash = '';
  try {
    if (typeof exp.sr_wire_v2_abi === 'function') {
      const h = BigInt.asUintN(64, exp.sr_wire_v2_abi());
      layoutHash = h.toString(16).padStart(16, '0');
    }
  } catch (e) {
    onLog(`[wasm-mods] ${meta.id} Wire v2 ABI 探测警告：${e?.message || e}`);
  }

  let subBytes = new Uint8Array(0);
  if (typeof exp.sr_wire_v2_subscriptions === 'function' && typeof exp.sr_wire_v2_alloc === 'function') {
    const cap = 2048;
    const ptr = exp.sr_wire_v2_alloc(cap) >>> 0;
    let bigPtr = 0;
    let bigLen = 0;
    try {
      const n = exp.sr_wire_v2_subscriptions(ptr, cap) | 0;
      if (n > 0 && n <= cap && ptr) {
        subBytes = new Uint8Array(memory.buffer, ptr, n).slice();
      } else if (n > cap && typeof exp.sr_wire_v2_hook_reply === 'function') {
        bigLen = n >>> 0;
        bigPtr = exp.sr_wire_v2_alloc(bigLen) >>> 0;
        if (bigPtr) {
          const got = exp.sr_wire_v2_hook_reply(bigPtr, bigLen) | 0;
          if (got > 0) {
            subBytes = new Uint8Array(memory.buffer, bigPtr, Math.min(got, bigLen)).slice();
          }
        }
      }
    } finally {
      if (typeof exp.sr_wire_v2_dealloc === 'function') {
        try { if (bigPtr && bigLen) exp.sr_wire_v2_dealloc(bigPtr, bigLen); } catch {}
        try { if (ptr) exp.sr_wire_v2_dealloc(ptr, cap); } catch {}
      }
    }
  }

  const { names, nameSet, ids } = decodeWireV2Subscriptions(subBytes);
  const modRef = new WasmModInstance({
    id: meta.id,
    name: meta.name,
    version: meta.version,
    format: meta.format,
    side: meta.side,
    fileName: meta.fileName,
    abiKind: 'wire-v2',
    abiVersion: 2,
    layoutHash,
    memory,
    table: null,
    stdInstance: null,
    modInstance,
    modModule,
    hooks: names,
    usesCount: meta.usesCount || 0,
    memBytes: memory.buffer.byteLength,
    onLog,
  });
  modRef.hookNames = nameSet;
  modRef.horizonHooks = ids;
  state.modRef = modRef;
  return modRef;
}

export function instantiateWireV2Mod(modBytesOrModule, meta, hostBridge) {
  const onLog = hostBridge?.onLog || (() => {});
  const modModule = (modBytesOrModule instanceof WebAssembly.Module)
    ? modBytesOrModule
    : new WebAssembly.Module(modBytesOrModule);
  const state = { memory: null, pendingReply: new Uint8Array(0), modRef: null };
  const imports = buildWireV2Imports(modModule, meta, hostBridge, state);
  const modInstance = new WebAssembly.Instance(modModule, imports);
  return finalizeWireV2Instance(modModule, modInstance, meta, onLog, state);
}

export async function instantiateWireV2ModAsync(modBytesOrModule, meta, hostBridge) {
  const onLog = hostBridge?.onLog || (() => {});
  const modModule = (modBytesOrModule instanceof WebAssembly.Module)
    ? modBytesOrModule
    : await WebAssembly.compile(modBytesOrModule);
  const state = { memory: null, pendingReply: new Uint8Array(0), modRef: null };
  const imports = buildWireV2Imports(modModule, meta, hostBridge, state);
  const modInstance = await WebAssembly.instantiate(modModule, imports);
  return finalizeWireV2Instance(modModule, modInstance, meta, onLog, state);
}

// ─── 5. 浏览器运行时管理器（供 main.js / sr-host.js / ui.js 调用）────────────

class WasmModManager {
  constructor() {
    this._stdModulePromise = null;
    this._mods = new Map();     // id -> WasmModInstance
    this._errors = new Map();   // id -> error string
    this._log = (msg) => console.log(msg);
    this._engineBridge = null;  // 可选：Rust 引擎回调桥
    this._registerTraces = new Map(); // id -> { modId, abiKind, targetOp, reqBytes, replies }
    this._recordingRegister = null;
    this._replayingRegister = null;
    this._onRegisterTrace = null;
  }

  setOnRegisterTrace(fn) {
    this._onRegisterTrace = typeof fn === 'function' ? fn : null;
  }

  applyRegisterTrace(trace) {
    if (!trace || !trace.modId) return;
    this._registerTraces.set(trace.modId, trace);
    const inst = this._mods.get(trace.modId);
    if (inst && !inst._registerReplayed && !inst.poisoned) {
      this._replayRegisterOnInstance(inst, trace);
    }
  }

  _replayRegisterOnInstance(inst, trace) {
    if (!inst || !trace || inst._registerReplayed || inst.poisoned) return;
    inst._registerReplayed = true;
    const prev = this._replayingRegister;
    this._replayingRegister = { modId: inst.id, replies: trace.replies || [], idx: 0 };
    try {
      inst.callHook(trace.targetOp, trace.reqBytes || new Uint8Array(0));
      this._log(`[wasm-mods] ✓ 重放 ${inst.id} register 状态 (${this._replayingRegister.idx}/${(trace.replies || []).length} ops)`);
    } catch (e) {
      this._log(`[wasm-mods] ⚠ 重放 ${inst.id} register 失败: ${e?.message || e}`);
    } finally {
      this._replayingRegister = prev;
    }
  }

  setLogger(fn) {
    if (typeof fn === 'function') this._log = fn;
  }

  setEngineBridge(bridge) {
    this._engineBridge = bridge;
  }

  hasActiveBridge() {
    return !!(this._engineBridge && (this._engineBridge.onNotify || this._engineBridge.onComputeFov || this._engineBridge.handleHorizonHost || this._engineBridge.handleWireV2Host));
  }

  async _getStdModule(stdUrl = WASM_STD_URL) {
    if (!this._stdModulePromise) {
      this._stdModulePromise = (async () => {
        const res = await fetch(stdUrl);
        if (!res.ok) throw new Error(`下载 WASM 标准库失败 (${res.status})`);
        const gz = new Uint8Array(await res.arrayBuffer());
        const wasmBytes = stdUrl.endsWith('.gz') ? await decompressStream(gz, 'gzip') : gz;
        return await WebAssembly.compile(wasmBytes);
      })();
    }
    return this._stdModulePromise;
  }

  /**
   * 扫描已启用的 .hmod/.smod 归档，发现含 mod.wasm 的代码模组后动态链接并初始化。
   * @param {Array<{name: string, bytes: Uint8Array, enabled: boolean}>} archives
   * @param {{stdUrl?: string}} [opts]
   */
  async loadFromArchives(archives, opts = {}) {
    this._mods.clear();
    this._errors.clear();
    this._workerBundle = null;
    const candidates = [];

    for (const item of archives) {
      if (!item || !item.enabled || !item.bytes) continue;
      if (!/\.(hmod|smod)$/i.test(item.name || '')) continue;
      try {
        const entries = await extractZipEntries(item.bytes, [
          'horizon-mod.toml',
          'sunrise-mod.toml',
          'mod.wasm',
          'uses.json',
        ]);
        const wasmBytes = entries.get('mod.wasm');
        if (!wasmBytes || wasmBytes.byteLength < 8) continue;

        const dec = new TextDecoder('utf-8');
        const tomlBytes = entries.get('horizon-mod.toml') || entries.get('sunrise-mod.toml');
        const meta = parseModManifest(tomlBytes ? dec.decode(tomlBytes) : '');
        if (!meta.id) meta.id = item.name.replace(/\.(hmod|smod)$/i, '');
        meta.format = item.name.toLowerCase().endsWith('.hmod') ? 'hmod' : 'smod';
        meta.fileName = item.name;
        const usesBytes = entries.get('uses.json');
        if (usesBytes) {
          try {
            const uses = JSON.parse(dec.decode(usesBytes));
            meta.usesCount = Array.isArray(uses.entries) ? uses.entries.length : 0;
          } catch {}
        }
        candidates.push({ meta, wasmBytes });
      } catch (e) {
        this._log(`[wasm-mods] 解析归档 ${item.name} 失败：${e.message || e}`);
      }
    }

    if (candidates.length === 0) {
      return { loaded: [], failed: [] };
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._log(`[wasm-mods] 发现 ${candidates.length} 个动态 WASM 代码模组，正在编译并识别 ABI 协议…`);

    const hostBridge = {
      onLog: (m) => this._log(m),
      handleWireV2Host: (modId, op, req) => {
        if (this._engineBridge?.handleWireV2Host) {
          return this._engineBridge.handleWireV2Host(modId, op, req);
        }
        return { status: -2, bytes: null };
      },
      handleHorizonHost: (modId, op, req) => {
        if (this._engineBridge?.handleHorizonHost) {
          return this._engineBridge.handleHorizonHost(modId, op, req);
        }
        return new Uint8Array(0);
      },
      handleSunriseHost: (modId, callName, req) => {
        if (this._engineBridge?.handleSunriseHost) {
          return this._engineBridge.handleSunriseHost(modId, callName, req);
        }
        return new Uint8Array(0);
      },
    };

    let stdModule = null;
    const loaded = [];
    const failed = [];
    for (const { meta, wasmBytes } of candidates) {
      try {
        const compiled = await WebAssembly.compile(wasmBytes);
        let inst;
        if (isWireV2Module(compiled)) {
          inst = await instantiateWireV2ModAsync(compiled, meta, hostBridge);
          inst.abiTag = inst.layoutHash || 'wire-v2';
        } else {
          if (!stdModule) {
            stdModule = await this._getStdModule(opts.stdUrl);
          }
          inst = await instantiateWasmModAsync(stdModule, compiled, meta, hostBridge);
          inst.abiTag = detectHorizonAbiTag(wasmBytes);
          if (inst.abiKind === 'horizon-v1') {
            inst.hookNameToOp = probeHorizonHookTable(inst.modInstance, inst.memory);
            const subBytes = inst.callHook(0, new Uint8Array(0));
            const { names, nameSet, ids } = decodeHorizonSubscriptions(subBytes, inst.hookNameToOp);
            if (names.length > 0) inst.hooks = names;
            inst.hookNames = nameSet;
            inst.horizonHooks = ids;
          }
        }
        this._mods.set(meta.id, inst);
        if (!this._workerBundle) this._workerBundle = { stdModule, mods: [] };
        if (stdModule && !this._workerBundle.stdModule) this._workerBundle.stdModule = stdModule;
        this._workerBundle.mods.push({
          id: meta.id,
          meta,
          modModule: inst.modModule,
          wasmBytes,
          abiKind: inst.abiKind,
          abiTag: inst.abiTag,
          hooks: inst.hooks.slice(),
          hookNames: inst.hookNames ? [...inst.hookNames] : ['register'],
          hookNameToOp: inst.hookNameToOp ? Object.fromEntries(inst.hookNameToOp.entries()) : null,
          horizonHooks: inst.horizonHooks ? [...inst.horizonHooks] : [1],
        });
        loaded.push(inst.getSummary());
        const hookHint = inst.hooks.length ? `，订阅钩子 ${inst.hooks.join(', ')}` : '';
        const abiDetail = inst.abiKind === 'wire-v2'
          ? `wire-v2 ABI=0x${inst.layoutHash || '?'}`
          : `${inst.abiKind} ABI=${inst.abiVersion}`;
        this._log(
          `[wasm-mods] ✓ 已链接 ${meta.id} (${meta.version || '?'}, ${abiDetail}${hookHint})`
        );
      } catch (e) {
        const msg = String(e?.message || e);
        this._errors.set(meta.id, msg);
        failed.push({ id: meta.id, fileName: meta.fileName, error: msg });
        this._log(`[wasm-mods] ✗ 链接 ${meta.id} 失败：${msg}`);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('sr-mod-fault', { detail: { id: meta.id, name: meta.name || meta.id, fileName: meta.fileName, phase: 'link', error: msg } }));
        }
      }
    }

    const dt = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    this._log(`[wasm-mods] 动态链接完成：成功 ${loaded.length} 个，失败 ${failed.length} 个（耗时 ${dt} ms）`);

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('sr-wasm-mods-ready', { detail: { loaded, failed } }));
    }
    return { loaded, failed };
  }

  attachEngine(exports, memory) {
    if (!exports || !memory) return;
    const hasHorizonV1 =
      typeof exports.sr_wasm_horizon_host === 'function' &&
      typeof exports.sr_wasm_horizon_host_reply === 'function';
    const hasWireV2 =
      typeof exports.sr_wasm_wire_v2_host === 'function' &&
      typeof exports.sr_wasm_wire_v2_host_reply === 'function';
    if (!hasHorizonV1 && !hasWireV2) {
      return;
    }
    this._engineExports = exports;
    this._engineMemory = memory;
    this._scratchPtr = 0;
    this._scratchCap = 0;
    this._hostOpHistory = new Map();
    let wireV2AbiHex = '';
    if (hasWireV2 && typeof exports.sr_wasm_wire_v2_abi === 'function') {
      try {
        wireV2AbiHex = BigInt.asUintN(64, exports.sr_wasm_wire_v2_abi()).toString(16).padStart(16, '0');
      } catch {}
    }
    this._wireV2AbiHex = wireV2AbiHex;
    this._engineBridge = {
      handleWireV2Host: hasWireV2
        ? (modId, op, reqBytes) => {
            const rep = this._replayingRegister;
            if (rep && rep.modId === modId) {
              const entry = rep.replies[rep.idx++];
              if (entry && entry.op === op) return { status: entry.status, bytes: entry.bytes };
              return { status: -2, bytes: null };
            }
            const res = this._dispatchWireV2ToEngine(op, reqBytes);
            const rec = this._recordingRegister;
            if (rec && rec.modId === modId) {
              rec.replies.push({ op, status: res.status, bytes: res.bytes ? res.bytes.slice() : null });
            }
            return res;
          }
        : () => ({ status: -2, bytes: null }),
      handleHorizonHost: hasHorizonV1
        ? (modId, op, reqBytes) => {
            const rep = this._replayingRegister;
            if (rep && rep.modId === modId) {
              const entry = rep.replies[rep.idx++];
              if (entry && entry.op === op) return entry.bytes || new Uint8Array(0);
              return new Uint8Array(0);
            }
            if (op === -253) {
              const hist = this._hostOpHistory.get(modId);
              if (hist && hist.length) {
                this._log(`[wasm-mods] ${modId} panic 前最近宿主调用: ${hist.join(' -> ')}`);
              }
            }
            let effReq = reqBytes;
            if (op === 110 && reqBytes && reqBytes.byteLength >= 85) {
              // Translate Horizon v1 single-node flat Text ([1u32, 0u32, 0u8, content, style, meta])
              // -> Sunrise v2 Text ([content, style, children=0u32, meta])
              const dv = new DataView(reqBytes.buffer, reqBytes.byteOffset, reqBytes.byteLength);
              if (dv.getUint32(17, true) === 1 && dv.getUint32(21, true) === 0 && reqBytes[25] === 0 && dv.getUint32(26, true) === 0) {
                const sLen = dv.getUint32(30, true);
                const afterStyle = 34 + sLen + 19; // 11 option bytes + 8 byte empty compound
                if (afterStyle + 8 <= reqBytes.byteLength) {
                  const out = new Uint8Array(reqBytes.byteLength - 9 + 4);
                  let o = 0;
                  out.set(reqBytes.subarray(0, 17), o); o += 17;
                  out.set(reqBytes.subarray(26, afterStyle), o); o += (afterStyle - 26);
                  // children = 0u32 (already 0)
                  o += 4;
                  out.set(reqBytes.subarray(afterStyle), o);
                  effReq = out;
                }
              }
            }
            let reply = this._dispatchToEngine(op, effReq);
            if (modId === 'equivalent' && op !== -253 && op < 1100 && (!reply || reply.byteLength === 0)) {
              const rlen = reqBytes ? reqBytes.byteLength : 0;
              if (!this._eqMissLogged) this._eqMissLogged = new Set();
              const k = `${op}:${rlen}`;
              if (!this._eqMissLogged.has(k)) {
                this._eqMissLogged.add(k);
                this._log(`[eq-miss-live] op=${op} reqLen=${rlen}`);
              }
            }
            if (UNIT_REGISTRAR_OPS.has(op) && reply && reply.byteLength === 1 && reply[0] === 0) {
              reply = new Uint8Array(0);
            }
            // Horizon ABI v1 `SettingsRegistrar::register_setting` (op=1222) returns Result<(), SettingError> (1 byte [0]),
            // whereas Sunrise's newer host encodes Ok(SettingKey(u32)) (5 bytes [0, ...]). Trim the 4-byte key for horizon-v1.
            if (op === 1222 && reply && reply.byteLength >= 2 && reply[0] === 0) {
              reply = new Uint8Array([0]);
            }
            const rec = this._recordingRegister;
            if (rec && rec.modId === modId && op !== -253) {
              rec.replies.push({ op, bytes: reply ? reply.slice() : new Uint8Array(0) });
            }
            if (op !== -253) {
              let hist = this._hostOpHistory.get(modId);
              if (!hist) { hist = []; this._hostOpHistory.set(modId, hist); }
              hist.push(`op=${op}(req=${reqBytes ? reqBytes.byteLength : 0},rep=${reply ? reply.byteLength : 0})`);
              if (hist.length > 8) hist.shift();
            }
            return reply;
          }
        : () => new Uint8Array(0),
      handleSunriseHost: () => new Uint8Array(0),
    };
    if (hasWireV2) {
      this._log(`[wasm-mods] Sunrise Wire ABI v2 全量宿主协议已绑定到引擎 (ABI=0x${wireV2AbiHex || '?'})，兼容 Horizon v1`);
    } else {
      this._log('[wasm-mods] Horizon ABI v1 宿主协议已绑定到引擎 (sr_wasm_horizon_host)');
    }
  }

  _dispatchWireV2ToEngine(op, reqBytes) {
    const exp = this._engineExports;
    const mem = this._engineMemory;
    if (!exp || !mem || typeof exp.sr_wasm_wire_v2_host !== 'function') {
      return { status: -2, bytes: null };
    }
    const reqLen = reqBytes ? reqBytes.byteLength : 0;
    const SCRATCH_OUT_CAP = 65536;
    if (!this._scratchPtr && typeof exp.sr_seed_alloc === 'function') {
      this._scratchPtr = exp.sr_seed_alloc(SCRATCH_OUT_CAP * 2) >>> 0;
      this._scratchCap = SCRATCH_OUT_CAP;
    }
    let reqPtr = 0;
    let outPtr = 0;
    let outCap = 0;
    if (this._scratchPtr) {
      if (reqLen <= this._scratchCap) {
        reqPtr = this._scratchPtr;
      } else if (typeof exp.sr_seed_alloc === 'function') {
        reqPtr = exp.sr_seed_alloc(reqLen) >>> 0;
      }
      outPtr = (this._scratchPtr + this._scratchCap) >>> 0;
      outCap = this._scratchCap;
    } else if (reqLen > 0 && typeof exp.sr_seed_alloc === 'function') {
      reqPtr = exp.sr_seed_alloc(reqLen) >>> 0;
    }
    if (reqLen > 0 && reqPtr) {
      new Uint8Array(mem.buffer, reqPtr >>> 0, reqLen).set(reqBytes);
    }
    const retLen = exp.sr_wasm_wire_v2_host(op >>> 0, reqPtr >>> 0, reqLen >>> 0, outPtr >>> 0, outCap >>> 0) | 0;
    if (retLen < 0) return { status: retLen, bytes: null };
    if (retLen === 0) return { status: 0, bytes: new Uint8Array(0) };
    if (retLen <= outCap && outPtr) {
      return { status: retLen, bytes: new Uint8Array(mem.buffer, outPtr >>> 0, retLen).slice() };
    }
    if (typeof exp.sr_seed_alloc === 'function' && typeof exp.sr_wasm_wire_v2_host_reply === 'function') {
      const bigPtr = exp.sr_seed_alloc(retLen) >>> 0;
      const got = exp.sr_wasm_wire_v2_host_reply(bigPtr >>> 0, retLen >>> 0) | 0;
      if (got > 0) {
        const bytes = new Uint8Array(mem.buffer, bigPtr >>> 0, Math.min(got, retLen)).slice();
        return { status: bytes.byteLength, bytes };
      }
    }
    return { status: -2, bytes: null };
  }

  _dispatchToEngine(op, reqBytes) {
    const exp = this._engineExports;
    const mem = this._engineMemory;
    if (!exp || !mem) return new Uint8Array(0);
    const reqLen = reqBytes ? reqBytes.byteLength : 0;
    const SCRATCH_OUT_CAP = 65536;
    if (!this._scratchPtr && typeof exp.sr_seed_alloc === 'function') {
      this._scratchPtr = exp.sr_seed_alloc(SCRATCH_OUT_CAP * 2) >>> 0;
      this._scratchCap = SCRATCH_OUT_CAP;
    }
    let reqPtr = 0;
    let outPtr = 0;
    let outCap = 0;
    if (this._scratchPtr) {
      if (reqLen <= this._scratchCap) {
        reqPtr = this._scratchPtr;
      } else if (typeof exp.sr_seed_alloc === 'function') {
        reqPtr = exp.sr_seed_alloc(reqLen) >>> 0;
      }
      outPtr = (this._scratchPtr + this._scratchCap) >>> 0;
      outCap = this._scratchCap;
    } else if (reqLen > 0 && typeof exp.sr_seed_alloc === 'function') {
      reqPtr = exp.sr_seed_alloc(reqLen) >>> 0;
    }
    if (reqLen > 0 && reqPtr) {
      new Uint8Array(mem.buffer, reqPtr >>> 0, reqLen).set(reqBytes);
    }
    const retLen = exp.sr_wasm_horizon_host(op | 0, reqPtr >>> 0, reqLen >>> 0, outPtr >>> 0, outCap >>> 0) | 0;
    if (retLen <= 0) return new Uint8Array(0);
    if (retLen <= outCap && outPtr) {
      return new Uint8Array(mem.buffer, outPtr >>> 0, retLen).slice();
    }
    if (typeof exp.sr_seed_alloc === 'function') {
      const bigPtr = exp.sr_seed_alloc(retLen) >>> 0;
      const got = exp.sr_wasm_horizon_host_reply(bigPtr >>> 0, retLen >>> 0) | 0;
      if (got > 0) {
        return new Uint8Array(mem.buffer, bigPtr >>> 0, Math.min(got, retLen)).slice();
      }
    }
    return new Uint8Array(0);
  }

  getWorkerBundle() {
    if (!this._workerBundle || !this._workerBundle.mods.length) return null;
    if (this._registerTraces && this._registerTraces.size > 0) {
      return Object.assign({}, this._workerBundle, {
        registerTraces: Object.fromEntries(this._registerTraces),
      });
    }
    return this._workerBundle;
  }

  installWorkerBundle(bundle, logFn) {
    if (typeof logFn === 'function') this._log = logFn;
    if (bundle && bundle.registerTraces && typeof bundle.registerTraces === 'object') {
      for (const [k, v] of Object.entries(bundle.registerTraces)) {
        if (v) this._registerTraces.set(k, v);
      }
    }
    this._lazyBundle = (bundle && Array.isArray(bundle.mods) && bundle.mods.length)
      ? bundle : null;
    this._lazyInstantiated = false;
  }

  _ensureWorkerInstantiated() {
    if (this._lazyInstantiated || !this._lazyBundle) return;
    this._lazyInstantiated = true;
    const { stdModule, mods } = this._lazyBundle;
    const hostBridge = {
      onLog: (m) => this._log(m),
      handleWireV2Host: (modId, op, req) => {
        if (this._engineBridge?.handleWireV2Host) {
          return this._engineBridge.handleWireV2Host(modId, op, req);
        }
        return { status: -2, bytes: null };
      },
      handleHorizonHost: (modId, op, req) => {
        if (this._engineBridge?.handleHorizonHost) {
          return this._engineBridge.handleHorizonHost(modId, op, req);
        }
        return new Uint8Array(0);
      },
      handleSunriseHost: (modId, callName, req) => {
        if (this._engineBridge?.handleSunriseHost) {
          return this._engineBridge.handleSunriseHost(modId, callName, req);
        }
        return new Uint8Array(0);
      },
    };
    for (const entry of mods) {
      try {
        let inst;
        if (entry.abiKind === 'wire-v2') {
          inst = instantiateWireV2Mod(entry.modModule || entry.wasmBytes, entry.meta, hostBridge);
          inst.abiTag = entry.abiTag || inst.layoutHash || 'wire-v2';
          if (Array.isArray(entry.hooks) && entry.hooks.length) inst.hooks = entry.hooks.slice();
          if (Array.isArray(entry.hookNames) && entry.hookNames.length) {
            inst.hookNames = new Set(entry.hookNames);
          }
          if (Array.isArray(entry.horizonHooks) && entry.horizonHooks.length) {
            inst.horizonHooks = new Set(entry.horizonHooks);
          }
        } else {
          if (!stdModule) {
            throw new Error('缺少 Horizon v1 标准库模块 (stdModule)');
          }
          inst = instantiateWasmMod(stdModule, entry.modModule || entry.wasmBytes, entry.meta, hostBridge);
          inst.abiKind = entry.abiKind || inst.abiKind;
          inst.abiTag = entry.abiTag || 'c11fdac8';
          if (Array.isArray(entry.hooks) && entry.hooks.length) inst.hooks = entry.hooks.slice();
          inst.hookNames = new Set(Array.isArray(entry.hookNames) ? entry.hookNames : ['register']);
          if (entry.hookNameToOp && typeof entry.hookNameToOp === 'object') {
            inst.hookNameToOp = new Map(Object.entries(entry.hookNameToOp));
          } else if (inst.abiKind === 'horizon-v1') {
            inst.hookNameToOp = probeHorizonHookTable(inst.modInstance, inst.memory);
          }
          inst.horizonHooks = new Set(Array.isArray(entry.horizonHooks) ? entry.horizonHooks : [1]);
        }
        this._mods.set(entry.meta.id, inst);

        this._log(`[wasm-mods][worker] ✓ 延迟链接 ${entry.meta.id} (${inst.abiKind})`);
        const rtrace = this._registerTraces.get(entry.meta.id);
        if (rtrace && !inst._registerReplayed) {
          this._replayRegisterOnInstance(inst, rtrace);
        }
      } catch (e) {
        this._log(`[wasm-mods][worker] ✗ 延迟链接 ${entry.meta?.id || '?'} 失败：${e?.message || e}`);
      }
    }
  }

  setActiveMod(modId) {
    this._activeModId = modId || null;
  }

  hasLinkedMod(modId) {
    if (!modId) return false;
    if (this._mods.has(modId)) return true;
    if (this._lazyBundle && Array.isArray(this._lazyBundle.mods)) {
      return this._lazyBundle.mods.some((entry) => entry && (entry.id || entry.meta?.id) === modId);
    }
    return false;
  }

  hasHook(hookId) {
    const id = hookId | 0;
    if (id === 674) this._engineCallsRenderGuiPostWire = true;
    const hookName = CANONICAL_ID_TO_HOOK_NAME[id] || null;
    const target = this._activeModId || null;
    if (this._mods.size === 0 && this._lazyBundle && !this._lazyInstantiated) {
      for (const entry of this._lazyBundle.mods) {
        const eid = entry.id || entry.meta?.id;
        if (target && eid !== target) continue;
        if (entry.abiKind === 'wire-v2') {
          if (Array.isArray(entry.horizonHooks) && entry.horizonHooks.includes(id)) return true;
          if (hookName && Array.isArray(entry.hookNames) && entry.hookNames.includes(hookName)) return true;
          continue;
        }
        if (entry.abiKind !== 'horizon-v1') continue;
        if (hookName && Array.isArray(entry.hookNames)) {
          const alts = HOOK_NAME_ALIASES[hookName] || [hookName];
          if (alts.some((n) => entry.hookNames.includes(n))) return true;
        }
        if (!hookName && Array.isArray(entry.horizonHooks) && entry.horizonHooks.includes(id)) return true;
      }
      return false;
    }
    for (const inst of this._mods.values()) {
      if (target && inst.id !== target) continue;
      if (inst.poisoned) continue;
      if (inst.abiKind === 'wire-v2') {
        if (inst.horizonHooks && inst.horizonHooks.has(id)) return true;
        if (hookName && inst.hookNames && inst.hookNames.has(hookName)) return true;
        continue;
      }
      if (inst.abiKind !== 'horizon-v1') continue;
      if (hookName && inst.hookNames) {
        const alts = HOOK_NAME_ALIASES[hookName] || [hookName];
        if (alts.some((n) => inst.hookNames.has(n))) return true;
      }
      if (!hookName && inst.horizonHooks && inst.horizonHooks.has(id)) return true;
    }
    return false;
  }

  callHookByName(hookName, reqBytes) {
    this._ensureWorkerInstantiated();
    const target = this._activeModId || null;
    let lastReply = null;
    let canonicalId = null;
    for (const [cid, cname] of Object.entries(CANONICAL_ID_TO_HOOK_NAME)) {
      if (cname === hookName) { canonicalId = Number(cid) | 0; break; }
    }
    for (const inst of this._mods.values()) {
      if (target && inst.id !== target) continue;
      if (inst.poisoned) continue;
      if (inst.abiKind === 'wire-v2') {
        if (canonicalId === null) continue;
        if (inst.horizonHooks && !inst.horizonHooks.has(canonicalId)) continue;
        const reply = inst.callHook(canonicalId, reqBytes);
        if (reply !== null) lastReply = reply;
        continue;
      }
      if (inst.abiKind !== 'horizon-v1') continue;
      const alts = HOOK_NAME_ALIASES[hookName] || [hookName];
      const matchedName = inst.hookNames ? alts.find((n) => inst.hookNames.has(n)) : hookName;
      if (!matchedName) continue;
      const op = VERIFIED_HORIZON_V1_OP[matchedName] ?? FALLBACK_HOOK_NAME_TO_OP[matchedName];
      if (op === undefined) continue;
      const reply = inst.callHook(op, reqBytes);
      if (reply !== null) lastReply = reply;
    }
    return lastReply;
  }

  callHookWire(hookId, reqBytes) {
    this._ensureWorkerInstantiated();
    const id = hookId | 0;
    const hookName = CANONICAL_ID_TO_HOOK_NAME[id] || null;
    const target = this._activeModId || null;
    let lastReply = null;
    for (const inst of this._mods.values()) {
      if (target && inst.id !== target) continue;
      if (inst.poisoned) continue;
      if (inst.abiKind === 'wire-v2') {
        const hasId = inst.horizonHooks ? inst.horizonHooks.has(id) : false;
        const hasName = hookName && inst.hookNames ? inst.hookNames.has(hookName) : false;
        if (!hasId && !hasName) continue;
        let reply;
        if (id === 1 && !this._replayingRegister) {
          inst._registerReplayed = true;
          const rec = { modId: inst.id, abiKind: 'wire-v2', targetOp: id, reqBytes: new Uint8Array(reqBytes), replies: [] };
          this._recordingRegister = rec;
          try { reply = inst.callHook(id, reqBytes); } finally { this._recordingRegister = null; }
          this._registerTraces.set(inst.id, rec); this._log(`[wasm-mods] ✓ 已录制 ${inst.id} register (${rec.replies.length} ops)`);
          try { this._onRegisterTrace?.(rec); } catch {}
        } else {
          let v2Req = (id === 20 && (!reqBytes || reqBytes.byteLength === 0)) ? new Uint8Array(4) : reqBytes;
          if (id === 74 && v2Req && v2Req.byteLength >= 6) {
            // wasm_bridge.rs writes [modifiers:u32, repeat:u8, cancelled:u8]; wire_v2_guest_hooks reads [repeat:u8, modifiers:u32, cancelled:u8]
            const swapped = v2Req.slice();
            const n = swapped.byteLength;
            const rep = swapped[n - 2];
            swapped[n - 2] = swapped[n - 3];
            swapped[n - 3] = swapped[n - 4];
            swapped[n - 4] = swapped[n - 5];
            swapped[n - 5] = swapped[n - 6];
            swapped[n - 6] = rep;
            v2Req = swapped;
          }
          reply = inst.callHook(id, v2Req);
        }
        if (reply !== null) lastReply = reply;
        continue;
      }
      if (inst.abiKind === 'sunrise-v2') {
        if (!hookName) continue;
        if (inst.hookNames && !inst.hookNames.has(hookName)) continue;
        const reply = inst.callHook(id, reqBytes);
        if (reply !== null) lastReply = reply;
        continue;
      }
      if (inst.abiKind !== 'horizon-v1') continue;
      let matchedName = hookName;
      if (hookName && inst.hookNames) {
        const alts = HOOK_NAME_ALIASES[hookName] || [hookName];
        matchedName = alts.find((n) => inst.hookNames.has(n)) || null;
        if (!matchedName) continue;
      } else if (inst.horizonHooks && !inst.horizonHooks.has(id)) {
        continue;
      }
      const targetOp = (matchedName && VERIFIED_HORIZON_V1_OP[matchedName] !== undefined)
        ? VERIFIED_HORIZON_V1_OP[matchedName]
        : id;
      const adaptedBytes = (id === 20 && (!reqBytes || reqBytes.byteLength === 0)) ? new Uint8Array(4) : adaptHorizonV1Payload(targetOp, id, reqBytes);
      let reply;
      if (id === 1 && !this._replayingRegister) {
        inst._registerReplayed = true;
        const rec = { modId: inst.id, abiKind: 'horizon-v1', targetOp, reqBytes: new Uint8Array(adaptedBytes), replies: [] };
        this._recordingRegister = rec;
        try { reply = inst.callHook(targetOp, adaptedBytes); } finally { this._recordingRegister = null; }
        this._registerTraces.set(inst.id, rec); this._log(`[wasm-mods] ✓ 已录制 ${inst.id} register (${rec.replies.length} ops)`);
        try { this._onRegisterTrace?.(rec); } catch {}
      } else {
        reply = adaptHorizonV1Reply(targetOp, inst.callHook(targetOp, adaptedBytes), reqBytes);
      }
      if (reply !== null) lastReply = reply;
    }
    return lastReply;
  }

  count() {
    if (this._mods.size > 0) return this._mods.size;
    return this._lazyBundle?.mods?.length || 0;
  }

  list() {
    return [...this._mods.values()].map((m) => m.getSummary());
  }

  errors() {
    return Object.fromEntries(this._errors.entries());
  }

  get(id) {
    return this._mods.get(id) || null;
  }

  /**
   * 引擎侧生命周期/Tick/游戏钩子通知入口（供 sr-host.js 调用）。
   * 返回 1 表示请求取消该可取消事件，返回 0 表示继续执行。
   */
  notifyEngineHook(hookName, arg0, arg1) {
    // Immediate bridge for live WASM builds that call notify_hook('render_gui_post')
    // with ActiveScope::from_client_draw already active before calling wire hook 674.
    if (hookName === 'render_gui_post' && !this._engineCallsRenderGuiPostWire) {
      this.callHookByName('render_gui_post', new Uint8Array(0));
    }
    let cancel = 0;
    for (const mod of this._mods.values()) {
      if (mod.poisoned) continue;
      if (mod.declaredHooks && mod.declaredHooks.length > 0 && !mod.declaredHooks.includes(hookName)) {
        continue;
      }
      mod.hookCalls = (mod.hookCalls || 0) + 1;
      if (this._engineBridge?.onNotify) {
        try {
          if (this._engineBridge.onNotify(mod, hookName, arg0, arg1) === 1) cancel = 1;
        } catch (e) {
          mod.poisoned = true;
          this._log(`[wasm-mods] ✗ 模组 ${mod.id} 在钩子 ${hookName} 中异常，已隔离：${e?.message || e}`);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('sr-mod-fault', { detail: { id: mod.id, name: mod.name || mod.id, fileName: mod.fileName, phase: hookName, error: String(e?.message || e) } }));
          }
        }
      }
    }
    return cancel;
  }

  /**
   * 视口 FOV 计算钩子桥接（compute_fov）。
   */
  computeEngineFov(partial, currentDegrees) {
    let deg = currentDegrees;
    for (const mod of this._mods.values()) {
      if (mod.poisoned) continue;
      if (this._engineBridge?.onComputeFov) {
        try {
          const next = this._engineBridge.onComputeFov(mod, partial, deg);
          if (Number.isFinite(next) && next >= 1 && next <= 179) deg = next;
        } catch (e) {
          mod.poisoned = true;
          this._log(`[wasm-mods] ✗ 模组 ${mod.id} 在 compute_fov 中异常，已隔离：${e?.message || e}`);
        }
      }
    }
    return deg;
  }
}

export const wasmModManager = new WasmModManager();

if (typeof globalThis !== 'undefined') {
  globalThis.SunriseWasmMods = wasmModManager;
}
