//! The API vocabulary re-exported by `sunrise-mod-api`.
#![deny(missing_docs)]
#![forbid(unsafe_code)]
#![deny(ambiguous_glob_reexports)]
extern crate self as mod_api;

use std::sync::{Arc, OnceLock};

use serde_json::{Map, Value};
use std::time::Duration;

mod generated_host {
    include!(concat!(env!("OUT_DIR"), "/mod_api_generated_host.rs"));
}

// no wire: type alias inherits the Wire policy of its tuple or Result target.
/// Result of accessing or decoding an attachment.
pub type AttachmentResult<T> = std::result::Result<T, AttachmentError>;

mod generated {
    include!(concat!(env!("OUT_DIR"), "/mod_api_generated.rs"));
}

include!(concat!(env!("OUT_DIR"), "/mod_api_exports_root.rs"));

/// Auto-generated Sunrise Wire ABI v2 host dispatcher.
#[cfg(feature = "wasm-host")]
#[doc(hidden)]
#[allow(missing_docs, unused_variables, unused_mut, unused_imports, clippy::all)]
pub mod wire_v2_host {
    include!(concat!(env!("OUT_DIR"), "/wire_v2_host.rs"));
}

/// Auto-generated Sunrise Wire ABI v2 guest proxy.
#[cfg(feature = "wasm-guest")]
#[doc(hidden)]
#[allow(missing_docs, unused_variables, unused_mut, unused_imports, clippy::all)]
pub mod wire_v2_guest {
    include!(concat!(env!("OUT_DIR"), "/wire_v2_guest.rs"));
}


/// Safe guest-side Wire v2 canonical hook dispatcher.
#[cfg(feature = "wasm-guest")]
#[doc(hidden)]
pub mod wire_v2_guest_hooks;
