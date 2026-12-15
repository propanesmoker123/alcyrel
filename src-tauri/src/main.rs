// Prevents an additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(windows, feature = "offline-showcase"))]
mod showcase;

#[cfg(all(windows, feature = "offline-showcase"))]
fn main() {
    showcase::run();
}

#[cfg(all(not(windows), feature = "offline-showcase"))]
fn main() {
    std::process::exit(2);
}

#[cfg(not(feature = "offline-showcase"))]
fn main() {
    if alcyrel_lib::maybe_run_native_host() {
        return;
    }
    alcyrel_lib::run()
}
