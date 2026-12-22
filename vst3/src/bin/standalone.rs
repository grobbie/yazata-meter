//! A standalone window around the plugin, for debugging the editor outside a DAW.
//!
//! Build and run with `cargo run --features standalone --bin standalone`.

fn main() {
    nice_plug::nice_export_standalone::<yazata_meter_vst3::YazataMeter>();
}
