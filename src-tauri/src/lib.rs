use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::Manager;

struct BackendState(Mutex<Option<Child>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(BackendState(Mutex::new(None)))
        .setup(|app| {
            // In production builds, launch the bundled local Node server bridge on port 3000
            if !cfg!(debug_assertions) {
                let resource_dir = app.path().resource_dir().unwrap_or_default();
                let server_entry = resource_dir.join("server.ts");
                if server_entry.exists() {
                    if let Ok(child) = Command::new("node")
                        .arg(server_entry)
                        .env("NODE_ENV", "production")
                        .spawn()
                    {
                        if let Ok(mut guard) = app.state::<BackendState>().0.lock() {
                            *guard = Some(child);
                        }
                    }
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Ok(mut guard) = window.app_handle().state::<BackendState>().0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running ForgeCode Local");
}
