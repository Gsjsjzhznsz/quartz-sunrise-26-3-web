//! Safe guest-side canonical hook dispatcher for Sunrise Wire ABI v2.
//! Lives inside `sunrise-mod-vocab` so `#[non_exhaustive]` event structs can be
//! constructed directly without unsafe code.
#![allow(missing_docs, clippy::all)]

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use crate::wire::{Reader, Wire, Writer};
use crate::wire_v2_guest::{WireGuestHost, WireV2Transport};
use crate::{
    AttackEntityEvent, Authority, BlockState, ClientTickPostEvent, ClientTickPreEvent,
    ComputeFovEvent, Flow, GuiLayerPostEvent, GuiLayerPreEvent, Hand, HookId, HostSide,
    InputKeyEvent, InteractionResult, ItemStack, KeyAction, KeyMappingPreEvent, LeftClickBlockEvent,
    LeftClickEmptyEvent, LevelDimension, LevelRef, LevelTickPostEvent, LevelTickPreEvent,
    LogicalSide, MouseButtonPostEvent, MouseButtonPreEvent, MouseScrollingEvent,
    PlayerLoggedInEvent, PlayerLoggedOutEvent, PlayerRef, PlayerTickPostEvent,
    RegisterCommandsEvent, RenderGuiPostEvent, RenderGuiPreEvent, RightClickBlockEvent,
    RightClickEmptyEvent, RightClickItemEvent, ScreenCharTypedPreEvent, ScreenKeyPressedPreEvent,
    ScreenKeyReleasedPreEvent, ScreenMouseButtonPressedPreEvent,
    ScreenMouseButtonReleasedPreEvent, ScreenMouseScrolledPreEvent, ScreenRenderPostEvent,
    ScreenRenderPreEvent, ServerTickEvent, ServerTickPhase, Text, TickId, TriState, WorldEpoch,
    __private::built, hook_ids,
};

fn intern_static_str(s: String) -> &'static str {
    static POOL: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();
    let pool = POOL.get_or_init(|| Mutex::new(HashSet::new()));
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(&existing) = guard.get(s.as_str()) {
        return existing;
    }
    let leaked: &'static str = Box::leak(s.into_boxed_str());
    guard.insert(leaked);
    leaked
}

mod canonical {
    pub const REGISTER: i32 = 1;
    pub const LEVEL_TICK_PRE: i32 = 9;
    pub const SERVER_TICK: i32 = 10;
    pub const LEVEL_TICK_POST: i32 = 12;
    pub const REGISTER_COMMANDS: i32 = 20;
    pub const RIGHT_CLICK_BLOCK: i32 = 25;
    pub const ATTACK_ENTITY: i32 = 31;
    pub const PLAYER_TICK_POST: i32 = 41;
    pub const PLAYER_LOGGED_IN: i32 = 51;
    pub const PLAYER_LOGGED_OUT: i32 = 52;
    pub const LEFT_CLICK_BLOCK: i32 = 57;
    pub const SCREEN_RENDER_POST: i32 = 59;
    pub const SCREEN_MOUSE_BUTTON_PRESSED_PRE: i32 = 61;
    pub const SCREEN_MOUSE_BUTTON_RELEASED_PRE: i32 = 62;
    pub const SCREEN_CHAR_TYPED_PRE: i32 = 73;
    pub const SCREEN_KEY_PRESSED_PRE: i32 = 74;
    pub const COMPUTE_FOV: i32 = 77;
    pub const MOUSE_SCROLLING: i32 = 91;
    pub const SCREEN_MOUSE_SCROLLED_PRE: i32 = 106;
    pub const MOUSE_BUTTON_PRE: i32 = 115;
    pub const MOUSE_BUTTON_POST: i32 = 116;
    pub const SCREEN_KEY_RELEASED_PRE: i32 = 120;
    pub const INPUT_KEY: i32 = 125;
    pub const GUI_LAYER_PRE: i32 = 147;
    pub const GUI_LAYER_POST: i32 = 148;
    pub const CLIENT_TICK_POST: i32 = 360;
    pub const CLIENT_TICK_PRE: i32 = 361;
    pub const RENDER_GUI_POST: i32 = 519;
    pub const KEY_MAPPING_PRE: i32 = 540;
    pub const LEFT_CLICK_EMPTY: i32 = 541;
    pub const RENDER_GUI_PRE: i32 = 542;
    pub const RIGHT_CLICK_ITEM: i32 = 554;
    pub const SCREEN_RENDER_PRE: i32 = 570;
    pub const RIGHT_CLICK_EMPTY: i32 = 687;
}

fn hook_id_to_canonical(id: HookId) -> Option<i32> {
    let raw = id as usize;
    let table: &[(Option<HookId>, i32)] = &[
        (hook_ids::level_tick_pre, canonical::LEVEL_TICK_PRE),
        (hook_ids::server_tick, canonical::SERVER_TICK),
        (hook_ids::level_tick_post, canonical::LEVEL_TICK_POST),
        (hook_ids::register_commands, canonical::REGISTER_COMMANDS),
        (hook_ids::right_click_block, canonical::RIGHT_CLICK_BLOCK),
        (hook_ids::attack_entity, canonical::ATTACK_ENTITY),
        (hook_ids::player_tick_post, canonical::PLAYER_TICK_POST),
        (hook_ids::player_logged_in, canonical::PLAYER_LOGGED_IN),
        (hook_ids::player_logged_out, canonical::PLAYER_LOGGED_OUT),
        (hook_ids::left_click_block, canonical::LEFT_CLICK_BLOCK),
        (hook_ids::screen_render_post, canonical::SCREEN_RENDER_POST),
        (
            hook_ids::screen_mouse_button_pressed_pre,
            canonical::SCREEN_MOUSE_BUTTON_PRESSED_PRE,
        ),
        (
            hook_ids::screen_mouse_button_released_pre,
            canonical::SCREEN_MOUSE_BUTTON_RELEASED_PRE,
        ),
        (
            hook_ids::screen_char_typed_pre,
            canonical::SCREEN_CHAR_TYPED_PRE,
        ),
        (
            hook_ids::screen_key_pressed_pre,
            canonical::SCREEN_KEY_PRESSED_PRE,
        ),
        (hook_ids::compute_fov, canonical::COMPUTE_FOV),
        (hook_ids::mouse_scrolling, canonical::MOUSE_SCROLLING),
        (
            hook_ids::screen_mouse_scrolled_pre,
            canonical::SCREEN_MOUSE_SCROLLED_PRE,
        ),
        (hook_ids::mouse_button_pre, canonical::MOUSE_BUTTON_PRE),
        (hook_ids::mouse_button_post, canonical::MOUSE_BUTTON_POST),
        (
            hook_ids::screen_key_released_pre,
            canonical::SCREEN_KEY_RELEASED_PRE,
        ),
        (hook_ids::input_key, canonical::INPUT_KEY),
        (hook_ids::gui_layer_pre, canonical::GUI_LAYER_PRE),
        (hook_ids::gui_layer_post, canonical::GUI_LAYER_POST),
        (hook_ids::client_tick_post, canonical::CLIENT_TICK_POST),
        (hook_ids::client_tick_pre, canonical::CLIENT_TICK_PRE),
        (hook_ids::render_gui_post, canonical::RENDER_GUI_POST),
        (hook_ids::key_mapping_pre, canonical::KEY_MAPPING_PRE),
        (hook_ids::left_click_empty, canonical::LEFT_CLICK_EMPTY),
        (hook_ids::render_gui_pre, canonical::RENDER_GUI_PRE),
        (hook_ids::right_click_item, canonical::RIGHT_CLICK_ITEM),
        (hook_ids::screen_render_pre, canonical::SCREEN_RENDER_PRE),
        (hook_ids::right_click_empty, canonical::RIGHT_CLICK_EMPTY),
    ];
    for &(opt, cid) in table {
        if let Some(h) = opt {
            if h as usize == raw {
                return Some(cid);
            }
        }
    }
    None
}

/// Return the canonical hook IDs subscribed by `hooks`.
pub fn subscribed_canonical_ids(hooks: &dyn crate::Hooks) -> Vec<i32> {
    let mut ids: Vec<i32> = vec![canonical::REGISTER];
    for opt in hooks.subscribed() {
        if let Some(hid) = *opt {
            if let Some(cid) = hook_id_to_canonical(hid) {
                if !ids.contains(&cid) {
                    ids.push(cid);
                }
            }
        }
    }
    ids
}

struct OwnedScreenView {
    id: &'static str,
    menu: Option<String>,
    title: Option<Text>,
    rect: [f32; 4],
    slots: usize,
    mouse: [f32; 2],
    partial_tick: f32,
}

impl OwnedScreenView {
    fn take(r: &mut Reader<'_>) -> Option<Self> {
        let id = intern_static_str(r.take::<String>().ok()?);
        let menu = r.take::<Option<String>>().ok()?;
        let title = r.take::<Option<Text>>().ok()?;
        let rect = r.take::<[f32; 4]>().ok()?;
        let slots = r.take::<u64>().ok()? as usize;
        let mouse = r.take::<[f32; 2]>().ok()?;
        let partial_tick = r.take::<f32>().ok()?;
        Some(Self {
            id,
            menu,
            title,
            rect,
            slots,
            mouse,
            partial_tick,
        })
    }
    fn as_view(&self) -> crate::ScreenView<'_> {
        built::ScreenView {
            id: self.id,
            mod_screen: None,
            menu: self.menu.as_deref(),
            title: self.title.as_ref(),
            rect: self.rect,
            slots: self.slots,
            mouse: self.mouse,
            partial_tick: self.partial_tick,
            regions: &[],
        }
        .into()
    }
}

fn take_lifecycle_context(r: &mut Reader<'_>) -> Option<crate::LifecycleContext> {
    let _auth = r.take::<u32>().ok()?;
    let epoch = r.take::<WorldEpoch>().ok()?;
    let tick = r.take::<TickId>().ok()?;
    Some(
        built::LifecycleContext {
            authority: Authority::IntegratedServer,
            epoch,
            tick,
        }
        .into(),
    )
}

/// Dispatch one canonical hook ID into `hooks` using `transport` for host callbacks.
pub fn dispatch_hook_v2<T: WireV2Transport + Copy>(
    hooks: &dyn crate::Hooks,
    transport: T,
    hook_id: i32,
    req: &[u8],
) -> Vec<u8> {
    let mut r = Reader::new(req);
    let mut w = Writer::new();
    let mut host = WireGuestHost::new(transport);
    let mut draw = WireGuestHost::new(transport);

    match hook_id {
        canonical::SERVER_TICK => {
            if let (Some(ctx), Ok(phase)) =
                (take_lifecycle_context(&mut r), r.take::<ServerTickPhase>())
            {
                let mut ev = ServerTickEvent {
                    context: &ctx,
                    phase,
                };
                hooks.server_tick(&mut host, &mut ev);
            }
        }
        canonical::CLIENT_TICK_PRE => {
            let mut ev = ClientTickPreEvent {};
            hooks.client_tick_pre(&mut host, &mut ev);
        }
        canonical::CLIENT_TICK_POST => {
            let mut ev = ClientTickPostEvent {};
            hooks.client_tick_post(&mut host, &mut ev);
        }
        canonical::LEVEL_TICK_PRE => {
            if let Ok(level) = r.take::<LevelRef>() {
                let mut ev = LevelTickPreEvent { level };
                hooks.level_tick_pre(HostSide::Server(&mut host), &mut ev);
            }
        }
        canonical::LEVEL_TICK_POST => {
            if let Ok(level) = r.take::<LevelRef>() {
                let mut ev = LevelTickPostEvent { level };
                hooks.level_tick_post(HostSide::Server(&mut host), &mut ev);
            }
        }
        canonical::PLAYER_TICK_POST => {
            if let Ok(player) = r.take::<PlayerRef>() {
                let mut ev = PlayerTickPostEvent { player };
                hooks.player_tick_post(HostSide::Server(&mut host), &mut ev);
            }
        }
        canonical::PLAYER_LOGGED_IN => {
            if let (Ok(player), Ok(name)) = (r.take::<u128>(), r.take::<String>()) {
                let mut ev = PlayerLoggedInEvent {
                    player,
                    name: name.as_str(),
                };
                hooks.player_logged_in(&mut host, &mut ev);
            }
        }
        canonical::PLAYER_LOGGED_OUT => {
            if let (Ok(player), Ok(name)) = (r.take::<u128>(), r.take::<String>()) {
                let mut ev = PlayerLoggedOutEvent {
                    player,
                    name: name.as_str(),
                };
                hooks.player_logged_out(&mut host, &mut ev);
            }
        }
        canonical::REGISTER_COMMANDS => {
            let mut commands = Vec::new();
            let mut ev = RegisterCommandsEvent {
                commands: &mut commands,
            };
            hooks.register_commands(&mut host, &mut ev);
        }
        canonical::RIGHT_CLICK_BLOCK => {
            if let (
                Ok(side_disc),
                Ok(side),
                Ok(dimension),
                Ok(pos),
                Ok(hit),
                Ok(hand),
                Ok(stack),
                Ok(player),
                Ok(player_entity_id),
                Ok(mut use_block),
                Ok(mut use_item),
                Ok(mut cancellation_result),
                Ok(cancelled),
            ) = (
                r.take::<u32>(),
                r.take::<LogicalSide>(),
                r.take::<LevelDimension>(),
                r.take::<[i32; 3]>(),
                r.take::<crate::BlockHit>(),
                r.take::<Hand>(),
                r.take::<Option<ItemStack>>(),
                r.take::<u128>(),
                r.take::<i32>(),
                r.take::<TriState>(),
                r.take::<TriState>(),
                r.take::<InteractionResult>(),
                r.take::<bool>(),
            ) {
                let click: crate::BlockClick<'_> = built::BlockClick {
                    side,
                    dimension,
                    pos,
                    hit,
                    hand,
                    stack: stack.as_ref(),
                    player,
                    player_entity_id,
                }
                .into();
                let mut ev = RightClickBlockEvent {
                    click: &click,
                    use_block: &mut use_block,
                    use_item: &mut use_item,
                    cancellation_result: &mut cancellation_result,
                    cancelled,
                };
                let hs = if side_disc == 0 {
                    HostSide::Server(&mut host)
                } else {
                    HostSide::Client(&mut host)
                };
                let flow = hooks.right_click_block(hs, &mut ev);
                let out_cancel = ev.cancelled || matches!(flow, Flow::Cancel);
                use_block.put(&mut w);
                use_item.put(&mut w);
                cancellation_result.put(&mut w);
                out_cancel.put(&mut w);
            }
        }
        canonical::RIGHT_CLICK_ITEM => {
            if let (
                Ok(side_disc),
                Ok(side),
                Ok(dimension),
                Ok(pos),
                Ok(hand),
                Ok(stack),
                Ok(player),
                Ok(player_entity_id),
                Ok(mut cancellation_result),
                Ok(cancelled),
            ) = (
                r.take::<u32>(),
                r.take::<LogicalSide>(),
                r.take::<LevelDimension>(),
                r.take::<[i32; 3]>(),
                r.take::<Hand>(),
                r.take::<ItemStack>(),
                r.take::<u128>(),
                r.take::<i32>(),
                r.take::<InteractionResult>(),
                r.take::<bool>(),
            ) {
                let click: crate::ItemClick<'_> = built::ItemClick {
                    side,
                    dimension,
                    pos,
                    hand,
                    stack: &stack,
                    player,
                    player_entity_id,
                }
                .into();
                let mut ev = RightClickItemEvent {
                    click: &click,
                    cancellation_result: &mut cancellation_result,
                    cancelled,
                };
                let hs = if side_disc == 0 {
                    HostSide::Server(&mut host)
                } else {
                    HostSide::Client(&mut host)
                };
                let flow = hooks.right_click_item(hs, &mut ev);
                let out_cancel = ev.cancelled || matches!(flow, Flow::Cancel);
                cancellation_result.put(&mut w);
                out_cancel.put(&mut w);
            }
        }
        canonical::RIGHT_CLICK_EMPTY => {
            if let Ok(hand) = r.take::<Hand>() {
                let mut ev = RightClickEmptyEvent { hand };
                hooks.right_click_empty(&mut host, &mut ev);
            }
        }
        canonical::LEFT_CLICK_BLOCK => {
            if let (Ok(pos), Ok(face), Ok(state), Ok(cancelled)) = (
                r.take::<[i32; 3]>(),
                r.take::<[i32; 3]>(),
                r.take::<BlockState>(),
                r.take::<bool>(),
            ) {
                let mut ev = LeftClickBlockEvent {
                    pos,
                    face,
                    state,
                    cancelled,
                };
                let flow = hooks.left_click_block(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::LEFT_CLICK_EMPTY => {
            let mut ev = LeftClickEmptyEvent {};
            hooks.left_click_empty(&mut host, &mut ev);
        }
        canonical::ATTACK_ENTITY => {
            if let (Ok(entity), Ok(kind), Ok(pos), Ok(cancelled)) = (
                r.take::<i32>(),
                r.take::<String>(),
                r.take::<[f64; 3]>(),
                r.take::<bool>(),
            ) {
                let mut ev = AttackEntityEvent {
                    entity,
                    kind: kind.as_str(),
                    pos,
                    cancelled,
                };
                let flow = hooks.attack_entity(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_RENDER_PRE => {
            if let (Some(sv), Ok(cancelled)) = (OwnedScreenView::take(&mut r), r.take::<bool>()) {
                let view = sv.as_view();
                let mut ev = ScreenRenderPreEvent {
                    draw: &mut draw,
                    screen: &view,
                    cancelled,
                };
                let flow = hooks.screen_render_pre(&host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_RENDER_POST => {
            if let Some(sv) = OwnedScreenView::take(&mut r) {
                let view = sv.as_view();
                let mut ev = ScreenRenderPostEvent {
                    draw: &mut draw,
                    screen: &view,
                };
                hooks.screen_render_post(&host, &mut ev);
            }
        }
        canonical::RENDER_GUI_PRE => {
            if let Ok(cancelled) = r.take::<bool>() {
                let mut ev = RenderGuiPreEvent { cancelled };
                let flow = hooks.render_gui_pre(&host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::RENDER_GUI_POST => {
            let mut ev = RenderGuiPostEvent { draw: &mut draw };
            hooks.render_gui_post(&host, &mut ev);
        }
        canonical::GUI_LAYER_PRE => {
            if let (Ok(layer), Ok(cancelled)) = (r.take::<String>(), r.take::<bool>()) {
                let mut ev = GuiLayerPreEvent {
                    layer: layer.as_str(),
                    draw: &mut draw,
                    cancelled,
                };
                let flow = hooks.gui_layer_pre(&host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::GUI_LAYER_POST => {
            if let Ok(layer) = r.take::<String>() {
                let mut ev = GuiLayerPostEvent {
                    layer: layer.as_str(),
                    draw: &mut draw,
                };
                hooks.gui_layer_post(&host, &mut ev);
            }
        }
        canonical::SCREEN_MOUSE_BUTTON_PRESSED_PRE => {
            if let (Some(sv), Ok(button), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<i32>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut ev = ScreenMouseButtonPressedPreEvent {
                    screen: &view,
                    button,
                    modifiers,
                    double_click: false,
                    cancelled,
                };
                let flow = hooks.screen_mouse_button_pressed_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_MOUSE_BUTTON_RELEASED_PRE => {
            if let (Some(sv), Ok(button), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<i32>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut ev = ScreenMouseButtonReleasedPreEvent {
                    screen: &view,
                    button,
                    modifiers,
                    cancelled,
                };
                let flow = hooks.screen_mouse_button_released_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_MOUSE_SCROLLED_PRE => {
            if let (Some(sv), Ok(scroll), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<[f64; 2]>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut ev = ScreenMouseScrolledPreEvent {
                    screen: &view,
                    scroll,
                    modifiers,
                    cancelled,
                };
                let flow = hooks.screen_mouse_scrolled_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_KEY_PRESSED_PRE => {
            if let (Some(sv), Ok(key), Ok(repeat), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<String>(),
                r.take::<bool>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut ev = ScreenKeyPressedPreEvent {
                    screen: &view,
                    key: key.as_str(),
                    repeat,
                    modifiers,
                    cancelled,
                };
                let flow = hooks.screen_key_pressed_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_KEY_RELEASED_PRE => {
            if let (Some(sv), Ok(key), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<String>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut ev = ScreenKeyReleasedPreEvent {
                    screen: &view,
                    key: key.as_str(),
                    modifiers,
                    cancelled,
                };
                let flow = hooks.screen_key_released_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::SCREEN_CHAR_TYPED_PRE => {
            if let (Some(sv), Ok(c), Ok(modifiers), Ok(cancelled)) = (
                OwnedScreenView::take(&mut r),
                r.take::<char>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let view = sv.as_view();
                let mut field = None;
                let mut ev = ScreenCharTypedPreEvent {
                    screen: &view,
                    c,
                    modifiers,
                    field: &mut field,
                    cancelled,
                };
                let flow = hooks.screen_char_typed_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::INPUT_KEY => {
            if let (Ok(key), Ok(layout_key), Ok(raw_code), Ok(action_raw), Ok(modifiers)) = (
                r.take::<String>(),
                r.take::<Option<String>>(),
                r.take::<u32>(),
                r.take::<u32>(),
                r.take::<u32>(),
            ) {
                let action = match action_raw {
                    0 => KeyAction::Press,
                    1 => KeyAction::Repeat,
                    _ => KeyAction::Release,
                };
                let mut ev = InputKeyEvent {
                    key: key.as_str(),
                    layout_key: layout_key.as_deref(),
                    raw_code,
                    action,
                    modifiers,
                };
                hooks.input_key(&mut host, &mut ev);
            }
        }
        canonical::KEY_MAPPING_PRE => {
            if let (Ok(mapping), Ok(pressed), Ok(cancelled)) =
                (r.take::<String>(), r.take::<bool>(), r.take::<bool>())
            {
                let mut ev = KeyMappingPreEvent {
                    mapping: mapping.as_str(),
                    pressed,
                    cancelled,
                };
                let flow = hooks.key_mapping_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::MOUSE_BUTTON_PRE => {
            if let (Ok(button), Ok(pressed), Ok(modifiers), Ok(cancelled)) = (
                r.take::<i32>(),
                r.take::<bool>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let mut ev = MouseButtonPreEvent {
                    button,
                    pressed,
                    modifiers,
                    cancelled,
                };
                let flow = hooks.mouse_button_pre(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::MOUSE_BUTTON_POST => {
            if let (Ok(button), Ok(pressed), Ok(modifiers)) =
                (r.take::<i32>(), r.take::<bool>(), r.take::<u32>())
            {
                let mut ev = MouseButtonPostEvent {
                    button,
                    pressed,
                    modifiers,
                };
                hooks.mouse_button_post(&mut host, &mut ev);
            }
        }
        canonical::MOUSE_SCROLLING => {
            if let (
                Ok(scroll),
                Ok(accumulated),
                Ok(buttons),
                Ok(cursor),
                Ok(modifiers),
                Ok(cancelled),
            ) = (
                r.take::<[f64; 2]>(),
                r.take::<[i32; 2]>(),
                r.take::<[bool; 3]>(),
                r.take::<[f32; 2]>(),
                r.take::<u32>(),
                r.take::<bool>(),
            ) {
                let mut ev = MouseScrollingEvent {
                    scroll,
                    accumulated,
                    buttons,
                    cursor,
                    modifiers,
                    cancelled,
                };
                let flow = hooks.mouse_scrolling(&mut host, &mut ev);
                (ev.cancelled || matches!(flow, Flow::Cancel)).put(&mut w);
            }
        }
        canonical::COMPUTE_FOV => {
            if let (Ok(partial), Ok(camera), Ok(degrees)) =
                (r.take::<f32>(), r.take::<[f64; 3]>(), r.take::<f32>())
            {
                let mut ev = ComputeFovEvent {
                    partial,
                    camera,
                    degrees,
                };
                hooks.compute_fov(&host, &mut ev);
                ev.degrees.put(&mut w);
            }
        }
        canonical::REGISTER => {
            let mut ctx = crate::RegistrationContext::new();
            let _ = r.take::<u8>(); // data: None
            if let Ok(1u8) = r.take::<u8>() {
                if let (Ok(dist_tag), Ok(game_ver), Ok(sunrise_ver), Ok(tests)) = (
                    r.take::<u32>(),
                    r.take::<String>(),
                    r.take::<String>(),
                    r.take::<bool>(),
                ) {
                    let dist = if dist_tag == 0 {
                        crate::Dist::Client
                    } else {
                        crate::Dist::DedicatedServer
                    };
                    ctx.runtime = Some(crate::RuntimeEnvironment::new(
                        dist,
                        game_ver,
                        sunrise_ver,
                        tests,
                    ));
                }
            }
            hooks.register(&mut host, &ctx);
        }
        _ => {}
    }

    w.into_bytes()
}
