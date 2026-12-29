//! Thin WASM FFI guest shim for Sunrise Wire ABI v2 (`wasm-guest` feature).

use std::cell::RefCell;
use std::sync::OnceLock;

use mod_vocab::wire::{Wire, Writer};
use mod_vocab::wire_v2_guest::{WIRE_V2_ABI_FINGERPRINT, WireV2Transport};
use mod_vocab::wire_v2_guest_hooks::{dispatch_hook_v2, subscribed_canonical_ids};

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "sr_wire_v2")]
unsafe extern "C" {
    fn sr_wire_v2_host(
        op: u32,
        req_ptr: *const u8,
        req_len: u32,
        out_ptr: *mut u8,
        out_cap: u32,
    ) -> i32;
    fn sr_wire_v2_host_reply(out_ptr: *mut u8, out_cap: u32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wire_v2_host(
    _op: u32,
    _req_ptr: *const u8,
    _req_len: u32,
    _out_ptr: *mut u8,
    _out_cap: u32,
) -> i32 {
    -2
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wire_v2_host_reply(_out_ptr: *mut u8, _out_cap: u32) -> i32 {
    0
}

#[derive(Clone, Copy, Default)]
pub struct WasmWireV2Transport;

impl WireV2Transport for WasmWireV2Transport {
    fn call(&self, op: u32, req: &[u8]) -> Result<Vec<u8>, u32> {
        let mut buf = vec![0u8; 4096];
        let n = unsafe {
            sr_wire_v2_host(
                op,
                req.as_ptr(),
                req.len() as u32,
                buf.as_mut_ptr(),
                buf.len() as u32,
            )
        };
        if n < 0 {
            return Err((-n) as u32);
        }
        let len = n as usize;
        if len == 0 {
            return Ok(Vec::new());
        }
        if len <= buf.len() {
            buf.truncate(len);
            return Ok(buf);
        }
        let mut big = vec![0u8; len];
        let copied = unsafe { sr_wire_v2_host_reply(big.as_mut_ptr(), len as u32) };
        if copied < 0 {
            return Err((-copied) as u32);
        }
        big.truncate((copied as usize).min(len));
        Ok(big)
    }
}

fn log_guest_msg(msg: &str) {
    let bytes = msg.as_bytes();
    unsafe {
        let _ = sr_wire_v2_host(0, bytes.as_ptr(), bytes.len() as u32, std::ptr::null_mut(), 0);
    }
}

thread_local! {
    static PENDING_HOOK_REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

static HOOKS_INSTANCE: OnceLock<Box<dyn mod_vocab::Hooks>> = OnceLock::new();

pub fn abi_fingerprint() -> u64 {
    WIRE_V2_ABI_FINGERPRINT
}

pub fn guest_alloc(len: u32) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let mut buf = Vec::<u8>::with_capacity(len as usize);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

pub fn guest_dealloc(ptr: *mut u8, len: u32) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe {
        let _ = Vec::from_raw_parts(ptr, 0, len as usize);
    }
}

pub fn guest_subscriptions(
    ctor: fn() -> Box<dyn mod_vocab::Hooks>,
    out_ptr: *mut u8,
    out_cap: u32,
) -> i32 {
    let hooks = HOOKS_INSTANCE.get_or_init(ctor);
    let ids = subscribed_canonical_ids(hooks.as_ref());
    let mut w = Writer::new();
    ids.put(&mut w);
    let bytes = w.into_bytes();
    let len = bytes.len();
    if len <= out_cap as usize && !out_ptr.is_null() {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, len);
        }
        return len as i32;
    }
    PENDING_HOOK_REPLY.with(|c| *c.borrow_mut() = bytes);
    len as i32
}

pub fn guest_call_hook(
    ctor: fn() -> Box<dyn mod_vocab::Hooks>,
    hook_id: i32,
    req_ptr: *const u8,
    req_len: u32,
    out_ptr: *mut u8,
    out_cap: u32,
) -> i32 {
    let hooks = HOOKS_INSTANCE.get_or_init(ctor);
    let req: &[u8] = if req_len == 0 || req_ptr.is_null() {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(req_ptr, req_len as usize) }
    };

    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        dispatch_hook_v2(hooks.as_ref(), WasmWireV2Transport, hook_id, req)
    }));

    let reply = match outcome {
        Ok(bytes) => bytes,
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                format!("hook {hook_id} panicked: {s}")
            } else if let Some(s) = payload.downcast_ref::<String>() {
                format!("hook {hook_id} panicked: {s}")
            } else {
                format!("hook {hook_id} panicked")
            };
            log_guest_msg(&msg);
            Vec::new()
        }
    };

    let len = reply.len();
    if len == 0 {
        return 0;
    }
    if len <= out_cap as usize && !out_ptr.is_null() {
        unsafe {
            std::ptr::copy_nonoverlapping(reply.as_ptr(), out_ptr, len);
        }
        return len as i32;
    }
    PENDING_HOOK_REPLY.with(|c| *c.borrow_mut() = reply);
    len as i32
}

pub fn guest_hook_reply(out_ptr: *mut u8, out_cap: u32) -> i32 {
    PENDING_HOOK_REPLY.with(|c| {
        let bytes = std::mem::take(&mut *c.borrow_mut());
        let n = bytes.len().min(out_cap as usize);
        if n > 0 && !out_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, n);
            }
        }
        n as i32
    })
}


/// Panic-free monotonic `Instant` replacement for `wasm32-unknown-unknown` guests.
/// `std::time::Instant::now()` unconditionally panics on `wasm32-unknown-unknown`;
/// this lightweight drop-in uses an atomic microsecond counter so timers/caches work cleanly.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WasmInstant(u64);

impl WasmInstant {
    pub fn now() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static CLOCK_US: AtomicU64 = AtomicU64::new(1_000_000);
        Self(CLOCK_US.fetch_add(1_000, Ordering::Relaxed))
    }
    pub fn duration_since(&self, earlier: WasmInstant) -> std::time::Duration {
        std::time::Duration::from_micros(self.0.saturating_sub(earlier.0))
    }
    pub fn checked_duration_since(&self, earlier: WasmInstant) -> Option<std::time::Duration> {
        self.0.checked_sub(earlier.0).map(std::time::Duration::from_micros)
    }
    pub fn saturating_duration_since(&self, earlier: WasmInstant) -> std::time::Duration {
        std::time::Duration::from_micros(self.0.saturating_sub(earlier.0))
    }
    pub fn elapsed(&self) -> std::time::Duration {
        Self::now().saturating_duration_since(*self)
    }
    pub fn checked_add(&self, duration: std::time::Duration) -> Option<WasmInstant> {
        self.0.checked_add(duration.as_micros().min(u64::MAX as u128) as u64).map(WasmInstant)
    }
    pub fn checked_sub(&self, duration: std::time::Duration) -> Option<WasmInstant> {
        self.0.checked_sub(duration.as_micros().min(u64::MAX as u128) as u64).map(WasmInstant)
    }
}

impl std::ops::Add<std::time::Duration> for WasmInstant {
    type Output = WasmInstant;
    fn add(self, rhs: std::time::Duration) -> WasmInstant {
        self.checked_add(rhs).unwrap_or(WasmInstant(u64::MAX))
    }
}

impl std::ops::Sub<std::time::Duration> for WasmInstant {
    type Output = WasmInstant;
    fn sub(self, rhs: std::time::Duration) -> WasmInstant {
        self.checked_sub(rhs).unwrap_or(WasmInstant(0))
    }
}

impl std::ops::Sub<WasmInstant> for WasmInstant {
    type Output = std::time::Duration;
    fn sub(self, rhs: WasmInstant) -> std::time::Duration {
        self.saturating_duration_since(rhs)
    }
}

/// Panic-free `SystemTime` replacement for `wasm32-unknown-unknown` guests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WasmSystemTime(u64);

impl WasmSystemTime {
    pub const UNIX_EPOCH: WasmSystemTime = WasmSystemTime(0);
    pub fn now() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static EPOCH_MS: AtomicU64 = AtomicU64::new(1_767_000_000_000);
        Self(EPOCH_MS.fetch_add(1, Ordering::Relaxed))
    }
    pub fn duration_since(&self, earlier: WasmSystemTime) -> Result<std::time::Duration, std::time::Duration> {
        if self.0 >= earlier.0 {
            Ok(std::time::Duration::from_millis(self.0 - earlier.0))
        } else {
            Err(std::time::Duration::from_millis(earlier.0 - self.0))
        }
    }
    pub fn elapsed(&self) -> Result<std::time::Duration, std::time::Duration> {
        Self::now().duration_since(*self)
    }
}
