//! Browser-side dynamic WASM mod bridge (`wasm32` only) — Horizon ABI v1 host protocol.
//!
//! Connects Sunrise's native `Hooks`, `Registrar`, `ServerHost`, `ClientHost`,
//! `DrawContext`, `ScreensClientHost`, and `Menus*` traits synchronously across
//! the browser JS shell (`sr-wasm-mods.js`) to dynamically linked `.hmod` / `.smod`
//! WASM guest modules.

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use mod_api::prelude::KeysBackend as _;
use mod_api::wire::{Reader, Writer};
use mod_api::{
    AttackEntityEvent, BlockClick, BlockEntityPart, BlockEntityTypeKey, BlockKey, BlockPart,
    BlockState, EffectCategory, EffectKey, EnchantmentKey, EntityRef, EntityTypeKey, FluidKey,
    HostBlockStates, KeyRegistration, LevelRef, MenuKey,
    ClientHost, ClientLevelLoadEvent, ClientLevelUnloadEvent, ClientTickPostEvent,
    ClientTickPreEvent, ComputeFovEvent, Dist, DrawContext, ExperienceOrbMergeEvent, Flow,
    GuiLayerPostEvent, GuiLayerPreEvent, HookId, HostSide, Identifier, InputKeyEvent,
    InteractionResult, ItemAttributeModifierEvent, ItemClick, ItemKey, ItemPart, ItemStack,
    KeyMappingPreEvent, LeftClickBlockEvent, LeftClickEmptyEvent, LevelTickPostEvent,
    LevelTickPreEvent, LifecycleContext, LivingEntityUseItemStartEvent,
    LivingEntityUseItemStopEvent, LivingEntityUseItemTickEvent, MenuClick, MenuClickedEvent,
    MenuPart, MenuRef, MenuRemovedEvent, ModContainer, ModEnergyBuffer, ModEntry, ModFluidTanks,
    MouseButtonPostEvent, MouseButtonPreEvent, MouseScrollingEvent, PickupXpEvent,
    PlayerBreakSpeedEvent, PlayerDestroyedBlockEvent, PlayerLoggedInEvent, PlayerLoggedOutEvent,
    PlayerRef, PlayerTickPostEvent, RegisterCommandsEvent, Registrar, RegistrationContext,
    RenderGuiPostEvent, RenderGuiPreEvent, RightClickBlockEvent, RightClickEmptyEvent,
    RightClickItemEvent, ScreenCharTypedPreEvent, ScreenKeyPressedPreEvent,
    ScreenKeyReleasedPreEvent, ScreenMouseButtonPressedPreEvent,
    ScreenMouseButtonReleasedPreEvent, ScreenMouseDraggedPreEvent, ScreenMouseScrolledPreEvent,
    ScreenRenderPostEvent, ScreenRenderPreEvent, ScreenView, ServerHost, ServerTickEvent,
    SettingSpec, Text, TriState, UseItemOnBlockEvent,
};

// ─── Horizon ABI v1 Hook IDs (verified against horizon-mod-api v1 dispatch) ──

mod hook_id {
    // Canonical hook IDs exchanged with `sr-wasm-mods.js`, which maps each
    // canonical ID to its hook name and then dynamically resolves each guest
    // `.hmod`'s own `hook_name(op)` dispatch table.
    pub const REGISTER: i32 = 1;
    pub const LEVEL_TICK_PRE: i32 = 9;
    pub const SERVER_TICK: i32 = 10;
    pub const LEVEL_TICK_POST: i32 = 12;
    pub const REGISTER_COMMANDS: i32 = 20;
    pub const MENU_CLICKED: i32 = 22;
    pub const MENU_CLOSED: i32 = 23;
    pub const RIGHT_CLICK_BLOCK: i32 = 25;
    pub const ATTACK_ENTITY: i32 = 31;
    pub const RUN_MOD_COMMAND: i32 = 32;
    pub const PLAYER_TICK_POST: i32 = 41;
    pub const PLAYER_LOGGED_IN: i32 = 51;
    pub const PLAYER_LOGGED_OUT: i32 = 52;
    pub const LEFT_CLICK_BLOCK: i32 = 57;
    pub const SCREEN_RENDER_POST: i32 = 59;
    pub const SCREEN_MOUSE_BUTTON_PRESSED_PRE: i32 = 61;
    pub const SCREEN_MOUSE_BUTTON_RELEASED_PRE: i32 = 62;
    pub const SCREEN_KEY_PRESSED_PRE: i32 = 74;
    pub const SCREEN_CHAR_TYPED_PRE: i32 = 73;
    pub const COMPUTE_FOV: i32 = 77;
    pub const MOUSE_SCROLLING: i32 = 91;
    pub const LIVING_ENTITY_USE_ITEM_START: i32 = 104;
    pub const SCREEN_MOUSE_SCROLLED_PRE: i32 = 106;
    pub const MOUSE_BUTTON_PRE: i32 = 115;
    pub const MOUSE_BUTTON_POST: i32 = 116;
    pub const SCREEN_KEY_RELEASED_PRE: i32 = 120;
    pub const INPUT_KEY: i32 = 125;
    pub const SCREEN_MOUSE_DRAGGED_PRE: i32 = 92;
    pub const LIVING_ENTITY_USE_ITEM_TICK: i32 = 133;
    pub const LIVING_ENTITY_USE_ITEM_STOP: i32 = 135;
    pub const CLIENT_LEVEL_LOAD: i32 = 141;
    pub const CLIENT_LEVEL_UNLOAD: i32 = 142;
    pub const GUI_LAYER_PRE: i32 = 147;
    pub const GUI_LAYER_POST: i32 = 148;
    pub const CLIENT_TICK_POST: i32 = 360;
    pub const CLIENT_TICK_PRE: i32 = 361;
    pub const ITEM_ATTRIBUTE_MODIFIER: i32 = 462;
    pub const PLAYER_BREAK_SPEED: i32 = 483;
    pub const KEY_MAPPING_PRE: i32 = 540;
    pub const LEFT_CLICK_EMPTY: i32 = 541;
    pub const PLAYER_DESTROYED_BLOCK: i32 = 486;
    pub const RIGHT_CLICK_ITEM: i32 = 554;
    pub const SCREEN_RENDER_PRE: i32 = 570;
    pub const RENDER_GUI_POST: i32 = 519;
    pub const RENDER_GUI_PRE: i32 = 542;
    pub const RIGHT_CLICK_EMPTY: i32 = 687;
    pub const USE_ITEM_ON_BLOCK: i32 = 592;
}

// ─── JS Host Bridge Imports (`sr` module) ────────────────────────────────────

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "sr")]
unsafe extern "C" {
    fn sr_wasm_mods_count() -> u32;
    fn sr_wasm_mods_notify_hook(hook_ptr: *const u8, hook_len: u32, arg0: i32, arg1: i32) -> i32;
    fn sr_wasm_mods_compute_fov(partial: f32, current_degrees: f32) -> f32;
    fn sr_wasm_mods_has_hook(hook_id: i32) -> i32;
    fn sr_wasm_mods_call_hook(
        hook_id: i32,
        req_ptr: *const u8,
        req_len: u32,
        out_ptr: *mut u8,
        out_cap: u32,
    ) -> i32;
    fn sr_wasm_mods_hook_reply(out_ptr: *mut u8, out_cap: u32) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_count() -> u32 {
    0
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_notify_hook(_p: *const u8, _l: u32, _a0: i32, _a1: i32) -> i32 {
    0
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_compute_fov(_p: f32, deg: f32) -> f32 {
    deg
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_has_hook(_hook_id: i32) -> i32 {
    0
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_call_hook(
    _hook_id: i32,
    _req_ptr: *const u8,
    _req_len: u32,
    _out_ptr: *mut u8,
    _out_cap: u32,
) -> i32 {
    -1
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn sr_wasm_mods_hook_reply(_out_ptr: *mut u8, _out_cap: u32) -> i32 {
    0
}

#[inline]
fn notify_hook(name: &str, arg0: i32, arg1: i32) -> i32 {
    unsafe { sr_wasm_mods_notify_hook(name.as_ptr(), name.len() as u32, arg0, arg1) }
}

#[inline]
fn has_hook(hook_id: i32) -> bool {
    unsafe { sr_wasm_mods_has_hook(hook_id) != 0 }
}

fn call_hook_wire(hook_id: i32, req: &[u8]) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; 4096];
    let n = unsafe {
        sr_wasm_mods_call_hook(
            hook_id,
            req.as_ptr(),
            req.len() as u32,
            buf.as_mut_ptr(),
            buf.len() as u32,
        )
    };
    if n < 0 {
        return None;
    }
    let len = n as usize;
    if len <= buf.len() {
        buf.truncate(len);
        return Some(buf);
    }
    let mut big = vec![0u8; len];
    let got = unsafe { sr_wasm_mods_hook_reply(big.as_mut_ptr(), big.len() as u32) };
    if got < 0 {
        return None;
    }
    big.truncate((got as usize).min(len));
    Some(big)
}

// ─── Opaque Key & Handle Tables (1-based u32 handles) ────────────────────────

struct HandleTable<T: Copy> {
    items: Mutex<Vec<T>>,
}

impl<T: Copy> HandleTable<T> {
    const fn new() -> Self {
        Self {
            items: Mutex::new(Vec::new()),
        }
    }

    fn insert(&self, value: T) -> u32 {
        let mut guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(value);
        guard.len() as u32
    }

    fn get(&self, handle: u32) -> Option<T> {
        if handle == 0 {
            return None;
        }
        let guard = self.items.lock().unwrap_or_else(|e| e.into_inner());
        guard.get((handle - 1) as usize).copied()
    }
}

static BET_KEYS: HandleTable<BlockEntityTypeKey> = HandleTable::new();

// ─── Manual Wire Encoders for Non-Wire Context/View Structs ──────────────────

fn put_registration_context(w: &mut Writer, ctx: &RegistrationContext) {
    // data: Option<RegistrationData> -> None
    w.put(&0u8);
    // runtime: Option<RuntimeEnvironment> -> Some
    w.put(&1u8);
    let dist_tag: u32 = match ctx.dist() {
        Dist::Client => 0,
        _ => 1,
    };
    w.put(&dist_tag);
    w.put_str(ctx.game_version());
    w.put_str(ctx.sunrise_version());
    w.put(&ctx.game_tests_enabled());
    // startup: Option<Arc<dyn StartupScreen>> -> None
    w.put(&0u8);
}

fn put_host_side(w: &mut Writer, host: &HostSide<'_>) {
    let disc: u32 = match host {
        HostSide::Server(_) => 0,
        HostSide::Client(_) => 1,
    };
    w.put(&disc);
}

fn put_lifecycle_context(w: &mut Writer, ctx: &LifecycleContext) {
    // authority discriminant (0 = default/integrated)
    w.put(&0u32);
    w.put(&ctx.epoch);
    w.put(&ctx.tick);
}

fn put_screen_view(w: &mut Writer, screen: &ScreenView<'_>) {
    // Horizon ABI v1 ScreenView layout (verified against equivalent.hmod hook 59):
    // id, menu, title, rect, slots (usize -> u64 on wire), mouse, partial_tick.
    w.put_str(screen.id);
    w.put_opt(screen.menu);
    w.put_opt(screen.title);
    w.put(&screen.rect);
    w.put(&(screen.slots as u64));
    w.put(&screen.mouse);
    w.put(&screen.partial_tick);
}

fn put_block_click(w: &mut Writer, click: &BlockClick<'_>) {
    w.put(&click.side);
    w.put(&click.dimension);
    w.put(&click.pos);
    w.put(&click.hit);
    w.put(&click.hand);
    w.put_opt(click.stack);
    w.put(&click.player);
    w.put(&click.player_entity_id);
}

fn put_item_click(w: &mut Writer, click: &ItemClick<'_>) {
    w.put(&click.side);
    w.put(&click.dimension);
    w.put(&click.pos);
    w.put(&click.hand);
    w.put(click.stack);
    w.put(&click.player);
    w.put(&click.player_entity_id);
}

// ─── Thread-local Active Host Scope (RAII-guarded) ───────────────────────────

#[derive(Default, Clone, Copy)]
struct ActiveScope {
    registrar: Option<*mut dyn Registrar>,
    server_mut: Option<*mut dyn ServerHost>,
    server: Option<*const dyn ServerHost>,
    client_mut: Option<*mut dyn ClientHost>,
    client: Option<*const dyn ClientHost>,
    draw: Option<*mut dyn DrawContext>,
}

static REGISTERED_SETTINGS: Mutex<Vec<(String, mod_api::SettingKey)>> = Mutex::new(Vec::new());

fn lookup_setting_key(name: &str) -> Option<mod_api::SettingKey> {
    REGISTERED_SETTINGS
        .lock()
        .ok()
        .and_then(|v| v.iter().find(|(k, _)| k == name).map(|(_, sk)| *sk))
}

thread_local! {
    static ACTIVE_SCOPE: RefCell<ActiveScope> = RefCell::new(ActiveScope::default());
    static PENDING_HOST_REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static PENDING_WIRE_V2_REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static WARNED_OPS: RefCell<HashSet<i32>> = RefCell::new(HashSet::new());
}

struct ScopeGuard {
    prev: ActiveScope,
}

impl ScopeGuard {
    fn push(next: ActiveScope) -> Self {
        let prev = ACTIVE_SCOPE.with(|cell| {
            let prev = *cell.borrow();
            *cell.borrow_mut() = next;
            prev
        });
        Self { prev }
    }
}

impl Drop for ScopeGuard {
    fn drop(&mut self) {
        ACTIVE_SCOPE.with(|cell| {
            *cell.borrow_mut() = self.prev;
        });
    }
}

impl ActiveScope {
    fn from_registrar(r: &mut dyn Registrar) -> Self {
        let ptr: *mut (dyn Registrar + '_) = r;
        let ptr: *mut (dyn Registrar + 'static) = unsafe { std::mem::transmute(ptr) };
        Self { registrar: Some(ptr), ..Self::default() }
    }
    fn from_server_mut(h: &mut dyn ServerHost) -> Self {
        let ptr: *mut (dyn ServerHost + '_) = h;
        let ptr: *mut (dyn ServerHost + 'static) = unsafe { std::mem::transmute(ptr) };
        Self { server_mut: Some(ptr), ..Self::default() }
    }
    #[allow(dead_code)]
    fn from_server(h: &dyn ServerHost) -> Self {
        let ptr: *const (dyn ServerHost + '_) = h;
        let ptr: *const (dyn ServerHost + 'static) = unsafe { std::mem::transmute(ptr) };
        Self { server: Some(ptr), ..Self::default() }
    }
    fn from_client_mut(h: &mut dyn ClientHost) -> Self {
        let ptr: *mut (dyn ClientHost + '_) = h;
        let ptr: *mut (dyn ClientHost + 'static) = unsafe { std::mem::transmute(ptr) };
        Self { client_mut: Some(ptr), ..Self::default() }
    }
    #[allow(dead_code)]
    fn from_client(h: &dyn ClientHost) -> Self {
        let ptr: *const (dyn ClientHost + '_) = h;
        let ptr: *const (dyn ClientHost + 'static) = unsafe { std::mem::transmute(ptr) };
        Self { client: Some(ptr), ..Self::default() }
    }
    fn from_client_draw(h: &dyn ClientHost, d: &mut dyn DrawContext) -> Self {
        let h_ptr: *const (dyn ClientHost + '_) = h;
        let h_ptr: *const (dyn ClientHost + 'static) = unsafe { std::mem::transmute(h_ptr) };
        let d_ptr: *mut (dyn DrawContext + '_) = d;
        let d_ptr: *mut (dyn DrawContext + 'static) = unsafe { std::mem::transmute(d_ptr) };
        Self { client: Some(h_ptr), draw: Some(d_ptr), ..Self::default() }
    }
    fn from_host_side(h: HostSide<'_>) -> Self {
        match h {
            HostSide::Server(s) => Self::from_server_mut(s),
            HostSide::Client(c) => Self::from_client_mut(c),
        }
    }
}

// ─── Proxy Part Implementations for Guest Registrations ──────────────────────

struct WasmProxyBlockPart;
impl BlockPart for WasmProxyBlockPart {
    fn block_subscribed(&self) -> &'static [Option<HookId>] {
        &[]
    }
}

struct WasmProxyBlockEntityPart;
impl BlockPart for WasmProxyBlockEntityPart {
    fn block_subscribed(&self) -> &'static [Option<HookId>] {
        &[]
    }
}
impl BlockEntityPart for WasmProxyBlockEntityPart {
    fn block_entity_subscribed(&self) -> &'static [Option<HookId>] {
        &[]
    }
}

struct WasmProxyItemPart;
impl ItemPart for WasmProxyItemPart {
    fn item_subscribed(&self) -> &'static [Option<HookId>] {
        &[]
    }
}

struct WasmProxyMenuPart {
    mod_id: Option<&'static str>,
}
#[mod_api::sunrise_part]
impl MenuPart for WasmProxyMenuPart {
    fn menu_clicked(&self, host: &mut dyn ServerHost, event: &mut MenuClickedEvent<'_>) -> Flow {
        let _m = ModScopeGuard::enter(self.mod_id);
        if !has_hook(hook_id::MENU_CLICKED) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put_str(event.menu);
        w.put(&event.uuid);
        w.put(&event.window);
        w.put(&event.slot);
        w.put(&event.button);
        w.put(&event.mode);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        if let Some(reply) = call_hook_wire(hook_id::MENU_CLICKED, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn menu_removed(&self, host: &mut dyn ServerHost, event: &mut MenuRemovedEvent<'_>) {
        let _m = ModScopeGuard::enter(self.mod_id);
        if !has_hook(hook_id::MENU_CLOSED) {
            return;
        }
        let mut w = Writer::new();
        w.put_str(event.menu);
        w.put(&event.uuid);
        w.put(&event.window);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        let _ = call_hook_wire(hook_id::MENU_CLOSED, &w.into_bytes());
    }
}

fn leak_kind_str(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

// ─── Exported Horizon ABI v1 Host Callback Entrypoints ───────────────────────

#[unsafe(export_name = "sr_wasm_horizon_host")]
pub extern "C" fn sr_wasm_horizon_host(
    op: i32,
    req_ptr: *const u8,
    req_len: u32,
    out_ptr: *mut u8,
    out_cap: u32,
) -> i32 {
    let req = if req_len == 0 || req_ptr.is_null() {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(req_ptr, req_len as usize) }
    };

    let reply = dispatch_horizon_host(op, req);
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
    PENDING_HOST_REPLY.with(|cell| {
        *cell.borrow_mut() = reply;
    });
    len as i32
}

// ─── Sunrise Wire ABI v2 Host Exports (auto-generated full host surface) ─────

#[unsafe(export_name = "sr_wasm_wire_v2_abi")]
pub extern "C" fn sr_wasm_wire_v2_abi() -> u64 {
    mod_api::wire_v2_host::WIRE_V2_ABI_FINGERPRINT
}

#[unsafe(export_name = "sr_wasm_wire_v2_host")]
pub extern "C" fn sr_wasm_wire_v2_host(
    op: u32,
    req_ptr: *const u8,
    req_len: u32,
    out_ptr: *mut u8,
    out_cap: u32,
) -> i32 {
    let req: &[u8] = if req_len == 0 || req_ptr.is_null() {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(req_ptr, req_len as usize) }
    };

    // Reserved op 0: guest log / panic diagnostic message.
    if op == 0 {
        if let Ok(msg) = std::str::from_utf8(req) {
            log::warn!("[wmod-v2] {msg}");
        }
        return 0;
    }

    let result = with_scope(|s| {
        let mut scope = mod_api::wire_v2_host::WireV2HostScope {
            host: None,
            host_mut: None,
            server_ref: s.server.map(|p| unsafe { &*p }),
            server: s.server_mut.map(|p| unsafe { &mut *p }),
            client_ref: s.client.map(|p| unsafe { &*p }),
            client: s.client_mut.map(|p| unsafe { &mut *p }),
            draw: s.draw.map(|p| unsafe { &mut *p }),
            registrar: s.registrar.map(|p| unsafe { &mut *p }),
        };
        mod_api::wire_v2_host::dispatch_wire_v2_host(op, req, &mut scope)
    });

    match result {
        Ok(reply) => {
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
            PENDING_WIRE_V2_REPLY.with(|cell| {
                *cell.borrow_mut() = reply;
            });
            len as i32
        }
        Err(mod_api::wire_v2_host::WireV2HostError::UnknownOpcode(_)) => -1,
        Err(mod_api::wire_v2_host::WireV2HostError::ScopeUnavailable) => -2,
        Err(mod_api::wire_v2_host::WireV2HostError::Decode(_)) => -3,
    }
}

#[unsafe(export_name = "sr_wasm_wire_v2_host_reply")]
pub extern "C" fn sr_wasm_wire_v2_host_reply(out_ptr: *mut u8, out_cap: u32) -> i32 {
    PENDING_WIRE_V2_REPLY.with(|cell| {
        let reply = std::mem::take(&mut *cell.borrow_mut());
        let n = reply.len().min(out_cap as usize);
        if n > 0 && !out_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(reply.as_ptr(), out_ptr, n);
            }
        }
        n as i32
    })
}

#[unsafe(export_name = "sr_wasm_horizon_host_reply")]
pub extern "C" fn sr_wasm_horizon_host_reply(out_ptr: *mut u8, out_cap: u32) -> i32 {
    PENDING_HOST_REPLY.with(|cell| {
        let reply = std::mem::take(&mut *cell.borrow_mut());
        let n = reply.len().min(out_cap as usize);
        if n > 0 && !out_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(reply.as_ptr(), out_ptr, n);
            }
        }
        n as i32
    })
}

// ─── Core Host Opcode Dispatcher ─────────────────────────────────────────────

fn with_scope<R>(f: impl FnOnce(ActiveScope) -> R) -> R {
    let scope = ACTIVE_SCOPE.with(|cell| *cell.borrow());
    f(scope)
}

fn ok_unit() -> Vec<u8> {
    vec![0u8]
}

fn with_keys_backend<R>(f: impl Fn(&dyn mod_api::Backend) -> Option<R>) -> Option<R> {
    with_scope(|s| {
        s.server_mut
            .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&f))
            .or_else(|| {
                s.server
                    .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&f))
            })
            .or_else(|| {
                s.client_mut
                    .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&f))
            })
            .or_else(|| {
                s.client
                    .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&f))
            })
    })
}

fn dispatch_horizon_host(op: i32, req: &[u8]) -> Vec<u8> {
    // Special Horizon ABI v1 panic / diagnostic channel.
    if op == -253 {
        let mut r = Reader::new(req);
        if let Ok(msg) = r.take::<String>() {
            log::error!("[hmod-panic] {msg}");
        }
        return Vec::new();
    }

    let mut r = Reader::new(req);
    let mut w = Writer::new();

    match op {
        // ── Registrars (1163..1225) ──────────────────────────────────────────
        1165 => {
            // BlockEntitiesRegistrar::declare_block_entity_type(path: String, blocks: Vec<String>) -> BlockEntityTypeKey
            if let (Ok(path), Ok(blocks)) = (r.take::<String>(), r.take::<Vec<String>>()) {
                if let Some(key) = with_scope(|s| {
                    s.registrar
                        .map(|p| unsafe { (&mut *p).declare_block_entity_type(&path, blocks) })
                }) {
                    w.put(&BET_KEYS.insert(key));
                    return w.into_bytes();
                }
            }
            w.put(&0u32);
            w.into_bytes()
        }
        1166 => {
            // BlockEntitiesRegistrar::attach_block_entity_part(key, kind, ...) -> Result<(), BlockEntityPartError>
            if let (Ok(h), Ok(kind)) = (r.take::<u32>(), r.take::<String>()) {
                if let Some(key) = BET_KEYS.get(h) {
                    let res = with_scope(|s| {
                        s.registrar.map(|p| unsafe {
                            (&mut *p).attach_block_entity_part(
                                &key,
                                leak_kind_str(kind),
                                Arc::new(WasmProxyBlockEntityPart),
                            )
                        })
                    });
                    if let Some(Err(err)) = res {
                        log::warn!("wasm-bridge: attach_block_entity_part refused: {err:?}");
                    }
                }
            }
            ok_unit()
        }
        1169 => {
            // BlocksRegistrar::block_key(id: String) -> BlockKey
            if let Ok(id) = r.take::<String>() {
                if let Some(key) =
                    with_scope(|s| s.registrar.map(|p| unsafe { (&mut *p).block_key(&id) }))
                {
                    w.put(&key);
                    return w.into_bytes();
                }
            }
            w.put(&0u32);
            w.into_bytes()
        }
        1170 => {
            // BlocksRegistrar::attach_block_part(block: BlockKey, kind: String, ...)
            if let (Ok(block), Ok(kind)) = (r.take::<BlockKey>(), r.take::<String>()) {
                {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe {
                                (&mut *p).attach_block_part(
                                    block,
                                    leak_kind_str(kind),
                                    Arc::new(WasmProxyBlockPart),
                                );
                            }
                        }
                    });
                }
            }
            Vec::new()
        }
        1171 => {
            // BlocksRegistrar::attach_block_part_tag(tag: String, kind: String, ...)
            if let (Ok(tag), Ok(kind)) = (r.take::<String>(), r.take::<String>()) {
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe {
                            (&mut *p).attach_block_part_tag(
                                &tag,
                                leak_kind_str(kind),
                                Arc::new(WasmProxyBlockPart),
                            );
                        }
                    }
                });
            }
            Vec::new()
        }
        1181 => {
            // RecipeSerializersRegistrar::add_recipe_serializer(name: String, recipe_type: String, ...)
            match (r.take::<String>(), r.take::<String>()) {
                (Ok(name), Ok(recipe_type)) => {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe {
                                (&mut *p).register_raw_recipe_serializer(&name, &recipe_type);
                            }
                        }
                    });
                }
                _ => {
                    log::warn!(
                        "wasm-bridge: op=1181 add_recipe_serializer failed to decode (req_len={})",
                        req.len()
                    );
                }
            }
            Vec::new()
        }
        1182 => {
            // RecipeSerializersRegistrar::register_recipe_type(id: String)
            if let Ok(id) = r.take::<String>() {
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe { (&mut *p).register_recipe_type(&id) };
                    }
                });
            }
            Vec::new()
        }
        1185 => {
            // CustomStatsRegistrar::register_custom_stat(id: String)
            if let Ok(id) = r.take::<String>() {
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe { (&mut *p).register_custom_stat(&id) };
                    }
                });
            }
            ok_unit()
        }
        1187 => {
            // DefaultCapabilitiesRegistrar::block_container(block: BlockKey, container: ModContainer)
            if let (Ok(block), Ok(container)) = (r.take::<BlockKey>(), r.take::<ModContainer>()) {
                {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe { (&mut *p).block_container(&block, container) };
                        }
                    });
                }
            }
            Vec::new()
        }
        1188 => {
            // DefaultCapabilitiesRegistrar::block_fluids(block: BlockKey, fluids: ModFluidTanks)
            if let (Ok(block), Ok(fluids)) = (r.take::<BlockKey>(), r.take::<ModFluidTanks>()) {
                {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe { (&mut *p).block_fluids(&block, fluids) };
                        }
                    });
                }
            }
            Vec::new()
        }
        1189 => {
            // DefaultCapabilitiesRegistrar::block_energy(block: BlockKey, energy: ModEnergyBuffer)
            if let (Ok(block), Ok(energy)) = (r.take::<BlockKey>(), r.take::<ModEnergyBuffer>()) {
                {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe { (&mut *p).block_energy(&block, energy) };
                        }
                    });
                }
            }
            Vec::new()
        }
        1205 => {
            // ItemsRegistrar::item_key(id: String) -> ItemKey
            if let Ok(id) = r.take::<String>() {
                if let Some(key) =
                    with_scope(|s| s.registrar.map(|p| unsafe { (&mut *p).item_key(&id) }))
                {
                    w.put(&key);
                    return w.into_bytes();
                }
            }
            w.put(&0u32);
            w.into_bytes()
        }
        1206 => {
            // ItemsRegistrar::attach_item_part(item: ItemKey, kind: String, ...)
            if let (Ok(item), Ok(kind)) = (r.take::<ItemKey>(), r.take::<String>()) {
                {
                    with_scope(|s| {
                        if let Some(p) = s.registrar {
                            unsafe {
                                (&mut *p).attach_item_part(
                                    item,
                                    leak_kind_str(kind),
                                    Arc::new(WasmProxyItemPart),
                                );
                            }
                        }
                    });
                }
            }
            Vec::new()
        }
        1207 => {
            // ItemsRegistrar::attach_item_part_tag(tag: String, kind: String, ...)
            if let (Ok(tag), Ok(kind)) = (r.take::<String>(), r.take::<String>()) {
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe {
                            (&mut *p).attach_item_part_tag(
                                &tag,
                                leak_kind_str(kind),
                                Arc::new(WasmProxyItemPart),
                            );
                        }
                    }
                });
            }
            Vec::new()
        }
        1211 => {
            // KeyMappingsRegistrar::register_key_mapping(mapping: KeyRegistration) -> ()
            if let (Ok(id), Ok(label), Ok(key), Ok(mod_bits), Ok(category)) = (
                r.take::<String>(),
                r.take::<String>(),
                r.take::<String>(),
                r.take::<u32>(),
                r.take::<String>(),
            ) {
                let ctx_tag = r
                    .take::<u32>()
                    .ok()
                    .or_else(|| r.take::<u8>().ok().map(u32::from))
                    .unwrap_or(0);
                let context = match ctx_tag {
                    1 => mod_api::KeyConflictContext::InGame,
                    2 => mod_api::KeyConflictContext::Gui,
                    _ => mod_api::KeyConflictContext::Universal,
                };
                let mapping = KeyRegistration::new(&id, &key)
                    .label(&label)
                    .modifiers(mod_api::ClientModifiers::new(mod_bits))
                    .category(&category)
                    .context(context);
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe { (&mut *p).register_key_mapping(mapping) };
                    }
                });
            }
            Vec::new()
        }
        1213 => {
            // MenusRegistrar::attach_menu_part(menu: String, kind: String, ...)
            if let (Ok(menu), Ok(kind)) = (r.take::<String>(), r.take::<String>()) {
                with_scope(|s| {
                    if let Some(p) = s.registrar {
                        unsafe {
                            (&mut *p).attach_menu_part(
                                &menu,
                                leak_kind_str(kind),
                                Arc::new(WasmProxyMenuPart { mod_id: None }),
                            );
                        }
                    }
                });
            }
            Vec::new()
        }
        1222 => {
            // SettingsRegistrar::register_setting(spec: SettingSpec) -> Result<(), SettingError> (Horizon ABI v1)
            if let Ok(spec) = r.take::<SettingSpec>() {
                let spec_key = spec.key.clone();
                let res = with_scope(|s| {
                    s.registrar
                        .map(|p| unsafe { (&mut *p).register_setting(spec) })
                });
                match res {
                    Some(Ok(key)) => {
                        if let Ok(mut map) = REGISTERED_SETTINGS.lock() {
                            map.retain(|(k, _)| k != &spec_key);
                            map.push((spec_key, key));
                        }
                        return ok_unit();
                    }
                    Some(Err(err)) => {
                        w.put(&1u8);
                        w.put(&err);
                        return w.into_bytes();
                    }
                    None => {}
                }
            }
            ok_unit()
        }

        // ── DrawContext (1032..1054) ─────────────────────────────────────────
        1032 => {
            // DrawContext::size() -> [f32; 2]
            let sz = with_scope(|s| {
                s.draw
                    .map(|p| unsafe { (&*p).size() })
                    .unwrap_or([0.0, 0.0])
            });
            w.put(&sz);
            w.into_bytes()
        }
        1033 => {
            // DrawContext::item_model(item, model, at, size) -> bool
            let ok = if let (Ok(item), Ok(model), Ok(at), Ok(size)) = (
                r.take::<ItemKey>(),
                r.take::<String>(),
                r.take::<[f32; 2]>(),
                r.take::<f32>(),
            ) {
                with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&mut *p).item_model(item, &model, at, size) })
                })
                .unwrap_or(false)
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        1034 => {
            // DrawContext::quad(points, argb)
            if let (Ok(points), Ok(argb)) = (r.take::<[[f32; 2]; 4]>(), r.take::<u32>()) {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).quad(points, argb) };
                    }
                });
            }
            Vec::new()
        }
        1035 => {
            // DrawContext::fill(rect, argb)
            if let (Ok(rect), Ok(argb)) = (r.take::<[f32; 4]>(), r.take::<u32>()) {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).fill(rect, argb) };
                    }
                });
            }
            Vec::new()
        }
        1036 => {
            // DrawContext::fill_gradient(rect, top, bottom)
            if let (Ok(rect), Ok(top), Ok(bottom)) =
                (r.take::<[f32; 4]>(), r.take::<u32>(), r.take::<u32>())
            {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).fill_gradient(rect, top, bottom) };
                    }
                });
            }
            Vec::new()
        }
        1037 => {
            // DrawContext::sprite(name, src, dst, tint) -> bool
            let ok = if let (Ok(name), Ok(src), Ok(dst), Ok(tint)) = (
                r.take::<String>(),
                r.take::<[f32; 4]>(),
                r.take::<[f32; 4]>(),
                r.take::<Option<u32>>(),
            ) {
                with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&mut *p).sprite(&name, src, dst, tint) })
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        1038 => {
            // DrawContext::item(item, at, size) -> bool
            let ok = if let (Ok(item), Ok(at), Ok(size)) =
                (r.take::<ItemKey>(), r.take::<[f32; 2]>(), r.take::<f32>())
            {
                with_scope(|s| {
                    s.draw.map(|p| unsafe { (&mut *p).item(item, at, size) })
                })
                .unwrap_or(false)
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        1039 => {
            // DrawContext::text(text, at, argb, shadow)
            if let (Ok(text), Ok(at), Ok(argb), Ok(shadow)) = (
                r.take::<String>(),
                r.take::<[f32; 2]>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).text(&text, at, argb, shadow) };
                    }
                });
            }
            Vec::new()
        }
        1040 => {
            // DrawContext::item_stack(stack, at, size) -> bool
            let ok = if let (Ok(stack), Ok(at), Ok(size)) = (
                r.take::<ItemStack>(),
                r.take::<[f32; 2]>(),
                r.take::<f32>(),
            ) {
                with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&mut *p).item_stack(&stack, at, size) })
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        1042 => {
            // DrawContext::gui_nine_slice(sprite, rect, color)
            if let (Ok(sprite), Ok(rect), Ok(color)) =
                (r.take::<String>(), r.take::<[f32; 4]>(), r.take::<u32>())
            {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).gui_nine_slice(&sprite, rect, color) };
                    }
                });
            }
            Vec::new()
        }
        1043 => {
            // DrawContext::gui_tooltip(lines: Vec<Text>, at: [f32; 2]) -> Result<(), TextFormError>
            if let (Ok(lines), Ok(at)) = (r.take::<Vec<Text>>(), r.take::<[f32; 2]>()) {
                if let Some(res) = with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&mut *p).gui_tooltip(&lines, at) })
                }) {
                    w.put(&res);
                    return w.into_bytes();
                }
            }
            ok_unit()
        }
        1044 => {
            // DrawContext::text_width(text) -> f32
            let width = if let Ok(text) = r.take::<String>() {
                with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&*p).text_width(&text) })
                        .unwrap_or(0.0)
                })
            } else {
                0.0
            };
            w.put(&width);
            w.into_bytes()
        }
        1045 => {
            // DrawContext::fluid(fluid, at, size)
            if let (Ok(fluid), Ok(at), Ok(size)) =
                (r.take::<String>(), r.take::<[f32; 2]>(), r.take::<f32>())
            {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).fluid(&fluid, at, size) };
                    }
                });
            }
            Vec::new()
        }
        1050 => {
            // DrawContext::draw_menu_background(rect, in_world)
            if let (Ok(rect), Ok(in_world)) = (r.take::<[f32; 4]>(), r.take::<bool>()) {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).draw_menu_background(rect, in_world) };
                    }
                });
            }
            Vec::new()
        }
        1051 => {
            // DrawContext::tiled_sprite(sprite, rect, size, argb) -> bool
            let ok = if let (Ok(sprite), Ok(rect), Ok(size), Ok(argb)) = (
                r.take::<String>(),
                r.take::<[f32; 4]>(),
                r.take::<f32>(),
                r.take::<u32>(),
            ) {
                with_scope(|s| {
                    s.draw
                        .map(|p| unsafe { (&mut *p).tiled_sprite(&sprite, rect, size, argb) })
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        1052 => {
            // DrawContext::gui_draw_item_with(stack, at, text)
            if let (Ok(stack), Ok(at), Ok(text)) = (
                r.take::<ItemStack>(),
                r.take::<[f32; 2]>(),
                r.take::<Option<String>>(),
            ) {
                with_scope(|s| {
                    if let Some(p) = s.draw {
                        unsafe { (&mut *p).gui_draw_item_with(&stack, at, text.as_deref()) };
                    }
                });
            }
            Vec::new()
        }

        // ── Screens (239..254) ───────────────────────────────────────────────
        239 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).screen_pos() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).screen_pos() }))
                    .flatten()
            });
            w.put(&v);
            w.into_bytes()
        }
        241 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).screen_exclusion() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).screen_exclusion() }))
                    .unwrap_or_default()
            });
            w.put(&v);
            w.into_bytes()
        }
        242 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).screen_hovered_stack() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).screen_hovered_stack() }))
                    .flatten()
            });
            w.put(&v);
            w.into_bytes()
        }
        243 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).apply_screen_blur() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).apply_screen_blur() }))
                    .unwrap_or(false)
            });
            w.put(&v);
            w.into_bytes()
        }
        244 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).menu_blur_radius() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).menu_blur_radius() }))
                    .unwrap_or(0.0)
            });
            w.put(&v);
            w.into_bytes()
        }
        245 => {
            let ok = if let Ok(id) = r.take::<String>() {
                with_scope(|s| {
                    s.client_mut
                        .map(|p| unsafe { (&mut *p).mod_screen_open(&id) })
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        246 => {
            if let Ok(id) = r.take::<String>() {
                with_scope(|s| {
                    if let Some(p) = s.client_mut {
                        unsafe { (&mut *p).mod_screen_close(&id) };
                    }
                });
            }
            Vec::new()
        }
        247 => {
            let ok = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&mut *p).close_screen() })
                    .unwrap_or(false)
            });
            w.put(&ok);
            w.into_bytes()
        }
        248 => {
            let ok = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&mut *p).open_inventory() })
                    .unwrap_or(false)
            });
            w.put(&ok);
            w.into_bytes()
        }
        250 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).mod_screen().map(str::to_owned) })
                    .or_else(|| {
                        s.client
                            .map(|p| unsafe { (&*p).mod_screen().map(str::to_owned) })
                    })
                    .flatten()
            });
            w.put(&v);
            w.into_bytes()
        }
        251 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).screen_title() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).screen_title() }))
                    .flatten()
            });
            w.put(&v);
            w.into_bytes()
        }
        252 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).window_focused() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).window_focused() }))
                    .unwrap_or(true)
            });
            w.put(&v);
            w.into_bytes()
        }

        // ── Client Input & View (141..152, 180) ──────────────────────────────
        141 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).cursor() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).cursor() }))
                    .unwrap_or([0.0, 0.0])
            });
            w.put(&v);
            w.into_bytes()
        }
        143 => {
            let v = if let Ok(key) = r.take::<String>() {
                with_scope(|s| {
                    s.client_mut
                        .map(|p| unsafe { (&*p).is_key_down(&key) })
                        .or_else(|| s.client.map(|p| unsafe { (&*p).is_key_down(&key) }))
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&v);
            w.into_bytes()
        }
        144 => {
            let _ = r.take::<String>();
            w.put(&false);
            w.into_bytes()
        }
        145 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).playing() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).playing() }))
                    .unwrap_or(false)
            });
            w.put(&v);
            w.into_bytes()
        }
        149 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).millis() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).millis() }))
                    .unwrap_or(0)
            });
            w.put(&v);
            w.into_bytes()
        }
        150 => {
            let v: u32 = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).modifiers().bits })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).modifiers().bits }))
                    .unwrap_or(0)
            });
            w.put(&v);
            w.into_bytes()
        }
        151 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).clipboard_text() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).clipboard_text() }))
                    .unwrap_or_default()
            });
            w.put(&v);
            w.into_bytes()
        }
        152 => {
            let ok = if let Ok(text) = r.take::<String>() {
                with_scope(|s| {
                    s.client_mut
                        .map(|p| unsafe { (&mut *p).set_clipboard_text(&text) })
                        .unwrap_or(false)
                })
            } else {
                false
            };
            w.put(&ok);
            w.into_bytes()
        }
        180 => {
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).is_paused() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).is_paused() }))
                    .unwrap_or(false)
            });
            w.put(&v);
            w.into_bytes()
        }
        195 => {
            // Horizon ABI v1: ConfigClientHost::setting_bool(key: String) -> Option<bool>
            let v: Option<bool> = r
                .take::<String>()
                .ok()
                .and_then(|name| lookup_setting_key(&name))
                .and_then(|sk| {
                    with_scope(|s| {
                        s.client_mut
                            .map(|p| unsafe { (&*p).setting_bool(sk) })
                            .or_else(|| s.client.map(|p| unsafe { (&*p).setting_bool(sk) }))
                    })
                })
                .and_then(|res| res.ok());
            w.put(&v);
            w.into_bytes()
        }
        196 => {
            // Horizon ABI v1: ConfigClientHost::setting_choice(key: String) -> Option<u32>
            let v: Option<u32> = r
                .take::<String>()
                .ok()
                .and_then(|name| lookup_setting_key(&name))
                .and_then(|sk| {
                    with_scope(|s| {
                        s.client_mut
                            .map(|p| unsafe { (&*p).setting_choice(sk) })
                            .or_else(|| s.client.map(|p| unsafe { (&*p).setting_choice(sk) }))
                    })
                })
                .and_then(|res| res.ok());
            w.put(&v);
            w.into_bytes()
        }
        197 => {
            // Horizon ABI v1: ConfigClientHost::setting_f64(key: String) -> Option<f64>
            let v: Option<f64> = r
                .take::<String>()
                .ok()
                .and_then(|name| lookup_setting_key(&name))
                .and_then(|sk| {
                    with_scope(|s| {
                        s.client_mut
                            .map(|p| unsafe { (&*p).setting_f64(sk) })
                            .or_else(|| s.client.map(|p| unsafe { (&*p).setting_f64(sk) }))
                    })
                })
                .and_then(|res| res.ok());
            w.put(&v);
            w.into_bytes()
        }
        198 => {
            // Horizon ABI v1: ConfigClientHost::setting_color(key: String) -> Option<u32>
            let v: Option<u32> = r
                .take::<String>()
                .ok()
                .and_then(|name| lookup_setting_key(&name))
                .and_then(|sk| {
                    with_scope(|s| {
                        s.client_mut
                            .map(|p| unsafe { (&*p).setting_color(sk) })
                            .or_else(|| s.client.map(|p| unsafe { (&*p).setting_color(sk) }))
                    })
                })
                .and_then(|res| res.ok());
            w.put(&v);
            w.into_bytes()
        }

        // ── Menus & Players via Backend (217, 564..573, 916, 1028..1030) ─────
        217 => {
            let player = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).local_player() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).local_player() }))
                    .flatten()
            });
            w.put(&player);
            w.into_bytes()
        }
        564 => {
            let v = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { menu.container_id(&*p) })
                            .or_else(|| {
                                s.server
                                    .and_then(|p| unsafe { menu.container_id(&*p) })
                            })
                            .or_else(|| {
                                s.client_mut
                                    .and_then(|p| unsafe { menu.container_id(&*p) })
                            })
                            .or_else(|| {
                                s.client
                                    .and_then(|p| unsafe { menu.container_id(&*p) })
                            })
                    })
                });
            w.put(&v);
            w.into_bytes()
        }
        565 => {
            let v = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { menu.kind(&*p) })
                            .or_else(|| {
                                s.server
                                    .and_then(|p| unsafe { menu.kind(&*p) })
                            })
                            .or_else(|| {
                                s.client_mut
                                    .and_then(|p| unsafe { menu.kind(&*p) })
                            })
                            .or_else(|| {
                                s.client
                                    .and_then(|p| unsafe { menu.kind(&*p) })
                            })
                    })
                });
            w.put(&v);
            w.into_bytes()
        }
        566 => {
            let v = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { menu.slot_count(&*p) })
                            .or_else(|| {
                                s.server
                                    .and_then(|p| unsafe { menu.slot_count(&*p) })
                            })
                            .or_else(|| {
                                s.client_mut
                                    .and_then(|p| unsafe { menu.slot_count(&*p) })
                            })
                            .or_else(|| {
                                s.client
                                    .and_then(|p| unsafe { menu.slot_count(&*p) })
                            })
                    })
                })
                .map(|n| n as u32);
            w.put(&v);
            w.into_bytes()
        }
        567 => {
            let v = match (r.take::<MenuRef>(), r.take::<u32>()) {
                (Ok(menu), Ok(slot)) => ({
                    let slot = slot as usize;
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { menu.slot(&*p, slot) })
                            .or_else(|| {
                                s.server
                                    .and_then(|p| unsafe { menu.slot(&*p, slot) })
                            })
                            .or_else(|| {
                                s.client_mut
                                    .and_then(|p| unsafe { menu.slot(&*p, slot) })
                            })
                            .or_else(|| {
                                s.client
                                    .and_then(|p| unsafe { menu.slot(&*p, slot) })
                            })
                    })
                }),
                _ => None,
            };
            w.put(&v);
            w.into_bytes()
        }
        568 => {
            let v = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { menu.carried(&*p) })
                            .or_else(|| {
                                s.server
                                    .and_then(|p| unsafe { menu.carried(&*p) })
                            })
                            .or_else(|| {
                                s.client_mut
                                    .and_then(|p| unsafe { menu.carried(&*p) })
                            })
                            .or_else(|| {
                                s.client
                                    .and_then(|p| unsafe { menu.carried(&*p) })
                            })
                    })
                });
            w.put(&v);
            w.into_bytes()
        }
        916 => {
            let ok = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.server_mut.and_then(|p| unsafe {
                            Some(menu.close_container(&mut *p))
                        })
                    })
                })
                .unwrap_or(false);
            w.put(&ok);
            w.into_bytes()
        }
        1028 => {
            let ok = match (r.take::<MenuRef>(), r.take::<Vec<MenuClick>>()) {
                (Ok(menu), Ok(clicks)) => ({
                        with_scope(|s| {
                            s.client_mut.and_then(|p| unsafe {
                                Some(menu.click(&mut *p, &clicks))
                            })
                        })
                    })
                    .unwrap_or(false),
                _ => false,
            };
            w.put(&ok);
            w.into_bytes()
        }
        1029 => {
            let ok = r
                .take::<MenuRef>()
                .ok()
                .and_then(|menu| {
                    with_scope(|s| {
                        s.client_mut.and_then(|p| unsafe {
                            Some(menu.close(&mut *p))
                        })
                    })
                })
                .unwrap_or(false);
            w.put(&ok);
            w.into_bytes()
        }
        1030 => {
            let ok = match (r.take::<MenuRef>(), r.take::<i32>()) {
                (Ok(menu), Ok(button)) => ({
                        with_scope(|s| {
                            s.client_mut.and_then(|p| unsafe {
                                Some(menu.click_button(&mut *p, button))
                            })
                        })
                    })
                    .unwrap_or(false),
                _ => false,
            };
            w.put(&ok);
            w.into_bytes()
        }

        // ── Common Items & Players (29, 31, 60, 213, 638, 642, 643) ──────────
        29 => {
            let v = r
                .take::<ItemKey>()
                .ok()
                .and_then(|item| {
                    with_scope(|s| {
                        s.server_mut
                            .map(|p| unsafe { (&*p).max_stack_size(item) })
                            .or_else(|| s.server.map(|p| unsafe { (&*p).max_stack_size(item) }))
                            .or_else(|| s.client_mut.map(|p| unsafe { (&*p).max_stack_size(item) }))
                            .or_else(|| s.client.map(|p| unsafe { (&*p).max_stack_size(item) }))
                            .flatten()
                    })
                });
            w.put(&v);
            w.into_bytes()
        }
        31 => {
            let v = r
                .take::<Identifier>()
                .ok()
                .and_then(|id| {
                    with_scope(|s| {
                        s.server_mut
                            .map(|p| unsafe { (&*p).item_key(&id) })
                            .or_else(|| s.server.map(|p| unsafe { (&*p).item_key(&id) }))
                            .or_else(|| s.client_mut.map(|p| unsafe { (&*p).item_key(&id) }))
                            .or_else(|| s.client.map(|p| unsafe { (&*p).item_key(&id) }))
                            .flatten()
                    })
                });

            w.put(&v);
            w.into_bytes()
        }
        53 => {
            // LivingHost::living(entity: EntityRef) -> Option<LivingRef>
            let v = r.take::<EntityRef>().ok().and_then(|ent| {
                with_scope(|s| {
                    s.server_mut
                        .map(|p| unsafe { (&*p).living(ent) })
                        .or_else(|| s.server.map(|p| unsafe { (&*p).living(ent) }))
                        .or_else(|| s.client_mut.map(|p| unsafe { (&*p).living(ent) }))
                        .or_else(|| s.client.map(|p| unsafe { (&*p).living(ent) }))
                        .flatten()
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        60 => {
            let v = r
                .take::<u128>()
                .ok()
                .and_then(|uuid| {
                    with_scope(|s| {
                        s.server_mut
                            .map(|p| unsafe { (&*p).player(uuid) })
                            .or_else(|| s.server.map(|p| unsafe { (&*p).player(uuid) }))
                            .or_else(|| s.client_mut.map(|p| unsafe { (&*p).player(uuid) }))
                            .or_else(|| s.client.map(|p| unsafe { (&*p).player(uuid) }))
                            .flatten()
                    })
                });

            w.put(&v);
            w.into_bytes()
        }
        213 => {
            let v = r.take::<ItemStack>().ok().and_then(|stack| {
                with_scope(|s| {
                    s.client_mut
                        .map(|p| unsafe { (&*p).hover_name(&stack) })
                        .or_else(|| s.client.map(|p| unsafe { (&*p).hover_name(&stack) }))
                        .and_then(|res| res.ok())
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        638 => {
            let v = r
                .take::<PlayerRef>()
                .ok()
                .and_then(|player| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe {
                                player.name(&*p).map(str::to_owned)
                            })
                            .or_else(|| {
                                s.server.and_then(|p| unsafe {
                                    player.name(&*p).map(str::to_owned)
                                })
                            })
                            .or_else(|| {
                                s.client_mut.and_then(|p| unsafe {
                                    player.name(&*p).map(str::to_owned)
                                })
                            })
                            .or_else(|| {
                                s.client.and_then(|p| unsafe {
                                    player.name(&*p).map(str::to_owned)
                                })
                            })
                    })
                });
            w.put(&v);
            w.into_bytes()
        }
        642 => {
            let v = r
                .take::<PlayerRef>()
                .ok()
                .and_then(|player| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { player.selected_slot(&*p) })
                            .or_else(|| {
                                s.server.and_then(|p| unsafe {
                                    player.selected_slot(&*p)
                                })
                            })
                            .or_else(|| {
                                s.client_mut.and_then(|p| unsafe {
                                    player.selected_slot(&*p)
                                })
                            })
                            .or_else(|| {
                                s.client.and_then(|p| unsafe {
                                    player.selected_slot(&*p)
                                })
                            })
                    })
                })
                .map(|n| n as u32);
            w.put(&v);
            w.into_bytes()
        }
        643 => {
            let v = r
                .take::<PlayerRef>()
                .ok()
                .and_then(|player| {
                    with_scope(|s| {
                        s.server_mut
                            .and_then(|p| unsafe { player.container_menu(&*p) })
                            .or_else(|| {
                                s.server.and_then(|p| unsafe {
                                    player.container_menu(&*p)
                                })
                            })
                            .or_else(|| {
                                s.client_mut.and_then(|p| unsafe {
                                    player.container_menu(&*p)
                                })
                            })
                            .or_else(|| {
                                s.client.and_then(|p| unsafe {
                                    player.container_menu(&*p)
                                })
                            })
                    })
                });

            w.put(&v);
            w.into_bytes()
        }


        // ── Config, World, Entities, Players, ConfigFiles (20, 178, 188, 273, 327, 341, 381, 466, 640, 641, 672, 1047, 1048, 1120..1123, 1133) ──
        20 => {
            // ConfigHost::dimension() -> &'static str (Horizon v1 static string: tag=1u8 + slot=0u32 + String)
            let dim = with_scope(|s| {
                s.server_mut
                    .map(|p| unsafe { (&*p).dimension().to_owned() })
                    .or_else(|| s.server.map(|p| unsafe { (&*p).dimension().to_owned() }))
                    .or_else(|| s.client_mut.map(|p| unsafe { (&*p).dimension().to_owned() }))
                    .or_else(|| s.client.map(|p| unsafe { (&*p).dimension().to_owned() }))
                    .unwrap_or_else(|| "minecraft:overworld".to_owned())
            });
            w.put(&1u8);
            w.put(&0u32);
            w.put(&dim);
            w.into_bytes()
        }
        24 => {
            // EntitiesHost::level(dimension: String) -> Option<LevelRef>
            let v = r.take::<String>().ok().and_then(|dim| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { (&*p).level(&dim) })
                        .or_else(|| s.server.and_then(|p| unsafe { (&*p).level(&dim) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { (&*p).level(&dim) }))
                        .or_else(|| s.client.and_then(|p| unsafe { (&*p).level(&dim) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        110 => {
            // Horizon v1 ServerHost::open_menu(uuid: u128, rows: u8, title: Text, items: Vec<Option<ItemStack>>, replace: MenuReplace) -> Result<Option<i32>, OpenMenuError>
            let decoded = (
                r.take::<u128>(),
                r.take::<u8>(),
                r.take::<Text>(),
                r.take::<Vec<Option<ItemStack>>>(),
                r.take::<mod_api::MenuReplace>(),
            );
            if let (Ok(uuid), Ok(rows), Ok(title), Ok(items), Ok(replace)) = decoded {
                let res: Result<Option<i32>, mod_api::OpenMenuError> = with_scope(|s| {
                    let Some(p) = s.server_mut else {
                        return Err(mod_api::OpenMenuError::PlayerUnavailable);
                    };
                    let host = unsafe { &mut *p };
                    let Some(player) = host.player(uuid) else {
                        return Ok(None);
                    };
                    let opened = {
                        let Some(bm) = mod_api::backend_mut_of(host) else {
                            return Err(mod_api::OpenMenuError::PlayerUnavailable);
                        };
                        bm.player_open_chest_menu(player, rows, title, items, replace)
                    };
                    match opened {
                        Ok(menu) => {
                            let wid = mod_api::backend_of(&*host)
                                .and_then(|b| b.menu_container_id(menu))
                                .unwrap_or(1);
                            Ok(Some(wid))
                        }
                        Err(e) => Err(e),
                    }
                });
                match res {
                    Ok(opt) => {
                        w.put(&0u8);
                        w.put(&opt);
                    }
                    Err(_) => {
                        w.put(&1u8);
                        w.put(&4u32);
                    }
                }
                return w.into_bytes();
            }
            w.put(&1u8);
            w.put(&4u32);
            w.into_bytes()
        }
        178 => {
            // ClientViewClientHost::camera_type() -> CameraType
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).camera_type() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).camera_type() }))
            });
            if let Some(ct) = v {
                w.put(&ct);
            } else {
                w.put(&0u32);
            }
            w.into_bytes()
        }
        188 => {
            // ClientViewClientHost::camera_entity() -> Option<EntityRef>
            let v = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).camera_entity() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).camera_entity() }))
                    .flatten()
            });
            w.put(&v);
            w.into_bytes()
        }
        273 => {
            // BlockStatesBackend::block_state_map_color(state: BlockState) -> Option<u8>
            let v = r.take::<BlockState>().ok().and_then(|state| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { (&*p).block_states().map_color(state) })
                        .or_else(|| s.server.and_then(|p| unsafe { (&*p).block_states().map_color(state) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { (&*p).block_states().map_color(state) }))
                        .or_else(|| s.client.and_then(|p| unsafe { (&*p).block_states().map_color(state) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        322 => {
            // EntitiesBackend::entity_name(entity: EntityRef) -> Option<String>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.name(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.name(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.name(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.name(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        324 => {
            // EntitiesBackend::entity_classification(entity: EntityRef) -> Option<MobCategory>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.classification(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.classification(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        326 => {
            // EntitiesBackend::entity_position(entity: EntityRef) -> Option<[f64; 3]>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.position(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.position(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.position(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.position(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        327 => {
            // EntitiesBackend::entity_block_position(entity: EntityRef) -> Option<[i32; 3]>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.block_position(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.block_position(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.block_position(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.block_position(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        328 => {
            // EntitiesBackend::entity_rotation(entity: EntityRef) -> Option<[f32; 2]>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.rotation(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.rotation(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.rotation(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.rotation(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        329 => {
            // EntitiesBackend::entity_kind(entity: EntityRef) -> Option<EntityTypeKey>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.kind(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.kind(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.kind(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.kind(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        330 => {
            // EntitiesBackend::entity_level(entity: EntityRef) -> Option<LevelRef>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.level(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.level(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.level(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.level(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        331..=337 => {
            // Horizon ABI v1 EntitiesBackend optional queries (e.g. equivalent.hmod op=337):
            // return encoded None (0u8) instead of empty buffer so guest Option<T> decoding
            // never panics with Eof.
            WARNED_OPS.with(|set| {
                if set.borrow_mut().insert(op) {
                    log::debug!(
                        "wasm-bridge: horizon v1 entity op={op} (req_len={}) -> None",
                        req.len()
                    );
                }
            });
            vec![0u8]
        }
        338 => {
            // EntitiesBackend::entity_on_ground(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.on_ground(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.on_ground(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.on_ground(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.on_ground(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        339 => {
            // EntitiesBackend::entity_bounding_box(entity: EntityRef) -> Option<[[f64; 3]; 2]>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.bounding_box(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.bounding_box(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.bounding_box(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.bounding_box(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        340 => {
            // EntitiesBackend::entity_eye_height(entity: EntityRef) -> Option<f64>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.eye_height(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.eye_height(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.eye_height(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.eye_height(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        341 => {
            // EntitiesBackend::entity_eye_position(entity: EntityRef) -> Option<[f64; 3]>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.eye_position(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.eye_position(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.eye_position(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.eye_position(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        349 => {
            // EntitiesBackend::entity_head_yaw(entity: EntityRef) -> Option<f32>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.head_yaw(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.head_yaw(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        364 => {
            // EntitiesBackend::entity_spectator(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.spectator(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.spectator(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        365 => {
            // EntitiesBackend::entity_is_shift_key_down(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.is_crouching(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.is_crouching(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.is_crouching(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.is_crouching(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        366 => {
            // EntitiesBackend::entity_is_crouching(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.is_crouching(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.is_crouching(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        367 => {
            // EntitiesBackend::entity_is_sprinting(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.is_sprinting(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.is_sprinting(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        378 => {
            // EntitiesBackend::entity_glowing(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.glowing(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.glowing(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        381 => {
            // EntitiesBackend::entity_tick_count(entity: EntityRef) -> Option<i32>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.tick_count(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.tick_count(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { entity.tick_count(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { entity.tick_count(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        382 => {
            // EntitiesBackend::entity_is_invisible(entity: EntityRef) -> Option<bool>
            let v = r.take::<EntityRef>().ok().and_then(|entity| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { entity.is_invisible(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { entity.is_invisible(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        427 => {
            // KeysBackend::block_key_id(key: BlockKey) -> String (Horizon v1 returns String, not Option<String>)
            let v: String = r
                .take::<BlockKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.block_key_id(key).map(str::to_owned)))
                .unwrap_or_default();
            w.put(&v);
            w.into_bytes()
        }
        428 => {
            // KeysBackend::item_key_id(key: ItemKey) -> String (Horizon v1 returns String, not Option<String>)
            let v: String = r
                .take::<ItemKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.item_key_id(key).map(str::to_owned)))
                .unwrap_or_default();
            w.put(&v);
            w.into_bytes()
        }
        429 => {
            // KeysBackend::effect_key_id(key: EffectKey) -> String (Horizon v1 returns String, not Option<String>)
            let v: String = r
                .take::<EffectKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.effect_key_id(key).map(str::to_owned)))
                .unwrap_or_default();
            w.put(&v);
            w.into_bytes()
        }
        430 => {
            // KeysBackend::effect_category(key: EffectKey) -> Option<EffectCategory>
            let v: Option<EffectCategory> = r
                .take::<EffectKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.effect_category(key)));
            w.put(&v);
            w.into_bytes()
        }
        431 => {
            // KeysBackend::fluid_key_id(key: FluidKey) -> String (Horizon v1 returns String, not Option<String>)
            let v: String = r
                .take::<FluidKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.fluid_key_id(key).map(str::to_owned)))
                .unwrap_or_default();
            w.put(&v);
            w.into_bytes()
        }
        432 => {
            // KeysBackend::block_entity_type_key_id(key: BlockEntityTypeKey) -> String (Horizon v1 returns String, not Option<String>)
            let v: String = r
                .take::<BlockEntityTypeKey>()
                .ok()
                .and_then(|key| with_keys_backend(|b| b.block_entity_type_key_id(key).map(str::to_owned)))
                .unwrap_or_default();
            w.put(&v);
            w.into_bytes()
        }
        433 => {
            // KeysBackend::entity_type_key_id(key: EntityTypeKey) -> Option<RegistryName>
            let v: Option<String> = r.take::<EntityTypeKey>().ok().and_then(|key| {
                with_keys_backend(|b| b.entity_type_key_id(key).map(|n| n.as_str().to_owned()))
            });
            w.put(&v);
            w.into_bytes()
        }
        434 => {
            // KeysBackend::menu_key_id(key: MenuKey) -> Option<RegistryName>
            let v: Option<String> = r.take::<MenuKey>().ok().and_then(|key| {
                with_keys_backend(|b| b.menu_key_id(key).map(|n| n.as_str().to_owned()))
            });
            w.put(&v);
            w.into_bytes()
        }
        435 => {
            // KeysBackend::enchantment_key_id(key: EnchantmentKey) -> Option<RegistryName>
            let v: Option<String> = r.take::<EnchantmentKey>().ok().and_then(|key| {
                with_keys_backend(|b| b.enchantment_key_id(key).map(|n| n.as_str().to_owned()))
            });
            w.put(&v);
            w.into_bytes()
        }
        463 => {
            // LevelsBackend::level_all_entities(level: LevelRef) -> Option<Vec<EntityRef>>
            let v: Option<Vec<EntityRef>> = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    let mut out = Vec::new();
                    let res = if let Some(p) = s.server_mut {
                        unsafe {
                            level.visit_all_entities(&*p, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.server {
                        unsafe {
                            level.visit_all_entities(&*p, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.client_mut {
                        unsafe {
                            level.visit_entities_in(
                                &*p,
                                [-30_000_000.0; 3],
                                [30_000_000.0; 3],
                                &mut |e| {
                                    out.push(e);
                                    core::ops::ControlFlow::Continue(())
                                },
                            )
                        }
                    } else if let Some(p) = s.client {
                        unsafe {
                            level.visit_entities_in(
                                &*p,
                                [-30_000_000.0; 3],
                                [30_000_000.0; 3],
                                &mut |e| {
                                    out.push(e);
                                    core::ops::ControlFlow::Continue(())
                                },
                            )
                        }
                    } else {
                        return None;
                    };
                    res.ok().map(|_| out)
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        464 => {
            // LevelsBackend::level_entities_in(level: LevelRef, min: [f64; 3], max: [f64; 3]) -> Option<Vec<EntityRef>>
            let v: Option<Vec<EntityRef>> = match (
                r.take::<LevelRef>(),
                r.take::<[f64; 3]>(),
                r.take::<[f64; 3]>(),
            ) {
                (Ok(level), Ok(min), Ok(max)) => with_scope(|s| {
                    let mut out = Vec::new();
                    let res = if let Some(p) = s.server_mut {
                        unsafe {
                            level.visit_entities_in(&*p, min, max, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.server {
                        unsafe {
                            level.visit_entities_in(&*p, min, max, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.client_mut {
                        unsafe {
                            level.visit_entities_in(&*p, min, max, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.client {
                        unsafe {
                            level.visit_entities_in(&*p, min, max, &mut |e| {
                                out.push(e);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else {
                        return None;
                    };
                    res.ok().map(|_| out)
                }),
                _ => None,
            };
            w.put(&v);
            w.into_bytes()
        }
        465 => {
            // LevelsBackend::level_online_players(level: LevelRef) -> Option<Vec<PlayerRef>>
            let v: Option<Vec<PlayerRef>> = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    let mut out = Vec::new();
                    let res = if let Some(p) = s.server_mut {
                        unsafe {
                            level.visit_online_players(&*p, &mut |pl| {
                                out.push(pl);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else if let Some(p) = s.server {
                        unsafe {
                            level.visit_online_players(&*p, &mut |pl| {
                                out.push(pl);
                                core::ops::ControlFlow::Continue(())
                            })
                        }
                    } else {
                        return None;
                    };
                    res.ok().map(|_| out)
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        466 => {
            // LevelsBackend::level_block_state(level: LevelRef, pos: [i32; 3]) -> Option<BlockState>
            let v = match (r.take::<LevelRef>(), r.take::<[i32; 3]>()) {
                (Ok(level), Ok(pos)) => with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.block_state(&*p, pos) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.block_state(&*p, pos) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { level.block_state(&*p, pos) }))
                        .or_else(|| s.client.and_then(|p| unsafe { level.block_state(&*p, pos) }))
                }),
                _ => None,
            };
            w.put(&v);
            w.into_bytes()
        }
        468 => {
            // LevelsBackend::level_block(level: LevelRef, pos: [i32; 3]) -> Option<BlockKey>
            let v = match (r.take::<LevelRef>(), r.take::<[i32; 3]>()) {
                (Ok(level), Ok(pos)) => with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.block(&*p, pos) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.block(&*p, pos) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { level.block(&*p, pos) }))
                        .or_else(|| s.client.and_then(|p| unsafe { level.block(&*p, pos) }))
                }),
                _ => None,
            };
            w.put(&v);
            w.into_bytes()
        }
        471 => {
            // LevelsBackend::level_is_loaded(level: LevelRef, pos: [i32; 3]) -> bool
            let v = match (r.take::<LevelRef>(), r.take::<[i32; 3]>()) {
                (Ok(level), Ok(pos)) => with_scope(|s| {
                    s.server_mut
                        .map(|p| unsafe { level.is_loaded(&*p, pos) })
                        .or_else(|| s.server.map(|p| unsafe { level.is_loaded(&*p, pos) }))
                        .or_else(|| s.client_mut.map(|p| unsafe { level.is_loaded(&*p, pos) }))
                        .or_else(|| s.client.map(|p| unsafe { level.is_loaded(&*p, pos) }))
                })
                .unwrap_or(false),
                _ => false,
            };
            w.put(&v);
            w.into_bytes()
        }
        473 => {
            // LevelsBackend::level_height(level: LevelRef) -> Option<(i32, i32)>
            let v = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.height(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.height(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { level.height(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { level.height(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        478 => {
            // LevelsBackend::level_game_time(level: LevelRef) -> Option<i64>
            let v = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.game_time(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.game_time(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { level.game_time(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { level.game_time(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        479 => {
            // LevelsBackend::level_day_time(level: LevelRef) -> Option<i64>
            let v = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.day_time(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.day_time(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { level.day_time(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { level.day_time(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        493 => {
            // LevelsBackend::level_sea_level(level: LevelRef) -> Option<i32>
            let v = r.take::<LevelRef>().ok().and_then(|level| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { level.sea_level(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { level.sea_level(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        640 => {
            // PlayersBackend::player_level(player: PlayerRef) -> Option<LevelRef>
            let v = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { player.level(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { player.level(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { player.level(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { player.level(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        641 => {
            // PlayersBackend::player_dimension(player: PlayerRef) -> Option<Identifier>
            let v = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { player.dimension(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { player.dimension(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { player.dimension(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { player.dimension(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        549 => {
            // LivingBackend::living_equipment(living: LivingRef, slot: EquipmentSlot) -> Option<ItemStack>
            let v: Option<ItemStack> = match (r.take::<mod_api::LivingRef>(), r.take::<mod_api::EquipmentSlot>()) {
                (Ok(living), Ok(slot)) => with_scope(|s| {
                    let collect = |b: &dyn mod_api::Backend| -> Option<ItemStack> {
                        let mut out: Option<ItemStack> = None;
                        b.living_equipment(living, slot, &mut |sv| {
                            out = sv.project();
                        })?;
                        out
                    };
                    s.server_mut
                        .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&collect))
                        .or_else(|| s.server.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&collect)))
                        .or_else(|| s.client_mut.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&collect)))
                        .or_else(|| s.client.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(&collect)))
                }),
                _ => None,
            };
            w.put(&v);
            w.into_bytes()
        }
        669 => {
            // PlayerInventoryBackend::player_inventory_slots(player: PlayerRef) -> Option<Vec<(u32, ItemStack)>>
            let v: Option<Vec<(u32, ItemStack)>> = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    let collect = |b: &dyn mod_api::Backend| -> Option<Vec<(u32, ItemStack)>> {
                        let mut out: Option<Vec<(u32, ItemStack)>> = None;
                        b.player_inventory_slots(player, &mut |view| {
                            out = Some(
                                view.iter()
                                    .filter_map(|(slot, sv)| sv.project().map(|st| (slot, st)))
                                    .collect(),
                            );
                        })?;
                        out
                    };
                    s.server_mut
                        .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(collect))
                        .or_else(|| s.server.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(collect)))
                        .or_else(|| s.client_mut.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(collect)))
                        .or_else(|| s.client.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(collect)))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        671 => {
            // PlayerSessionBackend::player_persistent_data(player: PlayerRef) -> Option<Compound>
            let v: Option<mod_api::Compound> = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    s.server_mut
                        .map(|p| {
                            mod_api::backend_of(unsafe { &*p })
                                .and_then(|b| b.player_persistent_data(player).cloned())
                                .unwrap_or_default()
                        })
                        .or_else(|| {
                            s.server.map(|p| {
                                mod_api::backend_of(unsafe { &*p })
                                    .and_then(|b| b.player_persistent_data(player).cloned())
                                    .unwrap_or_default()
                            })
                        })
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        677 => {
            // PlayerModesBackend::player_abilities(player: PlayerRef) -> Option<PlayerAbilities>
            let v = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(|b| b.player_abilities(player)))
                        .or_else(|| s.server.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(|b| b.player_abilities(player))))
                        .or_else(|| s.client_mut.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(|b| b.player_abilities(player))))
                        .or_else(|| s.client.and_then(|p| mod_api::backend_of(unsafe { &*p }).and_then(|b| b.player_abilities(player))))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        672 => {
            // PlayersBackend::player_game_mode(player: PlayerRef) -> Option<GameMode>
            let v = r.take::<PlayerRef>().ok().and_then(|player| {
                with_scope(|s| {
                    s.server_mut
                        .and_then(|p| unsafe { player.game_mode(&*p) })
                        .or_else(|| s.server.and_then(|p| unsafe { player.game_mode(&*p) }))
                        .or_else(|| s.client_mut.and_then(|p| unsafe { player.game_mode(&*p) }))
                        .or_else(|| s.client.and_then(|p| unsafe { player.game_mode(&*p) }))
                })
            });
            w.put(&v);
            w.into_bytes()
        }
        1047 | 1048 => {
            // DrawContext::push_clip / pop_clip -> ()
            Vec::new()
        }
        1120 => {
            // ConfigFiles::read(scope: ConfigScope(u32), path: String) -> Result<Vec<u8>, ConfigFileError(u32)>
            let _scope = r.take::<u32>().ok();
            if let Ok(rel) = r.take::<String>() {
                let clean = rel.trim_start_matches('/').replace("..", "");
                let full = std::path::PathBuf::from("/tmp/sunrise/config").join(clean);
                if let Ok(bytes) = std::fs::read(&full) {
                    w.put(&0u8); // Ok
                    w.put(&bytes);
                    return w.into_bytes();
                }
            }
            // Err(ConfigFileError::NotFound) -> tag 1 (Err) + variant 0u32 (NotFound)
            w.put(&1u8);
            w.put(&0u32);
            w.into_bytes()
        }
        1121 => {
            // ConfigFiles::write(scope: ConfigScope(u32), path: String, bytes: Vec<u8>) -> Result<(), ConfigFileError(u32)>
            let _scope = r.take::<u32>().ok();
            if let (Ok(rel), Ok(bytes)) = (r.take::<String>(), r.take::<Vec<u8>>()) {
                let clean = rel.trim_start_matches('/').replace("..", "");
                let full = std::path::PathBuf::from("/tmp/sunrise/config").join(clean);
                if let Some(parent) = full.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&full, &bytes);
            }
            ok_unit()
        }
        1122 => {
            // ConfigFiles::list(...) -> Result<Vec<ConfigEntry>, ConfigFileError>
            w.put(&0u8); // Ok
            w.put(&0u32); // empty Vec
            w.into_bytes()
        }
        1123 => {
            // ConfigFiles::stat(scope: u8, path: String) -> Result<Option<ConfigStat>, ConfigFileError>
            w.put(&0u8); // Ok
            w.put(&0u8); // None
            w.into_bytes()
        }
        1133 => {
            // Players::acting_player() -> Option<PlayerRef>
            let player = with_scope(|s| {
                s.client_mut
                    .map(|p| unsafe { (&*p).local_player() })
                    .or_else(|| s.client.map(|p| unsafe { (&*p).local_player() }))
                    .flatten()
            });
            w.put(&player);
            w.into_bytes()
        }

        _ => {
            WARNED_OPS.with(|set| {
                if set.borrow_mut().insert(op) {
                    if (1163..=1225).contains(&op) {
                        log::warn!(
                            "wasm-bridge: unhandled registrar op={op} (req_len={})",
                            req.len()
                        );
                    } else {
                        log::debug!(
                            "wasm-bridge: unhandled horizon host op={op} (req_len={})",
                            req.len()
                        );
                    }
                }
            });
            Vec::new()
        }
    }
}

// ─── Synthetic `Hooks` Implementation Forwarding to Browser WASM Guests ──────

struct ModScopeGuard(bool);

impl ModScopeGuard {
    fn enter(mod_id: Option<&'static str>) -> Self {
        if let Some(id) = mod_id {
            let prefix = b"__set_mod:";
            let mut buf = [0u8; 128];
            let n = (prefix.len() + id.len()).min(buf.len());
            buf[..prefix.len()].copy_from_slice(prefix);
            buf[prefix.len()..n].copy_from_slice(&id.as_bytes()[..n - prefix.len()]);
            unsafe { sr_wasm_mods_notify_hook(buf.as_ptr(), n as u32, 0, 0) };
            Self(true)
        } else {
            Self(false)
        }
    }
}

impl Drop for ModScopeGuard {
    fn drop(&mut self) {
        if self.0 {
            let clear = b"__set_mod:";
            unsafe { sr_wasm_mods_notify_hook(clear.as_ptr(), clear.len() as u32, 0, 0) };
        }
    }
}

struct WasmBridgeMod {
    mod_id: Option<&'static str>,
}

impl WasmBridgeMod {
    #[inline]
    fn notify_hook(&self, name: &str, arg0: i32, arg1: i32) -> i32 {
        let _m = ModScopeGuard::enter(self.mod_id);
        notify_hook(name, arg0, arg1)
    }
    #[inline]
    fn has_hook(&self, hook_id: i32) -> bool {
        let _m = ModScopeGuard::enter(self.mod_id);
        has_hook(hook_id)
    }
    #[inline]
    fn call_hook_wire(&self, hook_id: i32, req: &[u8]) -> Option<Vec<u8>> {
        let _m = ModScopeGuard::enter(self.mod_id);
        call_hook_wire(hook_id, req)
    }
}

#[mod_api::__subscriptions]
impl mod_api::Hooks for WasmBridgeMod {
    fn register(&self, registrar: &mut dyn Registrar, ctx: &RegistrationContext) {
        let _ = self.notify_hook("register", 0, 0);
        if !self.has_hook(hook_id::REGISTER) {
            return;
        }
        let mut w = Writer::new();
        put_registration_context(&mut w, ctx);
        {
            let _guard = ScopeGuard::push(ActiveScope::from_registrar(registrar));
            let _ = self.call_hook_wire(hook_id::REGISTER, &w.into_bytes());
        }
        // Horizon v1 mods (e.g. equivalent.hmod) subscribe to global menu_clicked / menu_closed
        // without calling attach_menu_part(op=1213). Attach WasmProxyMenuPart to vanilla chest
        // display menus (minecraft:generic_9x1..9x6) and minecraft:inventory so slot clicks
        // inside op=110 custom chest menus (e.g. Transmutation Table) actually fire!
        if self.has_hook(hook_id::MENU_CLICKED) || self.has_hook(hook_id::MENU_CLOSED) {
            let part = Arc::new(WasmProxyMenuPart { mod_id: self.mod_id });
            let tag = self.mod_id.unwrap_or("wasm");
            for (idx, menu) in [
                "minecraft:generic_9x1",
                "minecraft:generic_9x2",
                "minecraft:generic_9x3",
                "minecraft:generic_9x4",
                "minecraft:generic_9x5",
                "minecraft:generic_9x6",
                "minecraft:inventory",
            ]
            .into_iter()
            .enumerate()
            {
                registrar.attach_menu_part(
                    menu,
                    leak_kind_str(format!("wasm_menu_{tag}_{idx}")),
                    part.clone(),
                );
            }
        }
    }

    fn register_commands(
        &self,
        host: &mut dyn ServerHost,
        event: &mut RegisterCommandsEvent<'_>,
    ) {
        if !self.has_hook(hook_id::REGISTER_COMMANDS) {
            return;
        }
        let reply = {
            let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
            self.call_hook_wire(hook_id::REGISTER_COMMANDS, &[0u8; 4])
        };
        if let Some(reply) = reply {
            let mut r = Reader::new(&reply);
            if let Ok(cmds) = r.take::<Vec<mod_api::Command>>() {
                let mod_id = self.mod_id;
                for cmd in cmds {
                    event.commands.push(cmd.executes(move |host, source, inv| {
                        let _m = ModScopeGuard::enter(mod_id);
                        if !has_hook(hook_id::RUN_MOD_COMMAND) {
                            return Ok(0);
                        }
                        let mut w = Writer::new();
                        w.put(source);
                        w.put(&inv.literals);
                        w.put(&0u8); // Option::None result placeholder for Horizon v1
                        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
                        let _ = call_hook_wire(hook_id::RUN_MOD_COMMAND, &w.into_bytes());
                        Ok(1)
                    }));
                }
            }
        }
    }

    fn server_tick(&self, host: &mut dyn ServerHost, event: &mut ServerTickEvent<'_>) {
        if !self.has_hook(hook_id::SERVER_TICK) {
            return;
        }
        let mut w = Writer::new();
        put_lifecycle_context(&mut w, event.context);
        w.put(&event.phase);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        let _ = self.call_hook_wire(hook_id::SERVER_TICK, &w.into_bytes());
    }

    fn client_tick_pre(&self, host: &mut dyn ClientHost, _event: &mut ClientTickPreEvent) {
        if !self.has_hook(hook_id::CLIENT_TICK_PRE) {
            return;
        }
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::CLIENT_TICK_PRE, &[]);
    }

    fn client_tick_post(&self, host: &mut dyn ClientHost, _event: &mut ClientTickPostEvent) {
        let _ = self.notify_hook("client_tick_post", 0, 0);
        if !self.has_hook(hook_id::CLIENT_TICK_POST) {
            return;
        }
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::CLIENT_TICK_POST, &[]);
    }

    fn level_tick_post(&self, host: HostSide<'_>, _event: &mut LevelTickPostEvent) {
        let is_server = i32::from(matches!(host, HostSide::Server(_)));
        let _ = self.notify_hook("level_tick_post", is_server, 0);
        if !self.has_hook(hook_id::LEVEL_TICK_POST) {
            return;
        }
        let scope = match host {
            HostSide::Server(s) => ActiveScope::from_server_mut(s),
            HostSide::Client(c) => ActiveScope::from_client_mut(c),
        };
        let _guard = ScopeGuard::push(scope);
        let _ = self.call_hook_wire(hook_id::LEVEL_TICK_POST, &[]);
    }

    fn right_click_block(
        &self,
        host: HostSide<'_>,
        event: &mut RightClickBlockEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::RIGHT_CLICK_BLOCK) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_host_side(&mut w, &host);
        put_block_click(&mut w, event.click);
        w.put(&*event.use_block);
        w.put(&*event.use_item);
        w.put(&*event.cancellation_result);
        w.put(&event.cancelled);
        let scope = match host {
            HostSide::Server(s) => ActiveScope::from_server_mut(s),
            HostSide::Client(c) => ActiveScope::from_client_mut(c),
        };
        let _guard = ScopeGuard::push(scope);
        if let Some(reply) = self.call_hook_wire(hook_id::RIGHT_CLICK_BLOCK, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if let Ok(ub) = r.take::<TriState>() {
                *event.use_block = ub;
            }
            if let Ok(ui) = r.take::<TriState>() {
                *event.use_item = ui;
            }
            if let Ok(cr) = r.take::<InteractionResult>() {
                *event.cancellation_result = cr;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn right_click_item(
        &self,
        host: HostSide<'_>,
        event: &mut RightClickItemEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::RIGHT_CLICK_ITEM) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_host_side(&mut w, &host);
        put_item_click(&mut w, event.click);
        w.put(&*event.cancellation_result);
        w.put(&event.cancelled);
        let scope = match host {
            HostSide::Server(s) => ActiveScope::from_server_mut(s),
            HostSide::Client(c) => ActiveScope::from_client_mut(c),
        };
        let _guard = ScopeGuard::push(scope);
        if let Some(reply) = self.call_hook_wire(hook_id::RIGHT_CLICK_ITEM, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if let Ok(cr) = r.take::<InteractionResult>() {
                *event.cancellation_result = cr;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_render_pre(
        &self,
        host: &dyn ClientHost,
        event: &mut ScreenRenderPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_RENDER_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_draw(host, event.draw));
        if let Some(reply) = self.call_hook_wire(hook_id::SCREEN_RENDER_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_render_post(&self, host: &dyn ClientHost, event: &mut ScreenRenderPostEvent<'_>) {
        if !self.has_hook(hook_id::SCREEN_RENDER_POST) {
            return;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        let _guard = ScopeGuard::push(ActiveScope::from_client_draw(host, event.draw));
        let _ = self.call_hook_wire(hook_id::SCREEN_RENDER_POST, &w.into_bytes());
    }

    fn screen_mouse_button_pressed_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenMouseButtonPressedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_MOUSE_BUTTON_PRESSED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&event.button);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::SCREEN_MOUSE_BUTTON_PRESSED_PRE, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_mouse_button_released_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenMouseButtonReleasedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_MOUSE_BUTTON_RELEASED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&event.button);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::SCREEN_MOUSE_BUTTON_RELEASED_PRE, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_key_pressed_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenKeyPressedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_KEY_PRESSED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put_str(event.key);
        w.put(&event.modifiers);
        w.put(&event.repeat);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::SCREEN_KEY_PRESSED_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_char_typed_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenCharTypedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_CHAR_TYPED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&(event.c as u32));
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::SCREEN_CHAR_TYPED_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn render_gui_pre(&self, host: &dyn ClientHost, event: &mut RenderGuiPreEvent) -> Flow {
        if !self.has_hook(hook_id::RENDER_GUI_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client(host));
        if let Some(reply) = self.call_hook_wire(hook_id::RENDER_GUI_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn render_gui_post(&self, host: &dyn ClientHost, event: &mut RenderGuiPostEvent<'_>) {
        let _guard = ScopeGuard::push(ActiveScope::from_client_draw(host, event.draw));
        let _ = self.notify_hook("render_gui_post", 0, 0);
        if self.has_hook(hook_id::RENDER_GUI_POST) {
            let _ = self.call_hook_wire(hook_id::RENDER_GUI_POST, &[]);
        }
    }

    fn gui_layer_pre(&self, host: &dyn ClientHost, event: &mut GuiLayerPreEvent<'_>) -> Flow {
        if !self.has_hook(hook_id::GUI_LAYER_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put_str(event.layer);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_draw(host, event.draw));
        if let Some(reply) = self.call_hook_wire(hook_id::GUI_LAYER_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn gui_layer_post(&self, host: &dyn ClientHost, event: &mut GuiLayerPostEvent<'_>) {
        if !self.has_hook(hook_id::GUI_LAYER_POST) {
            return;
        }
        let mut w = Writer::new();
        w.put_str(event.layer);
        let _guard = ScopeGuard::push(ActiveScope::from_client_draw(host, event.draw));
        let _ = self.call_hook_wire(hook_id::GUI_LAYER_POST, &w.into_bytes());
    }

    fn screen_mouse_scrolled_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenMouseScrolledPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_MOUSE_SCROLLED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&event.scroll);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::SCREEN_MOUSE_SCROLLED_PRE, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_mouse_dragged_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenMouseDraggedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_MOUSE_DRAGGED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put(&event.button);
        w.put(&event.delta);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::SCREEN_MOUSE_DRAGGED_PRE, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn screen_key_released_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ScreenKeyReleasedPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::SCREEN_KEY_RELEASED_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_screen_view(&mut w, event.screen);
        w.put_str(event.key);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::SCREEN_KEY_RELEASED_PRE, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn input_key(&self, host: &mut dyn ClientHost, event: &mut InputKeyEvent<'_>) {
        if !self.has_hook(hook_id::INPUT_KEY) {
            return;
        }
        let mut w = Writer::new();
        w.put_str(event.key);
        match event.layout_key {
            Some(s) => {
                w.put(&1u8);
                w.put_str(s);
            }
            None => w.put(&0u8),
        }
        w.put(&event.raw_code);
        let action_tag: u32 = match event.action {
            mod_api::KeyAction::Release => 0,
            mod_api::KeyAction::Press => 1,
            mod_api::KeyAction::Repeat => 2,
        };
        w.put(&action_tag);
        w.put(&event.modifiers);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::INPUT_KEY, &w.into_bytes());
    }

    fn key_mapping_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut KeyMappingPreEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::KEY_MAPPING_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put_str(event.mapping);
        w.put(&event.pressed);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::KEY_MAPPING_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn mouse_button_pre(
        &self,
        host: &mut dyn ClientHost,
        event: &mut MouseButtonPreEvent,
    ) -> Flow {
        if !self.has_hook(hook_id::MOUSE_BUTTON_PRE) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(&event.button);
        w.put(&event.pressed);
        w.put(&event.modifiers);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::MOUSE_BUTTON_PRE, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn mouse_button_post(&self, host: &mut dyn ClientHost, event: &mut MouseButtonPostEvent) {
        if !self.has_hook(hook_id::MOUSE_BUTTON_POST) {
            return;
        }
        let mut w = Writer::new();
        w.put(&event.button);
        w.put(&event.pressed);
        w.put(&event.modifiers);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::MOUSE_BUTTON_POST, &w.into_bytes());
    }

    fn client_level_load(&self, host: &mut dyn ClientHost, event: &mut ClientLevelLoadEvent<'_>) {
        if !self.has_hook(hook_id::CLIENT_LEVEL_LOAD) {
            return;
        }
        let mut w = Writer::new();
        w.put_str(event.dimension);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::CLIENT_LEVEL_LOAD, &w.into_bytes());
    }

    fn client_level_unload(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ClientLevelUnloadEvent<'_>,
    ) {
        if !self.has_hook(hook_id::CLIENT_LEVEL_UNLOAD) {
            return;
        }
        let mut w = Writer::new();
        w.put_str(event.dimension);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::CLIENT_LEVEL_UNLOAD, &w.into_bytes());
    }

    fn level_tick_pre(&self, host: HostSide<'_>, _event: &mut LevelTickPreEvent) {
        if !self.has_hook(hook_id::LEVEL_TICK_PRE) {
            return;
        }
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        let _ = self.call_hook_wire(hook_id::LEVEL_TICK_PRE, &[]);
    }

    fn left_click_block(
        &self,
        host: &mut dyn ServerHost,
        event: &mut LeftClickBlockEvent,
    ) -> Flow {
        if !self.has_hook(hook_id::LEFT_CLICK_BLOCK) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(&event.pos);
        w.put(&event.face);
        w.put(&event.state);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::LEFT_CLICK_BLOCK, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn use_item_on_block(
        &self,
        host: HostSide<'_>,
        event: &mut UseItemOnBlockEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::USE_ITEM_ON_BLOCK) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        put_host_side(&mut w, &host);
        put_block_click(&mut w, event.click);
        w.put(&event.phase);
        w.put(&*event.cancellation_result);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        if let Some(reply) = self.call_hook_wire(hook_id::USE_ITEM_ON_BLOCK, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if let Ok(cr) = r.take::<InteractionResult>() {
                *event.cancellation_result = cr;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn right_click_empty(&self, host: &mut dyn ClientHost, event: &mut RightClickEmptyEvent) {
        if !self.has_hook(hook_id::RIGHT_CLICK_EMPTY) {
            return;
        }
        let mut w = Writer::new();
        w.put(&event.hand);
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::RIGHT_CLICK_EMPTY, &w.into_bytes());
    }

    fn left_click_empty(&self, host: &mut dyn ClientHost, _event: &mut LeftClickEmptyEvent) {
        if !self.has_hook(hook_id::LEFT_CLICK_EMPTY) {
            return;
        }
        let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
        let _ = self.call_hook_wire(hook_id::LEFT_CLICK_EMPTY, &[]);
    }

    fn living_entity_use_item_start(
        &self,
        host: HostSide<'_>,
        event: &mut LivingEntityUseItemStartEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::LIVING_ENTITY_USE_ITEM_START) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(event.stack);
        w.put(&event.entity);
        w.put(&event.hand);
        w.put(&event.duration);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::LIVING_ENTITY_USE_ITEM_START, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if let Ok(dur) = r.take::<i32>() {
                event.duration = dur;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn living_entity_use_item_tick(
        &self,
        host: HostSide<'_>,
        event: &mut LivingEntityUseItemTickEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::LIVING_ENTITY_USE_ITEM_TICK) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(event.stack);
        w.put(&event.entity);
        w.put(&event.hand);
        w.put(&event.duration);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::LIVING_ENTITY_USE_ITEM_TICK, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if let Ok(dur) = r.take::<i32>() {
                event.duration = dur;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn living_entity_use_item_stop(
        &self,
        host: HostSide<'_>,
        event: &mut LivingEntityUseItemStopEvent<'_>,
    ) -> Flow {
        if !self.has_hook(hook_id::LIVING_ENTITY_USE_ITEM_STOP) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(event.stack);
        w.put(&event.entity);
        w.put(&event.hand);
        w.put(&event.duration);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        if let Some(reply) =
            self.call_hook_wire(hook_id::LIVING_ENTITY_USE_ITEM_STOP, &w.into_bytes())
        {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn player_tick_post(&self, host: HostSide<'_>, event: &mut PlayerTickPostEvent) {
        if !self.has_hook(hook_id::PLAYER_TICK_POST) {
            return;
        }
        let mut w = Writer::new();
        put_host_side(&mut w, &host);
        w.put(&event.player);
        let scope = match host {
            HostSide::Server(s) => ActiveScope::from_server_mut(s),
            HostSide::Client(c) => ActiveScope::from_client_mut(c),
        };
        let _guard = ScopeGuard::push(scope);
        let _ = self.call_hook_wire(hook_id::PLAYER_TICK_POST, &w.into_bytes());
    }

    fn player_logged_in(&self, host: &mut dyn ServerHost, event: &mut PlayerLoggedInEvent<'_>) {
        let _ = self.notify_hook("player_logged_in", 0, 0);
        if !self.has_hook(hook_id::PLAYER_LOGGED_IN) {
            return;
        }
        let mut w = Writer::new();
        w.put(&event.player);
        w.put_str(event.name);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        let _ = self.call_hook_wire(hook_id::PLAYER_LOGGED_IN, &w.into_bytes());
    }

    fn player_logged_out(&self, host: &mut dyn ServerHost, event: &mut PlayerLoggedOutEvent<'_>) {
        if !self.has_hook(hook_id::PLAYER_LOGGED_OUT) {
            return;
        }
        let mut w = Writer::new();
        w.put(&event.player);
        w.put_str(event.name);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        let _ = self.call_hook_wire(hook_id::PLAYER_LOGGED_OUT, &w.into_bytes());
    }

    fn player_break_speed(
        &self,
        host: HostSide<'_>,
        event: &mut PlayerBreakSpeedEvent,
    ) -> Flow {
        if !self.has_hook(hook_id::PLAYER_BREAK_SPEED) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(&event.player);
        w.put(&event.pos);
        w.put(&event.state);
        w.put(&event.original_speed);
        w.put(&event.new_speed);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        if let Some(reply) = self.call_hook_wire(hook_id::PLAYER_BREAK_SPEED, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if let Ok(speed) = r.take::<f32>() {
                event.new_speed = speed;
            }
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn player_destroyed_block(
        &self,
        host: HostSide<'_>,
        event: &mut PlayerDestroyedBlockEvent,
    ) {
        if !self.has_hook(hook_id::PLAYER_DESTROYED_BLOCK) {
            return;
        }
        let mut w = Writer::new();
        put_host_side(&mut w, &host);
        w.put(&event.pos);
        w.put(&event.state);
        w.put(&event.block_entity);
        let _guard = ScopeGuard::push(ActiveScope::from_host_side(host));
        let _ = self.call_hook_wire(hook_id::PLAYER_DESTROYED_BLOCK, &w.into_bytes());
    }

    fn attack_entity(&self, host: &mut dyn ServerHost, event: &mut AttackEntityEvent<'_>) -> Flow {
        if !self.has_hook(hook_id::ATTACK_ENTITY) {
            return Flow::Continue;
        }
        let mut w = Writer::new();
        w.put(&event.entity);
        w.put_str(event.kind);
        w.put(&event.pos);
        w.put(&event.cancelled);
        let _guard = ScopeGuard::push(ActiveScope::from_server_mut(host));
        if let Some(reply) = self.call_hook_wire(hook_id::ATTACK_ENTITY, &w.into_bytes()) {
            let mut r = Reader::new(&reply);
            if matches!(r.take::<bool>(), Ok(true)) {
                event.cancelled = true;
                return Flow::Cancel;
            }
        }
        Flow::Continue
    }

    fn item_attribute_modifier(&self, _event: &mut ItemAttributeModifierEvent<'_>) {
        if !self.has_hook(hook_id::ITEM_ATTRIBUTE_MODIFIER) {
            return;
        }
    }

    fn compute_fov(&self, host: &dyn ClientHost, event: &mut ComputeFovEvent) {
        if self.has_hook(hook_id::COMPUTE_FOV) {
            let mut w = Writer::new();
            w.put(&event.partial);
            w.put(&event.degrees);
            let _guard = ScopeGuard::push(ActiveScope::from_client(host));
            if let Some(reply) = self.call_hook_wire(hook_id::COMPUTE_FOV, &w.into_bytes()) {
                let mut r = Reader::new(&reply);
                if let Ok(deg) = r.take::<f32>() {
                    if deg.is_finite() && (1.0..=179.0).contains(&deg) {
                        event.degrees = deg;
                        return;
                    }
                }
            }
        }
        let next = unsafe { sr_wasm_mods_compute_fov(event.partial, event.degrees) };
        if next.is_finite() && (1.0..=179.0).contains(&next) {
            event.degrees = next;
        }
    }

    fn mouse_scrolling(
        &self,
        host: &mut dyn ClientHost,
        event: &mut MouseScrollingEvent,
    ) -> Flow {
        if self.has_hook(hook_id::MOUSE_SCROLLING) {
            let mut w = Writer::new();
            w.put(&event.scroll);
            w.put(&event.accumulated);
            let _guard = ScopeGuard::push(ActiveScope::from_client_mut(host));
            if let Some(reply) = self.call_hook_wire(hook_id::MOUSE_SCROLLING, &w.into_bytes()) {
                let mut r = Reader::new(&reply);
                if matches!(r.take::<bool>(), Ok(true)) {
                    return Flow::Cancel;
                }
            }
        }
        let delta_y = (event.scroll[1] * 1000.0).clamp(i32::MIN as f64, i32::MAX as f64) as i32;
        let acc_y = event.accumulated[1];
        if self.notify_hook("mouse_scrolling", delta_y, acc_y) == 1 {
            Flow::Cancel
        } else {
            Flow::Continue
        }
    }

    fn pickup_xp(&self, _host: &mut dyn ServerHost, _event: &mut PickupXpEvent<'_>) -> Flow {
        if self.notify_hook("pickup_xp", 0, 0) == 1 {
            Flow::Cancel
        } else {
            Flow::Continue
        }
    }

    fn experience_orb_merge(
        &self,
        _host: &mut dyn ServerHost,
        event: &mut ExperienceOrbMergeEvent<'_>,
    ) -> Flow {
        if self.notify_hook("experience_orb_merge", event.into_value, event.from_value) == 1 {
            Flow::Cancel
        } else {
            Flow::Continue
        }
    }
}

pub(crate) fn is_linked_mod(id: &str) -> bool {
    js_has_linked_mod(id)
}

fn js_has_linked_mod(id: &str) -> bool {
    let prefix = b"__has_mod:";
    let mut buf = [0u8; 128];
    let n = (prefix.len() + id.len()).min(buf.len());
    buf[..prefix.len()].copy_from_slice(prefix);
    buf[prefix.len()..n].copy_from_slice(&id.as_bytes()[..n - prefix.len()]);
    unsafe { sr_wasm_mods_notify_hook(buf.as_ptr(), n as u32, 0, 0) == 1 }
}

/// Returns one `ModEntry` per dynamically linked browser `.hmod`/`.smod` guest
/// (using its real manifest ID and side so declarations resolve under `<mod_id>:*`
/// rather than `__browser_wasm_mods:*`). Falls back to a single synthetic entry
/// if no manifest IDs were matched. Zero overhead when no dynamic mods are linked.
pub(crate) fn try_create_for(
    candidates: &[(&str, sunrise_mod_package::manifest::Side)],
) -> Vec<ModEntry> {
    let count = unsafe { sr_wasm_mods_count() };
    if count == 0 {
        return Vec::new();
    }
    let mut matched: Vec<(&str, sunrise_mod_package::manifest::Side)> = candidates
        .iter()
        .copied()
        .filter(|(id, _)| js_has_linked_mod(id))
        .collect();
    if matched.is_empty() && !candidates.is_empty() {
        matched.extend_from_slice(candidates);
    }
    if matched.is_empty() {
        log::info!(
            "Sunrise wasm-bridge: installing fallback browser dynamic WASM mod bridge ({count} linked mod(s), Horizon ABI v1)"
        );
        return vec![ModEntry::new(
            "__browser_wasm_mods",
            Box::new(WasmBridgeMod { mod_id: None }),
        )];
    }
    let names: Vec<&str> = matched.iter().map(|(id, _)| *id).collect();
    log::info!(
        "Sunrise wasm-bridge: installing per-mod dynamic WASM bridges for [{}] ({count} linked, Horizon ABI v1)",
        names.join(", ")
    );
    matched
        .into_iter()
        .map(|(id, side)| {
            let leaked: &'static str = Box::leak(id.to_owned().into_boxed_str());
            let entry = ModEntry::new(leaked, Box::new(WasmBridgeMod { mod_id: Some(leaked) }));
            mod_api::__private::with_mod_side(entry, side)
        })
        .collect()
}
