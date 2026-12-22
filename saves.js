// Quartz Sunrise 26.3 Web — 世界存档管理系统（列表 / 立即落盘 / ZIP 导出备份 / ZIP 导入恢复 / 删除）

function fmtSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function fmtTime(ms) {
  if (!ms || ms <= 0) return '未知';
  try {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '未知';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch { return '未知'; }
}

function toast(msg) {
  if (window.SRShell && typeof window.SRShell.toast === 'function') window.SRShell.toast(msg);
  else console.log('[存档]', msg);
}

// ---------------------------------------------------------------- 纯 JS CRC32 + ZIP 打包（Store 模式，零外部依赖）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(ms) {
  const d = new Date(ms || Date.now());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

function buildZipBlob(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBytes = enc.encode(ent.name);
    const data = ent.data instanceof Uint8Array ? ent.data : new Uint8Array(ent.data);
    const crc = crc32(data);
    const { time, date } = dosTimeDate(ent.mtime);

    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    ldv.setUint16(8, 0, true);      // Store
    ldv.setUint16(10, time, true);
    ldv.setUint16(12, date, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, data.length, true);
    ldv.setUint32(22, data.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, time, true);
    cdv.setUint16(14, date, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, data.length, true);
    cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + data.length;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}

// ---------------------------------------------------------------- 纯 JS ZIP 解包（支持 Store + Deflate-raw）
async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持 DecompressionStream，请导入未压缩的 ZIP 或更新浏览器');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writeP = writer.write(bytes).then(() => writer.close());
  const out = await new Response(ds.readable).arrayBuffer();
  await writeP;
  return new Uint8Array(out);
}

async function parseZipEntries(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // 倒序查找 EOCD (0x06054b50)
  let eocdOff = -1;
  const minOff = Math.max(0, u8.length - 65557);
  for (let i = u8.length - 22; i >= minOff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocdOff = i; break; }
  }
  if (eocdOff < 0) throw new Error('无效的 ZIP 文件（未找到中央目录）');

  const count = dv.getUint16(eocdOff + 10, true);
  const cdOff = dv.getUint32(eocdOff + 16, true);
  const dec = new TextDecoder('utf-8');
  const entries = [];
  let p = cdOff;

  for (let i = 0; i < count && p + 46 <= u8.length; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const rawName = dec.decode(u8.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith('/') || rawName.startsWith('__MACOSX/') || rawName.includes('/.DS_Store')) continue;
    if (localOff + 30 > u8.length || dv.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const compSlice = u8.subarray(dataOff, dataOff + compSize);

    let data;
    if (method === 0) {
      data = compSlice.slice();
    } else if (method === 8) {
      data = await inflateRaw(compSlice);
    } else {
      throw new Error(`暂不支持 ZIP 压缩方式 ${method}（仅支持 Store/Deflate）`);
    }
    entries.push({ name: rawName, data });
  }
  return entries;
}

// ---------------------------------------------------------------- UI 渲染与交互
async function refreshSavesUI() {
  const api = window.SRSaves;
  const listEl = document.getElementById('saves-world-list');
  const statsEl = document.getElementById('saves-stats-bar');
  const navBadge = document.getElementById('nav-saves-count');
  const saveNowBtn = document.getElementById('saves-persist-now-btn');
  if (!api || !listEl) return;

  try {
    const [stats, worlds] = await Promise.all([api.getStats(), api.listWorlds()]);
    if (navBadge) navBadge.textContent = String(worlds.length);
    if (saveNowBtn) {
      saveNowBtn.disabled = !stats.running;
      saveNowBtn.title = stats.running ? '立即将内存中的 VFS 存档写入 IndexedDB' : '仅在游戏运行中可手动触发落盘';
    }
    if (statsEl) {
      const srcLabel = stats.source === 'live' ? '实时内存 VFS' : (stats.source === 'idb' ? '本地 IndexedDB' : '尚无持久化数据');
      const lastStr = stats.lastSavedAt ? fmtTime(stats.lastSavedAt) : '本次尚未写入';
      statsEl.innerHTML = `
        <span class="qz-badge info">数据源：${srcLabel}</span>
        <span class="qz-badge ok">世界数：${worlds.length}</span>
        <span class="qz-badge dim">本地存档包：${fmtSize(stats.idbBytes)}（${stats.totalFiles} 个文件）</span>
        <span class="qz-badge dim">最近落盘：${lastStr}</span>
      `;
    }

    listEl.innerHTML = '';
    if (worlds.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'qz-muted';
      empty.style.cssText = 'padding:24px 12px;text-align:center;line-height:1.8';
      empty.textContent = '暂无世界存档。在游戏内创建单人世界后会自动落盘，或点击右上角「导入 .zip 存档」恢复 PC/备份世界。';
      listEl.append(empty);
      return;
    }

    for (const w of worlds) {
      const card = document.createElement('div');
      card.className = 'qz-acc-item';
      card.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap';

      const left = document.createElement('div');
      left.style.cssText = 'flex:1;min-width:180px';
      const titleRow = document.createElement('div');
      titleRow.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
      const nameEl = document.createElement('span');
      nameEl.style.cssText = 'font-weight:700;font-size:15px';
      nameEl.textContent = `🌍 ${w.name}`;
      titleRow.append(nameEl);
      if (w.hasLevelDat) {
        const ok = document.createElement('span');
        ok.className = 'qz-badge ok';
        ok.textContent = 'level.dat 完整';
        titleRow.append(ok);
      } else {
        const warn = document.createElement('span');
        warn.className = 'qz-badge dim';
        warn.textContent = '无 level.dat';
        titleRow.append(warn);
      }

      const meta = document.createElement('div');
      meta.className = 'qz-muted';
      meta.style.cssText = 'font-size:12px;margin-top:4px';
      meta.textContent = `${w.fileCount} 个文件 · ${fmtSize(w.totalBytes)} · 更新时间：${fmtTime(w.mtime)}`;
      left.append(titleRow, meta);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'qz-btn sm';
      exportBtn.textContent = '导出 .zip';
      exportBtn.addEventListener('click', async () => {
        exportBtn.disabled = true;
        exportBtn.textContent = '打包中…';
        try {
          const files = await api.getWorldFiles(w.name);
          if (!files.length) { toast('该世界没有可导出的文件'); return; }
          const zipEntries = files.map((f) => ({ name: `${w.name}/${f.relPath}`, data: f.data, mtime: f.mtime }));
          const blob = buildZipBlob(zipEntries);
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `${w.name}.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
          toast(`已导出「${w.name}.zip」（${fmtSize(blob.size)}）`);
        } catch (e) {
          toast(`导出失败：${(e && e.message) || e}`);
        } finally {
          exportBtn.disabled = false;
          exportBtn.textContent = '导出 .zip';
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'qz-btn sm danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`确定要永久删除世界「${w.name}」（${w.fileCount} 个文件，${fmtSize(w.totalBytes)}）吗？此操作不可撤销。`)) return;
        try {
          await api.deleteWorld(w.name);
          toast(api.isGameRunning()
            ? `已从本地存档删除「${w.name}」（若游戏正在运行，请刷新页面生效）`
            : `已删除世界「${w.name}」`);
          await refreshSavesUI();
        } catch (e) {
          toast(`删除失败：${(e && e.message) || e}`);
        }
      });

      actions.append(exportBtn, delBtn);
      card.append(left, actions);
      listEl.append(card);
    }
  } catch (e) {
    listEl.innerHTML = `<div class="qz-muted" style="padding:16px">读取存档列表失败：${String((e && e.message) || e)}</div>`;
  }
}

async function handleImportZipFile(file) {
  const api = window.SRSaves;
  if (!api || !file) return;
  const statusEl = document.getElementById('saves-import-status');
  if (statusEl) statusEl.textContent = `正在解析 ${file.name}…`;
  try {
    const buf = await file.arrayBuffer();
    const rawEntries = await parseZipEntries(buf);
    if (!rawEntries.length) throw new Error('ZIP 中未找到任何文件');

    // 自动探测 level.dat 所在层级：支持根目录直接放 level.dat，也支持嵌套一层 <worldName>/level.dat
    let worldName = file.name.replace(/\.zip$/i, '').trim() || 'ImportedWorld';
    let stripPrefix = '';
    const levelHit = rawEntries.find((e) => e.name === 'level.dat' || e.name.endsWith('/level.dat'));
    if (levelHit && levelHit.name.includes('/')) {
      const idx = levelHit.name.lastIndexOf('/');
      stripPrefix = levelHit.name.slice(0, idx + 1);
      const folderPart = stripPrefix.replace(/\/+$/, '').split('/').pop();
      if (folderPart) worldName = folderPart;
    } else if (!levelHit) {
      // 如果所有文件共享同一个顶层目录，则剥离该顶层目录作为世界名
      const firstSegs = new Set(rawEntries.map((e) => e.name.split('/')[0]));
      if (firstSegs.size === 1 && rawEntries.every((e) => e.name.includes('/'))) {
        const only = Array.from(firstSegs)[0];
        stripPrefix = only + '/';
        worldName = only;
      }
    }

    const mapped = [];
    for (const e of rawEntries) {
      if (stripPrefix && !e.name.startsWith(stripPrefix)) continue;
      const relPath = stripPrefix ? e.name.slice(stripPrefix.length) : e.name;
      if (!relPath) continue;
      mapped.push({ relPath, data: e.data, mtime: Date.now() });
    }
    if (!mapped.length) throw new Error('未能提取有效世界文件');

    const res = await api.importWorldFiles(worldName, mapped);
    if (statusEl) statusEl.textContent = `已导入世界「${res.name}」（${res.fileCount} 个文件）`;
    toast(`世界「${res.name}」导入成功！`);
    await refreshSavesUI();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (statusEl) statusEl.textContent = `导入失败：${msg}`;
    toast(`导入失败：${msg}`);
  }
}

function initSavesUI() {
  document.getElementById('saves-refresh-btn')?.addEventListener('click', () => refreshSavesUI());
  document.getElementById('saves-persist-now-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('saves-persist-now-btn');
    if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }
    try {
      const r = await window.SRSaves?.saveNow?.();
      if (r && r.ok) toast(`存档已落盘（${fmtSize(r.bytes)}，${r.fileCount} 个文件）`);
      else toast(r?.error || '落盘未执行');
      await refreshSavesUI();
    } finally {
      if (btn) { btn.disabled = !window.SRSaves?.isGameRunning?.(); btn.textContent = '立即写入本地'; }
    }
  });

  const fileInput = document.getElementById('saves-import-input');
  document.getElementById('saves-import-btn')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (f) await handleImportZipFile(f);
  });

  window.addEventListener('sr-save-updated', () => {
    const sec = document.getElementById('qz-page-saves');
    if (sec && sec.classList.contains('active')) refreshSavesUI();
    else {
      window.SRSaves?.listWorlds?.().then((w) => {
        const b = document.getElementById('nav-saves-count');
        if (b) b.textContent = String(w.length);
      }).catch(() => {});
    }
  });

  // 初始刷新徽标
  setTimeout(() => {
    window.SRSaves?.listWorlds?.().then((w) => {
      const b = document.getElementById('nav-saves-count');
      if (b) b.textContent = String(w.length);
    }).catch(() => {});
  }, 600);
}

window.SRSavesUI = { refreshUI: refreshSavesUI };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSavesUI);
else initSavesUI();
