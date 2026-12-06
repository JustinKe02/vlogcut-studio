use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct BackendChild(Mutex<Option<Child>>);

fn resolve_studio_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..6 {
            if let Some(dir) = cur {
                if dir.join("backend").join("main.py").exists() {
                    return dir;
                }
                cur = dir.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    let fallback = PathBuf::from(r"F:\vlogcut-studio");
    if fallback.join("backend").join("main.py").exists() {
        return fallback;
    }
    std::env::current_dir().unwrap_or(fallback)
}

fn is_port_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn spawn_silent_backend(root: &Path) -> Option<Child> {
    if is_port_listening(8765) {
        return None;
    }

    let py_exe = root.join(".conda_env").join("python.exe");
    let backend_dir = root.join("backend");
    if !py_exe.exists() || !backend_dir.join("main.py").exists() {
        return None;
    }

    let ff_bin = root.join(".conda_env").join("Library").join("bin");
    let scripts_dir = root.join(".conda_env").join("Scripts");
    let env_root = root.join(".conda_env");
    let orig_path = std::env::var("PATH").unwrap_or_default();
    let new_path = format!(
        "{};{};{};{}",
        ff_bin.display(),
        scripts_dir.display(),
        env_root.display(),
        orig_path
    );

    let mut cmd = Command::new(&py_exe);
    cmd.current_dir(&backend_dir)
        .env("PATH", new_path)
        .env("PYTHONIOENCODING", "utf-8")
        .args([
            "-m",
            "uvicorn",
            "main:app",
            "--host",
            "127.0.0.1",
            "--port",
            "8765",
        ]);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn().ok()
}

fn kill_backend_child(state: &BackendChild) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            let pid = child.id();
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status();
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("路径不存在: {}", path));
    }
    #[cfg(target_os = "windows")]
    {
        if p.is_file() {
            Command::new("explorer.exe")
                .arg(format!("/select,{}", p.display()))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            Command::new("explorer.exe")
                .arg(&p)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn launch_jianying() -> Result<String, String> {
    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
    if local_app.is_empty() {
        return Err("未能读取 LOCALAPPDATA 路径".to_string());
    }
    let jy_root = PathBuf::from(&local_app).join("JianyingPro");
    let mut candidates: Vec<PathBuf> = vec![
        jy_root.join("JianyingPro.exe"),
        jy_root.join("Apps").join("JianyingPro.exe"),
    ];

    let apps_dir = jy_root.join("Apps");
    if let Ok(entries) = std::fs::read_dir(&apps_dir) {
        let mut sub_exes: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path().join("JianyingPro.exe"))
            .filter(|p| p.exists())
            .collect();
        sub_exes.sort();
        sub_exes.reverse();
        for p in sub_exes {
            candidates.insert(0, p);
        }
    }

    for exe in candidates {
        if exe.exists() {
            Command::new(&exe).spawn().map_err(|e| e.to_string())?;
            return Ok(format!("已启动剪映专业版 ({})", exe.display()));
        }
    }

    Err("未在默认目录找到 JianyingPro.exe，请手动打开剪映查看草稿箱".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let root = resolve_studio_root();
    let child = spawn_silent_backend(&root);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(BackendChild(Mutex::new(child)))
        .invoke_handler(tauri::generate_handler![
            reveal_in_explorer,
            launch_jianying
        ])
        .build(tauri::generate_context!())
        .expect("Failed to build VlogCut Studio Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendChild>() {
                kill_backend_child(&state);
            }
        }
    });
}
