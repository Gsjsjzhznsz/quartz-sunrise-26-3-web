//! Browser WASM TCP stream bridged to a JavaScript Wisp v1 WebSocket-to-TCP relay
//! pool via synchronous `sr` host imports (`SharedArrayBuffer` + `Atomics.wait`).
//!
//! All multiplayer server pings and logins run on spawned Worker threads where
//! `Atomics.wait` is permitted, so blocking `connect` / `read` / `write` calls
//! work transparently through the standard `sunrise_protocol::Connection` pipeline
//! without blocking the browser main UI thread.

use std::{
    io::{Error, ErrorKind, Read, Result, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

#[link(wasm_import_module = "sr")]
unsafe extern "C" {
    /// Opens a TCP stream through the benchmarked Wisp relay pool.
    /// Returns a positive handle (> 0) on success, or negative error code:
    ///   -1 = connection refused / general failure
    ///   -2 = timed out
    ///   -3 = unknown host / DNS failure
    ///   -4 = no Wisp relay node available
    fn sr_tcp_connect(host_ptr: *const u8, host_len: usize, port: u32, timeout_ms: u32) -> i32;

    /// Blocking read from handle into `buf_ptr[..buf_len]`.
    /// `timeout_ms == 0` means wait indefinitely until data arrives or closed.
    /// Returns:
    ///   > 0 = bytes read
    ///     0 = EOF (remote closed)
    ///    -2 = timed out (`ErrorKind::TimedOut`)
    ///    -5 = closed locally (`ErrorKind::NotConnected`)
    ///    <0 = connection reset / I/O error
    fn sr_tcp_read(handle: i32, buf_ptr: *mut u8, buf_len: usize, timeout_ms: u32) -> i32;

    /// Writes `data_ptr[..data_len]` to the Wisp stream.
    /// Returns bytes written (>= 0), or negative on error.
    fn sr_tcp_write(handle: i32, data_ptr: *const u8, data_len: usize) -> i32;

    /// Closes the stream handle and wakes any thread blocked in `sr_tcp_read`.
    fn sr_tcp_close(handle: i32);

    /// Opens a reverse-tunneled LAN listener through the Terracotta WebSocket bridge.
    /// Returns the assigned port (> 0) on success, or negative error code:
    ///   -1 = bridge not configured
    ///   -2 = timed out waiting for bridge
    ///   -3 = bridge connection / room creation failed
    fn sr_lan_open(port: u32) -> i32;

    /// Waits up to `timeout_ms` for an incoming guest stream from the Terracotta bridge.
    /// Returns:
    ///   > 0 = accepted stream handle (usable with `sr_tcp_read`/`sr_tcp_write`/`sr_tcp_close`)
    ///     0 = timed out (WouldBlock)
    ///    -1 = listener closed
    fn sr_lan_accept(timeout_ms: u32) -> i32;

    /// Closes the active LAN listener and tears down the Terracotta room.
    fn sr_lan_close();
}

struct Inner {
    handle: i32,
    read_timeout_ms: AtomicU32,
    closed: AtomicBool,
}

impl Inner {
    fn close_once(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            unsafe {
                sr_tcp_close(self.handle);
            }
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.close_once();
    }
}

#[derive(Clone)]
pub struct WasmTcpStream(Arc<Inner>);

impl WasmTcpStream {
    pub fn connect(host: &str, port: u16, timeout: Duration) -> crate::Result<Self> {
        let timeout_ms = timeout.as_millis().clamp(1000, u32::MAX as u128) as u32;
        let handle = unsafe { sr_tcp_connect(host.as_ptr(), host.len(), u32::from(port), timeout_ms) };
        if handle > 0 {
            return Ok(Self(Arc::new(Inner {
                handle,
                read_timeout_ms: AtomicU32::new(0),
                closed: AtomicBool::new(false),
            })));
        }
        let msg = match handle {
            -2 => format!("Connection timed out connecting to {host}:{port} via Wisp relay"),
            -3 => format!("Unknown host {host} (relay DNS lookup failed)"),
            -4 => "No healthy Wisp TCP relay node available — open Network Relay settings to test or add a node".to_owned(),
            _ => format!("Connection refused: {host}:{port} (Wisp relay error {handle})"),
        };
        Err(crate::Error::new(msg))
    }

    pub fn from_handle(handle: i32) -> Self {
        Self(Arc::new(Inner {
            handle,
            read_timeout_ms: AtomicU32::new(0),
            closed: AtomicBool::new(false),
        }))
    }

    pub fn try_clone(&self) -> Result<Self> {
        Ok(self.clone())
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> Result<()> {
        let ms = timeout
            .map(|d| d.as_millis().clamp(1, u32::MAX as u128) as u32)
            .unwrap_or(0);
        self.0.read_timeout_ms.store(ms, Ordering::Relaxed);
        Ok(())
    }

    pub fn is_closed(&self) -> bool {
        self.0.closed.load(Ordering::Acquire)
    }

    pub fn shutdown(&self) {
        self.0.close_once();
    }
}

impl Read for WasmTcpStream {
    fn read(&mut self, out: &mut [u8]) -> Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        if self.0.closed.load(Ordering::Acquire) {
            return Err(Error::new(ErrorKind::NotConnected, "WASM TCP stream closed"));
        }
        let timeout_ms = self.0.read_timeout_ms.load(Ordering::Relaxed);
        let n = unsafe { sr_tcp_read(self.0.handle, out.as_mut_ptr(), out.len(), timeout_ms) };
        if n >= 0 {
            Ok(n as usize)
        } else {
            Err(match n {
                -2 => Error::new(ErrorKind::TimedOut, "WASM TCP read timed out"),
                -5 => Error::new(ErrorKind::NotConnected, "WASM TCP stream closed"),
                _ => Error::new(ErrorKind::ConnectionReset, format!("WASM TCP read error ({n})")),
            })
        }
    }
}

impl Write for WasmTcpStream {
    fn write(&mut self, data: &[u8]) -> Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        if self.0.closed.load(Ordering::Acquire) {
            return Err(Error::new(ErrorKind::BrokenPipe, "WASM TCP stream closed"));
        }
        let n = unsafe { sr_tcp_write(self.0.handle, data.as_ptr(), data.len()) };
        if n >= 0 {
            Ok(n as usize)
        } else {
            Err(Error::new(ErrorKind::BrokenPipe, format!("WASM TCP write error ({n})")))
        }
    }

    fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

pub fn lan_open(port: u16) -> Result<u16> {
    let rc = unsafe { sr_lan_open(u32::from(port)) };
    if rc > 0 && rc <= 65535 {
        return Ok(rc as u16);
    }
    let msg = match rc {
        -1 => "未配置陶瓦联机桥接地址：请先在「陶瓦联机」页面填入桥接 WebSocket 地址",
        -2 => "连接陶瓦桥接超时，请检查桥接服务是否在线",
        _ => "陶瓦桥接开房失败，请检查桥接日志与网络连通性",
    };
    Err(Error::other(msg))
}

pub fn lan_accept(timeout_ms: u32) -> Result<Option<WasmTcpStream>> {
    let rc = unsafe { sr_lan_accept(timeout_ms) };
    if rc > 0 {
        return Ok(Some(WasmTcpStream::from_handle(rc)));
    }
    if rc == 0 {
        return Ok(None);
    }
    Err(Error::new(ErrorKind::NotConnected, "LAN bridge closed"))
}

pub fn lan_close() {
    unsafe { sr_lan_close() };
}
