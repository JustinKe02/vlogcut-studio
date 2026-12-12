use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, RunEvent, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::io::AsRawHandle;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(target_os = "windows")]
mod win32 {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr::{null, null_mut};

    pub const ERROR_ALREADY_EXISTS: u32 = 183;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const SW_RESTORE: i32 = 9;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CreateMutexW(
            lp_mutex_attributes: *mut c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> *mut c_void;
        fn ShowWindow(h_wnd: *mut c_void, n_cmd_show: i32) -> i32;
        fn SetForegroundWindow(h_wnd: *mut c_void) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub struct OwnedHandle(*mut c_void);

    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = null_mut();
            }
        }
    }

    /// Acquire a named single-instance mutex. Returns None if another instance is already running.
    pub fn acquire_single_instance_mutex(name: &str) -> Option<OwnedHandle> {
        let wide = to_wide(name);
        unsafe {
            let h = CreateMutexW(null_mut(), 1, wide.as_ptr());
            if h.is_null() {
                return Some(OwnedHandle(null_mut()));
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(h);
                return None;
            }
            Some(OwnedHandle(h))
        }
    }

    pub fn focus_existing_window(title_candidates: &[&str]) {
        for title in title_candidates {
            let wide = to_wide(title);
            unsafe {
                let hwnd = FindWindowW(null(), wide.as_ptr());
                if !hwnd.is_null() {
                    ShowWindow(hwnd, SW_RESTORE);
                    SetForegroundWindow(hwnd);
                    return;
                }
            }
        }
    }

    /// Create a Windows Job Object configured with KILL_ON_JOB_CLOSE and assign the child process.
    /// Ensures Python + FFmpeg child processes never survive a crash or forced termination.
    pub fn create_kill_on_close_job(process_handle: *mut c_void) -> Option<OwnedHandle> {
        unsafe {
            let job = CreateJobObjectW(null_mut(), null());
            if job.is_null() {
                return None;
            }
            let mut info: JobObjectExtendedLimitInformation = zeroed();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_set = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                &info as *const _ as *const c_void,
                size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok_set == 0 {
                CloseHandle(job);
                return None;
            }
            let ok_assign = AssignProcessToJobObject(job, process_handle);
            if ok_assign == 0 {
                CloseHandle(job);
                return None;
            }
            Some(OwnedHandle(job))
        }
    }
}

struct BackendState {
    root: PathBuf,
    child: Mutex<Option<Child>>,
    close_pending: AtomicBool,
    #[cfg(target_os = "windows")]
    _job: Mutex<Option<win32::OwnedHandle>>,
    #[cfg(target_os = "windows")]
    _instance_mutex: Mutex<Option<win32::OwnedHandle>>,
}

// CloseRequested has to be cancelled synchronously. Keep the backend and the
// webview alive until the editor has dealt with any outstanding writes.
#[tauri::command]
fn request_desktop_close(app: tauri::AppHandle) -> Result<(), String> {
    app.state::<BackendState>()
        .close_pending
        .store(true, Ordering::Release);
    app.emit_to("main", "vlogcut:close-requested", ())
        .map_err(|e| e.to_string())
}

// A click on the X can arrive before the webview registers its listener.
#[tauri::command]
fn pending_desktop_close(state: tauri::State<'_, BackendState>) -> bool {
    state.close_pending.load(Ordering::Acquire)
}

#[tauri::command]
fn resolve_desktop_close(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, BackendState>,
    approved: bool,
) -> Result<(), String> {
    if window.label() != "main" || !state.close_pending.swap(false, Ordering::AcqRel) {
        return Err("没有待确认的关窗请求".into());
    }
    if approved {
        // close() would generate another CloseRequested and start the save again.
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn resolve_studio_root() -> PathBuf {
    let dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .expect("Cannot locate VlogCut Studio");
    // Only Cargo builds look above the EXE. An incomplete ZIP must not
    // silently open another installation's drafts, even on the developer PC.
    if dir.ends_with("src-tauri/target/debug") || dir.ends_with("src-tauri/target/release") {
        if let Some(root) = dir.ancestors().nth(3) {
            return root.to_path_buf();
        }
    }
    dir
}

fn is_port_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn validate_local_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("路径无效或超出长度限制".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("路径包含非法控制字符".to_string());
    }
    let p = PathBuf::from(trimmed);
    if !p.exists() {
        return Err(format!("路径不存在: {}", trimmed));
    }
    let canon = fs::canonicalize(&p).unwrap_or(p);
    #[cfg(target_os = "windows")]
    {
        // Strip extended-length verbatim prefix (\\?\) so explorer.exe accepts it cleanly
        let s = canon.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(stripped));
        }
    }
    Ok(canon)
}

fn open_backend_log(root: &Path) -> Option<(Stdio, Stdio)> {
    let logs_dir = root.join("logs");
    let _ = fs::create_dir_all(&logs_dir);
    let log_path = logs_dir.join("backend.log");

    // Simple 5 MB log rotation to avoid unbounded growth
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 5 * 1024 * 1024 {
            let old_path = logs_dir.join("backend.prev.log");
            let _ = fs::remove_file(&old_path);
            let _ = fs::rename(&log_path, &old_path);
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok()?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(file, "\n=== VlogCut Studio backend start (epoch={}) ===", ts);
    let err_clone = file.try_clone().ok()?;
    Some((Stdio::from(file), Stdio::from(err_clone)))
}

fn spawn_silent_backend(root: &Path) -> Option<Child> {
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
        .env("PYTHONNOUSERSITE", "1")
        .env("PYTHONUTF8", "1")
        .args([
            "-m",
            "uvicorn",
            "main:app",
            "--host",
            "127.0.0.1",
            "--port",
            "8765",
        ]);

    if let Some((out_io, err_io)) = open_backend_log(root) {
        cmd.stdout(out_io).stderr(err_io);
    }

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn().ok()
}

#[derive(serde::Serialize)]
struct EngineStatus {
    root: String,
    status: &'static str,
    log: Option<String>,
}

fn ensure_backend(state: &BackendState, start: bool) -> &'static str {
    let root = &state.root;
    let Ok(mut guard) = state.child.lock() else {
        return "failed";
    };
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(None) => return "starting",
            Err(_) => return "failed",
            Ok(Some(_)) => {
                guard.take();
                #[cfg(target_os = "windows")]
                if let Ok(mut job) = state._job.lock() {
                    job.take();
                }
                if !start {
                    return "exited";
                }
            }
        }
    }
    if !root.join("backend/main.py").is_file() {
        return "incomplete";
    }
    if is_port_listening(8765) {
        // The webview verifies /health and the local draft directory before
        // fetching any project data. Never terminate an external service.
        return "external";
    }
    if !root.join(".conda_env/python.exe").is_file() {
        return "setup";
    }
    if !start {
        return "exited";
    }
    let Some(child) = spawn_silent_backend(root) else {
        return "failed";
    };
    #[cfg(target_os = "windows")]
    if let Ok(mut job) = state._job.lock() {
        *job = win32::create_kill_on_close_job(child.as_raw_handle() as *mut std::ffi::c_void);
    }
    *guard = Some(child);
    "starting"
}

#[tauri::command]
fn desktop_engine(state: tauri::State<'_, BackendState>, start: bool) -> EngineStatus {
    let status = ensure_backend(&state, start);
    let log = state.root.join("logs/backend.log");
    EngineStatus {
        root: state.root.to_string_lossy().into_owned(),
        status,
        log: log.is_file().then(|| log.to_string_lossy().into_owned()),
    }
}

fn kill_backend_child(state: &BackendState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            #[cfg(target_os = "windows")]
            if matches!(child.try_wait(), Ok(None)) {
                let pid = child.id();
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status();
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(mut job_guard) = state._job.lock() {
            job_guard.take();
        }
    }
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let p = validate_local_path(&path)?;
    #[cfg(target_os = "windows")]
    {
        if p.is_file() {
            let p_str = p.to_string_lossy();
            if p_str.contains(',') {
                if let Some(parent) = p.parent() {
                    Command::new("explorer.exe")
                        .arg(parent)
                        .spawn()
                        .map_err(|e| e.to_string())?;
                    return Ok(());
                }
            }
            Command::new("explorer.exe")
                .arg(format!("/select,{}", p_str))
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

#[cfg(target_os = "windows")]
fn find_jianying_from_registry() -> Vec<PathBuf> {
    let mut found = Vec::new();
    let reg_keys = [
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro",
        r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro",
        r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro",
    ];
    for key in reg_keys {
        for val_name in ["InstallLocation", "DisplayIcon", "UninstallString"] {
            if let Ok(out) = Command::new("reg")
                .args(["query", key, "/v", val_name])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                if !out.status.success() {
                    continue;
                }
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    if let Some(pos) = line.find("REG_SZ") {
                        let raw = line[pos + 6..]
                            .trim()
                            .trim_matches('"')
                            .split(',')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .trim_matches('"');
                        if raw.is_empty() {
                            continue;
                        }
                        let p = PathBuf::from(raw);
                        let base = if p.is_dir() {
                            p
                        } else {
                            p.parent().map(Path::to_path_buf).unwrap_or(p)
                        };
                        found.push(base.join("JianyingPro.exe"));
                        found.push(base.join("Apps").join("JianyingPro.exe"));
                    }
                }
            }
        }
    }
    found
}

#[tauri::command]
fn launch_jianying() -> Result<String, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "windows")]
    candidates.extend(find_jianying_from_registry());

    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
    if !local_app.is_empty() {
        let jy_root = PathBuf::from(&local_app).join("JianyingPro");
        let apps_dir = jy_root.join("Apps");
        if let Ok(entries) = fs::read_dir(&apps_dir) {
            let mut sub_exes: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("JianyingPro.exe"))
                .filter(|p| p.exists())
                .collect();
            sub_exes.sort();
            sub_exes.reverse();
            candidates.extend(sub_exes);
        }
        candidates.push(jy_root.join("JianyingPro.exe"));
        candidates.push(apps_dir.join("JianyingPro.exe"));
    }

    // Common custom-drive install roots on Windows
    for drive in ["C", "D", "E", "F"] {
        candidates.push(PathBuf::from(format!(r"{}:\JianyingPro\JianyingPro.exe", drive)));
        candidates.push(PathBuf::from(format!(
            r"{}:\JianyingPro\Apps\JianyingPro.exe",
            drive
        )));
        candidates.push(PathBuf::from(format!(
            r"{}:\Program Files\JianyingPro\JianyingPro.exe",
            drive
        )));
    }

    for exe in candidates {
        if exe.exists() {
            Command::new(&exe).spawn().map_err(|e| e.to_string())?;
            return Ok(format!("已启动剪映专业版 ({})", exe.display()));
        }
    }

    Err("未在注册表或常见目录找到 JianyingPro.exe，请手动打开剪映查看草稿箱".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let instance_mutex = match win32::acquire_single_instance_mutex(
        r"Local\VlogCutStudioSingleInstanceMutex",
    ) {
        Some(h) => Some(h),
        None => {
            win32::focus_existing_window(&[
                "VlogCut Studio — 个人长 Vlog 智能粗剪桌面版",
                "VlogCut Studio — 个人长 Vlog 智能粗剪工作台",
                "VlogCut Studio",
            ]);
            return;
        }
    };

    let backend_state = BackendState {
        root: resolve_studio_root(),
        child: Mutex::new(None),
        close_pending: AtomicBool::new(false),
        #[cfg(target_os = "windows")]
        _job: Mutex::new(None),
        #[cfg(target_os = "windows")]
        _instance_mutex: Mutex::new(instance_mutex),
    };
    // Start in parallel with WebView2 initialization. Only an explicit retry
    // in the UI will spawn another process after a failed launch.
    ensure_backend(&backend_state, true);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(backend_state)
        .invoke_handler(tauri::generate_handler![
            desktop_engine,
            reveal_in_explorer,
            launch_jianying,
            request_desktop_close,
            pending_desktop_close,
            resolve_desktop_close
        ])
        .build(tauri::generate_context!())
        .expect("Failed to build VlogCut Studio Tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            let _ = request_desktop_close(app_handle.clone());
        }
        // Destroying the last window also sends ExitRequested. At that point
        // Tauri has removed "main" and the approved exit must proceed.
        RunEvent::ExitRequested { api, .. } if app_handle.get_webview_window("main").is_some() => {
            api.prevent_exit();
            let _ = request_desktop_close(app_handle.clone());
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                kill_backend_child(&state);
            }
        }
        _ => {}
    });
}
