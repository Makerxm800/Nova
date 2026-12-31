// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Silent-update helper: a copied Nova exe waits for the old Nova to
    // exit, installs in place, and relaunches. Never starts the UI.
    if nova_search_lib::run_update_helper_if_requested() {
        return;
    }
    nova_search_lib::run()
}
