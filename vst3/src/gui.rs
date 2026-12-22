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

use egui::{Align2, Color32, CornerRadius, FontId, Painter, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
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

const BG: Color32 = Color32::from_rgb(24, 24, 28);
const ALU: Color32 = Color32::from_rgb(126, 128, 132);
const ALU_HI: Color32 = Color32::from_rgb(168, 170, 174);
const CREAM: Color32 = Color32::from_rgb(238, 232, 212);
const INK: Color32 = Color32::from_rgb(44, 42, 38);
const RED: Color32 = Color32::from_rgb(196, 42, 34);
const AMBER: Color32 = Color32::from_rgb(255, 176, 32);
const ORANGE: Color32 = Color32::from_rgb(255, 138, 28);
const GREEN: Color32 = Color32::from_rgb(62, 224, 106);
const BUTTON: Color32 = Color32::from_rgb(34, 34, 40);

/// Peak-ladder thresholds in dBFS, and the colour of each LED.
const LED_THRESHOLDS_DBFS: [f32; 12] =
    [-30.0, -27.0, -24.0, -21.0, -18.0, -15.0, -12.0, -9.0, -6.0, -3.0, 0.0, 3.0];

pub struct MeterGui {
    open: Option<Open>,
    params: Arc<MeterParams>,
    shared: Arc<Shared>,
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
}

pub fn create(params: Arc<MeterParams>, shared: Arc<Shared>) -> Option<EguiEditor<MeterGui>> {
    let editor_state = EguiEditorState::from_size(LogicalSize::new(WIDTH, HEIGHT), 1.0);
    let repaint_notifier = RepaintNotifier::new();
    create_egui_editor(
        editor_state,
        repaint_notifier,
        EguiNiceSettings::new(),
        MeterGui { open: None, params, shared },
    )
}

impl NiceEguiApp for MeterGui {
    fn build(
        &mut self,
        _egui_ctx: egui::Context,
        nice_gui_ctx: GuiContext,
        _frame: &mut nice_plug_egui::Frame,
    ) -> Result<(), nice_plug_egui::baseview::HandlerError> {
        self.open = Some(Open { gui_ctx: nice_gui_ctx });
        Ok(())
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut nice_plug_egui::Frame) {
        ui.ctx().request_repaint();
        let Some(open) = self.open.as_ref() else { return };
        let setter = open.gui_ctx.param_setter();

        let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
        let calibration = self.params.calibration_dbfs.value();
        let mode = *self.params.mode.lock();
        let click = if response.clicked() { response.interact_pointer_pos() } else { None };
        let action = draw(&painter, response.rect, &self.shared, calibration, mode, click);

        match action {
            Action::None => {}
            Action::Mode(mode) => *self.params.mode.lock() = mode.clamp(MODE_VU, MODE_TP),
            Action::Calibration(next) => {
                let next = yazata_meter_core::scale::clamp_calibration_dbfs(next);
                setter.begin_set_parameter(&self.params.calibration_dbfs);
                setter.set_parameter(&self.params.calibration_dbfs, next);
                setter.end_set_parameter(&self.params.calibration_dbfs);
            }
            Action::Reset => self.shared.reset.store(true, Ordering::Relaxed),
        }
    }
}

/// Draw the whole panel and report what the click asked for.
pub fn draw(
    painter: &Painter,
    rect: Rect,
    shared: &Shared,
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

    let over = shared.over();

    // ---- the two VU movements -------------------------------------------------------------
    for (channel, x) in [16.0_f32, 256.0].into_iter().enumerate() {
        draw_face(painter, bar(x, 16.0, 232.0, 250.0), scale, shared.vu(channel), over);
    }

    // ---- peak ladder: the live peak per block, not the hold (the hold is only the readout) ---
    for (index, threshold) in LED_THRESHOLDS_DBFS.iter().enumerate() {
        let y = 262.0 - index as f32 * 20.0;
        let lit = shared.peak_now() >= *threshold;
        let colour = if *threshold >= 0.0 { RED } else if *threshold >= -9.0 { AMBER } else { GREEN };
        let lit_colour = if over && *threshold >= 0.0 { Color32::from_rgb(255, 90, 80) } else { colour };
        let colour = if lit { lit_colour } else { darken(colour) };
        painter.rect_filled(bar(506.0, y - 13.0, 46.0, 14.0), CornerRadius::same(3), colour);
    }

    // ---- readout ---------------------------------------------------------------------------
    let (value_text, unit) = match mode {
        MODE_TP => (format_db(shared.true_peak()), "dBTP"),
        MODE_RMS => (format_db(shared.rms()), "dBFS"),
        MODE_PK => (format_db(shared.peak()), "dBFS"),
        _ => (format_db(shared.vu(0).max(shared.vu(1))), "VU"),
    };
    let readout = bar(576.0, 62.0, 132.0, 54.0);
    painter.rect_filled(readout, CornerRadius::same(4), Color32::from_rgb(18, 16, 14));
    painter.text(
        at(642.0, 82.0),
        Align2::CENTER_CENTER,
        &value_text,
        FontId::monospace(30.0 * scale),
        if over { Color32::from_rgb(255, 90, 80) } else { ORANGE },
    );
    painter.text(
        at(642.0, 104.0),
        Align2::CENTER_CENTER,
        unit,
        FontId::monospace(11.0 * scale),
        Color32::from_rgb(150, 120, 90),
    );

    // ---- mode row --------------------------------------------------------------------------
    let mut action = Action::None;
    for (index, label) in ["VU", "PK", "RMS", "TP"].into_iter().enumerate() {
        let x = 576.0 + index as f32 * 34.0;
        let button = bar(x, 126.0, 30.0, 22.0);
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
            FontId::proportional(10.0 * scale),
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
        Color32::from_rgb(110, 110, 118),
    );
    painter.text(
        at(652.0, 352.0),
        Align2::CENTER_CENTER,
        "yazata.be",
        FontId::proportional(10.0 * scale),
        Color32::from_rgb(80, 80, 88),
    );

    action
}

fn format_db(db: f32) -> String {
    if !db.is_finite() || db <= -100.0 {
        "−∞".to_string()
    } else if db >= 0.0 {
        format!("+{db:.1}")
    } else {
        format!("{db:.1}").replace('-', "−")
    }
}

fn darken(colour: Color32) -> Color32 {
    Color32::from_rgb(
        (colour.r() as f32 * 0.16) as u8,
        (colour.g() as f32 * 0.16) as u8,
        (colour.b() as f32 * 0.16) as u8,
    )
}

/// Draw one movement: aluminium frame, cream dial, the VU scale, the red band and the needle.
fn draw_face(painter: &Painter, frame: Rect, scale: f32, vu_db: f32, over: bool) {
    painter.rect_filled(frame, CornerRadius::same(10), ALU);
    painter.rect_stroke(frame, CornerRadius::same(10), Stroke::new(1.5 * scale, ALU_HI), StrokeKind::Inside);

    let dial = frame.shrink2(Vec2::new(10.0 * scale, 14.0 * scale));
    painter.rect_filled(dial, CornerRadius::same(8), CREAM);

    let pivot = Pos2::new(dial.center().x, dial.bottom() - dial.height() * 0.16);
    let radius = dial.width() * 0.62;
    let angle_at = |deg: f32| {
        let radians = deg.to_radians();
        Vec2::new(radians.sin(), -radians.cos())
    };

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

    // Scale marks: a tick and its numeral.
    for mark in vu::SCALE_MARKS {
        let angle = vu::needle_deg(mark);
        let direction = angle_at(angle);
        let outer = pivot + direction * radius;
        let inner = pivot + direction * (radius - 7.0 * scale);
        painter.line_segment([outer, inner], Stroke::new(1.4 * scale, INK));
        let label = if mark == 0.0 {
            "0".to_string()
        } else if mark.fract() == 0.0 {
            format!("{:+}", mark as i32)
        } else {
            format!("{mark}")
        };
        let text_pos = pivot + direction * (radius - 17.0 * scale);
        painter.text(text_pos, Align2::CENTER_CENTER, label, FontId::proportional(9.0 * scale), INK);
    }

    // The needle, from the pivot towards the scale.
    let angle = vu::needle_deg(vu_db.clamp(-40.0, 12.0));
    let tip = pivot + angle_at(angle) * (radius + 2.0 * scale);
    let tail = pivot - angle_at(angle) * (radius * 0.16);
    painter.line_segment([tail, tip], Stroke::new(2.0 * scale, if over { RED } else { INK }));
    painter.circle_filled(pivot, 5.0 * scale, ALU_HI);
    painter.circle_filled(pivot, 2.0 * scale, INK);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Render the panel headlessly through egui. Returns how many ladder LEDs are lit and the
    /// endpoints of every line segment (the needle is the long ink segment across a face).
    fn render(peak_now_db: f32, peak_hold_db: f32, vu_db: f32, mode: i32) -> (usize, Vec<Pos2>) {
        let shared = Shared::default();
        shared.peak_now_db.store(peak_now_db, Ordering::Relaxed);
        shared.peak_db.store(peak_hold_db, Ordering::Relaxed);
        shared.rms_db.store(-18.0, Ordering::Relaxed);
        shared.tp_db.store(peak_hold_db, Ordering::Relaxed);
        shared.vu_db[0].store(vu_db, Ordering::Relaxed);
        shared.vu_db[1].store(vu_db, Ordering::Relaxed);

        let ctx = egui::Context::default();
        let mut input = egui::RawInput::default();
        input.screen_rect = Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(WIDTH, HEIGHT)));
        let mut output = ctx.run_ui(input, |ui| {
            let (response, painter) = ui.allocate_painter(ui.available_size(), Sense::click());
            draw(&painter, response.rect, &shared, -18.0, mode, None);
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
                    points.push(pair[0]);
                    points.push(pair[1]);
                }
                _ => {}
            }
        }
        (lit, points)
    }

    #[test]
    fn the_ladder_lights_from_the_live_peak() {
        assert_eq!(render(-18.0, -18.0, 0.0, MODE_VU).0, 5, "peak -18 dBFS should light 5 LEDs");
        assert_eq!(render(0.0, 0.0, 0.0, MODE_VU).0, 11, "peak 0 dBFS should light 11 LEDs");
        assert_eq!(render(3.0, 3.0, 0.0, MODE_VU).0, 12, "peak +3 dBFS should light all 12");
        assert_eq!(render(-120.0, -120.0, -40.0, MODE_VU).0, 0, "silence should light none");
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
}
