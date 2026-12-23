//! The editor: the meter face, drawn with egui in the same design language as the Add-On.
//!
//! Everything is positioned from the design-space rectangle (720 × 380) and scaled to the window,
//! so a resized editor keeps its proportions. Geometry comes from the core (`vu::needle_deg`,
//! `vu::SCALE_MARKS`), not from numbers duplicated here.
//!
//! The drawing is a plain function of `(painter, rect, shared, calibration, mode, click)` returning
//! an [`Action`]; the egui glue only applies it. That is what lets the tests render the panel
//! headlessly through egui's own tessellator and check what is on screen.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use egui::{Align2, Color32, CornerRadius, FontFamily, FontId, Painter, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
use nice_plug::context::gui::GuiContext;
use nice_plug::editor::dpi::LogicalSize;
use nice_plug_egui::{
    create_egui_editor, EguiEditor, EguiEditorState, EguiNiceSettings, NiceEguiApp, RepaintNotifier,
};
use yazata_meter_core::vu;

use crate::{MeterParams, Shared};

const WIDTH: f32 = 720.0;
const HEIGHT: f32 = 380.0;

/// Readout modes, in button order. 0 is the VU reading — the needle's own value.
pub const MODE_VU: i32 = 0;
pub const MODE_PK: i32 = 1;
pub const MODE_RMS: i32 = 2;
pub const MODE_TP: i32 = 3;
/// The highest VU deflection since the last reset, dB relative to 0 VU.
pub const MODE_VU_MAX: i32 = 4;

const BG: Color32 = Color32::from_rgb(24, 24, 28);
/// The panel's own background: a dark anodised version of the frame's sheen — lightest at the
/// top, the same slight step at 0.45–0.55, darkest at the bottom.
const PANEL_STOPS: [(f32, Color32); 4] = [
    (0.0, Color32::from_rgb(0x26, 0x26, 0x2d)),
    (0.45, Color32::from_rgb(0x1f, 0x1f, 0x26)),
    (0.55, Color32::from_rgb(0x19, 0x19, 0x20)),
    (1.0, Color32::from_rgb(0x0f, 0x0f, 0x13)),
];
const CREAM: Color32 = Color32::from_rgb(238, 232, 212);
const INK: Color32 = Color32::from_rgb(44, 42, 38);
const RED: Color32 = Color32::from_rgb(196, 42, 34);
const AMBER: Color32 = Color32::from_rgb(255, 176, 32);
const ORANGE: Color32 = Color32::from_rgb(255, 138, 28);
const GREEN: Color32 = Color32::from_rgb(62, 224, 106);
const BUTTON: Color32 = Color32::from_rgb(34, 34, 40);

/// The face's vertical gradients, top to bottom, as on the Add-On's `.face` (SVG gradients
/// `alu-*` and `card-*`): the aluminium frame, then the cream dial which is a shade darker at the
/// bottom.
const ALU_STOPS: [(f32, Color32); 4] = [
    (0.0, Color32::from_rgb(0xd8, 0xd8, 0xd4)),
    (0.45, Color32::from_rgb(0xb9, 0xb9, 0xb4)),
    (0.55, Color32::from_rgb(0xa8, 0xa8, 0xa3)),
    (1.0, Color32::from_rgb(0x8e, 0x8e, 0x8a)),
];
const CARD_STOPS: [(f32, Color32); 3] = [
    (0.0, Color32::from_rgb(0xf2, 0xea, 0xd4)),
    (0.7, Color32::from_rgb(0xe8, 0xdf, 0xc6)),
    (1.0, Color32::from_rgb(0xd9, 0xcf, 0xb2)),
];
/// The needle's hub, as on the Add-On's `.hub` / `.hub-inner`.
const HUB: Color32 = Color32::from_rgb(0x1c, 0x1c, 0x1f);
const HUB_INNER: Color32 = Color32::from_rgb(0x4a, 0x4a, 0x4f);

/// Peak-ladder thresholds in dBFS, bottom segment first: 18 LEDs at 3 dB steps to +3.
const LED_THRESHOLDS_DBFS: [f32; 18] = [
    -48.0, -45.0, -42.0, -39.0, -36.0, -33.0, -30.0, -27.0, -24.0, -21.0, -18.0, -15.0, -12.0,
    -9.0, -6.0, -3.0, 0.0, 3.0,
];

/// The ladder's scale: the labelled levels — 0, −3, −6, −12, −18, −24, −36, −48.
const LADDER_SCALE_DBFS: [f32; 8] = [0.0, -3.0, -6.0, -12.0, -18.0, -24.0, -36.0, -48.0];

/// Ladder geometry in design units: the bottom LED's centre, the pitch between LEDs, LED height.
const LADDER_BOTTOM_Y: f32 = 256.0;
const LADDER_PITCH: f32 = 12.8;
const LADDER_LED_HEIGHT: f32 = 10.0;

/// The red tip of the needle, as a fraction of its length: the Add-On's 26 units of 141.
const NEEDLE_TIP_FRACTION: f32 = 26.0 / 141.0;

/// The needle's display glide, seconds. The VU detector already has the instrument's 300 ms
/// ballistics; this only smooths the *picture* between the host's block-rate updates.
const NEEDLE_GLIDE_SECONDS: f32 = 0.045;
/// How fast the LED ladder's columns fall, dB per second (they rise instantly).
const LADDER_FALL_DB_PER_SECOND: f32 = 48.0;

/// The values the panel actually draws. The audio thread publishes the true readings at its own
/// block rate — tens of milliseconds per block in a DAW — so drawing them directly makes the
/// needle step and the ladder flicker. The display glides the needle towards each reading and
/// lets the ladder fall at a fixed rate. The readout digits stay the raw readings.
#[derive(Clone, Copy)]
pub struct Display {
    pub vu: [f32; 2],
    /// The LED ladder's per-channel level, dBFS.
    pub ladder: [f32; 2],
}

impl Display {
    /// A display showing the readings exactly, for tests and the first frame.
    pub fn snap(shared: &Shared) -> Self {
        Self {
            vu: [shared.vu(0), shared.vu(1)],
            ladder: [shared.peak_now(0), shared.peak_now(1)],
        }
    }

    /// Advance the display by `dt` seconds towards the shared readings.
    pub fn follow(&mut self, shared: &Shared, dt: f32) {
        let dt = dt.clamp(0.001, 0.1);
        let alpha = 1.0 - (-dt / NEEDLE_GLIDE_SECONDS).exp();
        for channel in 0..2 {
            // `vu()` is -inf in silence, and `(-inf) - (-inf)` is NaN — which would leave the
            // needle un-drawable forever. Treat silence as the bottom of the scale, and recover
            // if the glide is ever non-finite.
            let target = shared.vu(channel);
            let target = if target.is_finite() { target } else { -120.0 };
            if self.vu[channel].is_finite() {
                self.vu[channel] += (target - self.vu[channel]) * alpha;
            } else {
                self.vu[channel] = target;
            }
            let peak = shared.peak_now(channel);
            let peak = if peak.is_finite() { peak } else { -120.0 };
            if peak >= self.ladder[channel] {
                self.ladder[channel] = peak;
            } else {
                self.ladder[channel] =
                    (self.ladder[channel] - LADDER_FALL_DB_PER_SECOND * dt).max(peak);
            }
        }
    }
}

pub struct MeterGui {
    open: Option<Open>,
    params: Arc<MeterParams>,
    shared: Arc<Shared>,
    /// The smoothed picture of the readings; see [`Display`].
    display: Display,
    /// Was the primary button down on the panel last frame? Used to act once on the press.
    pointer_was_down: bool,
}

struct Open {
    gui_ctx: GuiContext,
}

/// What a click on the panel asked for.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    None,
    Mode(i32),
    /// The new calibration reference, dBFS.
    Calibration(f32),
    Reset,
    /// Open the maker's website in the default browser.
    OpenWebsite,
}

pub fn create(
    params: Arc<MeterParams>,
    shared: Arc<Shared>,
    repaint_notifier: RepaintNotifier,
) -> Option<EguiEditor<MeterGui>> {
    let editor_state = EguiEditorState::from_size(LogicalSize::new(WIDTH, HEIGHT), 1.0);
    // Poll the audio thread's repaint flag often: the default 1/64 s caps a host-throttled editor
    // at ~64 Hz, and on a 120 Hz display it adds up.
    let mut settings = EguiNiceSettings::new();
    settings.repaint_poll_interval = std::time::Duration::from_secs_f64(1.0 / 120.0);
    create_egui_editor(
        editor_state,
        repaint_notifier,
        settings,
        MeterGui {
            open: None,
            display: Display::snap(&shared),
            params,
            shared,
            pointer_was_down: false,
        },
    )
}

impl NiceEguiApp for MeterGui {
    fn build(
        &mut self,
        egui_ctx: egui::Context,
        nice_gui_ctx: GuiContext,
        _frame: &mut nice_plug_egui::Frame,
    ) -> Result<(), nice_plug_egui::baseview::HandlerError> {
        install_fonts(&egui_ctx);
        self.open = Some(Open { gui_ctx: nice_gui_ctx });
        Ok(())
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut nice_plug_egui::Frame) {
        ui.ctx().request_repaint();
        // TEMPORARY: one-shot DPI diagnostic so the editor's real pixels-per-point can be read back.
        {
            static LOGGED: std::sync::Once = std::sync::Once::new();
            LOGGED.call_once(|| {
                let ctx = ui.ctx();
                let info = format!(
                    "pixels_per_point={} zoom={} native_ppp={:?} max_rect={:?}\n",
                    ctx.pixels_per_point(),
                    ctx.zoom_factor(),
                    ctx.input(|i| i.viewport().native_pixels_per_point),
                    ui.max_rect(),
                );
                let _ = std::fs::write("/tmp/yazata-vst3-debug.txt", info);
            });
        }
        let Some(open) = self.open.as_ref() else { return };
        let setter = open.gui_ctx.param_setter();

        let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
        let calibration = self.params.calibration_dbfs.value();
        let mode = *self.params.mode.lock();
        // Act on the *press*, once per press, rather than on egui's release-based `clicked()`.
        // `clicked()` needs the press and release to be seen on the same widget; hosts that
        // deliver the press late, or only part of it, made a button need two clicks before the
        // readout followed. A press is the earliest unambiguous signal, so use it.
        let down = response.is_pointer_button_down_on();
        let pressed = down && !self.pointer_was_down;
        self.pointer_was_down = down;
        let click = if pressed {
            response.interact_pointer_pos().or_else(|| response.hover_pos())
        } else {
            None
        };
        self.display.follow(&self.shared, ui.input(|i| i.stable_dt));
        let action = draw(&painter, response.rect, &self.shared, &self.display, calibration, mode, click);

        match action {
            Action::None => {}
            Action::Mode(mode) => *self.params.mode.lock() = mode.clamp(MODE_VU, MODE_VU_MAX),
            Action::Calibration(next) => {
                let next = yazata_meter_core::scale::clamp_calibration_dbfs(next);
                setter.begin_set_parameter(&self.params.calibration_dbfs);
                setter.set_parameter(&self.params.calibration_dbfs, next);
                setter.end_set_parameter(&self.params.calibration_dbfs);
            }
            Action::Reset => self.shared.reset.store(true, Ordering::Relaxed),
            Action::OpenWebsite => open_website(),
        }
    }
}

/// Open the maker's website in the default browser. A spawned child, not waited on: the editor
/// thread must not block on the OS.
fn open_website() {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg("https://yazata.be").spawn();
    #[cfg(not(target_os = "macos"))]
    let _ = std::process::Command::new("xdg-open").arg("https://yazata.be").spawn();
}

/// The editor's fonts: Inter for panel text, JetBrains Mono for the figures, Sacramento for the
/// signature. egui's defaults (Ubuntu-Light) are a light face that reads thin and jagged at these
/// sizes on a dark panel; Inter and JetBrains Mono hold up far better, and both are SIL OFL so
/// they can ship inside the binary (licences beside them in assets/).
fn install_fonts(ctx: &egui::Context) {
    let mut fonts = egui::FontDefinitions::default();
    let faces: [(&str, &[u8]); 3] = [
        ("inter", include_bytes!("../assets/Inter.ttf")),
        ("jetbrains", include_bytes!("../assets/JetBrainsMono.ttf")),
        ("sacramento", include_bytes!("../assets/Sacramento-Regular.ttf")),
    ];
    for (name, bytes) in faces {
        fonts
            .font_data
            .insert(name.to_owned(), Arc::new(egui::FontData::from_static(bytes)));
    }
    // First in their families; egui's built-ins stay behind them as fallbacks.
    fonts
        .families
        .entry(FontFamily::Proportional)
        .or_default()
        .insert(0, "inter".to_owned());
    fonts
        .families
        .entry(FontFamily::Monospace)
        .or_default()
        .insert(0, "jetbrains".to_owned());
    fonts
        .families
        .insert(FontFamily::Name("sacramento".into()), vec!["sacramento".to_owned()]);
    ctx.set_fonts(fonts);
}

/// Draw the whole panel and report what the click asked for.
pub fn draw(
    painter: &Painter,
    rect: Rect,
    shared: &Shared,
    display: &Display,
    calibration: f32,
    mode: i32,
    click: Option<Pos2>,
) -> Action {
    let scale = (rect.width() / WIDTH).min(rect.height() / HEIGHT);
    let origin = rect.center() - Vec2::new(WIDTH * scale, HEIGHT * scale) * 0.5;
    let at = |x: f32, y: f32| origin + Vec2::new(x * scale, y * scale);
    let bar = |x: f32, y: f32, w: f32, h: f32| Rect::from_min_max(at(x, y), at(x + w, y + h));
    let hit = |button: Rect| click.is_some_and(|pos| button.contains(pos));

    painter.rect_filled(rect, CornerRadius::ZERO, BG);
    rounded_vertical_gradient(painter, rect, 0.0, &PANEL_STOPS);

    let over = shared.over();

    // ---- the two VU movements -------------------------------------------------------------
    for (channel, x) in [16.0_f32, 256.0].into_iter().enumerate() {
        let label = if channel == 0 { "L" } else { "R" };
        draw_face(painter, bar(x, 16.0, 232.0, 250.0), scale, display.vu[channel], over, label);
    }

    // ---- peak ladder: two columns, L and R, showing the live peak per block (the hold is only
    // the readout) ---------------------------------------------------------------------------
    const LADDER_COLUMN_WIDTH: f32 = 21.0;
    for (channel, x) in [506.0_f32, 531.0].into_iter().enumerate() {
        for (index, threshold) in LED_THRESHOLDS_DBFS.iter().enumerate() {
            let centre = LADDER_BOTTOM_Y - index as f32 * LADDER_PITCH;
            let lit = display.ladder[channel] >= *threshold;
            let colour = if *threshold >= 0.0 { RED } else if *threshold >= -9.0 { AMBER } else { GREEN };
            let lit_colour = if over && *threshold >= 0.0 { Color32::from_rgb(255, 90, 80) } else { colour };
            let colour = if lit { lit_colour } else { darken(colour) };
            painter.rect_filled(
                bar(x, centre - LADDER_LED_HEIGHT * 0.5, LADDER_COLUMN_WIDTH, LADDER_LED_HEIGHT),
                CornerRadius::same(2),
                colour,
            );
        }
        // The column's channel label above the ladder.
        painter.text(
            at(x + LADDER_COLUMN_WIDTH * 0.5, 22.0),
            Align2::CENTER_CENTER,
            if channel == 0 { "L" } else { "R" },
            FontId::monospace(9.0 * scale),
            Color32::from_rgb(146, 146, 152),
        );
    }
    // The scale: the labelled levels beside their LEDs. Monospace, and the zero is padded by one
    // space so its digit lines up with the digits of the negative numbers (a space and a minus
    // have the same advance in monospace).
    for label in LADDER_SCALE_DBFS {
        if let Some(index) = LED_THRESHOLDS_DBFS.iter().position(|t| *t == label) {
            let centre = LADDER_BOTTOM_Y - index as f32 * LADDER_PITCH;
            let text = if label == 0.0 { " 0".to_string() } else { format!("{label:.0}") };
            painter.text(
                at(558.0, centre),
                Align2::LEFT_CENTER,
                text,
                FontId::monospace(9.0 * scale),
                Color32::from_rgb(146, 146, 152),
            );
        }
    }

    // ---- readout: a classic orange 7-segment display, as the Add-On has --------------------
    let (value_db, unit) = match mode {
        MODE_TP => (shared.true_peak(), "dBTP"),
        MODE_RMS => (shared.rms(), "dBFS"),
        MODE_PK => (shared.peak(), "dBFS"),
        MODE_VU_MAX => (shared.vu_max(), "VU max"),
        _ => (shared.vu(0).max(shared.vu(1)), "VU"),
    };
    let readout = bar(576.0, 58.0, 132.0, 62.0);
    painter.rect_filled(readout, CornerRadius::same(4), Color32::from_rgb(18, 16, 14));
    let lit = if over { Color32::from_rgb(255, 90, 80) } else { ORANGE };
    draw_seven_seg(painter, bar(580.0, 62.0, 124.0, 40.0), format_seven_seg(value_db), lit);
    painter.text(
        at(642.0, 111.0),
        Align2::CENTER_CENTER,
        unit,
        FontId::monospace(9.0 * scale),
        Color32::from_rgb(150, 120, 90),
    );

    // ---- mode row --------------------------------------------------------------------------
    let mut action = Action::None;
    for (index, label) in ["VU", "PK", "RMS", "TP", "MAX"].into_iter().enumerate() {
        let x = 576.0 + index as f32 * 27.0;
        let button = bar(x, 126.0, 24.0, 22.0);
        let active = index as i32 == mode;
        painter.rect_filled(
            button,
            CornerRadius::same(3),
            if active { Color32::from_rgb(70, 62, 44) } else { BUTTON },
        );
        painter.text(
            button.center(),
            Align2::CENTER_CENTER,
            label,
            FontId::proportional(9.0 * scale),
            if active { ORANGE } else { Color32::from_rgb(150, 150, 156) },
        );
        if hit(button) {
            action = Action::Mode(index as i32);
        }
    }

    // ---- reference -------------------------------------------------------------------------
    let minus = bar(576.0, 160.0, 26.0, 24.0);
    let plus = bar(682.0, 160.0, 26.0, 24.0);
    for (button, label) in [(minus, "−"), (plus, "+")] {
        painter.rect_filled(button, CornerRadius::same(3), BUTTON);
        painter.text(button.center(), Align2::CENTER_CENTER, label, FontId::proportional(14.0 * scale), Color32::from_rgb(200, 200, 206));
    }
    painter.text(
        at(642.0, 172.0),
        Align2::CENTER_CENTER,
        format!("{calibration:.0} dBFS"),
        FontId::monospace(12.0 * scale),
        CREAM,
    );
    if hit(minus) {
        action = Action::Calibration(calibration - 1.0);
    }
    if hit(plus) {
        action = Action::Calibration(calibration + 1.0);
    }

    // ---- reset -----------------------------------------------------------------------------
    let reset = bar(576.0, 196.0, 132.0, 24.0);
    painter.rect_filled(reset, CornerRadius::same(3), BUTTON);
    painter.text(reset.center(), Align2::CENTER_CENTER, "reset holds", FontId::proportional(11.0 * scale), Color32::from_rgb(200, 200, 206));
    if hit(reset) {
        action = Action::Reset;
    }

    // ---- footer ----------------------------------------------------------------------------
    painter.text(
        at(360.0, 352.0),
        Align2::CENTER_CENTER,
        "YAZATA'S METER",
        FontId::proportional(12.0 * scale),
        Color32::WHITE,
    );

    // ---- the maker's link: hover shows a hand and turns the text orange; a click asks to open it
    let link = bar(600.0, 340.0, 94.0, 24.0);
    let hovering = painter.ctx().pointer_hover_pos().is_some_and(|pos| link.contains(pos));
    if hovering {
        painter.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    painter.text(
        link.center(),
        Align2::CENTER_CENTER,
        "yazata.be",
        FontId::proportional(10.0 * scale),
        if hovering { ORANGE } else { Color32::from_rgb(110, 110, 118) },
    );
    if hit(link) {
        action = Action::OpenWebsite;
    }

    action
}

/// The four glyph slots of the readout: sign, tens, units, tenths — the Add-On's `formatReadout`,
/// so `-16.6` becomes `['-','1','6','6']` and silence becomes `['-',' ','-','-']`.
fn format_seven_seg(value: f32) -> [char; 4] {
    if !value.is_finite() {
        return ['-', ' ', '-', '-'];
    }
    let clamped = value.clamp(-99.9, 99.9);
    let sign = if clamped < 0.0 { '-' } else { ' ' };
    let magnitude = format!("{:.1}", clamped.abs());
    let (whole, tenths) = magnitude.split_once('.').unwrap_or(("0", "0"));
    let digits: Vec<char> = whole.chars().collect();
    let tens = if digits.len() >= 2 { digits[digits.len() - 2] } else { ' ' };
    let units = digits.last().copied().unwrap_or('0');
    let tenths = tenths.chars().next().unwrap_or('0');
    [sign, tens, units, tenths]
}

/// Segments for a glyph: bit 0 = a (top), 1 = b (top-right), 2 = c (bottom-right), 3 = d (bottom),
/// 4 = e (bottom-left), 5 = f (top-left), 6 = g (middle). The Add-On's `GLYPHS`, as bits.
fn segments_of(glyph: char) -> u8 {
    match glyph {
        '0' => 0x3F,
        '1' => 0x06,
        '2' => 0x5B,
        '3' => 0x4F,
        '4' => 0x66,
        '5' => 0x6D,
        '6' => 0x7D,
        '7' => 0x07,
        '8' => 0x7F,
        '9' => 0x6F,
        '-' => 0x40,
        _ => 0x00,
    }
}

const CELL_W: f32 = 30.0;
const CELL_H: f32 = 56.0;
const CELL_GAP: f32 = 7.0;
const CELL_STROKE: f32 = 6.0;
/// Unlit segments are still visible on the panel, the way an LED segment is.
const SEG_DIM: Color32 = Color32::from_rgb(58, 34, 12);

/// Draw the four glyphs as a seven-segment display: dim segments always, lit ones with a glow.
fn draw_seven_seg(painter: &Painter, rect: Rect, glyphs: [char; 4], lit: Color32) {
    let total_w = 4.0 * CELL_W + 3.0 * CELL_GAP;
    let k = (rect.width() / total_w).min(rect.height() / CELL_H);
    if !k.is_finite() || k <= 0.0 {
        return;
    }
    let x_start = rect.center().x - total_w * k * 0.5;
    let y0 = rect.center().y - CELL_H * k * 0.5;
    let stroke_w = CELL_STROKE * k;
    let glow = Color32::from_rgba_unmultiplied(lit.r(), lit.g(), lit.b(), 70);

    for (index, glyph) in glyphs.iter().enumerate() {
        let x = x_start + index as f32 * (CELL_W + CELL_GAP) * k;
        let x_0 = x + stroke_w;
        let x_1 = x + CELL_W * k - stroke_w;
        let y_0 = y0 + stroke_w;
        let y_1 = y0 + CELL_H * k - stroke_w;
        let y_m = y0 + CELL_H * k * 0.5;
        let segments = [
            (Pos2::new(x_0, y_0), Pos2::new(x_1, y_0)), // a
            (Pos2::new(x_1, y_0), Pos2::new(x_1, y_m)), // b
            (Pos2::new(x_1, y_m), Pos2::new(x_1, y_1)), // c
            (Pos2::new(x_0, y_1), Pos2::new(x_1, y_1)), // d
            (Pos2::new(x_0, y_m), Pos2::new(x_0, y_1)), // e
            (Pos2::new(x_0, y_0), Pos2::new(x_0, y_m)), // f
            (Pos2::new(x_0, y_m), Pos2::new(x_1, y_m)), // g
        ];
        let mask = segments_of(*glyph);
        for (bit, (from, to)) in segments.into_iter().enumerate() {
            if mask & (1 << bit) != 0 {
                painter.line_segment([from, to], Stroke::new(stroke_w * 2.0, glow));
                painter.line_segment([from, to], Stroke::new(stroke_w * 0.9, lit));
            } else {
                painter.line_segment([from, to], Stroke::new(stroke_w * 0.55, SEG_DIM));
            }
        }
    }

    // The decimal point, in the gap between the units and the tenths cells.
    let dot_x = x_start + (3.0 * (CELL_W + CELL_GAP) - CELL_GAP * 0.5 - 3.0) * k;
    let dot_y = y0 + (CELL_H - 6.0) * k;
    painter.circle_filled(Pos2::new(dot_x, dot_y), 3.5 * k, lit);
}

fn darken(colour: Color32) -> Color32 {
    Color32::from_rgb(
        (colour.r() as f32 * 0.16) as u8,
        (colour.g() as f32 * 0.16) as u8,
        (colour.b() as f32 * 0.16) as u8,
    )
}

/// Draw one movement: aluminium frame, cream dial, the VU scale, the red band and the needle.
fn draw_face(painter: &Painter, frame: Rect, scale: f32, vu_db: f32, over: bool, label: &str) {
    rounded_vertical_gradient(painter, frame, 10.0 * scale, &ALU_STOPS);
    painter.rect_stroke(
        frame,
        CornerRadius::same(10),
        Stroke::new(1.0 * scale, Color32::from_rgb(0x5f, 0x5f, 0x5c)),
        StrokeKind::Inside,
    );

    let dial = frame.shrink2(Vec2::new(10.0 * scale, 14.0 * scale));
    rounded_vertical_gradient(painter, dial, 8.0 * scale, &CARD_STOPS);
    // The internal lamp behind the dial, warming it from below.
    lamp_glow(painter, frame, dial, 8.0 * scale);
    painter.rect_stroke(
        dial,
        CornerRadius::same(8),
        Stroke::new(0.8 * scale, Color32::from_rgb(0x8a, 0x82, 0x72)),
        StrokeKind::Inside,
    );

    let pivot = Pos2::new(dial.center().x, dial.bottom() - dial.height() * 0.16);
    let radius = dial.width() * 0.62;
    let angle_at = |deg: f32| {
        let radians = deg.to_radians();
        Vec2::new(radians.sin(), -radians.cos())
    };

    // The scale arc: a thin dark line along the outer edge of the scale, from -45° to +45°, as
    // the Add-On's `.scale-arc` runs at TICK_OUTER. The red band sits just outside it.
    let arc_points: Vec<Pos2> = (0..=48)
        .map(|step| {
            let degrees = -45.0 + 90.0 * step as f32 / 48.0;
            pivot + angle_at(degrees) * radius
        })
        .collect();
    painter.add(egui::Shape::line(
        arc_points,
        Stroke::new(1.2 * scale, Color32::from_rgb(0x2b, 0x2b, 0x2b)),
    ));

    // The red band from 0 to +3 VU.
    let steps = 24;
    let from = vu::needle_deg(0.0);
    let to = vu::needle_deg(3.0);
    let mut previous = pivot + angle_at(from) * radius;
    for step in 1..=steps {
        let angle = from + (to - from) * step as f32 / steps as f32;
        let next = pivot + angle_at(angle) * radius;
        painter.line_segment([previous, next], Stroke::new(5.0 * scale, RED));
        previous = next;
    }

    // Scale marks: a tick and its numeral. As on the Add-On's face the numerals sit at two
    // alternating radii so the crowded top of the scale stays readable, and the marks from 0 VU
    // up — ticks and numerals — are red (tick 132->116, numerals 96 and 109 of 132 there).
    for (index, mark) in vu::SCALE_MARKS.iter().enumerate() {
        let angle = vu::needle_deg(*mark);
        let direction = angle_at(angle);
        let outer = pivot + direction * radius;
        let inner = pivot + direction * (radius - 16.0 * scale);
        let in_red = *mark >= 0.0;
        let tick_colour = if in_red { RED } else { INK };
        painter.line_segment(
            [outer, inner],
            Stroke::new((if in_red { 2.0 } else { 1.4 }) * scale, tick_colour),
        );
        let numeral_radius = if index % 2 == 0 {
            radius - 36.0 * scale
        } else {
            radius - 23.0 * scale
        };
        let text_pos = pivot + direction * numeral_radius;
        let text = if *mark == 0.0 {
            "0".to_string()
        } else if mark.fract() == 0.0 {
            format!("{:+}", *mark as i32)
        } else {
            format!("{mark}")
        };
        let numeral_colour = if in_red { Color32::from_rgb(0x8e, 0x1f, 0x1f) } else { INK };
        painter.text(
            text_pos + Vec2::new(0.0, 4.0 * scale),
            Align2::CENTER_CENTER,
            text,
            FontId::monospace(12.0 * scale),
            numeral_colour,
        );
    }

    // The maker's signature, centred above the scale. It is held above the needle's tip at 0 VU:
    // the needle reaches dial top + 53 here (the Add-On's ceiling), baseline at 40, ink to 52.
    painter.text(
        Pos2::new(dial.center().x, dial.top() + 40.0 * scale),
        Align2::CENTER_BOTTOM,
        "Yazata",
        FontId::new(22.0 * scale, FontFamily::Name("sacramento".into())),
        Color32::from_rgb(0x55, 0x50, 0x3f),
    );

    // The channel label, bottom-left of the face, as on the Add-On's face.
    painter.text(
        Pos2::new(dial.left() + 16.0 * scale, pivot.y - 4.0 * scale),
        Align2::LEFT_BOTTOM,
        label,
        FontId::monospace(11.0 * scale),
        Color32::from_rgb(0x6b, 0x63, 0x53),
    );

    // The needle: a dark body with the red tip of the tape-machine movements, the last ~18% of
    // its length — the Add-On's needle has the same 26-of-141 red tip. On an overload the tip
    // brightens, as the Add-On's `.face.clip` does.
    let angle = vu::needle_deg(vu_db.clamp(-40.0, 12.0));
    let direction = angle_at(angle);
    let length = radius + 2.0 * scale;
    let body_end = pivot + direction * (length * (1.0 - NEEDLE_TIP_FRACTION));
    let tip = pivot + direction * length;
    let tail = pivot - direction * (radius * 0.16);

    // A drop shadow under the needle to lift it off the dial: two soft passes, a wide faint one
    // and a tighter darker one, offset down-right.
    for (spread, alpha, offset) in [(0.9_f32, 30_u8, 1.0_f32), (0.3, 58, 0.55)] {
        let shift = Vec2::new(1.6, 2.2) * scale * offset;
        let shadow = Color32::from_rgba_unmultiplied(0, 0, 0, alpha);
        painter.line_segment(
            [tail + shift, body_end + shift],
            Stroke::new((1.9 + spread) * scale, shadow),
        );
        painter.line_segment(
            [body_end + shift, tip + shift],
            Stroke::new((2.6 + spread) * scale, shadow),
        );
    }

    painter.line_segment([tail, body_end], Stroke::new(1.9 * scale, INK));
    let tip_colour = if over { Color32::from_rgb(255, 90, 80) } else { RED };
    painter.line_segment([body_end, tip], Stroke::new(2.6 * scale, tip_colour));
    // The hub, as large as the Add-On's (r 9 / 4 of a 132-unit radius).
    painter.circle_filled(pivot, 9.0 * scale, HUB);
    painter.circle_filled(pivot, 4.0 * scale, HUB_INNER);
}

/// A vertical gradient inside a rounded rectangle, as horizontal bands whose widths follow the
/// corner radius. egui has no gradient fill; a mesh would leave square corners showing against
/// the aluminium frame, so the bands are inset at the corners instead.
fn rounded_vertical_gradient(
    painter: &Painter,
    rect: Rect,
    corner_radius: f32,
    stops: &[(f32, Color32)],
) {
    let steps = (rect.height().ceil() as usize).max(2);
    let radius = corner_radius.max(0.0).min(rect.width() * 0.5).min(rect.height() * 0.5);
    for step in 0..steps {
        let t0 = step as f32 / steps as f32;
        let t1 = (step + 1) as f32 / steps as f32;
        let y0 = rect.top() + rect.height() * t0;
        let y1 = rect.top() + rect.height() * t1;
        let colour = gradient_at(stops, (t0 + t1) * 0.5);
        let inset = corner_inset((y0 + y1) * 0.5 - rect.top(), rect.height(), radius);
        let band = Rect::from_min_max(
            Pos2::new(rect.left() + inset, y0),
            Pos2::new(rect.right() - inset, y1 + 0.5),
        );
        painter.rect_filled(band, CornerRadius::ZERO, colour);
    }
}

/// How far a rounded rectangle of `radius` is inset from its side at a given distance from the
/// nearest horizontal edge.
fn corner_inset(distance_from_top: f32, height: f32, radius: f32) -> f32 {
    let from_edge = distance_from_top.min(height - distance_from_top).max(0.0);
    if from_edge >= radius {
        0.0
    } else {
        let dy = radius - from_edge;
        radius - (radius * radius - dy * dy).max(0.0).sqrt()
    }
}

fn gradient_at(stops: &[(f32, Color32)], t: f32) -> Color32 {
    let t = t.clamp(0.0, 1.0);
    let mut previous = stops[0];
    for &(position, colour) in stops.iter().skip(1) {
        if t <= position {
            let span = (position - previous.0).max(f32::EPSILON);
            return lerp_colour(previous.1, colour, (t - previous.0) / span);
        }
        previous = (position, colour);
    }
    stops[stops.len() - 1].1
}

fn lerp_colour(from: Color32, to: Color32, t: f32) -> Color32 {
    let mix = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * t).round().clamp(0.0, 255.0) as u8;
    Color32::from_rgba_unmultiplied(
        mix(from.r(), to.r()),
        mix(from.g(), to.g()),
        mix(from.b(), to.b()),
        mix(from.a(), to.a()),
    )
}

/// The dial's internal lamp: a warm glow at the bottom centre of the face, bright at the centre
/// and falling to nothing at 75% of the dial's width — the Add-On's `.lamp` radial gradient
/// (centre 0.5, 0.82, r 0.75, #fff3c4 at 0.85 opacity). Drawn as concentric circles clipped to
/// the dial, then the four corner spandrels are repainted with the frame colour so the light
/// stays inside the rounded face.
fn lamp_glow(painter: &Painter, frame: Rect, dial: Rect, corner_radius: f32) {
    let centre = Pos2::new(dial.center().x, dial.bottom() - dial.height() * 0.18);
    let radius = dial.width() * 0.75;
    let steps = 32;
    let clipped = painter.with_clip_rect(dial);
    for step in (1..=steps).rev() {
        let t = step as f32 / steps as f32;
        let alpha = (215.0 * (1.0 - t).powf(1.8)) as u8;
        clipped.circle_filled(
            centre,
            radius * t,
            Color32::from_rgba_unmultiplied(255, 243, 196, alpha),
        );
    }

    let r = corner_radius.min(dial.width() * 0.5).min(dial.height() * 0.5);
    let frame_colour = |y: f32| {
        gradient_at(&ALU_STOPS, ((y - frame.top()) / frame.height()).clamp(0.0, 1.0))
    };
    let pi = std::f32::consts::PI;
    let corners = [
        (Pos2::new(dial.left(), dial.top()), Pos2::new(dial.left() + r, dial.top() + r), pi, 1.5 * pi),
        (Pos2::new(dial.right(), dial.top()), Pos2::new(dial.right() - r, dial.top() + r), 1.5 * pi, 2.0 * pi),
        (Pos2::new(dial.right(), dial.bottom()), Pos2::new(dial.right() - r, dial.bottom() - r), 0.0, pi * 0.5),
        (Pos2::new(dial.left(), dial.bottom()), Pos2::new(dial.left() + r, dial.bottom() - r), pi * 0.5, pi),
    ];
    for (corner, arc_centre, from, to) in corners {
        let mut points = Vec::with_capacity(11);
        let arc_steps = 8;
        for step in 0..=arc_steps {
            let angle = from + (to - from) * step as f32 / arc_steps as f32;
            points.push(arc_centre + Vec2::new(r * angle.cos(), r * angle.sin()));
        }
        points.push(corner);
        painter.add(egui::Shape::convex_polygon(points, frame_colour(corner.y), Stroke::NONE));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A context with the signature font installed, as the editor's `build` does.
    fn test_ctx() -> egui::Context {
        let ctx = egui::Context::default();
        install_fonts(&ctx);
        ctx
    }

    /// Every text shape drawn in one frame, with its colour.
    fn texts_of(shared: &Shared, mode: i32) -> Vec<(String, Option<Color32>)> {
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, shared, &Display::snap(shared), -18.0, mode, None);
        });
        output.textures_delta.clear();
        let mut texts = Vec::new();
        for clipped in output.shapes {
            if let egui::Shape::Text(text) = clipped.shape {
                let colour = text
                    .override_text_color
                    .or_else(|| text.galley.job.sections.first().map(|s| s.format.color));
                texts.push((text.galley.text().to_string(), colour));
            }
        }
        texts
    }

    /// Render the panel headlessly through egui. Returns how many ladder LEDs are lit and the
    /// endpoints of every line segment (the needle is the long ink segment across a face).
    fn render(peak_now_db: f32, peak_hold_db: f32, vu_db: f32, mode: i32) -> (usize, Vec<Pos2>) {
        let shared = Shared::default();
        shared.peak_now_db[0].store(peak_now_db, Ordering::Relaxed);
        shared.peak_now_db[1].store(peak_now_db, Ordering::Relaxed);
        shared.peak_db.store(peak_hold_db, Ordering::Relaxed);
        shared.rms_db.store(-18.0, Ordering::Relaxed);
        shared.tp_db.store(peak_hold_db, Ordering::Relaxed);
        shared.vu_db[0].store(vu_db, Ordering::Relaxed);
        shared.vu_db[1].store(vu_db, Ordering::Relaxed);
        shared.vu_max_db.store(vu_db, Ordering::Relaxed);

        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, mode, None);
        });
        // Headless: nothing consumes the font atlas updates, and epaint panics if they are dropped.
        output.textures_delta.clear();
        let mut lit = 0;
        let mut points = Vec::new();
        for clipped in output.shapes {
            match clipped.shape {
                egui::Shape::Rect(rect) => {
                    if [GREEN, AMBER, RED].contains(&rect.fill) {
                        lit += 1;
                    }
                }
                egui::Shape::LineSegment { points: pair, .. } => {
                    // Only the faces (x < 500 in design space): the readout's own segments must
                    // not make the needle test look like the needle moved.
                    if pair[0].x < 500.0 && pair[1].x < 500.0 {
                        points.push(pair[0]);
                        points.push(pair[1]);
                    }
                }
                _ => {}
            }
        }
        (lit, points)
    }

    #[test]
    fn the_ladder_lights_from_the_live_peak() {
        // 18 LEDs per column, two columns, -48..+3 in 3 dB steps. -18 lights -48..-18: 11 each.
        assert_eq!(render(-18.0, -18.0, 0.0, MODE_VU).0, 22, "peak -18 dBFS should light 2 x 11 LEDs");
        assert_eq!(render(0.0, 0.0, 0.0, MODE_VU).0, 34, "peak 0 dBFS should light 2 x 17 LEDs");
        assert_eq!(render(3.0, 3.0, 0.0, MODE_VU).0, 36, "peak +3 dBFS should light both columns");
        assert_eq!(render(-120.0, -120.0, -40.0, MODE_VU).0, 0, "silence should light none");
    }

    #[test]
    fn the_ladder_columns_are_independent() {
        let lit = |left: f32, right: f32| {
            let shared = Shared::default();
            shared.peak_now_db[0].store(left, Ordering::Relaxed);
            shared.peak_now_db[1].store(right, Ordering::Relaxed);
            shared.vu_db[0].store(-40.0, Ordering::Relaxed);
            shared.vu_db[1].store(-40.0, Ordering::Relaxed);
            let ctx = test_ctx();
            let mut input = egui::RawInput::default();
            input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
            let mut output = ctx.run_ui(input, |ui| {
                let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
                draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, None);
            });
            output.textures_delta.clear();
            output
                .shapes
                .into_iter()
                .filter(|clipped| match &clipped.shape {
                    egui::Shape::Rect(rect) => [GREEN, AMBER, RED].contains(&rect.fill),
                    _ => false,
                })
                .count()
        };
        assert_eq!(lit(0.0, -120.0), 17, "only the left column should light");
        assert_eq!(lit(-120.0, 0.0), 17, "only the right column should light");
        assert_eq!(lit(0.0, 0.0), 34, "both columns light together");
    }

    #[test]
    fn the_ladder_follows_the_live_peak_not_the_hold() {
        // A loud hold with a quiet live peak: the ladder must be quiet.
        let (lit, _) = render(-120.0, 0.0, -40.0, MODE_VU);
        assert_eq!(lit, 0, "the ladder is showing the hold, not the live peak");
    }

    #[test]
    fn the_needle_does_not_move_with_the_readout_mode() {
        let (_, vu) = render(-18.0, -18.0, 0.0, MODE_VU);
        let (_, pk) = render(-18.0, -18.0, 0.0, MODE_PK);
        let (_, rms) = render(-18.0, -18.0, 0.0, MODE_RMS);
        let (_, tp) = render(-18.0, -18.0, 0.0, MODE_TP);
        assert_eq!(vu, pk, "the needle moved when PK was selected");
        assert_eq!(vu, rms, "the needle moved when RMS was selected");
        assert_eq!(vu, tp, "the needle moved when TP was selected");
    }

    #[test]
    fn the_needle_moves_with_the_vu_reading() {
        let (_, quiet) = render(-18.0, -18.0, -20.0, MODE_VU);
        let (_, loud) = render(-18.0, -18.0, 3.0, MODE_VU);
        assert_ne!(quiet, loud, "the needle did not move between -20 VU and +3 VU");
    }

    /// Count the lit (full-opacity orange) seven-segment lines in the readout.
    fn lit_segments(peak_now_db: f32, peak_hold_db: f32, vu_db: f32, mode: i32) -> usize {
        let shared = Shared::default();
        shared.peak_now_db[0].store(peak_now_db, Ordering::Relaxed);
        shared.peak_now_db[1].store(peak_now_db, Ordering::Relaxed);
        shared.peak_db.store(peak_hold_db, Ordering::Relaxed);
        shared.rms_db.store(-18.0, Ordering::Relaxed);
        shared.tp_db.store(peak_hold_db, Ordering::Relaxed);
        shared.vu_db[0].store(vu_db, Ordering::Relaxed);
        shared.vu_db[1].store(vu_db, Ordering::Relaxed);
        shared.vu_max_db.store(vu_db, Ordering::Relaxed);
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, mode, None);
        });
        output.textures_delta.clear();
        output
            .shapes
            .into_iter()
            .filter(|clipped| match &clipped.shape {
                egui::Shape::LineSegment { points, stroke } => {
                    points[0].x > 570.0 && stroke.color == ORANGE
                }
                _ => false,
            })
            .count()
    }

    #[test]
    fn the_readout_draws_seven_segment_glyphs() {
        // " 0.0": two '0' cells, 6 segments each.
        assert_eq!(lit_segments(-18.0, -18.0, 0.0, MODE_VU), 12, "\" 0.0\" should light 12 segments");
        // " 8.0": 7 + 6.
        assert_eq!(lit_segments(-18.0, -18.0, 8.0, MODE_VU), 13, "\" 8.0\" should light 13 segments");
        // "-4.0": '-' is 1 segment, '4' is 4, '0' is 6.
        assert_eq!(lit_segments(-18.0, -18.0, -4.0, MODE_VU), 11, "\"-4.0\" should light 11 segments");
    }

    #[test]
    fn the_glyph_format_matches_the_addon() {
        assert_eq!(format_seven_seg(-16.6), ['-', '1', '6', '6']);
        assert_eq!(format_seven_seg(0.0), [' ', ' ', '0', '0']);
        assert_eq!(format_seven_seg(0.9), [' ', ' ', '0', '9']);
        assert_eq!(format_seven_seg(120.0), [' ', '9', '9', '9']);
        assert_eq!(format_seven_seg(f32::NEG_INFINITY), ['-', ' ', '-', '-']);
    }

    fn action_for_click(click: Option<Pos2>) -> Action {
        let shared = Shared::default();
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut result = Action::None;
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            result = draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, click);
        });
        output.textures_delta.clear();
        result
    }

    #[test]
    fn clicking_the_link_asks_to_open_the_website() {
        assert_eq!(action_for_click(Some(Pos2::new(647.0, 352.0))), Action::OpenWebsite);
        // A click on the mode row is not the link.
        assert_eq!(action_for_click(Some(Pos2::new(642.0, 137.0))), Action::Mode(2));
        assert_eq!(action_for_click(Some(Pos2::new(696.0, 137.0))), Action::Mode(4), "MAX button");
        assert_eq!(action_for_click(Some(Pos2::new(642.0, 208.0))), Action::Reset);
        assert_eq!(action_for_click(Some(Pos2::new(589.0, 172.0))), Action::Calibration(-19.0));
        assert_eq!(action_for_click(None), Action::None);
    }

    /// Drive a real egui interaction through the same press-detection the editor uses:
    /// move, press, release, idle — one frame each. Returns the action per frame.
    fn actions_over_a_click(pos: Pos2) -> Vec<Action> {
        let ctx = test_ctx();
        let shared = Shared::default();
        let mut was_down = false;
        let mut frame = |ctx: &egui::Context, events: Vec<egui::Event>| -> Action {
            let mut input = egui::RawInput::default();
            input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
            input.events = events;
            let mut result = Action::None;
            let mut output = ctx.run_ui(input, |ui| {
                let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
                let down = response.is_pointer_button_down_on();
                let pressed = down && !was_down;
                was_down = down;
                let click = if pressed {
                    response.interact_pointer_pos().or_else(|| response.hover_pos())
                } else {
                    None
                };
                result = draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, click);
            });
            output.textures_delta.clear();
            result
        };
        let move_event = vec![egui::Event::PointerMoved(pos)];
        let press = vec![egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: true,
            modifiers: egui::Modifiers::NONE,
        }];
        let release = vec![egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: false,
            modifiers: egui::Modifiers::NONE,
        }];
        vec![
            frame(&ctx, move_event),
            frame(&ctx, press),
            frame(&ctx, release),
            frame(&ctx, vec![]),
        ]
    }

    #[test]
    fn one_press_on_a_mode_button_asks_for_that_mode() {
        let actions = actions_over_a_click(Pos2::new(642.0, 137.0));
        assert_eq!(actions[1], Action::Mode(2), "the press frame should select RMS: {actions:?}");
        // Exactly one action per press: no double step from the release.
        assert_eq!(actions.iter().filter(|a| **a != Action::None).count(), 1, "{actions:?}");
    }

    #[test]
    fn the_max_mode_shows_the_held_vu_reading_and_its_label() {
        let texts = texts_of(&Shared::default(), MODE_VU_MAX);
        assert!(texts.iter().any(|(t, _)| t == "VU max"), "unit label: {texts:?}");
        // The held value is drawn on the 7-segment display with the same glyphs as the VU reading.
        assert_eq!(
            lit_segments(-120.0, -120.0, 0.0, MODE_VU_MAX),
            lit_segments(-120.0, -120.0, 0.0, MODE_VU),
            "0.0 should light the same cells in MAX as in VU"
        );
    }

    #[test]
    fn one_press_on_a_calibration_button_steps_once() {
        let actions = actions_over_a_click(Pos2::new(589.0, 172.0));
        assert_eq!(actions[1], Action::Calibration(-19.0), "{actions:?}");
        assert_eq!(actions.iter().filter(|a| **a != Action::None).count(), 1, "{actions:?}");
    }

    #[test]
    fn the_display_glides_the_needle_and_falls_the_ladder_smoothly() {
        let shared = Shared::default();
        shared.vu_db[0].store(0.0, Ordering::Relaxed);
        shared.peak_now_db[0].store(0.0, Ordering::Relaxed);
        let mut display = Display { vu: [-20.0, -20.0], ladder: [-20.0, -20.0] };
        display.follow(&shared, 0.016);
        assert!(display.vu[0] > -20.0 && display.vu[0] < 0.0, "needle glides to {}", display.vu[0]);
        assert_eq!(display.ladder[0], 0.0, "the ladder rises at once");
        // A silent block: the ladder falls at the fixed rate, not straight to silence.
        shared.peak_now_db[0].store(-120.0, Ordering::Relaxed);
        display.follow(&shared, 0.016);
        assert!(
            display.ladder[0] < 0.0 && display.ladder[0] > -2.0,
            "ladder fell to {}",
            display.ladder[0]
        );
        // And the needle keeps settling without overshooting.
        for _ in 0..10 {
            display.follow(&shared, 0.016);
        }
        assert!(display.vu[0] > -20.0 && display.vu[0] < 0.5, "{}", display.vu[0]);
    }

    #[test]
    fn the_needle_has_a_drop_shadow() {
        let shared = Shared::default();
        shared.vu_db[0].store(0.0, Ordering::Relaxed);
        shared.vu_db[1].store(0.0, Ordering::Relaxed);
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, None);
        });
        output.textures_delta.clear();
        let mut shadows = 0;
        for clipped in output.shapes {
            if let egui::Shape::LineSegment { points, stroke } = clipped.shape {
                let c = stroke.color;
                if points[0].x < 500.0 && c.a() < 255 && c.r() == 0 && c.g() == 0 && c.b() == 0 {
                    shadows += 1;
                }
            }
        }
        // Two passes x (body + tip) x two faces.
        assert_eq!(shadows, 8, "expected 8 shadow strokes, got {shadows}");
    }

    #[test]
    fn the_dial_has_an_internal_lamp() {
        let shared = Shared::default();
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, None);
        });
        output.textures_delta.clear();
        let mut lamp_circles: Vec<(Pos2, f32, u8)> = Vec::new();
        for clipped in output.shapes {
            if let egui::Shape::Circle(circle) = clipped.shape {
                let c = circle.fill;
                // Warm (#fff3c4) and translucent: the lamp, not the opaque hub or the LEDs.
                if c.a() < 255 && c.a() > 0 {
                    lamp_circles.push((circle.center, circle.radius, c.a()));
                }
            }
        }
        // 32 circles per face, but the innermost two round to alpha 0 and are skipped: 30 x 2.
        assert_eq!(lamp_circles.len(), 60, "lamp circles: {}", lamp_circles.len());
        // The brightest one is at the bottom centre of a dial (y well below the dial's middle).
        let (centre, _, alpha) = *lamp_circles.iter().max_by_key(|(_, _, a)| *a).unwrap();
        assert!(alpha >= 150, "the lamp should be a visible glow, got alpha {alpha}");
        assert!(centre.y > 200.0, "the lamp sits low in the dial, at y {}", centre.y);
        // The brightest ones tie; either dial's centre (132 or 372) is the right place.
        let at_a_dial_centre = (centre.x - 132.0).abs() < 5.0 || (centre.x - 372.0).abs() < 5.0;
        assert!(at_a_dial_centre, "centre x {centre_x} should be a dial's centre", centre_x = centre.x);
    }

    #[test]
    fn the_display_stays_finite_in_silence() {
        // Silence is -inf in the shared state; (-inf) - (-inf) is NaN, which once left the
        // needle un-drawable until the plugin was reloaded.
        let shared = Shared::default();
        shared.vu_db[0].store(f32::NEG_INFINITY, Ordering::Relaxed);
        shared.vu_db[1].store(f32::NEG_INFINITY, Ordering::Relaxed);
        shared.peak_now_db[0].store(f32::NEG_INFINITY, Ordering::Relaxed);
        shared.peak_now_db[1].store(f32::NEG_INFINITY, Ordering::Relaxed);
        let mut display = Display::snap(&shared);
        for _ in 0..5 {
            display.follow(&shared, 0.016);
        }
        assert!(display.vu[0].is_finite() && display.vu[1].is_finite(), "{:?}", display.vu);
        assert!(display.ladder[0].is_finite(), "{:?}", display.ladder);
        // A signal after silence still moves the needle from the bottom of the scale.
        shared.vu_db[0].store(0.0, Ordering::Relaxed);
        display.follow(&shared, 0.016);
        assert!(display.vu[0] > -120.0 && display.vu[0] < 0.0, "{}", display.vu[0]);
    }

    #[test]
    fn the_faces_have_channel_labels_the_signature_and_red_upper_numerals() {
        let texts = texts_of(&Shared::default(), MODE_VU);
        let count = |needle: &str| texts.iter().filter(|(t, _)| t == needle).count();
        assert_eq!(count("Yazata"), 2, "one signature per face: {texts:?}");
        assert_eq!(count("L"), 2, "one L on the dial and one over the left ladder column: {texts:?}");
        assert_eq!(count("R"), 2, "one R on the dial and one over the right ladder column: {texts:?}");
        let colour_of = |label: &str| texts.iter().find(|(t, _)| t == label).map(|(_, c)| *c);
        // +1, +2, +3 are red; -3 is ink; 0 is red (the red band starts at 0).
        assert_eq!(colour_of("+1"), Some(Some(Color32::from_rgb(0x8e, 0x1f, 0x1f))), "{texts:?}");
        assert_eq!(colour_of("+3"), Some(Some(Color32::from_rgb(0x8e, 0x1f, 0x1f))), "{texts:?}");
        assert_eq!(colour_of("-3"), Some(Some(INK)), "{texts:?}");
    }

    #[test]
    fn the_faces_have_gradients_and_a_large_hub() {
        let top = gradient_at(&CARD_STOPS, 0.0);
        let bottom = gradient_at(&CARD_STOPS, 1.0);
        assert!(top.r() > bottom.r() && top.g() > bottom.g() && top.b() > bottom.b());
        assert!(gradient_at(&ALU_STOPS, 0.0).r() > gradient_at(&ALU_STOPS, 1.0).r());
        let panel_top = gradient_at(&PANEL_STOPS, 0.0);
        let panel_bottom = gradient_at(&PANEL_STOPS, 1.0);
        assert!(panel_top.r() > panel_bottom.r() && panel_top.g() > panel_bottom.g());
        assert!(panel_top.r() < gradient_at(&ALU_STOPS, 1.0).r(), "the panel stays dark");

        let shared = Shared::default();
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, None);
        });
        output.textures_delta.clear();

        let mut card_bands: Vec<(f32, Color32)> = Vec::new();
        let mut hub_radii: Vec<f32> = Vec::new();
        for clipped in output.shapes {
            match clipped.shape {
                egui::Shape::Rect(rect) => {
                    let c = rect.fill;
                    // The cream dial's bands, not the aluminium frame's (which start left of 26).
                    if rect.rect.left() >= 26.0
                        && rect.rect.right() <= 240.0
                        && (0xd8..=0xf4).contains(&c.r())
                        && (0xce..=0xec).contains(&c.g())
                        && (0xb0..=0xd6).contains(&c.b())
                    {
                        card_bands.push((rect.rect.center().y, c));
                    }
                }
                egui::Shape::Circle(circle) => {
                    if circle.fill == HUB || circle.fill == HUB_INNER {
                        hub_radii.push(circle.radius);
                    }
                }
                _ => {}
            }
        }
        assert!(card_bands.len() > 100, "the dial should be painted as bands, got {}", card_bands.len());
        let (top_y, top_c) = card_bands.iter().min_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
        let (bottom_y, bottom_c) = card_bands.iter().max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
        assert!(bottom_y > top_y);
        assert!(bottom_c.g() < top_c.g(), "the dial should be darker at the bottom");
        // One hub per face, outer 9 and inner 4.
        assert_eq!(hub_radii.len(), 4, "two circles per face: {hub_radii:?}");
        assert!(hub_radii.contains(&9.0) && hub_radii.contains(&4.0), "{hub_radii:?}");
    }

    #[test]
    fn the_ladder_has_a_scale_and_the_title_is_white() {
        let shared = Shared::default();
        let ctx = test_ctx();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, &Display::snap(&shared), -18.0, MODE_VU, None);
        });
        output.textures_delta.clear();
        let mut texts: Vec<(String, Option<Color32>)> = Vec::new();
        for clipped in output.shapes {
            if let egui::Shape::Text(text) = clipped.shape {
                let colour = text
                    .override_text_color
                    .or_else(|| text.galley.job.sections.first().map(|s| s.format.color));
                texts.push((text.galley.text().to_string(), colour));
            }
        }
        let colour_of = |label: &str| texts.iter().find(|(t, _)| t == label).map(|(_, c)| *c);
        let count = |needle: &str| texts.iter().filter(|(t, _)| t == needle).count();
        for label in ["-48", "-36", "-24", "-18", "-12", "-6"] {
            assert_eq!(count(label), 1, "the ladder should label {label} once: {texts:?}");
        }
        // -3 is on both dials and on the ladder.
        assert_eq!(count("-3"), 3, "the ladder should label -3 as well as the two dials: {texts:?}");
        // The zero label is padded so its digit aligns with the digits of the negatives.
        assert_eq!(count(" 0"), 1, "the ladder should carry a space-padded 0 label: {texts:?}");
        assert_eq!(colour_of("YAZATA'S METER"), Some(Some(Color32::WHITE)), "the title is not white");
    }
}
