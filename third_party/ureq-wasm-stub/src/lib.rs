//! `ureq` 2's API surface for the wasm32 browser build, backed by the host's
//! synchronous `sr_http_request` / `sr_http_read_more` bridge (via `net-worker.js`
//! + SharedArrayBuffer IPC + CORS proxy pool for Microsoft/Minecraft Services).
//!
//! Only compiled for `target_arch = "wasm32"`; native builds keep upstream
//! `ureq` untouched.

use std::fmt;
use std::io::{self, Cursor, Read};
use std::time::Duration;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "sr")]
unsafe extern "C" {
    fn sr_http_request(
        req_ptr: *const u8,
        req_len: u32,
        resp_ptr: *mut u8,
        resp_cap: u32,
    ) -> i32;
    fn sr_http_read_more(resp_ptr: *mut u8, resp_cap: u32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_http_request(
    _req_ptr: *const u8,
    _req_len: u32,
    _resp_ptr: *mut u8,
    _resp_cap: u32,
) -> i32 {
    -1
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_http_read_more(_resp_ptr: *mut u8, _resp_cap: u32) -> i32 {
    -1
}

/// An HTTP agent backed by the browser host fetch bridge.
#[derive(Debug, Clone, Default)]
pub struct Agent {
    config: AgentConfig,
}

#[derive(Debug, Clone, Default)]
struct AgentConfig {
    user_agent: Option<String>,
}

/// Builder for [`Agent`].
#[derive(Debug, Clone, Default)]
pub struct AgentBuilder {
    config: AgentConfig,
}

impl AgentBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn timeout(self, _timeout: Duration) -> Self {
        self
    }

    pub fn timeout_connect(self, _timeout: Duration) -> Self {
        self
    }

    pub fn timeout_read(self, _timeout: Duration) -> Self {
        self
    }

    pub fn user_agent(mut self, agent: &str) -> Self {
        self.config.user_agent = Some(agent.to_owned());
        self
    }

    pub fn redirects(self, _n: usize) -> Self {
        self
    }

    pub fn build(self) -> Agent {
        Agent { config: self.config }
    }
}

impl Agent {
    /// Begins a request with an explicit method.
    pub fn request(&self, method: &str, url: &str) -> Request {
        let mut headers = Vec::new();
        if let Some(ua) = &self.config.user_agent {
            headers.push(("User-Agent".to_owned(), ua.clone()));
        }
        Request {
            method: method.to_owned(),
            url: url.to_owned(),
            headers,
            queries: Vec::new(),
        }
    }

    pub fn get(&self, url: &str) -> Request {
        self.request("GET", url)
    }

    pub fn post(&self, url: &str) -> Request {
        self.request("POST", url)
    }

    pub fn put(&self, url: &str) -> Request {
        self.request("PUT", url)
    }

    pub fn delete(&self, url: &str) -> Request {
        self.request("DELETE", url)
    }
}

/// A request under construction, executed synchronously via `sr_http_request`.
#[derive(Debug, Clone)]
pub struct Request {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    queries: Vec<(String, String)>,
}

impl Request {
    /// Sets a header.
    pub fn set(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Adds a query parameter.
    pub fn query(mut self, name: &str, value: &str) -> Self {
        self.queries.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Sends the request with no body.
    pub fn call(self) -> Result<Response, Error> {
        self.execute(&[])
    }

    /// Sends the request with a string body.
    pub fn send_string(self, body: &str) -> Result<Response, Error> {
        self.execute(body.as_bytes())
    }

    /// Sends the request with a byte body.
    pub fn send_bytes(self, body: &[u8]) -> Result<Response, Error> {
        self.execute(body)
    }

    /// Sends the request with any body `SendBody` accepts.
    pub fn send(self, body: impl Into<SendBody>) -> Result<Response, Error> {
        let bytes = match body.into() {
            SendBody::Bytes(b) => b,
            SendBody::Reader(mut r) => {
                let mut out = Vec::new();
                if let Err(e) = r.read_to_end(&mut out) {
                    return Err(Error::Transport(Transport {
                        kind: ErrorKind::Io,
                        url: self.url,
                        message: format!("failed to read request body: {e}"),
                    }));
                }
                out
            }
        };
        self.execute(&bytes)
    }

    fn build_full_url(&self) -> String {
        if self.queries.is_empty() {
            return self.url.clone();
        }
        let mut out = self.url.clone();
        let mut has_q = out.contains('?');
        for (k, v) in &self.queries {
            out.push(if has_q { '&' } else { '?' });
            has_q = true;
            push_percent_encoded(&mut out, k);
            out.push('=');
            push_percent_encoded(&mut out, v);
        }
        out
    }

    fn execute(self, body: &[u8]) -> Result<Response, Error> {
        let full_url = self.build_full_url();
        let mut req = Vec::with_capacity(64 + full_url.len() + body.len());
        put_bytes(&mut req, self.method.as_bytes());
        put_bytes(&mut req, full_url.as_bytes());
        req.extend_from_slice(&(self.headers.len() as u32).to_le_bytes());
        for (k, v) in &self.headers {
            put_bytes(&mut req, k.as_bytes());
            put_bytes(&mut req, v.as_bytes());
        }
        put_bytes(&mut req, body);

        let mut buf = vec![0u8; 65536];
        let n = unsafe {
            sr_http_request(
                req.as_ptr(),
                req.len() as u32,
                buf.as_mut_ptr(),
                buf.len() as u32,
            )
        };
        if n < 0 {
            return Err(Error::Transport(Transport {
                kind: ErrorKind::ConnectionFailed,
                url: full_url,
                message: format!("browser HTTP bridge failed ({} err={n})", self.method),
            }));
        }
        let len = n as usize;
        let raw = if len <= buf.len() {
            buf.truncate(len);
            buf
        } else {
            let mut big = vec![0u8; len];
            let got = unsafe { sr_http_read_more(big.as_mut_ptr(), big.len() as u32) };
            if got < 0 {
                return Err(Error::Transport(Transport {
                    kind: ErrorKind::Io,
                    url: full_url,
                    message: format!("browser HTTP bridge read_more failed (err={got})"),
                }));
            }
            big.truncate((got as usize).min(len));
            big
        };

        let resp = parse_response(&raw).ok_or_else(|| {
            Error::Transport(Transport {
                kind: ErrorKind::Io,
                url: full_url.clone(),
                message: "malformed response from browser HTTP bridge".to_owned(),
            })
        })?;

        if resp.status >= 400 {
            Err(Error::Status(resp.status, resp))
        } else {
            Ok(resp)
        }
    }
}

fn push_percent_encoded(out: &mut String, s: &str) {
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
}

fn put_bytes(out: &mut Vec<u8>, data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(data);
}

fn take_u32(raw: &[u8], off: &mut usize) -> Option<u32> {
    let end = off.checked_add(4)?;
    if end > raw.len() {
        return None;
    }
    let v = u32::from_le_bytes([raw[*off], raw[*off + 1], raw[*off + 2], raw[*off + 3]]);
    *off = end;
    Some(v)
}

fn take_bytes<'a>(raw: &'a [u8], off: &mut usize) -> Option<&'a [u8]> {
    let len = take_u32(raw, off)? as usize;
    let end = off.checked_add(len)?;
    if end > raw.len() {
        return None;
    }
    let slice = &raw[*off..end];
    *off = end;
    Some(slice)
}

fn parse_response(raw: &[u8]) -> Option<Response> {
    let mut off = 0usize;
    let status = take_u32(raw, &mut off)? as u16;
    let hdr_count = take_u32(raw, &mut off)? as usize;
    let mut headers = Vec::with_capacity(hdr_count.min(128));
    for _ in 0..hdr_count {
        let k = String::from_utf8_lossy(take_bytes(raw, &mut off)?).into_owned();
        let v = String::from_utf8_lossy(take_bytes(raw, &mut off)?).into_owned();
        headers.push((k, v));
    }
    let body = take_bytes(raw, &mut off)?.to_vec();
    Some(Response {
        status,
        headers,
        body,
    })
}

/// A request body.
pub enum SendBody {
    Bytes(Vec<u8>),
    Reader(Box<dyn Read + Send + Sync + 'static>),
}

impl std::fmt::Debug for SendBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SendBody::Bytes(bytes) => f.debug_tuple("Bytes").field(bytes).finish(),
            SendBody::Reader(_) => f.write_str("Reader(<dyn Read>)"),
        }
    }
}

impl From<&str> for SendBody {
    fn from(value: &str) -> Self {
        SendBody::Bytes(value.as_bytes().to_vec())
    }
}

impl From<String> for SendBody {
    fn from(value: String) -> Self {
        SendBody::Bytes(value.into_bytes())
    }
}

impl From<Vec<u8>> for SendBody {
    fn from(value: Vec<u8>) -> Self {
        SendBody::Bytes(value)
    }
}

/// Wraps a streaming `Read` body for [`Request::send`].
pub struct ReadBody<R>(pub R);

impl<R: Read + Send + Sync + 'static> From<ReadBody<R>> for SendBody {
    fn from(value: ReadBody<R>) -> Self {
        SendBody::Reader(Box::new(value.0))
    }
}

/// A transport-level failure.
#[derive(Debug, Clone)]
pub struct Transport {
    kind: ErrorKind,
    url: String,
    message: String,
}

impl Transport {
    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub fn url(&self) -> Option<&str> {
        Some(&self.url)
    }
}

impl fmt::Display for Transport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {} ({})", self.kind, self.message, self.url)
    }
}

impl std::error::Error for Transport {}

/// The classes of transport failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    ConnectionFailed,
    Io,
}

impl fmt::Display for ErrorKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ErrorKind::ConnectionFailed => f.write_str("ConnectionFailed"),
            ErrorKind::Io => f.write_str("Io"),
        }
    }
}

/// A request's outcome: a status with its response, or a transport failure.
#[derive(Debug)]
pub enum Error {
    Status(u16, Response),
    Transport(Transport),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Status(status, _) => write!(f, "status code {status}"),
            Error::Transport(transport) => write!(f, "{transport}"),
        }
    }
}

impl std::error::Error for Error {}

/// A received HTTP response.
#[derive(Debug, Clone)]
pub struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    /// The status code.
    pub fn status(&self) -> u16 {
        self.status
    }

    /// A response header, case-insensitive.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// The `content-type` header, `""` when absent.
    pub fn content_type(&self) -> &str {
        self.header("content-type")
            .and_then(|v| v.split(';').next())
            .map(str::trim)
            .unwrap_or("")
    }

    /// The body as a string.
    pub fn into_string(self) -> Result<String, io::Error> {
        String::from_utf8(self.body)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// The body as a reader.
    pub fn into_reader(self) -> impl Read {
        Cursor::new(self.body)
    }
}

/// A one-shot GET on a fresh agent, as the top-level `ureq::get` offers.
pub fn get(url: &str) -> Request {
    Agent::default().get(url)
}

/// A one-shot POST on a fresh agent.
pub fn post(url: &str) -> Request {
    Agent::default().post(url)
}
