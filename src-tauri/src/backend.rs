use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Response, Server, StatusCode};

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_id(prefix: &str) -> String {
    let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ms = now_ms();
    format!("{prefix}-{ms}-{n}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileNode>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub root_path: String,
    pub name: String,
    pub has_workspace: bool,
    pub file_count: usize,
    pub has_html_preview: bool,
    pub preview_entry: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorChunkRecord {
    pub id: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub content: String,
    pub vector: Vec<f32>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorChunkHit {
    pub id: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub content: String,
    pub score: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorIndexStats {
    pub indexed: bool,
    pub file_count: usize,
    pub chunk_count: usize,
    pub embedding_model: String,
    pub embedding_mode: String,
    pub last_indexed_at: Option<u64>,
    pub db_path: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedVectorStore {
    stats: VectorIndexStats,
    chunks: Vec<VectorChunkRecord>,
}

pub struct AppBackendState {
    pub workspace_root: Mutex<Option<PathBuf>>,
}

#[derive(Clone, Copy)]
struct SamplingParams {
    temperature: f64,
    top_p: f64,
    repeat_penalty: f64,
}

fn parse_sampling_params(body: &Value) -> SamplingParams {
    let temperature = body
        .get("temperature")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .unwrap_or(0.2)
        .clamp(0.0, 2.0);
    let top_p = body
        .get("topP")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .unwrap_or(0.9)
        .clamp(0.05, 1.0);
    let repeat_penalty = body
        .get("repeatPenalty")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .unwrap_or(1.1)
        .clamp(0.5, 2.0);
    SamplingParams {
        temperature,
        top_p,
        repeat_penalty,
    }
}

fn default_fallback_dir() -> PathBuf {
    if let Ok(p) = std::env::var("USERPROFILE") {
        let pb = PathBuf::from(p);
        if pb.is_dir() {
            return pb;
        }
    }
    if let Ok(p) = std::env::var("HOME") {
        let pb = PathBuf::from(p);
        if pb.is_dir() {
            return pb;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir())
}

struct SseStreamReader {
    receiver: mpsc::Receiver<Vec<u8>>,
    current_buffer: io::Cursor<Vec<u8>>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for SseStreamReader {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

impl Read for SseStreamReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.current_buffer.position() >= self.current_buffer.get_ref().len() as u64 {
            match self.receiver.recv() {
                Ok(data) => {
                    self.current_buffer = io::Cursor::new(data);
                }
                Err(_) => return Ok(0),
            }
        }
        self.current_buffer.read(buf)
    }
}

fn is_ignored_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | ".git" | "dist" | ".forgecode" | "target" | ".next" | ".turbo" | "build"
    )
}

fn is_text_code_file(name: &str) -> bool {
    let lower = name.to_lowercase();
    if lower == "dockerfile" || lower == ".gitignore" {
        return true;
    }
    let exts = [
        ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".html", ".css", ".scss", ".md",
        ".txt", ".rs", ".toml", ".yml", ".yaml", ".py", ".sql", ".sh", ".env.example",
    ];
    exts.iter().any(|e| lower.ends_with(e))
}

fn resolve_confined_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let real_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let trimmed = rel.trim().trim_start_matches('/').trim_start_matches('\\');
    let mut candidate = real_root.clone();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(part) => candidate.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Access denied: path escapes workspace root.".to_string());
            }
        }
    }

    // Walk up to nearest existing ancestor to resolve symlinks safely
    let mut probe = candidate.clone();
    while !probe.exists() {
        match probe.parent() {
            Some(parent) if parent != probe => probe = parent.to_path_buf(),
            _ => break,
        }
    }
    if probe.exists() {
        let real_probe = fs::canonicalize(&probe)
            .map_err(|_| "Access denied: unable to verify path.".to_string())?;
        if !real_probe.starts_with(&real_root) {
            return Err("Access denied: symlink target escapes workspace root.".to_string());
        }
    }

    Ok(candidate)
}

fn is_symlink_escaping_root(path: &Path, real_root: &Path) -> bool {
    let is_link = fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !is_link {
        return false;
    }
    match fs::canonicalize(path) {
        Ok(target) => !target.starts_with(real_root),
        Err(_) => true,
    }
}

fn walk_dir(dir: &Path, root: &Path, count: &mut usize) -> Vec<FileNode> {
    let mut nodes = Vec::new();
    let real_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let Ok(entries) = fs::read_dir(dir) else {
        return nodes;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if is_symlink_escaping_root(&path, &real_root) {
            continue;
        }
        if path.is_dir() {
            if is_ignored_dir(&name) {
                continue;
            }
            let children = walk_dir(&path, &real_root, count);
            let rel = path
                .strip_prefix(&real_root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            nodes.push(FileNode {
                name,
                path: rel,
                node_type: "directory".to_string(),
                size: None,
                lines: None,
                children: Some(children),
            });
        } else if path.is_file() {
            *count += 1;
            let rel = path
                .strip_prefix(&real_root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let lines = if is_text_code_file(&name) && size < 512 * 1024 {
                fs::read_to_string(&path).ok().map(|s| s.lines().count())
            } else {
                None
            };
            nodes.push(FileNode {
                name,
                path: rel,
                node_type: "file".to_string(),
                size: Some(size),
                lines,
                children: None,
            });
        }
    }

    nodes.sort_by(|a, b| match (a.node_type.as_str(), b.node_type.as_str()) {
        ("directory", "file") => std::cmp::Ordering::Less,
        ("file", "directory") => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });
    nodes
}

fn list_code_files(dir: &Path, root: &Path, out: &mut Vec<String>) {
    let real_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if is_symlink_escaping_root(&path, &real_root) {
            continue;
        }
        if path.is_dir() {
            if !is_ignored_dir(&name) {
                list_code_files(&path, &real_root, out);
            }
        } else if path.is_file() && is_text_code_file(&name) {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if size <= 256 * 1024 {
                let rel = path
                    .strip_prefix(&real_root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push(rel);
            }
        }
    }
}

fn build_workspace_info(state: &AppBackendState) -> (WorkspaceInfo, Vec<FileNode>) {
    let maybe_root = state.workspace_root.lock().unwrap().clone();
    let Some(root) = maybe_root else {
        return (
            WorkspaceInfo {
                root_path: String::new(),
                name: "No Project Open".to_string(),
                has_workspace: false,
                file_count: 0,
                has_html_preview: false,
                preview_entry: None,
            },
            Vec::new(),
        );
    };

    let mut count = 0;
    let tree = walk_dir(&root, &root, &mut count);
    let mut preview_entry = None;
    for candidate in ["index.html", "public/index.html", "dist/index.html"] {
        if let Ok(p) = resolve_confined_path(&root, candidate) {
            if p.is_file() {
                preview_entry = Some(candidate.to_string());
                break;
            }
        }
    }
    let name = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| root.to_string_lossy().to_string());
    let info = WorkspaceInfo {
        root_path: root.to_string_lossy().to_string(),
        name,
        has_workspace: true,
        file_count: count,
        has_html_preview: preview_entry.is_some(),
        preview_entry,
    };
    (info, tree)
}

fn validate_local_ollama_url(raw: &str) -> Result<String, String> {
    let trimmed = if raw.trim().is_empty() {
        "http://127.0.0.1:11434".to_string()
    } else {
        raw.trim().trim_end_matches('/').to_string()
    };
    let rest = if let Some(s) = trimmed.strip_prefix("http://") {
        s
    } else if let Some(s) = trimmed.strip_prefix("https://") {
        s
    } else {
        return Err("Ollama URL must use http:// or https://".to_string());
    };
    let host_port = rest.split('/').next().unwrap_or("");
    let host = if host_port.starts_with('[') {
        host_port.split(']').next().unwrap_or("").trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or("")
    }
    .to_lowercase();

    let is_loopback = host == "localhost" || host == "127.0.0.1" || host == "::1";
    let is_lan = host.starts_with("192.168.") || host.starts_with("10.") || host.starts_with("172.");
    if !is_loopback && !is_lan {
        return Err(
            "Privacy guard: only local loopback or private LAN Ollama endpoints are permitted."
                .to_string(),
        );
    }
    Ok(trimmed)
}

fn compute_local_vector(text: &str) -> Vec<f32> {
    const DIMS: usize = 384;
    let mut vec = vec![0.0_f32; DIMS];
    let lower = text.to_lowercase();
    for token in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        if token.len() < 2 {
            continue;
        }
        let mut h: u32 = 2166136261;
        for b in token.as_bytes() {
            h ^= *b as u32;
            h = h.wrapping_mul(16777619);
        }
        vec[(h as usize) % DIMS] += 2.0;

        let bytes = token.as_bytes();
        if bytes.len() >= 3 {
            for w in bytes.windows(3) {
                let mut th: u32 = 5381;
                for b in w {
                    th = th.wrapping_mul(33) ^ (*b as u32);
                }
                vec[(th as usize) % DIMS] += 0.6;
            }
        }
    }
    let norm: f32 = vec.iter().map(|v| v * v).sum::<f32>().sqrt().max(1.0);
    for v in &mut vec {
        *v /= norm;
    }
    vec
}

fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0_f64;
    let mut na = 0.0_f64;
    let mut nb = 0.0_f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xf = *x as f64;
        let yf = *y as f64;
        dot += xf * yf;
        na += xf * xf;
        nb += yf * yf;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= 0.0 {
        0.0
    } else {
        (dot / denom).clamp(0.0, 1.0)
    }
}

fn fetch_ollama_embedding(text: &str, ollama_url: &str, model: &str) -> Option<Vec<f32>> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .build();
    let url = format!("{}/api/embeddings", ollama_url.trim_end_matches('/'));
    let resp = agent
        .post(&url)
        .send_json(json!({ "model": model, "prompt": text }))
        .ok()?;
    let val: Value = resp.into_json().ok()?;
    let arr = val.get("embedding")?.as_array()?;
    let vec: Vec<f32> = arr
        .iter()
        .filter_map(|v| v.as_f64().map(|f| f as f32))
        .collect();
    if vec.is_empty() {
        None
    } else {
        Some(vec)
    }
}

fn vector_store_path(root: &Path) -> PathBuf {
    root.join(".forgecode").join("vectors.json")
}

fn get_vector_stats(root: &Path, embedding_model: &str) -> VectorIndexStats {
    let store_path = vector_store_path(root);
    if let Ok(raw) = fs::read_to_string(&store_path) {
        if let Ok(parsed) = serde_json::from_str::<PersistedVectorStore>(&raw) {
            return parsed.stats;
        }
    }
    VectorIndexStats {
        indexed: false,
        file_count: 0,
        chunk_count: 0,
        embedding_model: embedding_model.to_string(),
        embedding_mode: "local-lexical".to_string(),
        last_indexed_at: None,
        db_path: store_path.to_string_lossy().to_string(),
    }
}

fn index_workspace_vectors(
    root: &Path,
    ollama_url: &str,
    embedding_model: &str,
) -> Result<VectorIndexStats, String> {
    let store_path = vector_store_path(root);
    if let Some(parent) = store_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut files = Vec::new();
    list_code_files(root, root, &mut files);

    let mut raw_chunks = Vec::new();
    for rel in &files {
        if let Ok(full) = resolve_confined_path(root, rel) {
            if let Ok(content) = fs::read_to_string(&full) {
                let lines: Vec<&str> = content.lines().collect();
                let mut start = 0usize;
                let mut idx = 0usize;
                while start < lines.len() {
                    let end = (start + 40).min(lines.len());
                    let slice = lines[start..end].join("\n");
                    if !slice.trim().is_empty() {
                        raw_chunks.push((
                            format!("{}:{}-{}:{}", rel, start + 1, end, idx),
                            rel.clone(),
                            start + 1,
                            end,
                            slice,
                        ));
                        idx += 1;
                    }
                    if end >= lines.len() {
                        break;
                    }
                    start += 32;
                }
            }
        }
    }

    let mut using_ollama = false;
    let mut expected_dim: usize = 384;
    let mut ollama_vecs: Vec<Vec<f32>> = Vec::with_capacity(raw_chunks.len());

    if let Some(first) = raw_chunks.first() {
        if let Some(first_vec) = fetch_ollama_embedding(&first.4, ollama_url, embedding_model) {
            if !first_vec.is_empty() {
                using_ollama = true;
                expected_dim = first_vec.len();
                ollama_vecs.push(first_vec);
                for chunk in raw_chunks.iter().skip(1) {
                    match fetch_ollama_embedding(&chunk.4, ollama_url, embedding_model) {
                        Some(v) if v.len() == expected_dim => ollama_vecs.push(v),
                        _ => {
                            // Avoid mixing dimensions across records; fall back cleanly to local lexical vectors
                            using_ollama = false;
                            ollama_vecs.clear();
                            break;
                        }
                    }
                }
            }
        }
    }

    let mut records = Vec::with_capacity(raw_chunks.len());
    for (idx, (id, file_path, start_line, end_line, content)) in raw_chunks.into_iter().enumerate() {
        let vec = if using_ollama {
            ollama_vecs[idx].clone()
        } else {
            compute_local_vector(&content)
        };
        records.push(VectorChunkRecord {
            id,
            file_path,
            start_line,
            end_line,
            content,
            vector: vec,
        });
    }

    let stats = VectorIndexStats {
        indexed: true,
        file_count: files.len(),
        chunk_count: records.len(),
        embedding_model: embedding_model.to_string(),
        embedding_mode: if using_ollama {
            "ollama".to_string()
        } else {
            "local-lexical".to_string()
        },
        last_indexed_at: Some(now_ms()),
        db_path: store_path.to_string_lossy().to_string(),
    };

    let persisted = PersistedVectorStore {
        stats: stats.clone(),
        chunks: records,
    };
    let json_str = serde_json::to_string(&persisted).map_err(|e| e.to_string())?;
    fs::write(&store_path, json_str).map_err(|e| e.to_string())?;
    Ok(stats)
}

fn query_vectors(
    root: &Path,
    query: &str,
    ollama_url: &str,
    embedding_model: &str,
    limit: usize,
) -> (Vec<VectorChunkHit>, VectorIndexStats) {
    let store_path = vector_store_path(root);
    if !store_path.exists() {
        let _ = index_workspace_vectors(root, ollama_url, embedding_model);
    }
    let Ok(raw) = fs::read_to_string(&store_path) else {
        return (Vec::new(), get_vector_stats(root, embedding_model));
    };
    let Ok(store) = serde_json::from_str::<PersistedVectorStore>(&raw) else {
        return (Vec::new(), get_vector_stats(root, embedding_model));
    };

    let q_vec = if store.stats.embedding_mode == "ollama" {
        match fetch_ollama_embedding(query, ollama_url, embedding_model) {
            Some(v) => v,
            None => return (Vec::new(), store.stats),
        }
    } else {
        compute_local_vector(query)
    };

    let mut scored: Vec<VectorChunkHit> = store
        .chunks
        .iter()
        .map(|c| VectorChunkHit {
            id: c.id.clone(),
            file_path: c.file_path.clone(),
            start_line: c.start_line,
            end_line: c.end_line,
            content: c.content.clone(),
            score: (cosine_similarity(&q_vec, &c.vector) * 1000.0).round() / 1000.0,
        })
        .collect();

    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    scored.truncate(limit);
    (scored, store.stats)
}

struct TerminalExecResult {
    stdout: String,
    stderr: String,
    exit_code: Option<i32>,
    duration_ms: u64,
}

fn spawn_streaming_reader<R: Read + Send + 'static>(
    mut reader: R,
    kind: &'static str,
    tx: Option<mpsc::Sender<Vec<u8>>>,
    cancelled: Option<Arc<AtomicBool>>,
) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        const MAX_BYTES: usize = 128 * 1024;
        let mut collected = Vec::new();
        let mut chunk = [0_u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if collected.len() < MAX_BYTES {
                        let remaining = MAX_BYTES - collected.len();
                        let take = n.min(remaining);
                        collected.extend_from_slice(&chunk[..take]);
                    }
                    if let (Some(tx_ref), Some(cancel_ref)) = (&tx, &cancelled) {
                        let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                        if !send_sse(tx_ref, cancel_ref, json!({ "type": kind, "chunk": text })) {
                            break;
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&collected).to_string()
    })
}

fn run_terminal_command_impl(
    root: &Path,
    command: &str,
    timeout_secs: u64,
    tx: Option<&mpsc::Sender<Vec<u8>>>,
    cancelled: Option<&Arc<AtomicBool>>,
) -> TerminalExecResult {
    let started = Instant::now();
    if let (Some(tx_ref), Some(cancel_ref)) = (tx, cancelled) {
        send_sse(
            tx_ref,
            cancel_ref,
            json!({ "type": "start", "cwd": root.to_string_lossy() }),
        );
    }

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c.creation_flags(0x08000000);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    cmd.current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let err_msg = format!("Failed to spawn shell: {e}");
            let duration_ms = started.elapsed().as_millis() as u64;
            if let (Some(tx_ref), Some(cancel_ref)) = (tx, cancelled) {
                send_sse(tx_ref, cancel_ref, json!({ "type": "error", "message": err_msg }));
                send_sse(
                    tx_ref,
                    cancel_ref,
                    json!({ "type": "exit", "exitCode": 1, "durationMs": duration_ms }),
                );
            }
            return TerminalExecResult {
                stdout: String::new(),
                stderr: err_msg,
                exit_code: Some(1),
                duration_ms,
            };
        }
    };

    let stdout_handle = child
        .stdout
        .take()
        .map(|r| spawn_streaming_reader(r, "stdout", tx.cloned(), cancelled.cloned()));
    let stderr_handle = child
        .stderr
        .take()
        .map(|r| spawn_streaming_reader(r, "stderr", tx.cloned(), cancelled.cloned()));

    let timeout = Duration::from_secs(timeout_secs.max(1));
    let mut timed_out = false;
    let mut was_cancelled = false;
    let mut exit_code: Option<i32> = None;

    loop {
        if cancelled
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            was_cancelled = true;
            let _ = child.kill();
            let _ = child.wait();
            exit_code = Some(130);
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    exit_code = Some(124);
                    break;
                }
                thread::sleep(Duration::from_millis(30));
            }
            Err(_) => {
                break;
            }
        }
    }

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let mut stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if timed_out {
        let note = format!("\nCommand timed out after {timeout_secs}s.");
        if let (Some(tx_ref), Some(cancel_ref)) = (tx, cancelled) {
            send_sse(tx_ref, cancel_ref, json!({ "type": "stderr", "chunk": note }));
        }
        stderr.push_str(&note);
    } else if was_cancelled {
        let note = "\n[Process stopped by user]";
        if let (Some(tx_ref), Some(cancel_ref)) = (tx, cancelled) {
            send_sse(tx_ref, cancel_ref, json!({ "type": "stderr", "chunk": note }));
        }
        stderr.push_str(note);
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    if let (Some(tx_ref), Some(cancel_ref)) = (tx, cancelled) {
        send_sse(
            tx_ref,
            cancel_ref,
            json!({ "type": "exit", "exitCode": exit_code, "durationMs": duration_ms }),
        );
    }

    TerminalExecResult {
        stdout,
        stderr,
        exit_code,
        duration_ms,
    }
}

fn run_terminal_command(root: &Path, command: &str, timeout_secs: u64) -> TerminalExecResult {
    run_terminal_command_impl(root, command, timeout_secs, None, None)
}

fn stream_terminal_command(
    root: &Path,
    command: &str,
    timeout_secs: u64,
    tx: &mpsc::Sender<Vec<u8>>,
    cancelled: &Arc<AtomicBool>,
) -> TerminalExecResult {
    run_terminal_command_impl(root, command, timeout_secs, Some(tx), Some(cancelled))
}

fn probe_ollama_tags(clean_url: &str) -> Result<(String, Value), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .build();

    let mut candidates = vec![clean_url.to_string()];
    if clean_url.contains("127.0.0.1") {
        candidates.push(clean_url.replace("127.0.0.1", "localhost"));
    } else if clean_url.contains("localhost") {
        candidates.push(clean_url.replace("localhost", "127.0.0.1"));
    }

    let mut last_err = "Local Ollama daemon not reachable on this host.".to_string();
    for candidate in candidates {
        let tags_url = format!("{}/api/tags", candidate.trim_end_matches('/'));
        match agent.get(&tags_url).call() {
            Ok(resp) => match resp.into_json::<Value>() {
                Ok(payload) => return Ok((candidate, payload)),
                Err(_) => last_err = "Invalid JSON from Ollama".to_string(),
            },
            Err(e) => {
                last_err = format!("Local Ollama daemon not reachable ({e}).");
            }
        }
    }
    Err(last_err)
}

fn probe_ollama_anthropic_support(base_url: &str) -> bool {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(2))
        .build();
    let url = format!("{}/v1/messages", base_url.trim_end_matches('/'));
    match agent
        .post(&url)
        .set("x-api-key", "ollama")
        .set("anthropic-version", "2023-06-01")
        .send_json(json!({}))
    {
        Ok(_) => true,
        Err(ureq::Error::Status(code, _)) => code != 404 && code != 405 && code != 501,
        Err(_) => false,
    }
}

fn check_ollama_status(raw_url: &str) -> Value {
    let clean = match validate_local_ollama_url(raw_url) {
        Ok(u) => u,
        Err(err) => {
            return json!({
                "connected": false,
                "baseUrl": raw_url,
                "models": [],
                "embeddingModels": ["nomic-embed-text"],
                "recommendedContextLength": 64000,
                "error": err
            });
        }
    };

    let (effective_url, payload) = match probe_ollama_tags(&clean) {
        Ok(res) => res,
        Err(err_msg) => {
            return json!({
                "connected": false,
                "baseUrl": clean,
                "models": [],
                "embeddingModels": ["nomic-embed-text"],
                "recommendedContextLength": 64000,
                "error": err_msg
            });
        }
    };

    let mut models = Vec::new();
    let mut embedding_models = Vec::new();
    if let Some(arr) = payload.get("models").and_then(|v| v.as_array()) {
        for m in arr {
            let name = m.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let size = m.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            let modified_at = m
                .get("modified_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let param_size = m
                .get("details")
                .and_then(|d| d.get("parameter_size"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let lower = name.to_lowercase();
            if ["embed", "minilm", "bge", "arctic"]
                .iter()
                .any(|kw| lower.contains(kw))
            {
                embedding_models.push(name.clone());
            }
            models.push(json!({
                "name": name,
                "size": size,
                "modifiedAt": modified_at,
                "parameterSize": param_size,
            }));
        }
    }
    if embedding_models.is_empty() {
        embedding_models.push("nomic-embed-text".to_string());
    }

    let anthropic_supported = probe_ollama_anthropic_support(&effective_url);

    json!({
        "connected": true,
        "baseUrl": effective_url,
        "models": models,
        "embeddingModels": embedding_models,
        "recommendedContextLength": 64000,
        "anthropicApiSupported": anthropic_supported
    })
}

fn warmup_ollama_model(
    raw_url: &str,
    model: &str,
    context_len: usize,
    sampling: SamplingParams,
) -> Value {
    let started = Instant::now();
    let status = check_ollama_status(raw_url);
    if !status.get("connected").and_then(|v| v.as_bool()).unwrap_or(false) {
        return json!({
            "ok": false,
            "durationMs": started.elapsed().as_millis() as u64,
            "model": model
        });
    }
    let effective_url = status
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or(raw_url);
    let chosen = status
        .get("models")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            if arr.iter().any(|m| m.get("name").and_then(|n| n.as_str()) == Some(model)) {
                Some(model.to_string())
            } else {
                arr.first()
                    .and_then(|m| m.get("name").and_then(|n| n.as_str()))
                    .map(|s| s.to_string())
            }
        })
        .unwrap_or_else(|| model.to_string());

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .build();
    let endpoint = format!("{}/api/generate", effective_url.trim_end_matches('/'));
    let ok = agent
        .post(&endpoint)
        .send_json(json!({
            "model": chosen,
            "prompt": "",
            "keep_alive": "15m",
            "stream": false,
            "options": {
                "num_ctx": context_len.clamp(4096, 64000),
                "temperature": sampling.temperature,
                "top_p": sampling.top_p,
                "repeat_penalty": sampling.repeat_penalty
            }
        }))
        .map(|r| r.status() < 400)
        .unwrap_or(false);

    json!({
        "ok": ok,
        "durationMs": started.elapsed().as_millis() as u64,
        "model": chosen
    })
}

const MAX_NATIVE_TURNS: usize = 16;

fn send_sse(tx: &mpsc::Sender<Vec<u8>>, cancelled: &AtomicBool, payload: Value) -> bool {
    if cancelled.load(Ordering::Relaxed) {
        return false;
    }
    let line = format!("data: {}\n\n", payload);
    if tx.send(line.into_bytes()).is_err() {
        cancelled.store(true, Ordering::Relaxed);
        return false;
    }
    true
}

fn init_workspace_project_rust(
    state: &AppBackendState,
    raw_name: &str,
    parent_dir: Option<&str>,
) -> Result<(WorkspaceInfo, Vec<FileNode>), String> {
    let clean: String = raw_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let clean_name = clean.trim_matches('-');
    let final_name = if clean_name.is_empty() {
        "my-project"
    } else {
        clean_name
    };

    let base_dir = match parent_dir {
        Some(p) if !p.trim().is_empty() && Path::new(p.trim()).is_dir() => PathBuf::from(p.trim()),
        _ => default_fallback_dir().join("ForgeProjects"),
    };
    let target = base_dir.join(final_name);
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    let canon = fs::canonicalize(&target).unwrap_or(target);
    *state.workspace_root.lock().unwrap() = Some(canon);
    Ok(build_workspace_info(state))
}

fn apply_targeted_edit(
    original: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> Result<String, String> {
    if old_string.is_empty() {
        return Ok(new_string.to_string());
    }
    if replace_all {
        if !original.contains(old_string) {
            return Err("Target text (`old_string`) was not found in file.".to_string());
        }
        return Ok(original.replace(old_string, new_string));
    }
    let Some(idx) = original.find(old_string) else {
        return Err("Target text (`old_string`) was not found in file.".to_string());
    };
    if original[idx + old_string.len()..].contains(old_string) {
        return Err(
            "Target text (`old_string`) appears multiple times; provide more surrounding context or set replace_all: true."
                .to_string(),
        );
    }
    let mut out = String::with_capacity(original.len() - old_string.len() + new_string.len());
    out.push_str(&original[..idx]);
    out.push_str(new_string);
    out.push_str(&original[idx + old_string.len()..]);
    Ok(out)
}

fn try_official_claude_cli(
    state: &Arc<AppBackendState>,
    root_opt: Option<&Path>,
    effective_ollama_url: &str,
    chosen_model: &str,
    context_len: usize,
    sampling: SamplingParams,
    augmented_prompt: &str,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
    cancelled: &Arc<AtomicBool>,
) -> bool {
    #[cfg(target_os = "windows")]
    let candidates = ["claude.exe", "claude.cmd", "claude"];
    #[cfg(not(target_os = "windows"))]
    let candidates = ["claude"];

    let mut allowed = vec!["Read", "Glob", "Grep", "Edit", "Write", "MultiEdit"];
    let mut disallowed = Vec::new();
    if auto_run_terminal {
        allowed.push("Bash");
    } else {
        disallowed.push("Bash");
    }

    let allowed_tools = allowed.join(",");
    let disallowed_tools = disallowed.join(",");
    let ctx_str = context_len.clamp(4096, 64000).to_string();
    let temp_str = format!("{:.2}", sampling.temperature);
    let top_p_str = format!("{:.2}", sampling.top_p);
    let repeat_str = format!("{:.2}", sampling.repeat_penalty);
    let cwd = root_opt
        .map(|p| p.to_path_buf())
        .unwrap_or_else(default_fallback_dir);

    for bin in candidates {
        if cancelled.load(Ordering::Relaxed) {
            return true;
        }
        let mut cmd = Command::new(bin);
        let mut args = vec![
            "-p",
            augmented_prompt,
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--model",
            chosen_model,
            "--max-turns",
            "20",
            "--allowedTools",
            &allowed_tools,
        ];
        if !disallowed_tools.is_empty() {
            args.push("--disallowedTools");
            args.push(&disallowed_tools);
        }
        cmd.args(&args)
            .current_dir(&cwd)
            .env("ANTHROPIC_BASE_URL", effective_ollama_url)
            .env("ANTHROPIC_AUTH_TOKEN", "ollama")
            .env("ANTHROPIC_API_KEY", "")
            .env("OLLAMA_CONTEXT_LENGTH", &ctx_str)
            .env("OLLAMA_TEMPERATURE", &temp_str)
            .env("OLLAMA_TOP_P", &top_p_str)
            .env("OLLAMA_REPEAT_PENALTY", &repeat_str)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x08000000);

        let Ok(mut child) = cmd.spawn() else {
            continue;
        };

        send_sse(
            tx,
            cancelled,
            json!({ "type": "mode", "label": format!("Claude Code SDK CLI -> Ollama ({chosen_model})") }),
        );

        let mut emitted_text = false;
        let mut streamed_in_turn = false;
        let mut mutated_workspace = false;
        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if cancelled.load(Ordering::Relaxed) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return true;
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if ev_type == "stream_event" {
                    if let Some(delta_txt) = val
                        .get("event")
                        .and_then(|e| e.get("delta"))
                        .and_then(|d| d.get("text"))
                        .and_then(|t| t.as_str())
                    {
                        if !delta_txt.is_empty() {
                            emitted_text = true;
                            streamed_in_turn = true;
                            if !send_sse(tx, cancelled, json!({ "type": "text_delta", "delta": delta_txt })) {
                                let _ = child.kill();
                                let _ = child.wait();
                                return true;
                            }
                        }
                    }
                } else if ev_type == "assistant" {
                    if let Some(blocks) = val
                        .get("message")
                        .and_then(|m| m.get("content"))
                        .and_then(|c| c.as_array())
                    {
                        for block in blocks {
                            let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            if btype == "text" && !streamed_in_turn {
                                if let Some(txt) = block.get("text").and_then(|v| v.as_str()) {
                                    if !txt.is_empty() {
                                        emitted_text = true;
                                        send_sse(tx, cancelled, json!({ "type": "text_delta", "delta": txt }));
                                    }
                                }
                            } else if btype == "tool_use" {
                                emitted_text = true;
                                let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("Tool");
                                if matches!(name, "Write" | "Edit" | "MultiEdit" | "Bash") {
                                    mutated_workspace = true;
                                }
                                let input = block.get("input").cloned().unwrap_or(json!({}));
                                let summary = input
                                    .get("file_path")
                                    .or_else(|| input.get("path"))
                                    .or_else(|| input.get("command"))
                                    .or_else(|| input.get("pattern"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                send_sse(
                                    tx,
                                    cancelled,
                                    json!({
                                        "type": "tool_trace",
                                        "trace": {
                                            "id": next_id("tr"),
                                            "toolName": name,
                                            "inputSummary": summary,
                                            "status": "completed"
                                        }
                                    }),
                                );
                            }
                        }
                    }
                    streamed_in_turn = false;
                } else if ev_type == "result" && !emitted_text {
                    if let Some(res_txt) = val.get("result").and_then(|v| v.as_str()) {
                        if !res_txt.is_empty() {
                            emitted_text = true;
                            send_sse(tx, cancelled, json!({ "type": "text_delta", "delta": res_txt }));
                        }
                    }
                }
            }
        }

        let status = child.wait().ok();
        if emitted_text || status.map(|s| s.success()).unwrap_or(false) {
            if mutated_workspace && root_opt.is_some() {
                let (info, tree) = build_workspace_info(state);
                send_sse(tx, cancelled, json!({ "type": "workspace_updated", "info": info, "tree": tree }));
            }
            return true;
        }
    }

    false
}

fn apply_workspace_edit(
    state: &AppBackendState,
    root: &Path,
    trace_id: &str,
    tool_label: &str,
    rel_raw: &str,
    new_content: &str,
    summary: &str,
    tx: &mpsc::Sender<Vec<u8>>,
    cancelled: &AtomicBool,
) -> Result<String, String> {
    let real_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let full_target = resolve_confined_path(&real_root, rel_raw)?;
    let rel = full_target
        .strip_prefix(&real_root)
        .unwrap_or(&full_target)
        .to_string_lossy()
        .replace('\\', "/");

    if let Some(parent) = full_target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&full_target, new_content).map_err(|e| e.to_string())?;
    let (info, tree) = build_workspace_info(state);
    send_sse(
        tx,
        cancelled,
        json!({ "type": "workspace_updated", "info": info, "tree": tree }),
    );

    send_sse(
        tx,
        cancelled,
        json!({
            "type": "tool_trace",
            "trace": {
                "id": trace_id,
                "toolName": tool_label,
                "inputSummary": rel,
                "status": "completed",
                "outputSummary": format!("{} bytes written", new_content.len())
            }
        }),
    );
    send_sse(
        tx,
        cancelled,
        json!({
            "type": "file_applied",
            "filePath": rel,
            "content": new_content,
            "summary": summary
        }),
    );

    Ok(format!("Applied edit to {rel} ({} bytes).", new_content.len()))
}

fn execute_agent_tool(
    state: &Arc<AppBackendState>,
    name: &str,
    input: &Value,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
    cancelled: &Arc<AtomicBool>,
) -> Result<String, String> {
    let trace_id = next_id("tr");

    if name == "init_workspace" {
        let project_name = input
            .get("name")
            .or_else(|| input.get("projectName"))
            .or_else(|| input.get("project"))
            .and_then(|v| v.as_str())
            .unwrap_or("my-project");
        let parent_dir = input.get("path").and_then(|v| v.as_str());
        let (info, tree) = init_workspace_project_rust(state, project_name, parent_dir)?;
        send_sse(
            tx,
            cancelled,
            json!({ "type": "workspace_updated", "info": info, "tree": tree }),
        );
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Project",
                    "inputSummary": format!("Initialized {}", info.name),
                    "status": "completed",
                    "outputSummary": info.root_path
                }
            }),
        );
        return Ok(format!(
            "Initialized project workspace \"{}\" at {}. You can now create files and folders inside it.",
            info.name, info.root_path
        ));
    }

    let root_opt = state.workspace_root.lock().unwrap().clone();

    if name == "list_files" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open. Open a local folder or call init_workspace first.".to_string());
        };
        let sub_dir = input
            .get("path")
            .or_else(|| input.get("directory"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let target_dir = if sub_dir.trim().is_empty() {
            root.to_path_buf()
        } else {
            resolve_confined_path(root, sub_dir)?
        };
        let mut files = Vec::new();
        list_code_files(&target_dir, root, &mut files);
        let total = files.len();
        files.truncate(200);
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Glob",
                    "inputSummary": if sub_dir.is_empty() { "." } else { sub_dir },
                    "status": "completed",
                    "outputSummary": format!("{total} files")
                }
            }),
        );
        if total == 0 {
            return Ok("(workspace is empty)".to_string());
        }
        return Ok(if total > 200 {
            format!("{}\n... ({} more files)", files.join("\n"), total - 200)
        } else {
            files.join("\n")
        });
    }

    if name == "search_code" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open.".to_string());
        };
        let query = input
            .get("query")
            .or_else(|| input.get("pattern"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if query.is_empty() {
            return Err("search_code requires a non-empty query or pattern.".to_string());
        }
        let lower_q = query.to_lowercase();
        let mut files = Vec::new();
        list_code_files(root, root, &mut files);
        let mut matches = Vec::new();
        for rel in files {
            if let Ok(full) = resolve_confined_path(root, &rel) {
                if let Ok(content) = fs::read_to_string(&full) {
                    for (idx, line) in content.lines().enumerate() {
                        if line.to_lowercase().contains(&lower_q) {
                            let snippet: String = line.trim().chars().take(200).collect();
                            matches.push(format!("{rel}:{}: {snippet}", idx + 1));
                            if matches.len() >= 60 {
                                break;
                            }
                        }
                    }
                }
            }
            if matches.len() >= 60 {
                break;
            }
        }
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Grep",
                    "inputSummary": query,
                    "status": "completed",
                    "outputSummary": format!("{} matches", matches.len())
                }
            }),
        );
        return Ok(if matches.is_empty() {
            format!("No matches found for \"{query}\".")
        } else {
            matches.join("\n")
        });
    }

    if name == "read_file" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open. Open a local folder first.".to_string());
        };
        let rel = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let full = resolve_confined_path(root, rel)?;
        let txt = fs::read_to_string(full).map_err(|e| e.to_string())?;
        let start_line = input.get("startLine").and_then(|v| v.as_u64());
        let end_line = input.get("endLine").and_then(|v| v.as_u64());
        let output = if let Some(sl) = start_line.filter(|&n| n >= 1) {
            let lines: Vec<&str> = txt.lines().collect();
            let s = ((sl - 1) as usize).min(lines.len());
            let e = end_line
                .filter(|&el| el >= sl)
                .map(|el| (el as usize).min(lines.len()))
                .unwrap_or(lines.len());
            lines[s..e].join("\n")
        } else {
            txt.clone()
        };
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Read",
                    "inputSummary": rel,
                    "status": "completed",
                    "outputSummary": format!("{} bytes", txt.len())
                }
            }),
        );
        Ok(output)
    } else if name == "create_file" {
        let root = match root_opt {
            Some(r) => r,
            None => {
                let (info, tree) = init_workspace_project_rust(state, "my-project", None)?;
                send_sse(
                    tx,
                    cancelled,
                    json!({ "type": "workspace_updated", "info": info, "tree": tree }),
                );
                PathBuf::from(info.root_path)
            }
        };
        let rel = input
            .get("path")
            .or_else(|| input.get("filePath"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if rel.trim().is_empty() {
            return Err("create_file requires a relative file path.".to_string());
        }
        let content = input
            .get("content")
            .or_else(|| input.get("code"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let summary_default = format!("Create {}", rel.trim());
        let summary = input
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or(&summary_default);
        apply_workspace_edit(
            state,
            &root,
            &trace_id,
            "Write",
            rel,
            content,
            summary,
            tx,
            cancelled,
        )
    } else if name == "patch_file" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open.".to_string());
        };
        let rel = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let old_str = input.get("old_string").and_then(|v| v.as_str()).unwrap_or("");
        let new_str = input.get("new_string").and_then(|v| v.as_str()).unwrap_or("");
        let replace_all = input
            .get("replace_all")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let summary = input
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("Patch file");
        let full = resolve_confined_path(root, rel)?;
        let original = fs::read_to_string(&full).map_err(|e| e.to_string())?;
        let next_content = apply_targeted_edit(&original, old_str, new_str, replace_all)?;
        apply_workspace_edit(
            state,
            root,
            &trace_id,
            "Edit",
            rel,
            &next_content,
            summary,
            tx,
            cancelled,
        )
    } else if name == "propose_file_edit" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open. Open a local folder first.".to_string());
        };
        let rel = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let new_content = input.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let summary = input
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("Update file");
        apply_workspace_edit(
            state,
            root,
            &trace_id,
            "Edit",
            rel,
            new_content,
            summary,
            tx,
            cancelled,
        )
    } else if name == "create_folder" {
        let root = match root_opt {
            Some(r) => r,
            None => {
                let (info, tree) = init_workspace_project_rust(state, "my-project", None)?;
                send_sse(
                    tx,
                    cancelled,
                    json!({ "type": "workspace_updated", "info": info, "tree": tree }),
                );
                PathBuf::from(info.root_path)
            }
        };
        let rel = input
            .get("path")
            .or_else(|| input.get("folderPath"))
            .or_else(|| input.get("dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let full = resolve_confined_path(&root, rel)?;
        fs::create_dir_all(&full).map_err(|e| e.to_string())?;
        let (info, tree) = build_workspace_info(state);
        send_sse(
            tx,
            cancelled,
            json!({ "type": "workspace_updated", "info": info, "tree": tree }),
        );
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Folder",
                    "inputSummary": rel,
                    "status": "completed",
                    "outputSummary": "Directory created"
                }
            }),
        );
        Ok(format!("Successfully created directory \"{rel}\"."))
    } else if name == "delete_file" {
        let Some(root) = root_opt.as_deref() else {
            return Err("No project workspace folder is open.".to_string());
        };
        let rel = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let full = resolve_confined_path(root, rel)?;
        let real_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if full == real_root || !full.exists() {
            return Err(format!("Cannot delete target: {rel}"));
        }
        if full.is_dir() {
            fs::remove_dir_all(&full).map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(&full).map_err(|e| e.to_string())?;
        }
        let (info, tree) = build_workspace_info(state);
        send_sse(
            tx,
            cancelled,
            json!({ "type": "workspace_updated", "info": info, "tree": tree }),
        );
        send_sse(
            tx,
            cancelled,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Delete",
                    "inputSummary": rel,
                    "status": "completed",
                    "outputSummary": "Deleted"
                }
            }),
        );
        Ok(format!("Deleted \"{rel}\"."))
    } else if name == "run_terminal" {
        let cmd = input.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
        let reason = input
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("Run workspace terminal command");
        if cmd.is_empty() {
            return Err("Terminal command cannot be empty.".to_string());
        }
        if auto_run_terminal {
            send_sse(
                tx,
                cancelled,
                json!({
                    "type": "tool_trace",
                    "trace": {
                        "id": trace_id,
                        "toolName": "Bash",
                        "inputSummary": cmd,
                        "status": "running"
                    }
                }),
            );
            let exec_cwd = root_opt.unwrap_or_else(default_fallback_dir);
            let exec_res = run_terminal_command_impl(&exec_cwd, cmd, 30, None, Some(cancelled));
            send_sse(
                tx,
                cancelled,
                json!({
                    "type": "tool_trace",
                    "trace": {
                        "id": trace_id,
                        "toolName": "Bash",
                        "inputSummary": cmd,
                        "status": if exec_res.exit_code == Some(0) { "completed" } else { "error" },
                        "outputSummary": format!("exit {}", exec_res.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "?".to_string()))
                    }
                }),
            );
            send_sse(
                tx,
                cancelled,
                json!({
                    "type": "terminal_proposal",
                    "proposal": {
                        "id": next_id("term"),
                        "command": cmd,
                        "reason": reason,
                        "status": "executed",
                        "stdout": exec_res.stdout,
                        "stderr": exec_res.stderr,
                        "exitCode": exec_res.exit_code,
                        "createdAt": now_ms()
                    }
                }),
            );
            Ok(format!(
                "Exit {:?}\nSTDOUT:\n{}\nSTDERR:\n{}",
                exec_res.exit_code, exec_res.stdout, exec_res.stderr
            ))
        } else {
            send_sse(
                tx,
                cancelled,
                json!({
                    "type": "tool_trace",
                    "trace": {
                        "id": trace_id,
                        "toolName": "Bash",
                        "inputSummary": cmd,
                        "status": "queued",
                        "outputSummary": "Queued in PC Terminal"
                    }
                }),
            );
            send_sse(
                tx,
                cancelled,
                json!({
                    "type": "terminal_proposal",
                    "proposal": {
                        "id": next_id("term"),
                        "command": cmd,
                        "reason": reason,
                        "status": "pending",
                        "createdAt": now_ms()
                    }
                }),
            );
            Ok(format!(
                "Command \"{cmd}\" queued in PC Terminal tab for user approval."
            ))
        }
    } else {
        Err(format!("Unsupported tool: {name}"))
    }
}

fn parse_single_tool_call_value(val: &Value) -> Option<(String, Value)> {
    let name = val
        .get("name")
        .or_else(|| val.get("function").and_then(|f| f.get("name")))
        .or_else(|| val.get("tool"))
        .and_then(|v| v.as_str())?;

    let valid_tools = [
        "init_workspace",
        "init_project",
        "create_project",
        "list_files",
        "list_dir",
        "search_code",
        "grep",
        "Grep",
        "Glob",
        "create_file",
        "write_file",
        "Write",
        "patch_file",
        "create_folder",
        "make_directory",
        "mkdir",
        "delete_file",
        "read_file",
        "Read",
        "propose_file_edit",
        "edit_file",
        "Edit",
        "run_terminal",
        "terminal",
        "Bash",
        "bash",
    ];
    if !valid_tools.contains(&name) {
        return None;
    }

    let normalized_name = match name {
        "init_project" | "create_project" => "init_workspace",
        "list_dir" | "Glob" => "list_files",
        "grep" | "Grep" => "search_code",
        "write_file" | "Write" => "create_file",
        "make_directory" | "mkdir" => "create_folder",
        "Read" => "read_file",
        "Edit" | "edit_file" => "propose_file_edit",
        "Bash" | "bash" | "terminal" => "run_terminal",
        other => other,
    };

    let args = val
        .get("arguments")
        .or_else(|| val.get("parameters"))
        .or_else(|| val.get("input"))
        .or_else(|| val.get("function").and_then(|f| f.get("arguments")))
        .cloned()
        .unwrap_or(json!({}));

    let resolved_args = if let Some(arg_str) = args.as_str() {
        serde_json::from_str::<Value>(arg_str).unwrap_or(json!({}))
    } else {
        args
    };

    Some((normalized_name.to_string(), resolved_args))
}

fn collect_tool_calls_from_value(val: &Value, out: &mut Vec<(String, Value)>) {
    if let Value::Array(arr) = val {
        for item in arr {
            if let Some(call) = parse_single_tool_call_value(item) {
                out.push(call);
            }
        }
        return;
    }
    if let Some(call) = parse_single_tool_call_value(val) {
        out.push(call);
    }
}

fn extract_balanced_json_objects(text: &str) -> Vec<String> {
    let mut snippets = Vec::new();
    let mut in_string = false;
    let mut escape_next = false;
    let mut depth: usize = 0;
    let mut start: Option<usize> = None;
    let mut open_char: char = '\0';

    for (idx, ch) in text.char_indices() {
        if escape_next {
            escape_next = false;
            continue;
        }
        if ch == '\\' && in_string {
            escape_next = true;
            continue;
        }
        if ch == '"' {
            in_string = !in_string;
            continue;
        }
        if in_string {
            continue;
        }

        if depth == 0 && (ch == '{' || ch == '[') {
            depth = 1;
            start = Some(idx);
            open_char = ch;
        } else if depth > 0 {
            if (open_char == '{' && ch == '{') || (open_char == '[' && ch == '[') {
                depth += 1;
            } else if (open_char == '{' && ch == '}') || (open_char == '[' && ch == ']') {
                depth -= 1;
                if depth == 0 {
                    if let Some(s) = start.take() {
                        let end_idx = idx + ch.len_utf8();
                        snippets.push(text[s..end_idx].to_string());
                    }
                }
            }
        }
    }

    snippets
}

fn extract_tool_calls_from_text(raw: &str) -> Vec<(String, Value)> {
    let mut results = Vec::new();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return results;
    }

    // 1. All tagged <tool_call>...</tool_call> blocks
    let mut cursor = 0usize;
    while let Some(rel_start) = trimmed[cursor..].find("<tool_call>") {
        let content_start = cursor + rel_start + 11;
        let rel_end = trimmed[content_start..]
            .find("</tool_call>")
            .unwrap_or(trimmed.len() - content_start);
        let inner = trimmed[content_start..content_start + rel_end].trim();
        if let Ok(val) = serde_json::from_str::<Value>(inner) {
            collect_tool_calls_from_value(&val, &mut results);
        }
        cursor = content_start + rel_end;
        if trimmed[cursor..].starts_with("</tool_call>") {
            cursor += 12;
        } else {
            break;
        }
    }
    if !results.is_empty() {
        return results;
    }

    // 2. All fenced ```json ... ``` or ``` ... ``` blocks
    cursor = 0;
    while let Some(rel_start) = trimmed[cursor..].find("```") {
        let after_tick = cursor + rel_start + 3;
        let content_start = if trimmed[after_tick..].starts_with("json") {
            after_tick + 4
        } else {
            after_tick
        };
        let Some(rel_end) = trimmed[content_start..].find("```") else {
            break;
        };
        let inner = trimmed[content_start..content_start + rel_end].trim();
        if let Ok(val) = serde_json::from_str::<Value>(inner) {
            collect_tool_calls_from_value(&val, &mut results);
        }
        cursor = content_start + rel_end + 3;
    }
    if !results.is_empty() {
        return results;
    }

    // 3. Balanced top-level JSON objects / arrays
    for snippet in extract_balanced_json_objects(trimmed) {
        if let Ok(val) = serde_json::from_str::<Value>(&snippet) {
            collect_tool_calls_from_value(&val, &mut results);
        }
    }

    results
}

fn run_ollama_native_chat(
    state: &Arc<AppBackendState>,
    effective_ollama_url: &str,
    chosen_model: &str,
    context_len: usize,
    sampling: SamplingParams,
    system_prompt: &str,
    prompt: &str,
    history: Option<&[Value]>,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
    cancelled: &Arc<AtomicBool>,
) {
    send_sse(
        tx,
        cancelled,
        json!({ "type": "mode", "label": format!("Ollama Agent Loop ({chosen_model})") }),
    );

    let tools = vec![
        json!({
            "type": "function",
            "function": {
                "name": "init_workspace",
                "description": "Initialize a new project folder on the user PC and set it as the active workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Project name without spaces" },
                        "description": { "type": "string", "description": "Short summary of the project" }
                    },
                    "required": ["name"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "List all files in the workspace or a subdirectory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Optional relative subdirectory path" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "search_code",
                "description": "Search for a text or symbol pattern across all workspace files with file paths and line numbers.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Text or symbol name to search for" }
                    },
                    "required": ["query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file inside the open project workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path inside the workspace" },
                        "startLine": { "type": "number", "description": "Optional 1-indexed start line" },
                        "endLine": { "type": "number", "description": "Optional 1-indexed end line" }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "create_file",
                "description": "Create a new file with complete, runnable code in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path inside workspace" },
                        "content": { "type": "string", "description": "Complete file content" },
                        "summary": { "type": "string", "description": "Brief summary" }
                    },
                    "required": ["path", "content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "patch_file",
                "description": "Make a targeted search-and-replace edit inside an existing file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path" },
                        "old_string": { "type": "string", "description": "Exact existing snippet to replace" },
                        "new_string": { "type": "string", "description": "Replacement snippet" },
                        "replace_all": { "type": "boolean", "description": "Replace all occurrences if true" },
                        "summary": { "type": "string", "description": "Short summary of changes" }
                    },
                    "required": ["path", "old_string", "new_string", "summary"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "propose_file_edit",
                "description": "Replace the full content of an existing file in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path" },
                        "content": { "type": "string", "description": "Full new file content" },
                        "summary": { "type": "string", "description": "Short summary of changes" }
                    },
                    "required": ["path", "content", "summary"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "create_folder",
                "description": "Create a new directory inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative directory path" }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "delete_file",
                "description": "Delete a file inside the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative file path to delete" }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "run_terminal",
                "description": "Run a shell/terminal command in the workspace directory (e.g. npm test, git status, ollama list).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Shell command to run" },
                        "reason": { "type": "string", "description": "Why this command is needed" }
                    },
                    "required": ["command"]
                }
            }
        }),
    ];

    let mut messages = vec![json!({ "role": "system", "content": system_prompt })];
    if let Some(hist) = history {
        for m in hist {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let content = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if (role == "user" || role == "assistant") && !content.trim().is_empty() {
                messages.push(json!({ "role": role, "content": content }));
            }
        }
    }
    messages.push(json!({ "role": "user", "content": prompt }));

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build();
    let endpoint = format!("{}/api/chat", effective_ollama_url.trim_end_matches('/'));
    let num_ctx = context_len.clamp(4096, 64000);
    let mut use_native_tools = true;

    for _turn in 0..MAX_NATIVE_TURNS {
        if cancelled.load(Ordering::Relaxed) {
            break;
        }
        let build_req_body = |include_tools: bool, msgs: &[Value]| {
            let mut body = json!({
                "model": chosen_model,
                "stream": true,
                "keep_alive": "15m",
                "messages": msgs,
                "options": {
                    "num_ctx": num_ctx,
                    "temperature": sampling.temperature,
                    "top_p": sampling.top_p,
                    "repeat_penalty": sampling.repeat_penalty
                }
            });
            if include_tools {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("tools".to_string(), json!(tools));
                }
            }
            body
        };

        let resp = match agent.post(&endpoint).send_json(build_req_body(use_native_tools, &messages)) {
            Ok(r) => r,
            Err(ureq::Error::Status(400, err_resp)) if use_native_tools => {
                let err_text = err_resp.into_string().unwrap_or_default();
                if err_text.to_lowercase().contains("does not support tools") {
                    use_native_tools = false;
                    send_sse(
                        tx,
                        cancelled,
                        json!({ "type": "mode", "label": format!("Ollama Text-Tool Fallback ({chosen_model})") }),
                    );
                    let fallback_instruction = "\n\nNOTE: This Ollama model does not support native function calling. To invoke a tool, output ONLY a <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call> block using one of: init_workspace, list_files, search_code, read_file, create_file, patch_file, propose_file_edit, create_folder, delete_file, run_terminal.";
                    if let Some(sys_content) = messages.first_mut().and_then(|m| m.get_mut("content")) {
                        if let Some(s) = sys_content.as_str() {
                            *sys_content = Value::String(format!("{s}{fallback_instruction}"));
                        }
                    }
                    match agent.post(&endpoint).send_json(build_req_body(false, &messages)) {
                        Ok(retry_resp) => retry_resp,
                        Err(e) => {
                            send_sse(
                                tx,
                                cancelled,
                                json!({ "type": "error", "message": format!("Ollama chat error: {e}") }),
                            );
                            break;
                        }
                    }
                } else {
                    send_sse(
                        tx,
                        cancelled,
                        json!({ "type": "error", "message": format!("Ollama chat error HTTP 400: {err_text}") }),
                    );
                    break;
                }
            }
            Err(e) => {
                send_sse(
                    tx,
                    cancelled,
                    json!({ "type": "error", "message": format!("Ollama chat error: {e}") }),
                );
                break;
            }
        };

        let mut full_content = String::new();
        let mut native_tool_calls: Vec<Value> = Vec::new();
        let mut is_buffering_tool_call = false;
        let mut checked_tool_call_start = false;
        let reader = BufReader::new(resp.into_reader());

        for line in reader.lines().map_while(Result::ok) {
            if cancelled.load(Ordering::Relaxed) {
                return;
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(chunk) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if let Some(msg) = chunk.get("message") {
                if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        native_tool_calls.push(tc.clone());
                    }
                }
                if let Some(txt) = msg.get("content").and_then(|v| v.as_str()) {
                    if !txt.is_empty() {
                        full_content.push_str(txt);

                        if !checked_tool_call_start {
                            let head = full_content.trim_start();
                            if !head.is_empty() {
                                checked_tool_call_start = true;
                                if head.starts_with("<tool_call")
                                    || head.starts_with("{\"name\"")
                                    || head.starts_with("{\"tool\"")
                                    || head.starts_with("{\"function\"")
                                {
                                    is_buffering_tool_call = true;
                                }
                            }
                        }

                        if !is_buffering_tool_call
                            && !send_sse(tx, cancelled, json!({ "type": "text_delta", "delta": txt }))
                        {
                            return;
                        }
                    }
                }
            }
            if chunk.get("done").and_then(|v| v.as_bool()).unwrap_or(false) {
                break;
            }
        }

        let mut final_tool_calls: Vec<(String, String, Value)> = Vec::new();
        for ntc in native_tool_calls {
            let call_id = ntc
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| next_id("call"));
            let raw_name = ntc
                .get("function")
                .and_then(|f| f.get("name"))
                .or_else(|| ntc.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mut raw_args = ntc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .or_else(|| ntc.get("arguments"))
                .cloned()
                .unwrap_or(json!({}));
            if let Some(arg_str) = raw_args.as_str() {
                raw_args = serde_json::from_str::<Value>(arg_str).unwrap_or(json!({}));
            }
            if let Some((norm_name, norm_args)) =
                parse_single_tool_call_value(&json!({ "name": raw_name, "arguments": raw_args }))
            {
                final_tool_calls.push((call_id, norm_name, norm_args));
            }
        }

        if final_tool_calls.is_empty() {
            for (name, args) in extract_tool_calls_from_text(&full_content) {
                final_tool_calls.push((next_id("call"), name, args));
            }
        }

        if is_buffering_tool_call && final_tool_calls.is_empty() && !full_content.is_empty() {
            send_sse(tx, cancelled, json!({ "type": "text_delta", "delta": full_content }));
        }

        if final_tool_calls.is_empty() {
            break;
        }

        let assistant_tool_calls_payload: Vec<Value> = final_tool_calls
            .iter()
            .map(|(cid, name, args)| {
                json!({
                    "id": cid,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": args
                    }
                })
            })
            .collect();

        messages.push(json!({
            "role": "assistant",
            "content": full_content,
            "tool_calls": assistant_tool_calls_payload
        }));

        for (cid, name, args) in &final_tool_calls {
            if cancelled.load(Ordering::Relaxed) {
                return;
            }
            let out = execute_agent_tool(
                state,
                name,
                args,
                auto_run_terminal,
                tx,
                cancelled,
            )
            .unwrap_or_else(|e| format!("Error: {e}"));
            messages.push(json!({
                "role": "tool",
                "tool_name": name,
                "tool_call_id": cid,
                "content": out
            }));
        }
    }
}

fn format_gate_feedback(body: &Value) -> String {
    let Some(feedback) = body.get("gateFeedback") else {
        return String::new();
    };
    let mut sections = Vec::new();
    if let Some(terminal) = feedback.get("terminal").and_then(|v| v.as_array()) {
        let lines: Vec<String> = terminal
            .iter()
            .take(8)
            .filter_map(|t| {
                let cmd = t.get("command").and_then(|v| v.as_str())?;
                let status = t.get("status").and_then(|v| v.as_str())?;
                let exit_str = t
                    .get("exitCode")
                    .and_then(|v| v.as_i64())
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "?".to_string());
                let out_summary = t.get("outputSummary").and_then(|v| v.as_str()).unwrap_or("");
                let exit_info = if status == "executed" {
                    if out_summary.is_empty() {
                        format!("executed (exit {exit_str})")
                    } else {
                        format!("executed (exit {exit_str}): {out_summary}")
                    }
                } else {
                    status.to_string()
                };
                Some(format!("- `{cmd}`: {exit_info}"))
            })
            .collect();
        if !lines.is_empty() {
            sections.push(format!("Recent PC Terminal decisions & outputs:\n{}", lines.join("\n")));
        }
    }
    sections.join("\n\n")
}

fn run_agent_stream(
    state: Arc<AppBackendState>,
    body: Value,
    tx: mpsc::Sender<Vec<u8>>,
    cancelled: Arc<AtomicBool>,
) {
    let root_opt = state.workspace_root.lock().unwrap().clone();
    let prompt = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if prompt.is_empty() {
        send_sse(
            &tx,
            &cancelled,
            json!({ "type": "error", "message": "Prompt cannot be empty." }),
        );
        send_sse(&tx, &cancelled, json!({ "type": "done" }));
        return;
    }

    let raw_url = body
        .get("ollamaUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("http://127.0.0.1:11434");
    let ollama_url = match validate_local_ollama_url(raw_url) {
        Ok(u) => u,
        Err(e) => {
            send_sse(&tx, &cancelled, json!({ "type": "error", "message": e }));
            send_sse(&tx, &cancelled, json!({ "type": "done" }));
            return;
        }
    };

    let model = body
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("qwen3-coder")
        .to_string();
    let embedding_model = body
        .get("embeddingModel")
        .and_then(|v| v.as_str())
        .unwrap_or("nomic-embed-text")
        .to_string();
    let context_len = body
        .get("contextLength")
        .and_then(|v| v.as_u64())
        .unwrap_or(16384)
        .clamp(4096, 64000) as usize;
    let sampling = parse_sampling_params(&body);
    let use_rag = body
        .get("useVectorRag")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let auto_run_terminal = body
        .get("autoRunTerminal")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let active_file = body
        .get("activeFilePath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let gate_feedback_block = format_gate_feedback(&body);

    let mut rag_context = String::new();
    if use_rag {
        if let Some(root) = root_opt.as_deref() {
            let (hits, _) = query_vectors(root, &prompt, &ollama_url, &embedding_model, 3);
            if !hits.is_empty() {
                send_sse(&tx, &cancelled, json!({ "type": "rag_hits", "hits": hits }));
                rag_context = hits
                    .iter()
                    .map(|h| {
                        let snippet: String = h.content.chars().take(1200).collect();
                        format!(
                            "--- {}:{}-{} (score {}) ---\n{}",
                            h.file_path, h.start_line, h.end_line, h.score, snippet
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
            }
        }
    }

    let status = check_ollama_status(&ollama_url);
    let connected = status
        .get("connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !connected {
        send_sse(
            &tx,
            &cancelled,
            json!({
                "type": "error",
                "message": format!(
                    "Ollama daemon not reachable at {}. Start Ollama on your PC (e.g. ollama serve) and click Refresh in the Agent panel.",
                    ollama_url
                )
            }),
        );
        send_sse(&tx, &cancelled, json!({ "type": "done" }));
        return;
    }

    let effective_ollama_url = status
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or(&ollama_url)
        .to_string();
    let anthropic_supported = status
        .get("anthropicApiSupported")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let chosen_model = status
        .get("models")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            let has = arr
                .iter()
                .any(|m| m.get("name").and_then(|n| n.as_str()) == Some(model.as_str()));
            if has {
                Some(model.clone())
            } else {
                arr.first()
                    .and_then(|m| m.get("name").and_then(|n| n.as_str()))
                    .map(|s| s.to_string())
            }
        })
        .unwrap_or(model);

    let mut file_list = Vec::new();
    if let Some(root) = root_opt.as_deref() {
        list_code_files(root, root, &mut file_list);
        file_list.truncate(60);
    }

    let history = body.get("history").and_then(|v| v.as_array());
    let history_block = history
        .map(|hist| {
            let items: Vec<String> = hist
                .iter()
                .rev()
                .take(6)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .filter_map(|m| {
                    let role = m.get("role").and_then(|v| v.as_str())?;
                    let content = m.get("content").and_then(|v| v.as_str())?;
                    if content.trim().is_empty() {
                        return None;
                    }
                    let snippet: String = content.chars().take(1200).collect();
                    Some(format!("{}: {snippet}", role.to_uppercase()))
                })
                .collect();
            if items.is_empty() {
                String::new()
            } else {
                format!("Recent conversation:\n{}", items.join("\n\n"))
            }
        })
        .unwrap_or_default();

    let augmented_prompt = [
        history_block,
        active_file
            .as_ref()
            .map(|f| format!("Active file in editor: {f}"))
            .unwrap_or_default(),
        if rag_context.is_empty() {
            String::new()
        } else {
            format!("Relevant workspace context:\n{rag_context}")
        },
        gate_feedback_block.clone(),
        format!("User request:\n{prompt}"),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");

    if anthropic_supported
        && try_official_claude_cli(
            &state,
            root_opt.as_deref(),
            &effective_ollama_url,
            &chosen_model,
            context_len,
            sampling,
            &augmented_prompt,
            auto_run_terminal,
            &tx,
            &cancelled,
        )
    {
        send_sse(&tx, &cancelled, json!({ "type": "done" }));
        return;
    }

    let workspace_line = match root_opt.as_deref() {
        Some(r) => format!(
            "Workspace folder: {}\nProject files (first 60; call list_files for full list):\n{}",
            r.to_string_lossy(),
            if file_list.is_empty() {
                "(empty workspace folder)".to_string()
            } else {
                file_list.join("\n")
            }
        ),
        None => "No project workspace folder is currently open. If the user asks to create or scaffold a new project or website, invoke `init_workspace` first.".to_string(),
    };

    let system_prompt = format!(
        "You are ForgeCode Agent, an autonomous software development agent executing locally on the user PC.\n{}\n{}\n{}\n{}\n\nCRITICAL AGENT RULES:\n1. TAKE ACTION DIRECTLY: Use tools (`init_workspace`, `list_files`, `search_code`, `read_file`, `create_file`, `patch_file`, `propose_file_edit`, `create_folder`, `run_terminal`) to inspect and build projects.\n2. TARGETED EDITS: Prefer `patch_file` for editing existing files; use `create_file` for new files.\n3. COMMAND PERMISSION: File edits apply directly, so continue coding smoothly; only `run_terminal` may ask user permission unless Always Allow is on. If a terminal command is queued for user permission, tell the user instead of retrying the same command.\n4. COMPLETE CODE: Always write full, runnable code without placeholders or TODOs.\n5. FORMAT: Always invoke tools properly. Never output raw JSON tool calls in plain text.\n6. GREETINGS ONLY: Only reply in conversational text when the user asks a purely conceptual question or sends a greeting.",
        workspace_line,
        active_file
            .as_ref()
            .map(|f| format!("Active editor file: {f}"))
            .unwrap_or_default(),
        if rag_context.is_empty() {
            String::new()
        } else {
            format!("Relevant code context:\n{rag_context}")
        },
        gate_feedback_block
    );

    run_ollama_native_chat(
        &state,
        &effective_ollama_url,
        &chosen_model,
        context_len,
        sampling,
        &system_prompt,
        &prompt,
        history.map(|v| v.as_slice()),
        auto_run_terminal,
        &tx,
        &cancelled,
    );

    send_sse(&tx, &cancelled, json!({ "type": "done" }));
}

fn url_decode(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let Ok(hex) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    bytes.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if raw[i] == b'+' {
            bytes.push(b' ');
            i += 1;
            continue;
        }
        bytes.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).to_string()
}

fn parse_query(raw_url: &str) -> (&str, HashMap<String, String>) {
    let mut map = HashMap::new();
    if let Some((path, qs)) = raw_url.split_once('?') {
        for pair in qs.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                map.insert(url_decode(k), url_decode(v));
            }
        }
        (path, map)
    } else {
        (raw_url, map)
    }
}

fn extract_allowed_origin(request: &tiny_http::Request) -> Option<String> {
    for h in request.headers() {
        if h.field.equiv("Origin") {
            let val = h.value.as_str().trim();
            let allowed = matches!(
                val,
                "http://tauri.localhost"
                    | "https://tauri.localhost"
                    | "tauri://localhost"
                    | "http://localhost:3000"
                    | "http://127.0.0.1:3000"
                    | "http://localhost:1420"
                    | "http://127.0.0.1:1420"
            );
            if allowed {
                return Some(val.to_string());
            }
        }
    }
    None
}

fn cors_headers(allowed_origin: Option<&str>) -> Vec<Header> {
    let mut headers = vec![
        Header::from_bytes(&b"Vary"[..], &b"Origin"[..]).unwrap(),
        Header::from_bytes(
            &b"Access-Control-Allow-Methods"[..],
            &b"GET, POST, DELETE, OPTIONS"[..],
        )
        .unwrap(),
        Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"Content-Type"[..]).unwrap(),
    ];
    if let Some(origin) = allowed_origin {
        if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], origin.as_bytes()) {
            headers.push(h);
        }
    }
    headers
}

fn json_response(
    status: u16,
    body: Value,
    allowed_origin: Option<&str>,
) -> Response<io::Cursor<Vec<u8>>> {
    let mut resp = Response::from_string(body.to_string()).with_status_code(StatusCode(status));
    resp.add_header(
        Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).unwrap(),
    );
    for h in cors_headers(allowed_origin) {
        resp.add_header(h);
    }
    resp
}

fn mime_for_ext(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

const DEFAULT_GITHUB_REPO: &str = "alexa-like/ForgeCode";
const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");

fn validate_github_repo(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_GITHUB_REPO.to_string());
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() != 2 {
        return Err("Invalid GitHub repository format. Expected owner/repo.".to_string());
    }
    for part in &parts {
        if part.is_empty()
            || part.len() > 100
            || *part == "."
            || *part == ".."
            || !part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        {
            return Err("Invalid GitHub repository identifier.".to_string());
        }
    }
    Ok(format!("{}/{}", parts[0], parts[1]))
}

fn validate_github_download_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return Err("Installer download URL must use https://".to_string());
    };
    let host = rest.split('/').next().unwrap_or("").to_lowercase();
    let allowed = matches!(
        host.as_str(),
        "github.com"
            | "objects.githubusercontent.com"
            | "release-assets.githubusercontent.com"
            | "github-releases.githubusercontent.com"
    );
    if !allowed {
        return Err("Blocked: installer download URL must be hosted on GitHub Releases.".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = raw
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    let mut nums = Vec::new();
    for seg in clean.split('.') {
        let val = seg.parse::<u64>().ok()?;
        nums.push(val);
    }
    match nums.len() {
        2 => Some((nums[0], nums[1], 0)),
        3 => Some((nums[0], nums[1], nums[2])),
        _ => None,
    }
}

fn parse_iso8601_unix(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: i64 = s.get(5..7)?.parse().ok()?;
    let day: i64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;

    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    if days < 0 {
        return None;
    }
    let total = days * 86400 + hour * 3600 + min * 60 + sec;
    if total >= 0 {
        Some(total as u64)
    } else {
        None
    }
}

fn current_exe_mtime_unix() -> Option<u64> {
    let exe = std::env::current_exe().ok()?;
    let modified = fs::metadata(exe).ok()?.modified().ok()?;
    modified.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs())
}

fn check_app_update(raw_repo: &str) -> Value {
    let repo = match validate_github_repo(raw_repo) {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "currentVersion": CURRENT_APP_VERSION,
                "latestVersion": null,
                "updateAvailable": false,
                "repo": DEFAULT_GITHUB_REPO,
                "isDesktop": true,
                "error": e
            });
        }
    };

    let api_url = format!("https://api.github.com/repos/{repo}/releases?per_page=5");
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(8))
        .build();

    let resp = match agent
        .get(&api_url)
        .set("User-Agent", "ForgeCode-Local-Updater")
        .set("Accept", "application/vnd.github+json")
        .call()
    {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "currentVersion": CURRENT_APP_VERSION,
                "latestVersion": null,
                "updateAvailable": false,
                "repo": repo,
                "isDesktop": true,
                "error": format!("Unable to reach GitHub Releases: {e}")
            });
        }
    };

    let releases: Value = match resp.into_json() {
        Ok(v) => v,
        Err(_) => {
            return json!({
                "currentVersion": CURRENT_APP_VERSION,
                "latestVersion": null,
                "updateAvailable": false,
                "repo": repo,
                "isDesktop": true,
                "error": "Invalid JSON returned from GitHub Releases."
            });
        }
    };

    let Some(arr) = releases.as_array() else {
        return json!({
            "currentVersion": CURRENT_APP_VERSION,
            "latestVersion": null,
            "updateAvailable": false,
            "repo": repo,
            "isDesktop": true,
            "error": "No releases found on GitHub."
        });
    };

    let chosen = arr.iter().find(|r| {
        let draft = r.get("draft").and_then(|v| v.as_bool()).unwrap_or(false);
        let pre = r.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false);
        !draft && !pre
    });

    let Some(rel) = chosen else {
        return json!({
            "currentVersion": CURRENT_APP_VERSION,
            "latestVersion": CURRENT_APP_VERSION,
            "updateAvailable": false,
            "repo": repo,
            "isDesktop": true
        });
    };

    let tag_name = rel
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or(CURRENT_APP_VERSION);
    let latest_version = tag_name.trim_start_matches(['v', 'V']).to_string();
    let release_name = rel
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(tag_name)
        .to_string();
    let release_notes = rel
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let published_at = rel
        .get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let assets = rel
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let exe_asset = assets
        .iter()
        .find(|a| {
            let n = a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            n.ends_with("setup.exe") || n.ends_with("-setup.exe")
        })
        .or_else(|| {
            assets.iter().find(|a| {
                a.get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_lowercase()
                    .ends_with(".exe")
            })
        });

    let download_url = exe_asset
        .and_then(|a| a.get("browser_download_url"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let asset_name = exe_asset
        .and_then(|a| a.get("name"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let asset_updated = exe_asset
        .and_then(|a| a.get("updated_at"))
        .and_then(|v| v.as_str())
        .unwrap_or(&published_at);

    let remote_unix = parse_iso8601_unix(asset_updated).or_else(|| parse_iso8601_unix(&published_at));
    let local_unix = current_exe_mtime_unix();

    let update_available = if download_url.is_some() {
        match (parse_semver(&latest_version), parse_semver(CURRENT_APP_VERSION)) {
            (Some(lat), Some(cur)) if lat > cur => true,
            (Some(lat), Some(cur)) if lat == cur => match (remote_unix, local_unix) {
                (Some(rem), Some(loc)) => rem > loc.saturating_add(300),
                _ => false,
            },
            (Some(_), Some(_)) => false,
            _ => latest_version != CURRENT_APP_VERSION,
        }
    } else {
        false
    };

    json!({
        "currentVersion": CURRENT_APP_VERSION,
        "latestVersion": latest_version,
        "updateAvailable": update_available,
        "releaseName": release_name,
        "releaseNotes": release_notes,
        "publishedAt": published_at,
        "downloadUrl": download_url,
        "assetName": asset_name,
        "repo": repo,
        "isDesktop": true
    })
}

fn install_app_update(raw_url: &str) -> Result<Value, String> {
    let url = validate_github_download_url(raw_url)?;
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build();
    let resp = agent
        .get(&url)
        .set("User-Agent", "ForgeCode-Local-Updater")
        .call()
        .map_err(|e| format!("Failed to download installer: {e}"))?;

    let installer_path = std::env::temp_dir().join("forgecode-local-update-setup.exe");
    let mut reader = resp.into_reader();
    let mut file = fs::File::create(&installer_path)
        .map_err(|e| format!("Failed to create temporary installer file: {e}"))?;

    const MAX_INSTALLER_BYTES: usize = 200 * 1024 * 1024;
    let mut buf = [0_u8; 32 * 1024];
    let mut total_bytes: usize = 0;
    let mut header_bytes = [0_u8; 2];
    let mut header_len = 0usize;

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Download stream failed: {e}"))?;
        if n == 0 {
            break;
        }
        total_bytes += n;
        if total_bytes > MAX_INSTALLER_BYTES {
            let _ = fs::remove_file(&installer_path);
            return Err("Downloaded installer exceeds safety size limit.".to_string());
        }
        if header_len < 2 {
            let take = (2 - header_len).min(n);
            header_bytes[header_len..header_len + take].copy_from_slice(&buf[..take]);
            header_len += take;
        }
        io::Write::write_all(&mut file, &buf[..n])
            .map_err(|e| format!("Failed writing installer: {e}"))?;
    }
    drop(file);

    if total_bytes < 100 * 1024 || header_bytes != [b'M', b'Z'] {
        let _ = fs::remove_file(&installer_path);
        return Err("Downloaded file is not a valid Windows executable installer.".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let current_exe = std::env::current_exe()
            .unwrap_or_else(|_| PathBuf::from("forgecode-local.exe"));
        let installer_ps = installer_path.to_string_lossy().replace('\'', "''");
        let relaunch_ps = current_exe.to_string_lossy().replace('\'', "''");
        let script = format!(
            "Start-Sleep -Milliseconds 700; Start-Process -FilePath '{installer_ps}' -ArgumentList '/S' -Wait; $exe = '{relaunch_ps}'; if (!(Test-Path $exe)) {{ $exe = Join-Path $env:LOCALAPPDATA 'ForgeCode Local\\forgecode-local.exe' }}; if (Test-Path $exe) {{ Start-Process -FilePath $exe }}"
        );
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ]);
        cmd.creation_flags(0x08000000);
        cmd.spawn()
            .map_err(|e| format!("Failed to launch silent updater: {e}"))?;

        thread::spawn(|| {
            thread::sleep(Duration::from_millis(350));
            std::process::exit(0);
        });

        Ok(json!({
            "ok": true,
            "message": "Installing update and restarting ForgeCode Local..."
        }))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = fs::remove_file(&installer_path);
        Err("Silent .exe installer updates run inside the installed Windows desktop app.".to_string())
    }
}

const PREVIEW_CONSOLE_SHIM: &str = r#"<script>
(function() {
  function send(level, args) {
    try {
      window.parent.postMessage({
        source: 'forgecode-preview',
        level: level,
        message: Array.prototype.slice.call(args).map(function(a) {
          if (typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
          return String(a);
        }).join(' ')
      }, '*');
    } catch (e) {}
  }
  var origLog = console.log, origWarn = console.warn, origErr = console.error;
  console.log = function() { send('log', arguments); origLog.apply(console, arguments); };
  console.warn = function() { send('warn', arguments); origWarn.apply(console, arguments); };
  console.error = function() { send('error', arguments); origErr.apply(console, arguments); };
  window.addEventListener('error', function(ev) {
    send('error', [ev.message + ' (' + ev.filename + ':' + ev.lineno + ')']);
  });
})();
</script>"#;

pub fn start_embedded_server() -> String {
    let state = Arc::new(AppBackendState {
        workspace_root: Mutex::new(None),
    });

    let server = Server::http("127.0.0.1:0").expect("failed to bind local backend port");
    let addr = server
        .server_addr()
        .to_ip()
        .expect("failed to inspect bound local socket");
    let base_url = format!("http://127.0.0.1:{}", addr.port());

    const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

    thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let state = Arc::clone(&state);
            thread::spawn(move || {
                let allowed_origin = extract_allowed_origin(&request);
                let origin_ref = allowed_origin.as_deref();

                if *request.method() == Method::Options {
                    let mut resp = Response::empty(204);
                    for h in cors_headers(origin_ref) {
                        resp.add_header(h);
                    }
                    let _ = request.respond(resp);
                    return;
                }

                let raw_url = request.url().to_string();
                let (path, query) = parse_query(&raw_url);
                let method = request.method().clone();

                let mut body_str = String::new();
                if method == Method::Post {
                    let mut limited = request
                        .as_reader()
                        .take((MAX_HTTP_BODY_BYTES + 1) as u64);
                    let mut buf = Vec::new();
                    if limited.read_to_end(&mut buf).is_err() {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Failed to read request body." }),
                            origin_ref,
                        ));
                        return;
                    }
                    if buf.len() > MAX_HTTP_BODY_BYTES {
                        let _ = request.respond(json_response(
                            413,
                            json!({ "error": "Request payload too large (max 4 MB)." }),
                            origin_ref,
                        ));
                        return;
                    }
                    body_str = String::from_utf8_lossy(&buf).to_string();
                }
                let body_json: Value = serde_json::from_str(&body_str).unwrap_or(json!({}));

                if path == "/api/health" && method == Method::Get {
                    let (info, _) = build_workspace_info(&state);
                    let _ = request.respond(json_response(200, json!({ "ok": true, "workspace": info }), origin_ref));
                } else if path == "/api/workspace" && method == Method::Get {
                    let (info, tree) = build_workspace_info(&state);
                    let _ = request.respond(json_response(
                        200,
                        json!({
                            "info": info,
                            "tree": tree
                        }),
                        origin_ref,
                    ));
                } else if path == "/api/workspace/open" && method == Method::Post {
                    let req_path = body_json
                        .get("rootPath")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let target = PathBuf::from(req_path);
                    if req_path.is_empty() || !target.is_dir() {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": format!("Directory does not exist: {req_path}") }),
                            origin_ref,
                        ));
                        return;
                    }
                    let canon = fs::canonicalize(&target).unwrap_or(target);
                    *state.workspace_root.lock().unwrap() = Some(canon);
                    let (info, tree) = build_workspace_info(&state);
                    let _ = request.respond(json_response(200, json!({ "info": info, "tree": tree }), origin_ref));
                } else if path == "/api/workspace/file" && method == Method::Get {
                    let rel = query.get("path").cloned().unwrap_or_default();
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
                            origin_ref,
                        ));
                        return;
                    };
                    match resolve_confined_path(&root, &rel) {
                        Ok(full) if full.is_file() => {
                            let content = fs::read_to_string(&full).unwrap_or_default();
                            let size = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
                            let _ = request.respond(json_response(
                                200,
                                json!({ "path": rel, "content": content, "size": size }),
                                origin_ref,
                            ));
                        }
                        _ => {
                            let _ = request.respond(json_response(
                                404,
                                json!({ "error": format!("File not found: {rel}") }),
                                origin_ref,
                            ));
                        }
                    }
                } else if path == "/api/workspace/file" && method == Method::Post {
                    let rel = body_json
                        .get("path")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let content = body_json.get("content").and_then(|v| v.as_str());
                    let Some(content_str) = content else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Both path and content are required." }),
                            origin_ref,
                        ));
                        return;
                    };
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
                            origin_ref,
                        ));
                        return;
                    };
                    match resolve_confined_path(&root, rel) {
                        Ok(full) => {
                            if let Some(parent) = full.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            if let Err(e) = fs::write(&full, content_str) {
                                let _ = request.respond(json_response(400, json!({ "error": e.to_string() }), origin_ref));
                                return;
                            }
                            let size = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
                            let (_, tree) = build_workspace_info(&state);
                            let _ = request.respond(json_response(
                                200,
                                json!({ "saved": { "path": rel, "size": size }, "tree": tree }),
                                origin_ref,
                            ));
                        }
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e }), origin_ref));
                        }
                    }
                } else if path == "/api/workspace/file" && method == Method::Delete {
                    let rel = query.get("path").cloned().unwrap_or_default();
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
                            origin_ref,
                        ));
                        return;
                    };
                    match resolve_confined_path(&root, &rel) {
                        Ok(full) if full != root && full.exists() => {
                            let _ = if full.is_dir() {
                                fs::remove_dir_all(&full)
                            } else {
                                fs::remove_file(&full)
                            };
                            let (_, tree) = build_workspace_info(&state);
                            let _ = request.respond(json_response(200, json!({ "ok": true, "tree": tree }), origin_ref));
                        }
                        _ => {
                            let _ = request.respond(json_response(
                                400,
                                json!({ "error": format!("Failed to delete: {rel}") }),
                                origin_ref,
                            ));
                        }
                    }
                } else if path == "/api/terminal/run" && method == Method::Post {
                    let command = body_json
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if command.is_empty() {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Command cannot be empty." }),
                            origin_ref,
                        ));
                        return;
                    }
                    let root = state
                        .workspace_root
                        .lock()
                        .unwrap()
                        .clone()
                        .unwrap_or_else(default_fallback_dir);
                    let result = run_terminal_command(&root, command, 30);
                    let _ = request.respond(json_response(
                        200,
                        json!({
                            "stdout": result.stdout,
                            "stderr": result.stderr,
                            "exitCode": result.exit_code,
                            "durationMs": result.duration_ms,
                            "cwd": root.to_string_lossy()
                        }),
                        origin_ref,
                    ));
                } else if path == "/api/terminal/stream" && method == Method::Post {
                    let command = body_json
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if command.is_empty() {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Command cannot be empty." }),
                            origin_ref,
                        ));
                        return;
                    }
                    let root = state
                        .workspace_root
                        .lock()
                        .unwrap()
                        .clone()
                        .unwrap_or_else(default_fallback_dir);

                    let (tx, rx) = mpsc::channel();
                    let cancelled = Arc::new(AtomicBool::new(false));
                    let stream_cancelled = Arc::clone(&cancelled);
                    thread::spawn(move || {
                        stream_terminal_command(&root, &command, 120, &tx, &stream_cancelled);
                    });

                    let mut headers = vec![
                        Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream; charset=utf-8"[..]).unwrap(),
                        Header::from_bytes(&b"Cache-Control"[..], &b"no-cache, no-transform"[..]).unwrap(),
                        Header::from_bytes(&b"Connection"[..], &b"keep-alive"[..]).unwrap(),
                    ];
                    headers.extend(cors_headers(origin_ref));
                    let reader = SseStreamReader {
                        receiver: rx,
                        current_buffer: io::Cursor::new(Vec::new()),
                        cancelled,
                    };
                    let resp = Response::new(StatusCode(200), headers, reader, None, None);
                    let _ = request.respond(resp);
                } else if path == "/api/vector/stats" && method == Method::Get {
                    let model = query
                        .get("embeddingModel")
                        .cloned()
                        .unwrap_or_else(|| "nomic-embed-text".to_string());
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let stats = match maybe_root {
                        Some(root) => get_vector_stats(&root, &model),
                        None => VectorIndexStats {
                            indexed: false,
                            file_count: 0,
                            chunk_count: 0,
                            embedding_model: model,
                            embedding_mode: "local-lexical".to_string(),
                            last_indexed_at: None,
                            db_path: ".forgecode/vectors.json".to_string(),
                        },
                    };
                    let _ = request.respond(json_response(200, json!(stats), origin_ref));
                } else if path == "/api/vector/index" && method == Method::Post {
                    let raw_url = body_json
                        .get("ollamaUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("http://127.0.0.1:11434");
                    let model = body_json
                        .get("embeddingModel")
                        .and_then(|v| v.as_str())
                        .unwrap_or("nomic-embed-text");
                    let clean_url = match validate_local_ollama_url(raw_url) {
                        Ok(u) => u,
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e }), origin_ref));
                            return;
                        }
                    };
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Open a project folder before indexing vectors." }),
                            origin_ref,
                        ));
                        return;
                    };
                    match index_workspace_vectors(&root, &clean_url, model) {
                        Ok(stats) => {
                            let _ = request.respond(json_response(200, json!(stats), origin_ref));
                        }
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e }), origin_ref));
                        }
                    }
                } else if path == "/api/vector/query" && method == Method::Post {
                    let q = body_json
                        .get("query")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let raw_url = body_json
                        .get("ollamaUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("http://127.0.0.1:11434");
                    let model = body_json
                        .get("embeddingModel")
                        .and_then(|v| v.as_str())
                        .unwrap_or("nomic-embed-text");
                    let limit = body_json
                        .get("limit")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(6)
                        .clamp(1, 12) as usize;
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let stats = VectorIndexStats {
                            indexed: false,
                            file_count: 0,
                            chunk_count: 0,
                            embedding_model: model.to_string(),
                            embedding_mode: "local-lexical".to_string(),
                            last_indexed_at: None,
                            db_path: ".forgecode/vectors.json".to_string(),
                        };
                        let _ = request.respond(json_response(
                            200,
                            json!({ "hits": [], "stats": stats }),
                            origin_ref,
                        ));
                        return;
                    };
                    if q.is_empty() {
                        let stats = get_vector_stats(&root, model);
                        let _ = request.respond(json_response(
                            200,
                            json!({ "hits": [], "stats": stats }),
                            origin_ref,
                        ));
                        return;
                    }
                    let clean_url = match validate_local_ollama_url(raw_url) {
                        Ok(u) => u,
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e }), origin_ref));
                            return;
                        }
                    };
                    let (hits, stats) = query_vectors(&root, q, &clean_url, model, limit);
                    let _ = request.respond(json_response(
                        200,
                        json!({ "hits": hits, "stats": stats }),
                        origin_ref,
                    ));
                } else if path == "/api/ollama/status" && method == Method::Get {
                    let raw_url = query
                        .get("url")
                        .cloned()
                        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
                    let status = check_ollama_status(&raw_url);
                    let _ = request.respond(json_response(200, status, origin_ref));
                } else if path == "/api/ollama/warmup" && method == Method::Post {
                    let raw_url = body_json
                        .get("ollamaUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("http://127.0.0.1:11434");
                    let model = body_json
                        .get("model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("qwen3-coder");
                    let ctx_len = body_json
                        .get("contextLength")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(16384) as usize;
                    let sampling = parse_sampling_params(&body_json);
                    let result = warmup_ollama_model(raw_url, model, ctx_len, sampling);
                    let _ = request.respond(json_response(200, result, origin_ref));
                } else if path == "/api/agent/stream" && method == Method::Post {
                    let (tx, rx) = mpsc::channel();
                    let cancelled = Arc::new(AtomicBool::new(false));
                    let stream_state = Arc::clone(&state);
                    let stream_cancelled = Arc::clone(&cancelled);
                    thread::spawn(move || run_agent_stream(stream_state, body_json, tx, stream_cancelled));

                    let mut headers = vec![
                        Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream; charset=utf-8"[..]).unwrap(),
                        Header::from_bytes(&b"Cache-Control"[..], &b"no-cache, no-transform"[..]).unwrap(),
                        Header::from_bytes(&b"Connection"[..], &b"keep-alive"[..]).unwrap(),
                    ];
                    headers.extend(cors_headers(origin_ref));
                    let reader = SseStreamReader {
                        receiver: rx,
                        current_buffer: io::Cursor::new(Vec::new()),
                        cancelled,
                    };
                    let resp = Response::new(StatusCode(200), headers, reader, None, None);
                    let _ = request.respond(resp);
                } else if path == "/api/app/update-check" && method == Method::Get {
                    let repo = query
                        .get("repo")
                        .cloned()
                        .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string());
                    let info = check_app_update(&repo);
                    let _ = request.respond(json_response(200, info, origin_ref));
                } else if path == "/api/app/update-install" && method == Method::Post {
                    let url = body_json
                        .get("downloadUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    match install_app_update(url) {
                        Ok(res) => {
                            let _ = request.respond(json_response(200, res, origin_ref));
                        }
                        Err(err) => {
                            let _ = request.respond(json_response(400, json!({ "error": err }), origin_ref));
                        }
                    }
                } else if let Some(rel_raw) = path.strip_prefix("/api/preview/raw/") {
                    let rel = if rel_raw.is_empty() { "index.html" } else { rel_raw };
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(
                            Response::from_string("No workspace open").with_status_code(StatusCode(404)),
                        );
                        return;
                    };
                    match resolve_confined_path(&root, rel) {
                        Ok(full) if full.is_file() => {
                            let mime = mime_for_ext(&full);
                            if mime.starts_with("text/html") {
                                let mut html = fs::read_to_string(&full).unwrap_or_default();
                                if html.contains("</head>") {
                                    html = html.replace("</head>", &format!("{PREVIEW_CONSOLE_SHIM}\n</head>"));
                                } else {
                                    html = format!("{PREVIEW_CONSOLE_SHIM}\n{html}");
                                }
                                let mut resp = Response::from_string(html).with_status_code(StatusCode(200));
                                resp.add_header(Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap());
                                let _ = request.respond(resp);
                            } else if let Ok(bytes) = fs::read(&full) {
                                let mut resp = Response::from_data(bytes).with_status_code(StatusCode(200));
                                resp.add_header(Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap());
                                let _ = request.respond(resp);
                            } else {
                                let _ = request.respond(Response::from_string("Read error").with_status_code(StatusCode(500)));
                            }
                        }
                        _ => {
                            let _ = request.respond(Response::from_string("Not found").with_status_code(StatusCode(404)));
                        }
                    }
                } else {
                    let _ = request.respond(json_response(404, json!({ "error": "Not found" }), origin_ref));
                }
            });
        }
    });

    base_url
}
