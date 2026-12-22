//! Sunrise wasm host ABI (SR_WASM_PATCH).
//!
//! Imports come from the host `sr` module (JS shell). Exported functions are
//! called by the JS shell to seed env/args/cwd/VFS and to bootstrap worker
//! threads (one Worker per wasm thread; the worker sets `__stack_pointer`
//! and TLS before calling `sr_thread_entry`).

#![deny(unsafe_op_in_unsafe_fn)]

use crate::ffi::OsString;
use crate::io;
use crate::num::NonZero;
use crate::sync::Mutex;
use crate::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

// ---------------------------------------------------------------------------
// Host imports (module `sr`)
// ---------------------------------------------------------------------------

#[link(wasm_import_module = "sr")]
unsafe extern "C" {
    fn sr_now() -> f64;
    fn sr_epoch() -> f64;
    fn sr_write(fd: i32, ptr: *const u8, len: u32) -> i32;
    fn sr_exit(code: i32) -> !;
    fn sr_thread_spawn(tid: u32) -> i32;
}

pub fn now_ms() -> f64 {
    unsafe { sr_now() }
}

pub fn epoch_ms() -> f64 {
    unsafe { sr_epoch() }
}

pub fn host_write(fd: i32, bytes: &[u8]) -> usize {
    let n = unsafe { sr_write(fd, bytes.as_ptr(), bytes.len() as u32) };
    if n < 0 { 0 } else { n as usize }
}

pub fn host_exit(code: i32) -> ! {
    unsafe { sr_exit(code) }
}

// ---------------------------------------------------------------------------
// PAL surface expected by the rest of std
// ---------------------------------------------------------------------------

// SAFETY: called once during runtime init on the main thread; nothing on the
// web platform needs doing -- except the SR_WASM_PATCH arena: reserving the
// oversized-thread-stack blocks *here* is the whole point of the fix. All
// memory.grow for thread stacks then happens once, before any Worker exists,
// instead of inside dlmalloc's global lock during the spawn burst.
pub unsafe fn init(_argc: isize, _argv: *const *const u8, _sigpipe: u8) {
    TRACE_START_MS.store(now_ms() as u64, Ordering::Release);
    reserve_stack_arena();
}

// SAFETY: called once during runtime cleanup; may not run on abort.
pub unsafe fn cleanup() {}

pub fn abort_internal() -> ! {
    host_exit(134)
}

pub fn unsupported<T>() -> io::Result<T> {
    Err(io::Error::UNSUPPORTED_PLATFORM)
}

pub fn unsupported_err() -> io::Error {
    io::Error::UNSUPPORTED_PLATFORM
}

// ---------------------------------------------------------------------------
// Env / args / cwd (seeded by the JS shell, mutable at runtime)
// ---------------------------------------------------------------------------

static ENV: Mutex<Vec<(OsString, OsString)>> = Mutex::new(Vec::new());
static ARGS: Mutex<Vec<OsString>> = Mutex::new(Vec::new());
static CWD: Mutex<OsString> = Mutex::new(OsString::new());

pub(crate) fn os_from_raw(ptr: *const u8, len: usize) -> OsString {
    let bytes = unsafe { crate::slice::from_raw_parts(ptr, len) };
    OsString::from(String::from_utf8_lossy(bytes).into_owned())
}

pub(crate) fn bytes_from_raw<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    unsafe { crate::slice::from_raw_parts(ptr, len) }
}

pub fn getenv(k: &crate::ffi::OsStr) -> Option<OsString> {
    let env = ENV.lock().unwrap_or_else(|e| e.into_inner());
    env.iter().find(|(key, _)| key == k).map(|(_, v)| v.clone())
}

pub unsafe fn setenv(k: &crate::ffi::OsStr, v: &crate::ffi::OsStr) -> io::Result<()> {
    let mut env = ENV.lock().unwrap_or_else(|e| e.into_inner());
    for entry in env.iter_mut() {
        if entry.0 == k {
            entry.1 = v.to_os_string();
            return Ok(());
        }
    }
    env.push((k.to_os_string(), v.to_os_string()));
    Ok(())
}

pub unsafe fn unsetenv(k: &crate::ffi::OsStr) -> io::Result<()> {
    let mut env = ENV.lock().unwrap_or_else(|e| e.into_inner());
    env.retain(|(key, _)| key != k);
    Ok(())
}

pub fn env_snapshot() -> Vec<(OsString, OsString)> {
    let env = ENV.lock().unwrap_or_else(|e| e.into_inner());
    env.clone()
}

pub fn args_snapshot() -> Vec<OsString> {
    let args = ARGS.lock().unwrap_or_else(|e| e.into_inner());
    if args.is_empty() {
        vec![OsString::from("sunrise-client")]
    } else {
        args.clone()
    }
}

pub fn getcwd() -> OsString {
    let cwd = CWD.lock().unwrap_or_else(|e| e.into_inner());
    if cwd.is_empty() { OsString::from("/") } else { cwd.clone() }
}

pub fn set_cwd_str(p: OsString) {
    let mut cwd = CWD.lock().unwrap_or_else(|e| e.into_inner());
    *cwd = p;
}

// JS seeding exports ---------------------------------------------------------

/// Seed argv from a NUL-separated byte array.
#[unsafe(export_name = "sr_args_seed")]
pub extern "C" fn sr_args_seed(ptr: *const u8, len: u32) -> i32 {
    let bytes = bytes_from_raw(ptr, len as usize);
    let mut argv = Vec::new();
    let mut start = 0usize;
    for (i, b) in bytes.iter().enumerate() {
        if *b == 0 {
            if i > start {
                argv.push(OsString::from(
                    String::from_utf8_lossy(&bytes[start..i]).into_owned(),
                ));
            }
            start = i + 1;
        }
    }
    if start < bytes.len() {
        argv.push(OsString::from(
            String::from_utf8_lossy(&bytes[start..]).into_owned(),
        ));
    }
    let mut args = ARGS.lock().unwrap_or_else(|e| e.into_inner());
    *args = argv;
    0
}

/// Seed one environment variable.
#[unsafe(export_name = "sr_env_seed")]
pub extern "C" fn sr_env_seed(kp: *const u8, klen: u32, vp: *const u8, vlen: u32) -> i32 {
    let key = os_from_raw(kp, klen as usize);
    let val = os_from_raw(vp, vlen as usize);
    let mut env = ENV.lock().unwrap_or_else(|e| e.into_inner());
    for entry in env.iter_mut() {
        if entry.0 == key {
            entry.1 = val;
            return 0;
        }
    }
    env.push((key, val));
    0
}

/// Seed the current working directory (raw string; not validated).
#[unsafe(export_name = "sr_env_cwd")]
pub extern "C" fn sr_env_cwd(p: *const u8, plen: u32) -> i32 {
    set_cwd_str(os_from_raw(p, plen as usize));
    0
}

// ---------------------------------------------------------------------------
// Scratch transfer buffer for JS -> Rust seeding (heap backed)
// ---------------------------------------------------------------------------

/// Allocate scratch space the JS side can write bytes into before calling a
/// seeding export. Backed by the global allocator (which grows linear memory).
#[unsafe(export_name = "sr_seed_alloc")]
pub extern "C" fn sr_seed_alloc(len: u32) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    unsafe { crate::alloc::alloc(crate::alloc::Layout::from_size_align(len as usize, 16).unwrap()) }
}

/// Free a scratch/dump buffer previously returned by sr_seed_alloc/sr_vfs_dump.
/// `size` must match what was allocated (4-byte length prefix + payload for dump).
#[unsafe(export_name = "sr_seed_free")]
pub extern "C" fn sr_seed_free(ptr: *mut u8, size: u32) {
    if ptr.is_null() || size == 0 {
        return;
    }
    unsafe {
        crate::alloc::dealloc(
            ptr,
            crate::alloc::Layout::from_size_align(size as usize, 16).unwrap(),
        )
    }
}

// ---------------------------------------------------------------------------
// SR_WASM_PATCH: reserved arena for oversized thread stacks.
// ---------------------------------------------------------------------------
// Every engine worker thread asks for 8 MiB (GAME_THREAD_STACK_BYTES). Handing
// those requests to dlmalloc serialises the spawn burst on the allocator's
// global spin-lock, and each miss triggers a memory.grow *while holding that
// lock* -- the wasm allocator's own comments call grow the long case. With a
// dozen workers spawning at once the lock holder sits in grow while everyone
// else spins (observed: two workers frozen between two small allocations in
// `normalize()`, i.e. purely waiting for the malloc lock, no FS involvement).
//
// So: on the main thread, before any Worker exists, reserve one contiguous
// arena and slice it into fixed 8 MiB blocks (a lock-free tagged free list).
// `spawn_thread` pops a block instead of calling the allocator; `join_thread`
// returns it. The only remaining memory.grow for thread stacks happens once,
// single-threaded, during std init.
//
// 20 blocks = 160 MiB of linear memory. Browsers commit pages lazily, so this
// costs real RAM only as stacks are actually touched; an exhausted arena falls
// back to the old dlmalloc path rather than failing the spawn.

pub const RESERVED_STACK_BLOCK: usize = 8 << 20; // matches GAME_THREAD_STACK_BYTES
pub const RESERVED_STACK_COUNT: usize = 24;
const RESERVED_ARENA_BYTES: usize = RESERVED_STACK_BLOCK * RESERVED_STACK_COUNT;

static RESERVED_ARENA_BASE: AtomicUsize = AtomicUsize::new(0);
static RESERVED_ARENA_END: AtomicUsize = AtomicUsize::new(0);
// Tagged free-list head: high 32 bits = version, low 32 bits = block address
// (0 = empty). The version defeats the ABA race a plain Treiber stack has
// here: a popped block can be returned and re-popped inside one CAS window.
static RESERVED_FREE_HEAD: crate::sync::atomic::AtomicU64 =
    crate::sync::atomic::AtomicU64::new(0);

/// Reserve and slice the arena. Called from `init` (main thread, no Workers
/// yet); allocation failures degrade gracefully (spawn falls back to dlmalloc).
fn desired_stack_pool_count() -> usize {
    if let Some(v) = getenv(crate::ffi::OsStr::new("SR_STACK_POOL_COUNT")) {
        if let Ok(n) = v.to_string_lossy().trim().parse::<usize>() {
            return n.clamp(4, RESERVED_STACK_COUNT);
        }
    }
    RESERVED_STACK_COUNT
}

fn reserve_stack_arena() {
    if RESERVED_ARENA_BASE.load(Ordering::Acquire) != 0 {
        return;
    }
    let mut count = desired_stack_pool_count();
    let mut base = 0usize;
    let mut arena_bytes = 0usize;
    loop {
        arena_bytes = RESERVED_STACK_BLOCK * count;
        let layout = crate::alloc::Layout::from_size_align(arena_bytes, 16).unwrap();
        base = unsafe { crate::alloc::alloc(layout) } as usize;
        if base != 0 || count <= 4 {
            break;
        }
        count = (count / 2).max(4);
    }
    if base == 0 {
        spawn_trace("[wasm-std] stack arena reserve FAILED (dlmalloc fallback stays)\n");
        return;
    }
    let mut head: u64 = 0;
    for i in (0..count).rev() {
        let block = base + i * RESERVED_STACK_BLOCK;
        // push (packed version+addr); arena is untouched fresh memory, safe
        unsafe { (block as *mut u64).write_volatile(head) };
        head = (1 << 32) | block as u64;
    }
    RESERVED_FREE_HEAD.store(head, Ordering::Release);
    RESERVED_ARENA_BASE.store(base, Ordering::Release);
    RESERVED_ARENA_END.store(base + arena_bytes, Ordering::Release);
    let _ = RESERVED_ARENA_BYTES;
    if count == RESERVED_STACK_COUNT {
        spawn_trace("[wasm-std] stack arena reserved (24 x 8MiB)\n");
    } else if count <= 8 {
        spawn_trace("[wasm-std] stack arena reserved (low-mem <=8 x 8MiB)\n");
    } else {
        spawn_trace("[wasm-std] stack arena reserved (adaptive x 8MiB)\n");
    }
}

fn pop_reserved_block(min_size: usize) -> *mut u8 {
    if min_size > RESERVED_STACK_BLOCK {
        return core::ptr::null_mut();
    }
    if RESERVED_ARENA_BASE.load(Ordering::Acquire) == 0 {
        return core::ptr::null_mut();
    }
    loop {
        let cur = RESERVED_FREE_HEAD.load(Ordering::Acquire);
        let addr = (cur & 0xffff_ffff) as usize;
        if addr == 0 {
            return core::ptr::null_mut();
        }
        let next = unsafe { (addr as *mut u64).read_volatile() };
        if RESERVED_FREE_HEAD
            .compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            return addr as *mut u8;
        }
    }
}

unsafe fn push_reserved_block(block: *mut u8) {
    let blk = block as usize as u64;
    loop {
        let cur = RESERVED_FREE_HEAD.load(Ordering::Acquire);
        let ver = (cur >> 32).wrapping_add(1);
        let packed = (ver << 32) | blk;
        // SR_R25 根因修复：*block 必须存旧链表头 `cur`，绝不能写 `packed`！
        // 原代码写 `packed` 会把自由表变成自环（head->block->block），不仅泄漏
        // 其余 19 块 8MiB 栈，还会把同一块 8MiB 栈并发分给多个活体 worker 线程
        // 导致双线程互踩栈帧与 String/Vec 头覆写（canary-SMASH / dlmalloc abort 根因）。
        unsafe { (block as *mut u64).write_volatile(cur) };
        if RESERVED_FREE_HEAD
            .compare_exchange_weak(cur, packed, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            return;
        }
    }
}

fn is_reserved_block(block: *mut u8) -> bool {
    let p = block as usize;
    let base = RESERVED_ARENA_BASE.load(Ordering::Acquire);
    let end = RESERVED_ARENA_END.load(Ordering::Acquire);
    base != 0 && p >= base && p < end
}

// ---------------------------------------------------------------------------
// SR_R22: 栈块地板护栏 —— sp 下溢（栈深超块）的点名器。
// 8MiB 栈块的越界线程把返回地址/局部指针写进块的下方：金丝雀只保证 free
// 时“有报告”，但 dlmalloc 断言常抢先 abort（r21f 线上实锤）。护栏把块头
// 4KiB 全写 GUARD_WORD、线程从 [real+4096, real+size) 起用，join 时全词
// 扫描——击穿即报告 [stack-GUARD]，指认下溢线程。成本：每块浪费 4KiB。
pub const STACK_GUARD_BYTES: usize = 4096;
const STACK_GUARD_WORDS: usize = STACK_GUARD_BYTES / 8;
const STACK_GUARD_WORD: u64 = 0x5352_4755_4152_4431; // "SRGUARD1"

unsafe fn stamp_stack_guard(real: *mut u8) {
    let words = real as *mut u64;
    for i in 0..STACK_GUARD_WORDS {
        words.add(i).write_volatile(STACK_GUARD_WORD);
    }
}

/// 返回第一个被改写的词序号（完好 = usize::MAX）。
unsafe fn scan_stack_guard(real: *mut u8) -> usize {
    let words = real as *const u64;
    for i in 0..STACK_GUARD_WORDS {
        if words.add(i).read_volatile() != STACK_GUARD_WORD {
            return i;
        }
    }
    usize::MAX
}

fn stack_guard_report(tid: u32, real: *mut u8, word: usize) {
    let mut buf = [0u8; 128];
    let mut w = 0usize;
    w += put_bytes(&mut buf[w..], b"[stack-GUARD] tid=");
    w += put_u64(&mut buf[w..], u64::from(tid));
    w += put_bytes(&mut buf[w..], b" block=0x");
    w += put_hex(&mut buf[w..], real as usize as u64);
    w += put_bytes(&mut buf[w..], b" floor+0x");
    w += put_hex(&mut buf[w..], (word * 8) as u64);
    w += put_bytes(&mut buf[w..], b" smashed: stack depth exceeded its block (sp underflow)\n");
    host_write(1, &buf[..w]);
}

// ---------------------------------------------------------------------------
// SR_WASM_PATCH: allocation liveness tracing.
// ---------------------------------------------------------------------------
// The allocator lock is a global spin-lock; a thread stuck inside a slow
// malloc/grow freezes *every* thread with no output at all. These slots record
// per-tid in-flight allocations so a dedicated heartbeat thread can keep the
// freeze observable. All bookkeeping is atomics only -- the trace must never
// allocate (printing is hand-formatted into caller buffers).
//
// - `alloc_trace_enter/exit` wrap the four sys::alloc entry points (exit runs
//   after the allocator lock is dropped; slow ops are reported immediately).
// - `alloc_trace_snapshot` renders the current state for the engine's
//   heartbeat thread (exposed as `std::wasm_alloc_trace::snapshot`).

use crate::sync::atomic::AtomicU64;

const TRACE_TIDS: usize = MAX_THREADS + 1; // tid 0 (main) .. MAX_THREADS

// ---------------------------------------------------------------------------
// SR_R18: 线程相位遥测 —— 冻结现场「谁在哪」可观测（无引擎线程版）。
//
// 第十八轮实锤：世界加载收尾时页面主线程进入长同步段（≥5 分钟零输出），
// 各 worker 也全部静默，而协调器心跳仍在 —— 现场缺的就是「每个线程卡在哪」。
// 本表每 tid 三列（相位 / FS 锁完成数 / malloc 完成数），由各方在关键边界
// 原子更新：
//   - 相位：0 运行·未知 1 spawn中 2 持FS锁 3 分配中 4 park等待(futex)
//           5 已退出 6 主线程futex自旋 7 等FS锁
//   - 计数：线程活着就前进；冻结 = 计数停走 + 相位点名。
// 表本体用 export_name 链到 `sr_tel_table`，wasm-port.yml 加
// `--export=sr_tel_table` 导出数据符号（i32 地址全局）；JS 壳层把地址交给
// 协调器 Worker——它不跑 wasm、主线程冻结时照样活着，每 5s 读原始 u32 打
// console + IDB，探针全程可见。
// SR_R20: 每 tid 三列扩四列（第 4 列 = 在途分配请求字节数，alloc_trace_enter
// 写入/exit 清零——楔死现场直接点名“谁在要多大的内存”）；表尾再挂两个全局
// 字：live KiB（字节账本水位）与分配失败计数。协调器心跳一并打印。
pub const PH_RUN: u32 = 0;
pub const PH_SPAWNING: u32 = 1;
pub const PH_FS_HOLD: u32 = 2;
pub const PH_ALLOC: u32 = 3;
pub const PH_PARK: u32 = 4;
pub const PH_EXITED: u32 = 5;
pub const PH_MAIN_SPIN: u32 = 6;
pub const PH_FS_WAIT: u32 = 7;
// SR_R21D: 在分配器自旋锁上空转（等锁）——与 PH_ALLOC（已持锁、在 dlmalloc
// 内部）区分。楔死现场：有线程停在 PH_ALLOC = 持锁者在其内部死循环 = 元数据
// 损坏实锤且持有者被点名；全员 PH_ALLOC_WAIT + 锁空闲 = 调度饿死实锤。
pub const PH_ALLOC_WAIT: u32 = 8;

// SR_R21D: 表尾再扩 2 字：[分配器锁持有者 tid, 预留]。0xFFFF_FFFF = 空闲。
#[unsafe(export_name = "sr_tel_table")]
pub static THREAD_TEL: [AtomicU32; TRACE_TIDS * 4 + 4] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU32 = AtomicU32::new(0);
    [Z; TRACE_TIDS * 4 + 4]
};

/// 分配器自旋锁持有者镜像（lock()/Drop 由补丁版 sys/alloc/wasm.rs 调用）。
/// SR_R21E: 写进 tel 表尾第 3 字（此前写成独立静态，协调器读的是 tel 表恒零
/// 字——lock=free 全是假象）。
/// SR_R23b: 不得在此调 now_ms()（JS import 会把 acquire→phase_restore 的
/// 瞬态窗口拉宽到微秒级，巡视读到「owner 相位仍=8」就误拆刚拿锁的线程
/// ——r23a 线上实锤 emerg 290 次/100s 的强拆风暴）。持有时长改由巡视方
/// 本地记账（patch-std），锁路径零额外开销。
pub fn set_alloc_lock_owner(tid: u32) {
    // tid 原样存储（0=主线程持锁）；释放路径显式传 0xFFFF_FFFF。
    tel_global(2).store(tid, Ordering::Relaxed);
}

// SR_R20: 表尾全局字（协调器直接读）：live KiB + 分配失败次数。
// SR_R21D: +2/3 = 分配器锁持有者 tid（0xFFFF_FFFF=空闲）+ 预留。
fn tel_global(which: usize) -> &'static AtomicU32 {
    &THREAD_TEL[TRACE_TIDS * 4 + which]
}

// SR_R20B: VFS 操作遥测 —— 每线程两列 [操作码, 路径 FNV 哈希]。r20 探针实锲
// 楔死触发线程长期持 FS 锁停在单个 VFS 操作内（fs-hold 冻结），但不知道是哪个
// 操作、哪个路径——本表让协调器心跳直接点名。由 pal_vfs.rs 的 OpGuard 写入。
#[unsafe(export_name = "sr_op_table")]
pub static OP_TABLE: [AtomicU32; TRACE_TIDS * 2] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU32 = AtomicU32::new(0);
    [Z; TRACE_TIDS * 2]
};

pub fn op_trace(tid: u32, code: u32, path_hash: u32, enter: bool) {
    let s = trace_slot(tid) * 2;
    if enter {
        OP_TABLE[s].store(code, Ordering::Relaxed);
        OP_TABLE[s + 1].store(path_hash, Ordering::Relaxed);
    } else {
        OP_TABLE[s].store(0, Ordering::Relaxed);
        OP_TABLE[s + 1].store(0, Ordering::Relaxed);
    }
}

// ---------------------------------------------------------------------------
// SR_R21: 堆金丝雀 —— 抓 dlmalloc 元数据损坏的真凶（写爆者点名）。
// ---------------------------------------------------------------------------
// 症状链（r19→r20c）：偶发 from_utf16 0xFFFFFFFF 巨额分配 abort；楔死现场
// 全线程停在小分配（req=12~87B）而 live 健康——dlmalloc free-list 被写坏后
// 持锁线程在链里死循环，其余线程全自旋在 malloc 入口。r20b 的 op 表只能点名
// 「楔死时卡在哪个 VFS 操作」，而损坏发生在操作间隙——真凶一直匿名。
//
// 方案：sys::alloc 四入口外套金丝雀层（补丁版 sys/alloc/wasm.rs 调用本模块
// 的 canary_plan/stamp/verify 三件套；raw malloc/free 仍在 alloc 模块内持锁
// 完成）。真实请求 = size + align + 40（align = max(调用方 align, 16)），布局
// [base .. base+total)：
//     user = align_up(base+24, align)
//     [user-24] = 环形账本序号（摘账用）
//     [user-16] = 原始 base 指针（free/realloc 恢复用）
//     [user-8]  = 头金丝雀（左邻溢出穿越 dlmalloc 区前必先击中它 → 本块
//                 free 时抓到）
//     [user+size] = 尾金丝雀（本块右溢出必先击中它才可能碰到 dlmalloc 元
//                 数据 → 本块 free 时抓到）
// 全部金丝雀写在「我们自己请求来的用户区」内，绝不覆盖 dlmalloc 自身头。
// 环形账本 CANARY_RING（4096 条 × [base,size,align|tid,seq] 各 u32）：
//   - Rust free 侧 verify 摘账（seq 清零，防 JS 扫到已释放块误报）；
//   - 协调器心跳（JS）每 5s 全环扫描：楔死导致 free 再不发生时照样抓到已
//     写爆的块，并按账本点名地址相邻的邻居分配（写爆方向）。
// 头部[base] 槽被写坏时返回 null 令调用方跳过 free（宁可泄漏也不让 dlmalloc
// 在坏头上二次崩坏，现场保住继续取证）。
// SR_R22：尾金丝雀坏时也跳过 free——线上实锤（r21f 后）：尾坏往往意味着
// 越界写已穿过 40B 护栏打中 dlmalloc 的下一块头，安全释放会在 deallocate
// 合并邻居时撞上 `psize <= size + max_overhead` 断言（dlmalloc.rs:1263）
// 抢先 abort，栈块自己的头坏报告（真正的点名）永远到不了。尾坏也泄漏，
// 泄漏量 = 每次越界一块，换进程活到 join 时栈护栏点名。
pub const CANARY_WORD: u64 = 0xC0FFEE2A_5A5A5A55;
pub const CANARY_RING_LEN: usize = 4096;
pub const CANARY_HEADER: usize = 24; // seq + base + 头金丝雀
pub const CANARY_GUARD: usize = 40;  // 头 24B + 尾 8B + align 余量

#[repr(C)]
pub struct CanaryEntry {
    pub base: AtomicU32,
    pub size: AtomicU32,
    pub align_tid: AtomicU32, // (align << 8) | tid；align > 0xFF00 时全 1 = 超界对齐，JS 跳过扫描
    pub seq: AtomicU32,       // ≠0 = 在环（发布序：三列数据先行）
}

#[unsafe(export_name = "sr_canary_ring")]
pub static CANARY_RING: [CanaryEntry; CANARY_RING_LEN] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const E: CanaryEntry = CanaryEntry {
        base: AtomicU32::new(0),
        size: AtomicU32::new(0),
        align_tid: AtomicU32::new(0),
        seq: AtomicU32::new(0),
    };
    [E; CANARY_RING_LEN]
};

static CANARY_SEQ: AtomicU32 = AtomicU32::new(1);
static CANARY_SMASH: AtomicU32 = AtomicU32::new(0);

// ---------------------------------------------------------------------------
// SR_R21F: 分配器锁事件环 + 紧急释放。
// ---------------------------------------------------------------------------
// r21e 探针铁证：楔死时 lock=w14 而 w14 相位=alloc-wait（自己等自己的锁），
// 全员 futex 等待、ml 冻结、无 abort、金丝雀零击中。锁事件环（64 条
// [tid|event, seq]，acquire=1/release=2/wait=3）让协调器倒放最后序列，
// 直接点名「谁在没释放的情况下再次 acquire」。紧急释放：等待者发现持有者
// 处于合法持有者不可能的状态（phase=8 自等 / phase=5 已退出）持续 3s+，
// 强拆锁把致命楔死降级为秒级抖动——计数进表尾第 4 字（心跳可见）。
#[unsafe(export_name = "sr_lock_log")]
pub static LOCK_LOG: [AtomicU32; 128] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU32 = AtomicU32::new(0);
    [Z; 128]
};
static LOCK_LOG_SEQ: AtomicU32 = AtomicU32::new(1);

pub const LOCK_EV_ACQUIRE: u32 = 1;
pub const LOCK_EV_RELEASE: u32 = 2;
pub const LOCK_EV_WAIT: u32 = 3;
pub const LOCK_EV_FREED: u32 = 4; // 紧急释放

pub fn lock_log_event(tid: u32, event: u32) {
    let seq = LOCK_LOG_SEQ.fetch_add(1, Ordering::Relaxed);
    let idx = ((seq as usize).wrapping_sub(1) & 63) * 2;
    LOCK_LOG[idx].store((tid << 8) | event, Ordering::Relaxed);
    LOCK_LOG[idx + 1].store(seq, Ordering::Release);
}

/// 分配器锁当前持有者 tid（0xFFFF_FFFF=空闲）。
pub fn alloc_lock_owner_tid() -> u32 {
    tel_global(2).load(Ordering::Relaxed)
}

/// 线程当前相位（越界/未用槽返回 0xFF）。
pub fn phase_of(tid: u32) -> u32 {
    if tid as usize >= TRACE_TIDS {
        return 0xFF;
    }
    tel(0, tid).load(Ordering::Relaxed)
}

/// 紧急释放计数（表尾第 4 字）。
pub fn emergency_release_bump() {
    tel_global(3).fetch_add(1, Ordering::Relaxed);
}

/// SR_R23: 紧急释放 stderr 点名行（等锁巡视调用；无分配，手工格式化进栈
/// 缓冲。cause: 1=不可能相位（自等/已退出）2=活着但冻结在 dlmalloc 内
/// 3=镜像丢失的幽灵持有者）。与 [slow-alloc] 同通道，不依赖引擎日志系统。
pub fn report_lock_emerg(owner: u32, held_ms: u64, cause: u32) {
    let mut buf = [0u8; 128];
    let mut w = 0usize;
    w += put_bytes(&mut buf[w..], b"[alloc-emerg] force-release owner=t");
    w += put_u64(&mut buf[w..], owner as u64);
    w += put_bytes(&mut buf[w..], b" phase=");
    w += put_u64(&mut buf[w..], phase_of(owner) as u64);
    w += put_bytes(&mut buf[w..], b" held_ms=");
    w += put_u64(&mut buf[w..], held_ms);
    w += put_bytes(&mut buf[w..], b" cause=");
    w += put_u64(&mut buf[w..], cause as u64);
    w += put_bytes(&mut buf[w..], b"\n");
    host_write(1, &buf[..w]);
}

/// 金丝雀层的真实请求计划：(总字节数, 对齐)。align 抬到 ≥16（dlmalloc 最小
/// 粒度对齐，user-24 头区才放得下）。
pub fn canary_plan(size: usize, align: usize) -> (usize, usize) {
    let a = if align < 16 { 16 } else { align };
    (size + a + CANARY_GUARD, a)
}

#[inline]
unsafe fn canary_put_u64(p: *mut u8, v: u64) {
    let b = v.to_le_bytes();
    for i in 0..8 {
        *p.add(i) = b[i];
    }
}

#[inline]
unsafe fn canary_get_u64(p: *const u8) -> u64 {
    let mut b = [0u8; 8];
    for i in 0..8 {
        b[i] = *p.add(i);
    }
    u64::from_le_bytes(b)
}

/// 布防：写头/尾金丝雀 + 记账入环。返回用户指针。调用方持有分配器锁、
/// raw malloc 已成功；全程无分配、无锁。
pub unsafe fn canary_stamp(base: *mut u8, size: usize, align: usize, tid: u32) -> *mut u8 {
    let a = if align < 16 { 16 } else { align };
    let user = ((base as usize) + CANARY_HEADER + a - 1) & !(a - 1);
    let up = user as *mut u8;
    // 先取 seq（写入头槽与环槽用同一个序号——untrack 靠它找到自己的环条目）
    let seq = CANARY_SEQ.fetch_add(1, Ordering::Relaxed);
    canary_put_u64(up.sub(24), seq as u64); // [user-24] 环序号（摘账用）
    canary_put_u64(up.sub(16), base as usize as u64); // [user-16] 原始 base
    canary_put_u64(up.sub(8), CANARY_WORD); // [user-8] 头金丝雀
    canary_put_u64(up.add(size), CANARY_WORD); // [user+size] 尾金丝雀
    let idx = ((seq as usize).wrapping_sub(1)) % CANARY_RING_LEN;
    let e = &CANARY_RING[idx];
    e.base.store(base as usize as u32, Ordering::Relaxed);
    e.size.store(size.min(u32::MAX as usize) as u32, Ordering::Relaxed);
    e.align_tid.store(
        if a > 0xFF00 {
            u32::MAX
        } else {
            ((a as u32) << 8) | (tid & 0xff)
        },
        Ordering::Relaxed,
    );
    e.seq.store(seq, Ordering::Release); // 发布序：数据先行
    up
}

/// 摘账：把该分配的环槽清掉（free 前调用，JS 扫描从此跳过这块）。
unsafe fn canary_untrack(user: *mut u8) {
    let seq = canary_get_u64(user.sub(24)) as u32;
    if seq == 0 {
        return;
    }
    let idx = ((seq as usize).wrapping_sub(1)) % CANARY_RING_LEN;
    let e = &CANARY_RING[idx];
    // 环槽可能已被更新的分配复用（seq 对不上就不动它）
    if e.seq.load(Ordering::Acquire) == seq {
        e.seq.store(0, Ordering::Release);
    }
}

/// 坏块点名报告。坏头 = base 槽不可信 = 调用方跳过 free；坏尾 = dlmalloc
/// 自身头大概率完好，可继续释放。邻居线索：环内地址相邻的前后两条分配。
pub fn canary_smash_report(
    tid: u32,
    user: *mut u8,
    size: usize,
    align: usize,
    head_ok: bool,
    tail_ok: bool,
) {
    let n = CANARY_SMASH.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    let user_a = user as usize;
    // 地址邻居：victim 之前最近的一条与之后最近的一条——写爆方向的指示灯。
    let mut prev = (0usize, 0usize, 0u32, 0u32); // (base,size,tid,seq)
    let mut next = (usize::MAX, 0usize, 0u32, 0u32);
    let mut newest = (0usize, 0usize, 0u32, 0u32); // 时间最近（seq 最大）
    for e in CANARY_RING.iter() {
        let seq = e.seq.load(Ordering::Acquire);
        if seq == 0 {
            continue;
        }
        let b = e.base.load(Ordering::Relaxed) as usize;
        let s = e.size.load(Ordering::Relaxed) as usize;
        let at = e.align_tid.load(Ordering::Relaxed);
        let t = at & 0xff;
        if b + s <= user_a && b >= prev.0 {
            prev = (b, s, t, seq);
        }
        if b > user_a + size && b < next.0 {
            next = (b, s, t, seq);
        }
        if newest.3 == 0 || seq > newest.3 {
            newest = (b, s, t, seq);
        }
    }
    // SR_R22：越界者把什么写进了尾金丝雀？dump 尾区 [user+size .. +40)
    // （尾金丝雀 8B + 护栏余量）与载荷头 16B——写爆者的字节往往就是路径名/
    // 指针/长度，直接指认。都在我们自己请求来的区域内，读是安全的。
    if !tail_ok {
        let mut dump = [0u8; 320];
        let mut dw = 0usize;
        dw += put_bytes(&mut dump[dw..], b"[canary-SMASH] bytes@tail 0x");
        dw += put_hex(&mut dump[dw..], (user_a + size) as u64);
        dw += put_bytes(&mut dump[dw..], b" ");
        let tail = unsafe { core::slice::from_raw_parts(user.add(size), 40) };
        for b in tail {
            dw += put_hex(&mut dump[dw..], u64::from(*b));
            dw += put_bytes(&mut dump[dw..], b" ");
        }
        dw += put_bytes(&mut dump[dw..], b"|");
        for b in tail {
            let c = if (0x20..0x7f).contains(b) { *b } else { b'.' };
            dump[dw] = c;
            dw += 1;
        }
        dw += put_bytes(&mut dump[dw..], b"\n[canary-SMASH] bytes@user 0x");
        dw += put_hex(&mut dump[dw..], user_a as u64);
        dw += put_bytes(&mut dump[dw..], b" ");
        let n = size.min(16);
        let head = unsafe { core::slice::from_raw_parts(user, n) };
        for b in head {
            dw += put_hex(&mut dump[dw..], u64::from(*b));
            dw += put_bytes(&mut dump[dw..], b" ");
        }
        dw += put_bytes(&mut dump[dw..], b"\n");
        host_write(1, &dump[..dw]);
    }
    if !head_ok {
        // SR_R23: 坏头时头区 [user-24..user+16) 就是写爆者的字节本体（r23
        // 线上实锤：String/Vec 头被多行文本覆写——ptr/cap 全是 ASCII 碎片
        // "pert"/"\npro"）。dump 头+载荷 40B，文本内容可直接读出，指认
        // 写爆者写的是哪段文本。
        let mut dump = [0u8; 400];
        let mut dw = 0usize;
        dw += put_bytes(&mut dump[dw..], b"[canary-SMASH] bytes@head 0x");
        dw += put_hex(&mut dump[dw..], (user_a - CANARY_HEADER) as u64);
        dw += put_bytes(&mut dump[dw..], b" ");
        let start = unsafe { core::slice::from_raw_parts(user.sub(CANARY_HEADER), CANARY_HEADER + 16) };
        for b in start {
            dw += put_hex(&mut dump[dw..], u64::from(*b));
            dw += put_bytes(&mut dump[dw..], b" ");
        }
        dw += put_bytes(&mut dump[dw..], b"|");
        for b in start {
            let c = if (0x20..0x7f).contains(b) { *b } else { b'.' };
            dump[dw] = c;
            dw += 1;
        }
        dw += put_bytes(&mut dump[dw..], b"\n");
        host_write(1, &dump[..dw]);
    }
    let mut buf = [0u8; 256];
    let mut w = 0usize;
    w += put_bytes(&mut buf[w..], b"[canary-SMASH] #");
    w += put_u64(&mut buf[w..], n as u64);
    w += put_bytes(&mut buf[w..], b" tid=");
    w += put_u64(&mut buf[w..], tid as u64);
    w += put_bytes(&mut buf[w..], b" user=0x");
    w += put_hex(&mut buf[w..], user_a as u64);
    w += put_bytes(&mut buf[w..], b" sz=");
    w += put_u64(&mut buf[w..], size as u64);
    w += put_bytes(&mut buf[w..], b" align=");
    w += put_u64(&mut buf[w..], align as u64);
    if !head_ok {
        w += put_bytes(&mut buf[w..], b" HEAD-BAD");
    }
    if !tail_ok {
        w += put_bytes(&mut buf[w..], b" TAIL-BAD");
    }
    w += put_bytes(&mut buf[w..], b"\n[canary-SMASH] prev ");
    w += canary_fmt_entry(&mut buf[w..], &prev);
    w += put_bytes(&mut buf[w..], b" | next ");
    w += canary_fmt_entry(&mut buf[w..], &next);
    w += put_bytes(&mut buf[w..], b" | newest ");
    w += canary_fmt_entry(&mut buf[w..], &newest);
    w += put_bytes(&mut buf[w..], b"\n");
    host_write(1, &buf[..w]);
}

fn canary_fmt_entry(buf: &mut [u8], e: &(usize, usize, u32, u32)) -> usize {
    let mut w = 0usize;
    w += put_bytes(buf, b"0x");
    w += put_hex(&mut buf[w..], e.0 as u64);
    w += put_bytes(&mut buf[w..], b"+");
    w += put_u64(&mut buf[w..], e.1 as u64);
    w += put_bytes(&mut buf[w..], b" tid=");
    w += put_u64(&mut buf[w..], e.2 as u64);
    w += put_bytes(&mut buf[w..], b" seq=");
    w += put_u64(&mut buf[w..], e.3 as u64);
    w
}

fn put_hex(buf: &mut [u8], v: u64) -> usize {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut tmp = [0u8; 16];
    let mut n = 0;
    let mut v = v;
    if v == 0 {
        tmp[0] = b'0';
        n = 1;
    }
    while v != 0 {
        tmp[n] = HEX[(v & 0xf) as usize];
        v >>= 4;
        n += 1;
    }
    for i in 0..n {
        buf[i] = tmp[n - 1 - i];
    }
    n
}

/// 校验 + 摘账。返回原始 base（调用方据此 free）；头金丝雀/base 槽被写坏时
/// 返回 null（调用方跳过 free）。要求调用方持有分配器锁。
pub unsafe fn canary_verify(user: *mut u8, size: usize, align: usize, tid: u32) -> *mut u8 {
    canary_untrack(user);
    let head = canary_get_u64(user.sub(8));
    let tail = canary_get_u64(user.add(size));
    let base = canary_get_u64(user.sub(16));
    let head_ok = head == CANARY_WORD;
    let tail_ok = tail == CANARY_WORD;
    if head_ok && tail_ok {
        return base as usize as *mut u8;
    }
    canary_smash_report(tid, user, size, align, head_ok, tail_ok);
    // SR_R22：头坏或尾坏都跳过 free（见模块头注释）。尾坏块的 dlmalloc
    // 邻居头可能已坏，释放会在 deallocate 里断言抢先 abort；泄漏保现场。
    core::ptr::null_mut()
}

static PHASE_PREV_ALLOC: [AtomicU32; TRACE_TIDS] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU32 = AtomicU32::new(0);
    [Z; TRACE_TIDS]
};
static PHASE_PREV_FUTEX: [AtomicU32; TRACE_TIDS] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU32 = AtomicU32::new(0);
    [Z; TRACE_TIDS]
};

fn tel(phase: u32, tid: u32) -> &'static AtomicU32 {
    &THREAD_TEL[trace_slot(tid) * 4 + (phase as usize).min(2)]
}

// SR_R20: 第 4 列——在途分配请求大小（alloc_trace_enter 写入，exit 清零）。
fn tel_inflight(tid: u32) -> &'static AtomicU32 {
    &THREAD_TEL[trace_slot(tid) * 4 + 3]
}

pub fn phase_set(tid: u32, ph: u32) {
    tel(0, tid).store(ph, Ordering::Relaxed);
}

fn phase_swap(tid: u32, ph: u32) -> u32 {
    tel(0, tid).swap(ph, Ordering::Relaxed)
}

/// 进入相位并返回原相位（调用方自己保存、退出时 phase_restore_to 还原）。
/// FsGuard 等自持链路的守卫用这个；alloc/futex 用各自 PREV 槽。
pub fn phase_enter(tid: u32, ph: u32) -> u32 {
    phase_swap(tid, ph)
}

fn phase_cas_restore(tid: u32, expected: u32, prev: u32) {
    let _ = tel(0, tid).compare_exchange(expected, prev, Ordering::Relaxed, Ordering::Relaxed);
}

pub fn phase_restore_to(tid: u32, prev: u32) {
    tel(0, tid).store(prev, Ordering::Relaxed);
}

/// futex 边界：ph = PH_PARK（worker）或 PH_MAIN_SPIN（主线程）。返回前相位由
/// 调用方（补丁版 sync/futex）在退出时回传给 phase_futex_exit。
pub fn phase_futex_enter(tid: u32, ph: u32) -> u32 {
    let prev = phase_swap(tid, ph);
    PHASE_PREV_FUTEX[trace_slot(tid)].store(prev, Ordering::Relaxed);
    prev
}

pub fn phase_futex_exit(tid: u32) {
    let prev = PHASE_PREV_FUTEX[trace_slot(tid)].load(Ordering::Relaxed);
    phase_cas_restore(tid, PH_PARK, prev);
    phase_cas_restore(tid, PH_MAIN_SPIN, prev);
}

pub fn fs_op_done(tid: u32) {
    tel(1, tid).fetch_add(1, Ordering::Relaxed);
}

fn malloc_op_done(tid: u32) {
    tel(2, tid).fetch_add(1, Ordering::Relaxed);
}
static ALLOC_INFLIGHT_MS: [AtomicU64; TRACE_TIDS] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU64 = AtomicU64::new(0);
    [Z; TRACE_TIDS]
};
static ALLOC_INFLIGHT_SIZE: [AtomicU64; TRACE_TIDS] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const Z: AtomicU64 = AtomicU64::new(0);
    [Z; TRACE_TIDS]
};
static TRACE_START_MS: AtomicU64 = AtomicU64::new(0);
static TRACE_SLOW_COUNT: AtomicU64 = AtomicU64::new(0);
static TRACE_ALLOC_FAIL: AtomicU64 = AtomicU64::new(0);

// SR_R19: 字节账本——live = 成功分配 - 已释放（Rust 分配口径；不含 dlmalloc
// 内部元数据与 sbrk 预留）。装载期逐相位内存归因靠它：每行日志带 [live=M]，
// 心跳 b] 行带 live=M，OOM 前后曲线直接指向吃内存的阶段。
static LIVE_BYTES: crate::sync::atomic::AtomicI64 = crate::sync::atomic::AtomicI64::new(0);
static TOTAL_ALLOC_BYTES: AtomicU64 = AtomicU64::new(0);
static TOTAL_FREE_BYTES: AtomicU64 = AtomicU64::new(0);

const SLOW_ALLOC_MS: u64 = 250;

fn trace_slot(tid: u32) -> usize {
    (tid as usize).min(MAX_THREADS)
}

pub fn alloc_trace_enter(tid: u32, size: usize) {
    let s = trace_slot(tid);
    // SR_R25: 仅对 >=64KiB 大分配或每 256 次采样一次 now_ms()，消除每次
    // malloc/free 两次跨 WASM->JS 边界调用的性能开销；相位/在途字节/计数
    // 仍全量纯原子更新，零诊断盲区。
    let ml = tel(2, tid).load(Ordering::Relaxed);
    if size >= 65536 || (ml & 0xFF) == 0 {
        let t0 = now_ms() as u64;
        ALLOC_INFLIGHT_SIZE[s].store(size as u64, Ordering::Relaxed);
        ALLOC_INFLIGHT_MS[s].store(t0, Ordering::Release);
    }
    // SR_R20: 在途大小进遥测表第 4 列（u32 截断不影响诊断——超过 4GiB 的
    // 请求本身就说明问题；4GiB 上限内的请求原样可见）。
    tel_inflight(tid).store(size.min(u32::MAX as usize) as u32, Ordering::Relaxed);
    // SR_R18: 分配中相位（嵌套层保护：alloc 不递归，单槽即可）
    PHASE_PREV_ALLOC[s].store(phase_swap(tid, PH_ALLOC), Ordering::Relaxed);
}

/// SR_R19: 字节记账。kind: 1=alloc/alloc_zeroed 2=free 3=realloc(old→new)。
/// ok=false 不记账（分配失败无字节变化；dlmalloc 内部 sbrk 残留不可见，可接受）。
/// 必须不分配：调用点在 sys::alloc 锁外，全程原子操作。
pub fn alloc_account(kind: u8, old: usize, new: usize, ok: bool) {
    match kind {
        1 => {
            if ok {
                TOTAL_ALLOC_BYTES.fetch_add(new as u64, Ordering::Relaxed);
                LIVE_BYTES.fetch_add(new as i64, Ordering::Relaxed);
            }
        }
        2 => {
            TOTAL_FREE_BYTES.fetch_add(old as u64, Ordering::Relaxed);
            LIVE_BYTES.fetch_sub(old as i64, Ordering::Relaxed);
        }
        3 => {
            if ok {
                TOTAL_ALLOC_BYTES.fetch_add(new as u64, Ordering::Relaxed);
                TOTAL_FREE_BYTES.fetch_add(old as u64, Ordering::Relaxed);
                LIVE_BYTES.fetch_add(new as i64 - old as i64, Ordering::Relaxed);
            }
        }
        _ => {}
    }
    // SR_R20: live KiB 进遥测表尾全局字（协调器心跳可见——主线程冻结时
    // [hb] live= 行停摆，这里是无锁旁路）。
    let live = LIVE_BYTES.load(Ordering::Relaxed);
    let kib = if live <= 0 { 0u32 } else { ((live as u64) >> 10).min(u32::MAX as u64) as u32 };
    tel_global(0).store(kib, Ordering::Relaxed);
}

/// 当前存活字节（所有线程合计；账本瞬时负值按 0 报）。
pub fn live_bytes() -> u64 {
    let v = LIVE_BYTES.load(Ordering::Relaxed);
    if v < 0 {
        0
    } else {
        v as u64
    }
}

/// 累计成功分配字节（进程启动以来）。
pub fn total_alloc_bytes() -> u64 {
    TOTAL_ALLOC_BYTES.load(Ordering::Relaxed)
}

/// 累计释放字节（进程启动以来）。
pub fn total_free_bytes() -> u64 {
    TOTAL_FREE_BYTES.load(Ordering::Relaxed)
}

/// SR_R19: 引擎日志行与心跳读取当前堆水位——wasm-ld 同模块解析 std 导出
/// 符号（与 sr_alloc_snapshot 同模式，无需 JS 导入）；native 构建不引用。
#[unsafe(export_name = "sr_heap_live")]
pub extern "C" fn sr_heap_live() -> u64 {
    live_bytes()
}

#[unsafe(export_name = "sr_heap_total_alloc")]
pub extern "C" fn sr_heap_total_alloc() -> u64 {
    total_alloc_bytes()
}

#[unsafe(export_name = "sr_heap_total_free")]
pub extern "C" fn sr_heap_total_free() -> u64 {
    total_free_bytes()
}

pub fn alloc_trace_exit(tid: u32, size: usize, ok: bool) {
    let s = trace_slot(tid);
    malloc_op_done(tid);
    phase_cas_restore(tid, PH_ALLOC, PHASE_PREV_ALLOC[s].load(Ordering::Relaxed));
    let t0 = ALLOC_INFLIGHT_MS[s].swap(0, Ordering::AcqRel);
    ALLOC_INFLIGHT_SIZE[s].store(0, Ordering::Relaxed);
    tel_inflight(tid).store(0, Ordering::Relaxed);
    if !ok {
        // grow failures land here: dlmalloc only reports OOM as a null return
        // (visible in the heartbeat as fail= and in the immediate report).
        TRACE_ALLOC_FAIL.fetch_add(1, Ordering::Relaxed);
        tel_global(1).fetch_add(1, Ordering::Relaxed); // SR_R20: 全局 fail 字
    }
    if t0 == 0 {
        return;
    }
    let elapsed = (now_ms() as u64).saturating_sub(t0);
    if elapsed < SLOW_ALLOC_MS {
        return;
    }
    TRACE_SLOW_COUNT.fetch_add(1, Ordering::Relaxed);
    // Lock-free report (caller holds no allocator lock here): the report
    // itself must not allocate, so format by hand into a stack buffer.
    let mut buf = [0u8; 160];
    let mut w = 0usize;
    w += put_bytes(&mut buf[w..], b"[slow-alloc] tid=");
    w += put_u64(&mut buf[w..], tid as u64);
    w += put_bytes(&mut buf[w..], b" size=");
    w += put_u64(&mut buf[w..], size as u64);
    w += put_bytes(&mut buf[w..], b" ms=");
    w += put_u64(&mut buf[w..], elapsed);
    if !ok {
        w += put_bytes(&mut buf[w..], b" FAILED(oom)");
    }
    w += put_bytes(&mut buf[w..], b"\n");
    host_write(1, &buf[..w]);
}

/// Render the allocation liveness state for the heartbeat thread. Never
/// allocates; returns bytes written to `buf` (silently truncated).
pub fn alloc_trace_snapshot(buf: &mut [u8]) -> usize {
    let now = now_ms() as u64;
    let start = TRACE_START_MS.load(Ordering::Acquire).max(1);
    let up = now.saturating_sub(start);
    let mut w = 0usize;
    w += put_bytes(buf, b"[hb] up=");
    w += put_u64(&mut buf[w..], up);
    w += put_bytes(&mut buf[w..], b"ms |");
    let mut busy = 0usize;
    for (s, slot) in ALLOC_INFLIGHT_MS.iter().enumerate().take(TRACE_TIDS) {
        let t0 = slot.load(Ordering::Acquire);
        if t0 == 0 {
            continue;
        }
        let size = ALLOC_INFLIGHT_SIZE[s].load(Ordering::Relaxed);
        let for_ms = now.saturating_sub(t0);
        busy += 1;
        if w + 48 > buf.len() {
            break;
        }
        w += put_bytes(&mut buf[w..], b" tid=");
        w += put_u64(&mut buf[w..], s as u64);
        w += put_bytes(&mut buf[w..], b" sz=");
        w += put_u64(&mut buf[w..], size);
        w += put_bytes(&mut buf[w..], b" for=");
        w += put_u64(&mut buf[w..], for_ms);
        w += put_bytes(&mut buf[w..], b"ms |");
    }
    if busy == 0 && w + 6 <= buf.len() {
        w += put_bytes(&mut buf[w..], b" idle |");
    }
    // SR_R19: Rust 存活字节（alloc_account 账本）——mem= 是预留水位恒定值
    // （initial=max 后不再 grow），live= 才反映真实用量。
    if w + 24 <= buf.len() {
        w += put_bytes(&mut buf[w..], b" live=");
        w += put_u64(&mut buf[w..], live_bytes() >> 20);
        w += put_bytes(&mut buf[w..], b"M |");
    }
    if w + 48 <= buf.len() {
        // Linear-memory watermark instead of dlmalloc-internal grow counters:
        // build-std resolves the vendor dlmalloc from the cargo registry, so
        // vendor patches never compile -- growth is observable here as the
        // memory watermark plus the alloc-failure count above.
        #[cfg(target_arch = "wasm32")]
        let pages = unsafe { core::arch::wasm32::memory_size(0) };
        #[cfg(not(target_arch = "wasm32"))]
        let pages = 0usize;
        w += put_bytes(&mut buf[w..], b" mem=");
        w += put_u64(&mut buf[w..], (pages as u64) * 64);
        w += put_bytes(&mut buf[w..], b"KiB");
        w += put_bytes(&mut buf[w..], b" slow=");
        w += put_u64(&mut buf[w..], TRACE_SLOW_COUNT.load(Ordering::Relaxed));
        w += put_bytes(&mut buf[w..], b" fail=");
        w += put_u64(&mut buf[w..], TRACE_ALLOC_FAIL.load(Ordering::Relaxed));
    }
    w
}

fn put_bytes(buf: &mut [u8], bytes: &[u8]) -> usize {
    let n = bytes.len().min(buf.len());
    buf[..n].copy_from_slice(&bytes[..n]);
    n
}

fn put_u64(buf: &mut [u8], mut v: u64) -> usize {
    if buf.is_empty() {
        return 0;
    }
    if v == 0 {
        buf[0] = b'0';
        return 1;
    }
    let mut tmp = [0u8; 20];
    let mut n = 0;
    while v > 0 && n < 20 {
        tmp[n] = b'0' + (v % 10) as u8;
        v /= 10;
        n += 1;
    }
    let n = n.min(buf.len());
    for i in 0..n {
        buf[i] = tmp[n - 1 - i];
    }
    n
}

/// SR_WASM_PATCH: heartbeat-facing snapshot export. The engine's heartbeat
/// thread calls this via a same-module `extern "C"` declaration -- wasm-ld
/// resolves that against this export_name symbol (no JS import involved),
/// which keeps the API out of std's stability-checked public surface.
#[unsafe(export_name = "sr_alloc_snapshot")]
pub extern "C" fn sr_alloc_snapshot(buf: *mut u8, len: u32) -> usize {
    if buf.is_null() || len == 0 {
        return 0;
    }
    alloc_trace_snapshot(unsafe { core::slice::from_raw_parts_mut(buf, len as usize) })
}

// ---------------------------------------------------------------------------
// Threads: slot table + pools + worker bootstrap exports
// ---------------------------------------------------------------------------

pub const MAX_THREADS: usize = 32;
pub const WORKER_STACK_SIZE: usize = 1 << 20; // 1 MiB per worker (cheap default)
pub const TLS_BLOCK_SIZE: usize = 1 << 16; // 64 KiB per worker

const SLOT_FREE: u32 = 0;
const SLOT_RUNNING: u32 = 1;
const SLOT_EXITED: u32 = 2;
const SLOT_DETACHED: u32 = 3;
const SLOT_REAPABLE: u32 = 4;
const SLOT_REAPING: u32 = 5;

pub struct Slot {
    pub state: AtomicU32,
    pub init: AtomicUsize,
    // SR_WASM_PATCH: engine threads ask for 8 MiB (GAME_THREAD_STACK_BYTES) —
    // the 1 MiB pool slot cannot hold them, and a wasm stack check never fires
    // for workers (sp would have to smash every static below it first). So a
    // thread whose requested stack exceeds the slot gets a heap-backed block,
    // freed by `join_thread`. Both fields are 0 for pool-backed threads.
    pub stack_base: AtomicUsize,
    pub stack_size: AtomicUsize,
}

static SLOTS: [Slot; MAX_THREADS] = {
    #[allow(clippy::declare_interior_mutable_const)]
    const SLOT: Slot = Slot {
        state: AtomicU32::new(SLOT_FREE),
        init: AtomicUsize::new(0),
        stack_base: AtomicUsize::new(0),
        stack_size: AtomicUsize::new(0),
    };
    [SLOT; MAX_THREADS]
};

#[repr(align(16))]
struct Aligned([u8; MAX_THREADS * WORKER_STACK_SIZE]);

#[repr(align(16))]
struct AlignedTls([u8; MAX_THREADS * TLS_BLOCK_SIZE]);

static STACK_POOL: Aligned = Aligned([0; MAX_THREADS * WORKER_STACK_SIZE]);
static TLS_POOL: AlignedTls = AlignedTls([0; MAX_THREADS * TLS_BLOCK_SIZE]);
static TLS_BUMP: AtomicUsize = AtomicUsize::new(0);

crate::thread_local! {
    static CURRENT_TID: crate::cell::Cell<u32> = crate::cell::Cell::new(0);
}

pub fn current_tid() -> u32 {
    CURRENT_TID.with(|c| c.get())
}

/// Spawn a thread: claim a slot, stash the boxed init, ask the host to start a
/// Worker that will call `sr_thread_entry(tid)`.
// SR_WASM_PATCH: raw stdout trace for spawn/fs liveness (std has no log facade).
pub(crate) fn spawn_trace(msg: &str) {
    host_write(1, msg.as_bytes());
}

fn reap_slot_stack(tid: u32, slot: &Slot) {
    let base = slot.stack_base.swap(0, Ordering::AcqRel) as *mut u8;
    let size = slot.stack_size.swap(0, Ordering::AcqRel);
    if !base.is_null() && size != 0 {
        let real = unsafe { base.sub(STACK_GUARD_BYTES) };
        let bad = unsafe { scan_stack_guard(real) };
        if bad != usize::MAX {
            stack_guard_report(tid, real, bad);
        }
        if is_reserved_block(real) {
            unsafe { push_reserved_block(real) };
        } else {
            unsafe {
                crate::alloc::dealloc(
                    real,
                    crate::alloc::Layout::from_size_align(size + STACK_GUARD_BYTES, 16).unwrap(),
                )
            }
        }
    }
}

/// Reclaim any detached threads that have already exited (freeing both their slot and 8MiB stack).
fn reap_detached_slots() {
    for i in 0..MAX_THREADS {
        let slot = &SLOTS[i];
        if slot
            .state
            .compare_exchange(SLOT_REAPABLE, SLOT_REAPING, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            reap_slot_stack((i + 1) as u32, slot);
            slot.state.store(SLOT_FREE, Ordering::Release);
        }
    }
}

/// Mark a thread detached when its JoinHandle is dropped without join().
pub fn detach_thread(tid: u32) {
    if tid == 0 || tid as usize > MAX_THREADS {
        return;
    }
    let slot = &SLOTS[tid as usize - 1];
    loop {
        match slot.state.load(Ordering::Acquire) {
            SLOT_RUNNING => {
                if slot
                    .state
                    .compare_exchange(SLOT_RUNNING, SLOT_DETACHED, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    return;
                }
            }
            SLOT_EXITED => {
                if slot
                    .state
                    .compare_exchange(SLOT_EXITED, SLOT_REAPING, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    reap_slot_stack(tid, slot);
                    slot.state.store(SLOT_FREE, Ordering::Release);
                    return;
                }
            }
            _ => return,
        }
    }
}

pub fn spawn_thread(stack: usize, init: Box<crate::thread::ThreadInit>) -> io::Result<u32> {
    spawn_trace("[wasm-std] spawn_thread enter\n");
    reap_detached_slots();
    // SR_WASM_PATCH: honor the caller's stack size. Threads asking for more
    // than a pool slot take a block from the reserved arena first (no
    // allocator lock, no memory.grow -- see the arena notes above); only an
    // empty arena or an over-8MiB request falls back to the global allocator
    // (freed at join). The global allocator is thread-safe (dlmalloc behind a
    // global lock under atomics).
    let mut from_arena = false;
    let mut heap: *mut u8 = core::ptr::null_mut(); // 真实块基址（含护栏前）
    if stack > WORKER_STACK_SIZE {
        let b = pop_reserved_block(stack);
        if !b.is_null() {
            from_arena = true;
            // SR_R22：地板护栏占据块头 4KiB，线程用 [block+4096, block+8MiB)。
            unsafe { stamp_stack_guard(b) };
            spawn_trace("[wasm-std] stack block from reserved arena (+4KiB floor guard)\n");
            heap = b;
        } else {
            spawn_trace("[wasm-std] arena empty -> dlmalloc stack block (+4KiB floor guard)\n");
            unsafe {
                heap = crate::alloc::alloc(
                    crate::alloc::Layout::from_size_align(stack + STACK_GUARD_BYTES, 16).unwrap(),
                );
                if !heap.is_null() {
                    stamp_stack_guard(heap);
                }
            }
        }
    }
    if stack > WORKER_STACK_SIZE && heap.is_null() {
        // SR_WASM_PATCH: a specific reason beats the bare platform-unsupported
        // error: the crash report can tell a memory-starved device (stack
        // alloc refused) from a host refusal.
        return Err(io::Error::new(
            io::ErrorKind::OutOfMemory,
            format!("wasm: thread stack alloc failed ({} KiB)", stack / 1024),
        ));
    }
    for i in 0..MAX_THREADS {
        if SLOTS[i].state.compare_exchange(SLOT_FREE, SLOT_RUNNING, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            SLOTS[i].init.store(Box::into_raw(init) as usize, Ordering::Release);
            // SR_R22：登记发放基址（真块 + 护栏）与可用大小。sr_thread_stack
            // 的栈顶 = 发放基址 + 可用大小 = 真块末尾，不越块。
            let (slot_base, slot_size) = if heap.is_null() {
                (0, 0)
            } else if from_arena {
                (heap as usize + STACK_GUARD_BYTES, stack - STACK_GUARD_BYTES)
            } else {
                (heap as usize + STACK_GUARD_BYTES, stack)
            };
            SLOTS[i].stack_base.store(slot_base, Ordering::Release);
            SLOTS[i].stack_size.store(slot_size, Ordering::Release);
            let tid = (i + 1) as u32;
            phase_set(tid, PH_SPAWNING); // SR_R18: spawn 相位，worker 初始化后续期
            spawn_trace("[wasm-std] slot claimed, host handshake next\n");
            let r = unsafe { sr_thread_spawn(tid) };
            spawn_trace("[wasm-std] host handshake returned\n");
            if r == 0 {
                return Ok(tid);
            }
            if !heap.is_null() {
                // SR_WASM_PATCH: arena blocks go back to the free list; only
                // dlmalloc-backed ones are actually deallocated.
                if from_arena {
                    unsafe { push_reserved_block(heap) };
                } else {
                    unsafe {
                        crate::alloc::dealloc(
                            heap,
                            crate::alloc::Layout::from_size_align(
                                stack + STACK_GUARD_BYTES,
                                16,
                            )
                            .unwrap(),
                        )
                    }
                }
            }
            SLOTS[i].init.store(0, Ordering::Release);
            SLOTS[i].stack_base.store(0, Ordering::Release);
            SLOTS[i].stack_size.store(0, Ordering::Release);
            SLOTS[i].state.store(SLOT_FREE, Ordering::Release);
            // SR_WASM_PATCH: carry the host's refusal reason (tid and return
            // code) so the crash report names the case.
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!("wasm: host refused worker spawn (tid={tid}, r={r})"),
            ));
        }
    }
    if !heap.is_null() {
        if from_arena {
            unsafe { push_reserved_block(heap) };
        } else {
            unsafe {
                crate::alloc::dealloc(
                    heap,
                    crate::alloc::Layout::from_size_align(stack + STACK_GUARD_BYTES, 16).unwrap(),
                )
            }
        }
    }
    // SR_WASM_PATCH: name the case (the slot table is 32 entries; reaching it
    // means leaked slots, not a memory-starved device).
    Err(io::Error::new(
        io::ErrorKind::OutOfMemory,
        "wasm: thread slot table exhausted",
    ))
}

/// Worker entry point. The JS worker must have set `__stack_pointer` and run
/// `__wasm_init_tls` for this worker's TLS block before calling this.
#[unsafe(export_name = "sr_thread_entry")]
pub extern "C" fn sr_thread_entry(tid: u32) {
    if tid == 0 || tid as usize > MAX_THREADS {
        return;
    }
    CURRENT_TID.with(|c| c.set(tid));
    let p = SLOTS[tid as usize - 1].init.swap(0, Ordering::AcqRel) as *mut crate::thread::ThreadInit;
    if p.is_null() {
        return;
    }
    let init = unsafe { Box::from_raw(p) };
    let f = init.init();
    f();
    phase_set(tid, PH_EXITED); // SR_R18: 线程体结束
    let slot = &SLOTS[tid as usize - 1];
    if slot
        .state
        .compare_exchange(SLOT_RUNNING, SLOT_EXITED, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            core::arch::wasm32::memory_atomic_notify(
                slot.state.as_ptr().cast::<i32>(),
                1,
            );
        }
    } else {
        let _ = slot.state.compare_exchange(
            SLOT_DETACHED,
            SLOT_REAPABLE,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }
}

/// Block until the given thread has exited, then recycle its slot.
pub fn join_thread(tid: u32) {
    if tid == 0 || tid as usize > MAX_THREADS {
        return;
    }
    let slot = &SLOTS[tid as usize - 1];
    let is_main = current_tid() == 0;
    let join_start_ms: f64 = if is_main { now_ms() } else { 0.0 };
    let mut main_spins: u32 = 0;
    loop {
        match slot.state.load(Ordering::Acquire) {
            SLOT_EXITED => {
                reap_slot_stack(tid, slot);
                slot.state.store(SLOT_FREE, Ordering::Release);
                return;
            }
            SLOT_RUNNING => {
                // SR_WASM_PATCH: browsers forbid Atomics.wait on the main
                // thread (tid 0) -- spin-poll instead. Workers keep the real
                // atomic wait (20ms poll).
                if is_main {
                    main_spins = main_spins.wrapping_add(1);
                    if (main_spins & 0xFFFF) == 0 && (now_ms() - join_start_ms) >= 10_000.0 {
                        panic!(
                            "[w0-JOIN] main thread deadlocked joining w{} >10s (phase={})",
                            tid,
                            phase_of(tid)
                        );
                    }
                    #[cfg(target_arch = "wasm32")]
                    core::hint::spin_loop();
                    continue;
                }
                #[cfg(target_arch = "wasm32")]
                unsafe {
                    core::arch::wasm32::memory_atomic_wait32(
                        slot.state.as_ptr().cast::<i32>(),
                        SLOT_RUNNING as i32,
                        20_000_000, // 20ms poll
                    );
                }
            }
            _ => return,
        }
    }
}

/// Per-thread stack pool base (slot i uses [base + i*size, base + (i+1)*size)).
#[unsafe(export_name = "sr_stack_base")]
pub extern "C" fn sr_stack_base() -> *mut u8 {
    core::ptr::addr_of!(STACK_POOL.0) as *mut u8
}

#[unsafe(export_name = "sr_stack_size")]
pub extern "C" fn sr_stack_size() -> u32 {
    WORKER_STACK_SIZE as u32
}

/// SR_WASM_PATCH: the stack TOP for worker `tid` -- its heap-backed block when
/// the spawn asked for more than a pool slot, else the TOP of pool slot
/// (tid-1): `pool_base + tid * WORKER_STACK_SIZE`. The stack grows DOWN, so a
/// slot's top is its thread's starting sp. (The historical JS formula
/// `base + (tid-1)*size` started tid 1 AT the pool's first byte, so its frames
/// grew straight into the rodata/statics below the pool -- corrupted panic
/// locations, "fatal runtime error" strings in dumps, phantom crashes.)
#[unsafe(export_name = "sr_thread_stack")]
pub extern "C" fn sr_thread_stack(tid: u32) -> *mut u8 {
    if tid == 0 || tid as usize > MAX_THREADS {
        return core::ptr::null_mut();
    }
    let slot = &SLOTS[tid as usize - 1];
    let base = slot.stack_base.load(Ordering::Acquire) as usize;
    let size = slot.stack_size.load(Ordering::Acquire);
    if base != 0 && size != 0 {
        (base + size) as *mut u8
    } else {
        unsafe { (core::ptr::addr_of!(STACK_POOL.0) as *mut u8).add(tid as usize * WORKER_STACK_SIZE) }
    }
}

/// Allocate a TLS block for a worker (JS then runs `__wasm_init_tls(ptr)`).
#[unsafe(export_name = "sr_tls_alloc")]
pub extern "C" fn sr_tls_alloc(size: u32) -> *mut u8 {
    if size as usize > TLS_BLOCK_SIZE {
        return crate::ptr::null_mut();
    }
    let off = TLS_BUMP.fetch_add(size as usize, Ordering::AcqRel);
    if off + size as usize > TLS_POOL.0.len() {
        return crate::ptr::null_mut();
    }
    unsafe { (core::ptr::addr_of!(TLS_POOL.0) as *mut u8).add(off) }
}

/// SR_WASM_PATCH: per-slot TLS. The legacy bump above never recycled, so the
/// 2 MiB pool capped the process at 2 MiB / __tls_size spawns for its whole
/// lifetime: on the web the pool ran dry mid-session, the next worker died
/// before `sr_thread_entry`, its slot stayed RUNNING forever and every joiner
/// hung silently. A slot's region is free again once its thread has exited —
/// slots only recycle through `join_thread`, which requires SLOT_EXITED — so
/// worker `tid` can own `TLS_POOL[(tid-1) * TLS_BLOCK_SIZE]` outright.
#[unsafe(export_name = "sr_tls_alloc_for")]
pub extern "C" fn sr_tls_alloc_for(tid: u32, size: u32) -> *mut u8 {
    if tid == 0 || tid as usize > MAX_THREADS || size as usize > TLS_BLOCK_SIZE {
        return crate::ptr::null_mut();
    }
    unsafe {
        (core::ptr::addr_of!(TLS_POOL.0) as *mut u8).add((tid as usize - 1) * TLS_BLOCK_SIZE)
    }
}

pub fn yield_now() {
    // SR_WASM_PATCH: browsers forbid Atomics.wait on the main thread (even
    // with a zero timeout). Main thread: a pure spin hint. Workers: the
    // zero-timeout wait (a no-op that still reaches the scheduler).
    if current_tid() == 0 {
        #[cfg(target_arch = "wasm32")]
        core::hint::spin_loop();
        return;
    }
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let mut x: u32 = 0;
        core::arch::wasm32::memory_atomic_wait32(&mut x as *mut u32 as *mut i32, 1, 0);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {}
}

pub fn available_parallelism() -> io::Result<NonZero<usize>> {
    if let Some(v) = getenv(crate::ffi::OsStr::new("SR_PARALLELISM")) {
        if let Ok(n) = v.to_string_lossy().trim().parse::<usize>() {
            if let Some(nz) = NonZero::new(n.max(1)) {
                return Ok(nz);
            }
        }
    }
    NonZero::new(4).ok_or_else(|| io::Error::UNKNOWN_THREAD_COUNT)
}

pub fn current_os_id() -> Option<u64> {
    Some(current_tid() as u64)
}

pub fn set_name(_name: &crate::ffi::CStr) {}
