mod backend;

use rfd::FileDialog;
use tauri::Manager;

struct BackendUrlState(String);

#[tauri::command]
fn get_backend_url(state: tauri::State<'_, BackendUrlState>) -> String {
    state.0.clone()
}

#[tauri::command]
fn pick_workspace_folder() -> Option<String> {
    FileDialog::new()
        .set_title("Open Project Workspace")
        .pick_folder()
        .and_then(|p| p.to_str().map(|s| s.to_string()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir = app
                .path()
                .app_local_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("forgecode-local"));
            let sample_dir = data_dir.join("workspace-sample");
            let base_url = backend::start_embedded_server(sample_dir);
            app.manage(BackendUrlState(base_url));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_backend_url,
            pick_workspace_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running ForgeCode Local");
}
