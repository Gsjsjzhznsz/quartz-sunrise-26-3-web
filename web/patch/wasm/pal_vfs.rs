//! Shared-memory VFS for wasm32-unknown-unknown (SR_WASM_PATCH).
//!
//! All state lives in ordinary Rust heap structures inside the shared linear
//! memory, so every worker (thread) sees the same filesystem. The JS shell
//! seeds it at boot through exported functions (individual files, dirs, or a
//! whole tar archive), and can dump it back out for persistence.
//!
//! Paths are absolute POSIX-style; relative paths resolve against the seeded
//! cwd. Names starting with `.sr-` are hidden from directory listings (host
//! bookkeeping files) but remain addressable directly.

#![deny(unsafe_op_in_unsafe_fn)]

use crate::collections::HashMap;
use crate::ffi::{OsStr, OsString};
use crate::io::{self, IoSlice, IoSliceMut, SeekFrom};
use crate::path::{Path, PathBuf};
use crate::sync::{Mutex, OnceLock};
use crate::sys::pal::wasm::abi;

pub struct Meta {
    pub size: u64,
    pub is_dir: bool,
    pub mtime_ms: u64,
    pub writable: bool,
}

struct Node {
    id: u64,
    is_dir: bool,
    parent_path: PathBuf,
    name: OsString,
    data: Option<Vec<u8>>,
    mtime_ms: u64,
    writable: bool,
}

struct Fd {
    id: u64,
    pos: u64,
    read: bool,
    write: bool,
    append: bool,
}

pub(crate) struct Fs {
    nodes: HashMap<u64, Node>,
    by_path: HashMap<PathBuf, u64>,
    // SR_R20C: 父目录 → 子代 id 索引。list_dir 旧实现遍历整个 by_path（12 万+
    // 条目）逐条 parent() 过滤——O(全部文件) 且全程持 FS 锁；而引擎每秒轮询
    // resourcepacks（多线程常年停在 list_dir 里）——恒定 CPU/锁搅动，手机启动
    // 被拖慢数分钟，也是楔死线程集体冻在 list_dir 里的温床。索引后 O(子代数)。
    by_parent: HashMap<PathBuf, Vec<u64>>,
    fds: Vec<Option<Fd>>,
    next_id: u64,
}

impl Fs {
    fn empty() -> Fs {
        Fs {
            nodes: HashMap::new(),
            by_path: HashMap::new(),
            by_parent: HashMap::new(),
            fds: Vec::new(),
            next_id: 1,
        }
    }

    /// 唯一插入口：by_path + by_parent 同步维护。
    fn idx_insert(&mut self, path: &Path, id: u64) {
        let parent = parent_of(path);
        if let Some(old_id) = self.by_path.insert(path.to_path_buf(), id) {
            if let Some(v) = self.by_parent.get_mut(&parent) {
                v.retain(|&x| x != old_id);
            }
        }
        let v = self.by_parent.entry(parent).or_default();
        if !v.contains(&id) {
            v.push(id);
        }
    }

    /// 唯一删除口：返回被移除的 id（若存在）。
    fn idx_remove(&mut self, path: &Path) -> Option<u64> {
        let id = self.by_path.remove(path)?;
        if let Some(v) = self.by_parent.get_mut(&parent_of(path)) {
            v.retain(|&x| x != id);
        }
        Some(id)
    }
}

static FS: OnceLock<Mutex<Fs>> = OnceLock::new();

// SR_R18: 相位守卫——lock() 期间线程相位 = PH_FS_WAIT(等锁)/PH_FS_HOLD(持锁)，
// 释放后恢复。Deref/DerefMut 让既有 24 处 `let fs = lock()` 调用点零改动。
// 每次 lock 完成即 fs 计数 +1（活着 = 计数前进；冻结 = 计数停走 + 相位点名）。
pub(crate) struct FsGuard {
    inner: Option<crate::sync::MutexGuard<'static, Fs>>,
    tid: u32,
    before: u32,
}

impl core::ops::Deref for FsGuard {
    type Target = Fs;
    fn deref(&self) -> &Fs {
        self.inner.as_ref().expect("FsGuard inner gone")
    }
}

impl core::ops::DerefMut for FsGuard {
    fn deref_mut(&mut self) -> &mut Fs {
        self.inner.as_mut().expect("FsGuard inner gone")
    }
}

impl Drop for FsGuard {
    fn drop(&mut self) {
        let g = self.inner.take();
        drop(g); // 先真正释放互斥，再把相位还原到进锁前
        abi::phase_restore_to(self.tid, self.before);
        abi::fs_op_done(self.tid);
    }
}

fn lock() -> FsGuard {
    let tid = abi::current_tid();
    let before = abi::phase_enter(tid, abi::PH_FS_WAIT);
    let g = FS.get_or_init(|| Mutex::new(Fs::empty()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    abi::phase_set(tid, abi::PH_FS_HOLD);
    FsGuard { inner: Some(g), tid, before }
}

// SR_R20B: VFS 操作遥测守卫——入口写 [操作码, 路径哈希] 进 sr_op_table，
// 作用域结束清零。所有 op 函数在顶部挂 `let _op = op_guard(OP_*, &path);`
// 即可（早退/问号传播全由 drop 覆盖）。
macro_rules! op_codes {
    ($($name:ident = $val:literal),+ $(,)?) => {
        $(pub(crate) const $name: u32 = $val;)+
    };
}
op_codes! {
    OP_OPEN = 1, OP_READ = 2, OP_WRITE = 3, OP_SEEK = 4, OP_CLOSE = 5,
    OP_DUP = 6, OP_FD_META = 7, OP_COPY = 8, OP_LIST_DIR = 9, OP_TRUNC = 10,
    OP_UNLINK = 11, OP_RENAME = 12, OP_MKDIR = 13, OP_RMDIR = 14, OP_EXISTS = 15,
    OP_CANON = 16, OP_LOOKUP = 17, OP_VALIDATE = 18, OP_SEED_FILE = 19,
    OP_SEED_DIR = 20, OP_SEED_SEALED = 21, OP_DUMP = 22,
}

struct OpGuard {
    tid: u32,
}
impl Drop for OpGuard {
    fn drop(&mut self) {
        abi::op_trace(self.tid, 0, 0, false);
    }
}

fn path_hash(p: &Path) -> u32 {
    // FNV-1a 32：无分配，只为远程诊断点名路径
    let mut h: u32 = 0x811c_9dc5;
    for b in p.as_os_str().as_encoded_bytes() {
        h ^= *b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

fn op_guard(code: u32, p: &Path) -> OpGuard {
    let tid = abi::current_tid();
    abi::op_trace(tid, code, path_hash(p), true);
    OpGuard { tid }
}

// fd 类操作没有路径：把 fd 编进哈希列（低 16 位 fd，高位 0x FD00 标记）
fn op_guard_fd(code: u32, fd: u32) -> OpGuard {
    let tid = abi::current_tid();
    abi::op_trace(tid, code, 0xFD00_0000 | (fd & 0xFFFF), true);
    OpGuard { tid }
}

fn now_ms() -> u64 {
    let v = abi::epoch_ms();
    if v.is_finite() && v > 0.0 { v as u64 } else { 0 }
}

// ---------------------------------------------------------------------------
// Path handling
// ---------------------------------------------------------------------------

fn normalize(p: &Path) -> PathBuf {
    let s = p.as_os_str().to_string_lossy();
    let absolute = s.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        PathBuf::from("/")
    } else {
        let mut out = String::new();
        if !absolute {
            // relative paths resolve against the seeded cwd
            let cwd = abi::getcwd().to_string_lossy().into_owned();
            if !cwd.starts_with('/') {
                out.push('/');
            }
            out.push_str(cwd.trim_end_matches('/'));
        }
        for part in parts {
            out.push('/');
            out.push_str(part);
        }
        PathBuf::from(out)
    }
}

fn parent_of(p: &Path) -> PathBuf {
    let s = p.as_os_str().to_string_lossy();
    match s.rfind('/') {
        Some(0) => PathBuf::from("/"),
        Some(i) => PathBuf::from(&s[..i]),
        None => PathBuf::from("."),
    }
}

fn last_name(p: &Path) -> OsString {
    p.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| OsString::from("/"))
}

fn is_hidden(name: &OsStr) -> bool {
    name.to_string_lossy().starts_with(".sr-")
}

// ---------------------------------------------------------------------------
// Core operations (all take the FS lock)
// ---------------------------------------------------------------------------

pub fn lookup_meta(p: &Path) -> io::Result<Meta> {
    let _op = op_guard(OP_LOOKUP, p);
    let path = normalize(p);
    let fs = lock();
    let id = fs.by_path.get(&path).copied().ok_or_else(|| not_found(&path))?;
    let n = &fs.nodes[&id];
    Ok(Meta {
        size: n.data.as_ref().map(|d| d.len() as u64).unwrap_or(0),
        is_dir: n.is_dir,
        mtime_ms: n.mtime_ms,
        writable: n.writable,
    })
}

fn not_found(p: &Path) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("{}: no such file or directory", p.display()))
}

fn exists_err(p: &Path) -> io::Error {
    io::Error::new(io::ErrorKind::AlreadyExists, format!("{}: file exists", p.display()))
}

fn ensure_parent_dir(fs: &Fs, path: &Path) -> io::Result<()> {
    let parent = parent_of(path);
    match fs.by_path.get(&parent) {
        Some(id) if fs.nodes[id].is_dir => Ok(()),
        _ => Err(not_found(&parent)),
    }
}

fn mkdir_chain(fs: &mut Fs, path: &Path, writable: bool) -> io::Result<()> {
    // create every missing component; existing components must be dirs
    let mut acc = PathBuf::from("/");
    for seg in path.components().skip(1) {
        acc.push(seg.as_os_str());
        if let Some(id) = fs.by_path.get(&acc).copied() {
            if !fs.nodes[&id].is_dir {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!("{}: not a directory", acc.display()),
                ));
            }
        } else {
            let id = fs.next_id;
            fs.next_id += 1;
            let parent = parent_of(&acc);
            let name = last_name(&acc);
            fs.nodes.insert(id, Node {
                id,
                is_dir: true,
                parent_path: parent,
                name,
                data: None,
                mtime_ms: now_ms(),
                writable,
            });
            fs.idx_insert(&acc, id);
        }
    }
    Ok(())
}

pub fn mkdir(p: &Path) -> io::Result<()> {
    let _op = op_guard(OP_MKDIR, p);
    let path = normalize(p);
    if path == PathBuf::from("/") {
        return Err(exists_err(&path));
    }
    let mut fs = lock();
    ensure_parent_dir(&fs, &path)?;
    if fs.by_path.contains_key(&path) {
        return Err(exists_err(&path));
    }
    let id = fs.next_id;
    fs.next_id += 1;
    let parent = parent_of(&path);
    let name = last_name(&path);
    fs.nodes.insert(id, Node {
        id,
        is_dir: true,
        parent_path: parent,
        name,
        data: None,
        mtime_ms: now_ms(),
        writable: true,
    });
    fs.idx_insert(&path, id);
    Ok(())
}

pub fn rmdir(p: &Path) -> io::Result<()> {
    let _op = op_guard(OP_RMDIR, p);
    let path = normalize(p);
    let mut fs = lock();
    let id = fs.by_path.get(&path).copied().ok_or_else(|| not_found(&path))?;
    if !fs.nodes[&id].is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{}: not a directory", path.display()),
        ));
    }
    let empty = fs.by_path.keys().all(|k| k.parent().map(|p| p != path.as_path()).unwrap_or(true));
    if !empty {
        return Err(io::Error::new(
            io::ErrorKind::DirectoryNotEmpty,
            format!("{}: directory not empty", path.display()),
        ));
    }
    fs.nodes.remove(&id);
    let _ = fs.idx_remove(&path);
    Ok(())
}

pub fn unlink(p: &Path) -> io::Result<()> {
    let _op = op_guard(OP_UNLINK, p);
    let path = normalize(p);
    let mut fs = lock();
    let id = fs.by_path.get(&path).copied().ok_or_else(|| not_found(&path))?;
    if fs.nodes[&id].is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{}: is a directory", path.display()),
        ));
    }
    fs.nodes.remove(&id);
    let _ = fs.idx_remove(&path);
    Ok(())
}

pub fn rename(old: &Path, new: &Path, fail_if_exists: bool) -> io::Result<()> {
    let _op = op_guard(OP_RENAME, old);
    let from = normalize(old);
    let to = normalize(new);
    let mut fs = lock();
    let id = fs.by_path.get(&from).copied().ok_or_else(|| not_found(&from))?;
    if fs.by_path.contains_key(&to) {
        if fail_if_exists {
            return Err(exists_err(&to));
        }
        let to_id = fs.by_path[&to];
        if fs.nodes[&to_id].is_dir {
            let nonempty = fs.by_path.keys().any(|k| k.parent().map(|p| p == to.as_path()).unwrap_or(false));
            if nonempty {
                return Err(io::Error::new(
                    io::ErrorKind::DirectoryNotEmpty,
                    format!("{}: directory not empty", to.display()),
                ));
            }
            fs.nodes.remove(&to_id);
        } else if fs.nodes[&id].is_dir {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cannot overwrite a file with a directory",
            ));
        } else {
            fs.nodes.remove(&to_id);
        }
        let _ = fs.idx_remove(&to);
    }
    let is_dir = fs.nodes[&id].is_dir;
    // rebuild descendant paths if we're moving a directory
    let moved: Vec<(PathBuf, u64)> = if is_dir {
        let prefix = format!("{}/", from.as_os_str().to_string_lossy());
        let mut v = Vec::new();
        for (k, nid) in fs.by_path.iter() {
            let ks = k.as_os_str().to_string_lossy();
            if ks.starts_with(&prefix) {
                v.push((k.clone(), *nid));
            }
        }
        v
    } else {
        Vec::new()
    };
    let _ = fs.idx_remove(&from);
    fs.idx_insert(&to, id);
    let parent = parent_of(&to);
    let name = last_name(&to);
    let node = fs.nodes.get_mut(&id).unwrap();
    node.parent_path = parent;
    node.name = name;
    node.mtime_ms = now_ms();
    for (oldp, nid) in moved {
        let olds = oldp.as_os_str().to_string_lossy().into_owned();
        let rest = &olds[from.as_os_str().to_string_lossy().len()..];
        let newp = format!("{}{}", to.as_os_str().to_string_lossy(), rest);
        let _ = fs.idx_remove(&oldp);
        fs.idx_insert(Path::new(&newp), nid);
    }
    let _ = is_dir;
    Ok(())
}

pub fn exists(p: &Path) -> io::Result<bool> {
    let _op = op_guard(OP_EXISTS, p);
    let path = normalize(p);
    let fs = lock();
    Ok(fs.by_path.contains_key(&path))
}

pub fn canonicalize(p: &Path) -> io::Result<PathBuf> {
    let _op = op_guard(OP_CANON, p);
    let path = normalize(p);
    let fs = lock();
    if fs.by_path.contains_key(&path) {
        Ok(path)
    } else {
        Err(not_found(&path))
    }
}

pub fn validate_dir(p: &Path) -> io::Result<()> {
    let _op = op_guard(OP_VALIDATE, p);
    let path = normalize(p);
    let fs = lock();
    match fs.by_path.get(&path) {
        Some(id) if fs.nodes[id].is_dir => Ok(()),
        Some(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{}: not a directory", path.display()),
        )),
        None => Err(not_found(&path)),
    }
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

pub struct OpenSpec {
    pub read: bool,
    pub write: bool,
    pub append: bool,
    pub truncate: bool,
    pub create: bool,
    pub create_new: bool,
}

crate::thread_local! {
    static OPEN_N: crate::cell::Cell<u32> = crate::cell::Cell::new(0);
}

// SR_R20: VFS 符号链接标记（"SR-LNK1\0" + 绝对目标路径）。mod-content overlay
// 在 wasm 上写这种 ~60 字节标记文件代替整树拷贝（桌面端是 symlink，wasm 的
// hard_link 不受支持、fs::copy 会把 171MB/7.5 万文件整个复制进 VFS——D4 卡死
// 触发点 + SRVD 转储体积翻倍）。open 时在这里跟随跳转，读路径零改动。
pub(crate) const LINK_MAGIC: &[u8] = b"SR-LNK1\x00";

fn link_target(data: &[u8]) -> Option<&str> {
    let rest = data.strip_prefix(LINK_MAGIC)?;
    // std 内部不能用 `std::` 前缀：build-std 编译 std 自身时 crate 名是 `core`。
    core::str::from_utf8(rest).ok().filter(|s| !s.is_empty())
}

pub fn open(p: &Path, spec: &OpenSpec) -> io::Result<u32> {
    let _op = op_guard(OP_OPEN, p);
    let n = OPEN_N.with(|c| {
        let v = c.get() + 1;
        c.set(v);
        v
    });
    if n <= 2 {
        crate::sys::pal::wasm::abi::spawn_trace(&format!(
            "[wasm-vfs] open enter n={n} {}\n",
            p.display()
        ));
    }
    let path = normalize(p);
    if n <= 2 {
        crate::sys::pal::wasm::abi::spawn_trace("[wasm-vfs] normalize done, lock next\n");
    }
    let mut fs = lock();
    if n <= 2 {
        crate::sys::pal::wasm::abi::spawn_trace("[wasm-vfs] lock acquired\n");
    }
    // SR_R20: 先解析到真实 id（跟随链接标记，最多 4 跳；POSIX 语义——读写
    // 都穿透标记文件，create_new 的已存在检查在跟随前完成）。
    let mut resolved = match fs.by_path.get(&path).copied() {
        Some(id) => {
            if spec.create_new {
                return Err(exists_err(&path));
            }
            Some(id)
        }
        None => None,
    };
    let existed = resolved.is_some();
    let mut hops: u8 = 0;
    while let Some(id) = resolved {
        let node = &fs.nodes[&id];
        let target = node.data.as_deref().and_then(link_target);
        match target {
            Some(t) if hops < 4 => {
                let tpath = normalize(Path::new(t));
                resolved = fs.by_path.get(&tpath).copied();
                if resolved.is_none() {
                    return Err(not_found(&tpath));
                }
                hops += 1;
            }
            _ => break,
        }
    }
    let (id, is_dir, writable) = match resolved {
        Some(id) => {
            let n = &fs.nodes[&id];
            (id, n.is_dir, n.writable)
        }
        None => {
            if !spec.create && !spec.create_new {
                if n <= 2 {
                    crate::sys::pal::wasm::abi::spawn_trace("[wasm-vfs] not found\n");
                }
                return Err(not_found(&path));
            }
            ensure_parent_dir(&fs, &path)?;
            let id = fs.next_id;
            fs.next_id += 1;
            let parent = parent_of(&path);
            let name = last_name(&path);
            fs.nodes.insert(id, Node {
                id,
                is_dir: false,
                parent_path: parent,
                name,
                data: Some(Vec::new()),
                mtime_ms: now_ms(),
                writable: true,
            });
            fs.idx_insert(&path, id);
            (id, false, true)
        }
    };
    let _ = existed;
    let want_write = spec.write || spec.append;
    if is_dir && want_write {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "cannot write to a directory"));
    }
    if existed && want_write && !writable {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "read-only file"));
    }
    if spec.truncate && want_write && !is_dir {
        if let Some(d) = fs.nodes.get_mut(&id).and_then(|n| n.data.as_mut()) {
            d.clear();
        }
    }
    // allocate fd
    if fs.fds.is_empty() {
        fs.fds = vec![None, None, None]; // 0/1/2 reserved
    }
    let fd = match (3u32..u32::MAX).find(|i| {
        let idx = *i as usize;
        fs.fds.get(idx).map(|s| s.is_none()).unwrap_or(true)
    }) {
        Some(f) => f as usize,
        None => {
            return Err(io::Error::new(io::ErrorKind::OutOfMemory, "too many open files"));
        }
    };
    let pos = if spec.append {
        fs.nodes[&id].data.as_ref().map(|d| d.len() as u64).unwrap_or(0)
    } else {
        0
    };
    if fs.fds.len() <= fd {
        fs.fds.resize_with(fd + 1, || None);
    }
    fs.fds[fd] = Some(Fd { id, pos, read: spec.read, write: want_write, append: spec.append });
    if n <= 2 {
        crate::sys::pal::wasm::abi::spawn_trace("[wasm-vfs] open done\n");
    }
    Ok(fd as u32)
}

fn take_fd(fs: &mut Fs, fd: u32) -> io::Result<&mut Fd> {
    fs.fds
        .get_mut(fd as usize)
        .and_then(|s| s.as_mut())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad file descriptor"))
}

pub fn read(fd: u32, buf: &mut [u8]) -> io::Result<usize> {
    let _op = op_guard_fd(OP_READ, fd);
    let mut fs = lock();
    let (id, pos) = {
        let fdp = take_fd(&mut fs, fd)?;
        if !fdp.read {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "not open for reading"));
        }
        (fdp.id, fdp.pos as usize)
    };
    let node = fs.nodes.get(&id).ok_or_else(|| not_found(Path::new("<deleted>")))?;
    if node.is_dir {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "is a directory"));
    }
    let data = node.data.as_deref().unwrap_or(&[]);
    if pos >= data.len() {
        return Ok(0);
    }
    let n = (data.len() - pos).min(buf.len());
    buf[..n].copy_from_slice(&data[pos..pos + n]);
    drop(node);
    let fdp = take_fd(&mut fs, fd)?;
    fdp.pos = (pos + n) as u64;
    Ok(n)
}

pub fn write(fd: u32, buf: &[u8]) -> io::Result<usize> {
    let _op = op_guard_fd(OP_WRITE, fd);
    let mut fs = lock();
    let (id, append) = {
        let fdp = take_fd(&mut fs, fd)?;
        if !fdp.write {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "not open for writing"));
        }
        (fdp.id, fdp.append)
    };
    let pos: usize = if append {
        fs.nodes[&id].data.as_ref().map(|d| d.len()).unwrap_or(0)
    } else {
        take_fd(&mut fs, fd)?.pos as usize
    };
    {
        let node = fs.nodes.get_mut(&id).ok_or_else(|| not_found(Path::new("<deleted>")))?;
        if node.is_dir {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "is a directory"));
        }
        if !node.writable {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "read-only file"));
        }
        let data = node.data.get_or_insert_with(Vec::new);
        let end = pos + buf.len();
        if pos > data.len() {
            data.resize(pos, 0);
        }
        if data.len() < end {
            data.resize(end, 0);
        }
        data[pos..end].copy_from_slice(buf);
        node.mtime_ms = now_ms();
    }
    let fdp = take_fd(&mut fs, fd)?;
    fdp.pos = (pos + buf.len()) as u64;
    Ok(buf.len())
}

pub fn write_vectored(fd: u32, bufs: &[IoSlice<'_>]) -> io::Result<usize> {
    let total: usize = bufs.iter().map(|b| b.len()).sum();
    let mut chunk = Vec::with_capacity(total);
    for b in bufs {
        chunk.extend_from_slice(b);
    }
    write(fd, &chunk)
}

pub fn read_vectored(fd: u32, bufs: &mut [IoSliceMut<'_>]) -> io::Result<usize> {
    let total: usize = bufs.iter().map(|b| b.len()).sum();
    let mut chunk = vec![0u8; total];
    let n = read(fd, &mut chunk)?;
    let mut left = n;
    for b in bufs {
        let take = left.min(b.len());
        if take == 0 {
            break;
        }
        b[..take].copy_from_slice(&chunk[n - left..n - left + take]);
        left -= take;
    }
    Ok(n - left)
}

pub fn seek(fd: u32, pos: SeekFrom) -> io::Result<u64> {
    let _op = op_guard_fd(OP_SEEK, fd);
    let mut fs = lock();
    let (id, cur) = {
        let fdp = take_fd(&mut fs, fd)?;
        (fdp.id, fdp.pos)
    };
    let len = fs.nodes[&id].data.as_ref().map(|d| d.len() as u64).unwrap_or(0);
    let new = match pos {
        SeekFrom::Start(o) => {
            if o > u64::MAX / 2 {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid seek"));
            }
            o as i128
        }
        SeekFrom::End(o) => len as i128 + o as i128,
        SeekFrom::Current(o) => cur as i128 + o as i128,
    };
    if new < 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid seek to a negative offset"));
    }
    let new = new as u64;
    let fdp = take_fd(&mut fs, fd)?;
    fdp.pos = new;
    Ok(new)
}

pub fn truncate_len(fd: u32, size: u64) -> io::Result<()> {
    let _op = op_guard_fd(OP_TRUNC, fd);
    let mut fs = lock();
    let id = take_fd(&mut fs, fd)?.id;
    let node = fs.nodes.get_mut(&id).ok_or_else(|| not_found(Path::new("<deleted>")))?;
    if node.is_dir {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "is a directory"));
    }
    if !node.writable {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "read-only file"));
    }
    let data = node.data.get_or_insert_with(Vec::new);
    data.resize(size as usize, 0);
    node.mtime_ms = now_ms();
    Ok(())
}

pub fn close(fd: u32) {
    let _op = op_guard_fd(OP_CLOSE, fd);
    let mut fs = lock();
    if let Some(s) = fs.fds.get_mut(fd as usize) {
        *s = None;
    }
}

pub fn dup(fd: u32) -> io::Result<u32> {
    let _op = op_guard_fd(OP_DUP, fd);
    let mut fs = lock();
    let src = take_fd(&mut fs, fd)?;
    let Fd { id, pos, read, write, append } = *src;
    let newfd = match (3u32..u32::MAX).find(|i| {
        let idx = *i as usize;
        fs.fds.get(idx).map(|s| s.is_none()).unwrap_or(true)
    }) {
        Some(f) => f as usize,
        None => {
            return Err(io::Error::new(io::ErrorKind::OutOfMemory, "too many open files"));
        }
    };
    if fs.fds.len() <= newfd {
        fs.fds.resize_with(newfd + 1, || None);
    }
    fs.fds[newfd] = Some(Fd { id, pos, read, write, append });
    Ok(newfd as u32)
}

pub fn fd_meta(fd: u32) -> io::Result<Meta> {
    let _op = op_guard_fd(OP_FD_META, fd);
    let fs = lock();
    let f = fs.fds.get(fd as usize).and_then(|s| s.as_ref()).ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "bad file descriptor")
    })?;
    let n = &fs.nodes[&f.id];
    Ok(Meta {
        size: n.data.as_ref().map(|d| d.len() as u64).unwrap_or(0),
        is_dir: n.is_dir,
        mtime_ms: n.mtime_ms,
        writable: n.writable,
    })
}

pub fn set_times(_p: &Path, _mt_ms: Option<u64>) -> io::Result<()> {
    Ok(())
}

pub fn readlink(_p: &Path) -> io::Result<PathBuf> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "symlinks are not supported"))
}

pub fn symlink(_orig: &Path, _link: &Path) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "symlinks are not supported"))
}

pub fn hard_link(_src: &Path, _dst: &Path) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "hard links are not supported"))
}

pub fn copy(from: &Path, to: &Path) -> io::Result<u64> {
    let _op = op_guard(OP_COPY, from);
    let src = normalize(from);
    let dst = normalize(to);
    let mut fs = lock();
    let sid = fs.by_path.get(&src).copied().ok_or_else(|| not_found(&src))?;
    if fs.nodes[&sid].is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the source path is not a regular file",
        ));
    }
    let data = fs.nodes[&sid].data.clone().unwrap_or_default();
    let did = fs.by_path.get(&dst).copied();
    let did = match did {
        Some(did) => {
            if fs.nodes[&did].is_dir {
                return Err(exists_err(&dst));
            }
            did
        }
        None => {
            ensure_parent_dir(&fs, &dst)?;
            let id = fs.next_id;
            fs.next_id += 1;
            let parent = parent_of(&dst);
            let name = last_name(&dst);
            fs.nodes.insert(id, Node {
                id,
                is_dir: false,
                parent_path: parent,
                name,
                data: Some(Vec::new()),
                mtime_ms: now_ms(),
                writable: true,
            });
            fs.idx_insert(&dst, id);
            id
        }
    };
    let len = data.len() as u64;
    let node = fs.nodes.get_mut(&did).unwrap();
    node.data = Some(data);
    node.mtime_ms = now_ms();
    Ok(len)
}

// ---------------------------------------------------------------------------
// Directory listing
// ---------------------------------------------------------------------------

pub fn list_dir(p: &Path) -> io::Result<Vec<(OsString, Meta)>> {
    let _op = op_guard(OP_LIST_DIR, p);
    let path = normalize(p);
    let fs = lock();
    let id = fs.by_path.get(&path).copied().ok_or_else(|| not_found(&path))?;
    if !fs.nodes[&id].is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{}: not a directory", path.display()),
        ));
    }
    let mut out: Vec<(OsString, Meta)> = Vec::new();
    // SR_R20C: O(子代数)——旧实现遍历整个 by_path（12 万+条目）逐条 parent()
    // 过滤且全程持 FS 锁，每秒轮询的引擎把它变成恒定搅动源。
    if let Some(kids) = fs.by_parent.get(&path) {
        for nid in kids {
            let n = &fs.nodes[nid];
            if is_hidden(&n.name) {
                continue;
            }
            out.push((
                n.name.clone(),
                Meta {
                    size: n.data.as_ref().map(|d| d.len() as u64).unwrap_or(0),
                    is_dir: n.is_dir,
                    mtime_ms: n.mtime_ms,
                    writable: n.writable,
                },
            ));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

// ---------------------------------------------------------------------------
// JS seeding exports
// ---------------------------------------------------------------------------

fn os_str_from_raw(ptr: *const u8, len: usize) -> OsString {
    let bytes = unsafe { crate::slice::from_raw_parts(ptr, len) };
    OsString::from(String::from_utf8_lossy(bytes).into_owned())
}

/// Seed one file (creates missing parent dirs; replaces existing data).
#[unsafe(export_name = "sr_vfs_seed_file")]
pub extern "C" fn sr_vfs_seed_file(pp: *const u8, plen: u32, dp: *const u8, dlen: u32) -> i32 {
    let path = normalize(Path::new(&os_str_from_raw(pp, plen as usize)));
    let _op = op_guard(OP_SEED_FILE, &path);
    let data = unsafe { crate::slice::from_raw_parts(dp, dlen as usize) }.to_vec();
    let mut fs = lock();
    if fs.by_path.contains_key(&path) {
        // replace data
        let id = fs.by_path[&path];
        if fs.nodes[&id].is_dir {
            return -1;
        }
        let node = fs.nodes.get_mut(&id).unwrap();
        node.data = Some(data);
        node.mtime_ms = now_ms();
        node.writable = true;
        return 0;
    }
    let parent = parent_of(&path);
    if mkdir_chain(&mut fs, &parent, true).is_err() {
        return -1;
    }
    let id = fs.next_id;
    fs.next_id += 1;
    let name = last_name(&path);
    fs.nodes.insert(id, Node {
        id,
        is_dir: false,
        parent_path: parent,
        name,
        data: Some(data),
        mtime_ms: now_ms(),
        writable: true,
    });
    fs.idx_insert(&path, id);
    0
}

/// Seed a directory (creates missing ancestors).
#[unsafe(export_name = "sr_vfs_seed_dir")]
pub extern "C" fn sr_vfs_seed_dir(pp: *const u8, plen: u32) -> i32 {
    let path = normalize(Path::new(&os_str_from_raw(pp, plen as usize)));
    let _op = op_guard(OP_SEED_DIR, &path);
    let mut fs = lock();
    match mkdir_chain(&mut fs, &path, true) {
        Ok(()) => 0,
        Err(_) => -1,
    }
}

/// Seed a whole (uncompressed) tar archive under `prefix`; entries are
/// read-only ("sealed") content, e.g. the boot resource pack.
#[unsafe(export_name = "sr_vfs_seed_sealed")]
pub extern "C" fn sr_vfs_seed_sealed(pp: *const u8, plen: u32, tp: *const u8, tlen: u32) -> i32 {
    let prefix = os_str_from_raw(pp, plen as usize);
    let _op = op_guard(OP_SEED_SEALED, Path::new(&prefix));
    let tar = unsafe { crate::slice::from_raw_parts(tp, tlen as usize) };
    match seed_tar(&prefix, tar) {
        Ok(()) => 0,
        Err(_) => -1,
    }
}

fn seed_tar(prefix: &OsStr, tar: &[u8]) -> io::Result<()> {
    let pfx = prefix.to_string_lossy();
    let mut long_name: Option<String> = None;
    let mut i = 0usize;
    let mut fs = lock();
    while i + 512 <= tar.len() {
        let h = &tar[i..i + 512];
        if h.iter().all(|b| *b == 0) {
            break; // end-of-archive
        }
        let octal = |field: &[u8]| -> u64 {
            let s: String = field
                .iter()
                .take_while(|b| **b != 0 && **b != b' ')
                .map(|b| *b as char)
                .collect();
            u64::from_str_radix(s.trim().trim_start_matches('0').trim(), 8)
                .unwrap_or_else(|_| u64::from_str_radix(s.trim(), 8).unwrap_or(0))
        };
        let size = octal(&h[124..136]);
        let mtime = octal(&h[136..148]);
        let typeflag = h[156];
        let data_start = i + 512;
        let data_end = data_start + size as usize;
        let blocks = (size + 511) / 512;
        let next = data_start + (blocks as usize) * 512;
        if next > tar.len() {
            break;
        }
        match typeflag {
            b'L' => {
                // GNU long name: applies to the next entry
                let bytes = &tar[data_start..data_end.min(tar.len())];
                let s: String = bytes.iter().take_while(|b| **b != 0).map(|b| *b as char).collect();
                long_name = Some(s);
            }
            b'x' | b'g' => {
                // pax header: skip
                long_name = None;
            }
            _ => {
                let mut name = match long_name.take() {
                    Some(n) => n,
                    None => {
                        let raw = &h[0..100];
                        let s: String =
                            raw.iter().take_while(|b| **b != 0).map(|b| *b as char).collect();
                        // ustar prefix field
                        let magic_ok = &h[257..262] == b"ustar";
                        if magic_ok {
                            let pf = &h[345..500];
                            let pfx: String =
                                pf.iter().take_while(|b| **b != 0).map(|b| *b as char).collect();
                            if !pfx.is_empty() {
                                format!("{pfx}/{s}")
                            } else {
                                s
                            }
                        } else {
                            s
                        }
                    }
                };
                if name.starts_with('/') {
                    name = name[1..].to_string();
                }
                if name.is_empty() {
                    i = next;
                    continue;
                }
                let full = if pfx.is_empty() || pfx == "/" {
                    format!("/{name}")
                } else {
                    format!("{}/{}", pfx.trim_end_matches('/'), name)
                };
                let path = normalize(Path::new(&full));
                let is_dir = typeflag == b'5';
                let mtime_ms = mtime.saturating_mul(1000);
                let exists_id = fs.by_path.get(&path).copied();
                if is_dir {
                    mkdir_chain(&mut fs, &path, true)?;
                    if let Some(id) = exists_id {
                        fs.nodes.get_mut(&id).unwrap().mtime_ms = mtime_ms;
                    }
                } else {
                    // ensure parent chain
                    mkdir_chain(&mut fs, &parent_of(&path), true)?;
                    let id = match exists_id {
                        Some(id) => {
                            let node = fs.nodes.get_mut(&id).unwrap();
                            node.is_dir = false;
                            node.data = Some(tar[data_start..data_end.min(tar.len())].to_vec());
                            node.mtime_ms = mtime_ms;
                            node.writable = false;
                            id
                        }
                        None => {
                            let id = fs.next_id;
                            fs.next_id += 1;
                            let parent = parent_of(&path);
                            let nm = last_name(&path);
                            fs.nodes.insert(id, Node {
                                id,
                                is_dir: false,
                                parent_path: parent,
                                name: nm,
                                data: Some(tar[data_start..data_end.min(tar.len())].to_vec()),
                                mtime_ms,
                                writable: false,
                            });
                            fs.idx_insert(&path, id);
                            id
                        }
                    };
                    let _ = id;
                }
            }
        }
        i = next;
    }
    Ok(())
}

/// Serialize the whole VFS (paths + contents) into a fresh buffer and return
/// its address. The first 4 bytes are the LE total length; JS copies the
/// payload and releases it via `sr_seed_free(ptr, total)`.
///
/// SR_R20B: sealed（writable=false，即 sr_vfs_seed_sealed 播种的 boot.tar.gz
/// 资产）不进转储——壳层每次启动重新播种（boot.tar.gz 本身就是持久源），旧转储
/// 含全部 171MB 资产：序列化全程持 FS 锁、Vec 倍增拷贝 + 末尾 ~175MB 连续分配，
/// 是分配器搅动的最大单一来源（r20 遥测实锤楔死现场全是小分配、live 仅 411M，
/// 元数据损坏类）；同时 SRVD 转储体积（IndexedDB）也翻倍浪费。引擎自写文件
/// （存档/sunrise-data.bin/mod-content 标记/mods.txt）writable=true 全保留。
#[unsafe(export_name = "sr_vfs_dump")]
pub extern "C" fn sr_vfs_dump() -> *mut u8 {
    let _op = op_guard(OP_DUMP, Path::new(""));
    let fs = lock();

    let is_cache_path = |pb: &[u8]| -> bool {
        pb.windows(16).any(|w| w == b"/.sunrise-cache/")
            || pb.ends_with(b"/.sunrise-cache")
    };

    // Pass 1: compute exact serialized byte length (skip sealed & regenerable .sunrise-cache/)
    let mut total: usize = 16; // 4B total_len + 4B "SRVD" + 4B version + 4B count
    let mut kept = 0u32;
    let mut skipped_sealed = 0u32;
    let mut skipped_cache = 0u32;
    for (path, id) in fs.by_path.iter() {
        let n = &fs.nodes[id];
        if !n.is_dir && !n.writable {
            skipped_sealed += 1;
            continue;
        }
        let pb = path.as_os_str().as_encoded_bytes();
        if is_cache_path(pb) {
            skipped_cache += 1;
            continue;
        }
        kept += 1;
        total += 1 + 4 + pb.len() + 8 + 1;
        if !n.is_dir {
            let dlen = n.data.as_ref().map_or(0, |d| d.len());
            total += 4 + dlen;
        }
    }

    // Allocate exact output buffer once (returns null on OOM instead of aborting w0)
    let Ok(layout) = crate::alloc::Layout::from_size_align(total, 16) else {
        return crate::ptr::null_mut();
    };
    let ptr = unsafe { crate::alloc::alloc(layout) };
    if ptr.is_null() {
        abi::spawn_trace(&format!(
            "[wasm-vfs] dump OOM: {kept} entries, {total} bytes (sealed={skipped_sealed}, cache={skipped_cache})\n"
        ));
        return crate::ptr::null_mut();
    }

    // Pass 2: serialize directly into `ptr` with zero intermediate Vec reallocations
    let dst = unsafe { crate::slice::from_raw_parts_mut(ptr, total) };
    let mut pos = 0usize;
    let mut push = |bytes: &[u8]| {
        dst[pos..pos + bytes.len()].copy_from_slice(bytes);
        pos += bytes.len();
    };
    push(&(total as u32).to_le_bytes());
    push(b"SRVD");
    push(&1u32.to_le_bytes());
    push(&kept.to_le_bytes());

    for (path, id) in fs.by_path.iter() {
        let n = &fs.nodes[id];
        if !n.is_dir && !n.writable {
            continue;
        }
        let pb = path.as_os_str().as_encoded_bytes();
        if is_cache_path(pb) {
            continue;
        }
        push(&[if n.is_dir { 1 } else { 0 }]);
        push(&(pb.len() as u32).to_le_bytes());
        push(pb);
        push(&n.mtime_ms.to_le_bytes());
        push(&[if n.writable { 1 } else { 0 }]);
        if !n.is_dir {
            let d: &[u8] = n.data.as_deref().unwrap_or(&[]);
            push(&(d.len() as u32).to_le_bytes());
            push(d);
        }
    }

    abi::spawn_trace(&format!(
        "[wasm-vfs] dump: {kept} entries, {total} bytes (sealed skipped: {skipped_sealed}, cache skipped: {skipped_cache})\n"
    ));
    ptr
}
