use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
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
    let trimmed = rel.trim().trim_start_matches('/').trim_start_matches('\\');
    let mut candidate = root.to_path_buf();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(part) => candidate.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Access denied: path escapes workspace root.".to_string());
            }
        }
    }
    Ok(candidate)
}

fn walk_dir(dir: &Path, root: &Path, count: &mut usize) -> Vec<FileNode> {
    let mut nodes = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return nodes;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if path.is_dir() {
            if is_ignored_dir(&name) {
                continue;
            }
            let children = walk_dir(&path, root, count);
            let rel = path
                .strip_prefix(root)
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
                .strip_prefix(root)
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
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if path.is_dir() {
            if !is_ignored_dir(&name) {
                list_code_files(&path, root, out);
            }
        } else if path.is_file() && is_text_code_file(&name) {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if size <= 256 * 1024 {
                let rel = path
                    .strip_prefix(root)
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
    if let Some(first) = raw_chunks.first() {
        using_ollama = fetch_ollama_embedding(&first.4, ollama_url, embedding_model).is_some();
    }

    let mut records = Vec::new();
    for (id, file_path, start_line, end_line, content) in raw_chunks {
        let vec = if using_ollama {
            match fetch_ollama_embedding(&content, ollama_url, embedding_model) {
                Some(v) => v,
                None => {
                    using_ollama = false;
                    compute_local_vector(&content)
                }
            }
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
        fetch_ollama_embedding(query, ollama_url, embedding_model)
            .unwrap_or_else(|| compute_local_vector(query))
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

fn spawn_capped_reader<R: Read + Send + 'static>(mut reader: R) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        const MAX_BYTES: usize = 64 * 1024;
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
                }
            }
        }
        String::from_utf8_lossy(&collected).to_string()
    })
}

fn run_terminal_command(root: &Path, command: &str, timeout_secs: u64) -> TerminalExecResult {
    let started = Instant::now();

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
            return TerminalExecResult {
                stdout: String::new(),
                stderr: format!("Failed to spawn shell: {e}"),
                exit_code: Some(1),
                duration_ms: started.elapsed().as_millis() as u64,
            };
        }
    };

    let stdout_handle = child.stdout.take().map(spawn_capped_reader);
    let stderr_handle = child.stderr.take().map(spawn_capped_reader);

    let timeout = Duration::from_secs(timeout_secs.max(1));
    let mut timed_out = false;
    let mut exit_code: Option<i32> = None;

    loop {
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
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr.push_str(&format!("Command timed out after {timeout_secs}s."));
    }

    TerminalExecResult {
        stdout,
        stderr,
        exit_code,
        duration_ms: started.elapsed().as_millis() as u64,
    }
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

    json!({
        "connected": true,
        "baseUrl": effective_url,
        "models": models,
        "embeddingModels": embedding_models,
        "recommendedContextLength": 64000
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

fn send_sse(tx: &mpsc::Sender<Vec<u8>>, payload: Value) {
    let line = format!("data: {}\n\n", payload);
    let _ = tx.send(line.into_bytes());
}

fn try_official_claude_cli(
    root_opt: Option<&Path>,
    effective_ollama_url: &str,
    chosen_model: &str,
    context_len: usize,
    sampling: SamplingParams,
    augmented_prompt: &str,
    auto_apply: bool,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
) -> bool {
    #[cfg(target_os = "windows")]
    let candidates = ["claude.exe", "claude.cmd", "claude"];
    #[cfg(not(target_os = "windows"))]
    let candidates = ["claude"];

    let mut allowed = vec!["Read", "Glob", "Grep"];
    if auto_apply {
        allowed.push("Edit");
        allowed.push("Write");
    }
    if auto_run_terminal {
        allowed.push("Bash");
    }
    let allowed_tools = allowed.join(",");
    let ctx_str = context_len.clamp(4096, 64000).to_string();
    let temp_str = format!("{:.2}", sampling.temperature);
    let top_p_str = format!("{:.2}", sampling.top_p);
    let repeat_str = format!("{:.2}", sampling.repeat_penalty);
    let cwd = root_opt
        .map(|p| p.to_path_buf())
        .unwrap_or_else(default_fallback_dir);

    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.args([
            "-p",
            augmented_prompt,
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--model",
            chosen_model,
            "--max-turns",
            "6",
            "--allowedTools",
            &allowed_tools,
        ])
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
            json!({ "type": "mode", "label": format!("Claude Code SDK CLI -> Ollama ({chosen_model})") }),
        );

        let mut emitted_text = false;
        let mut streamed_in_turn = false;
        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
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
                            send_sse(tx, json!({ "type": "text_delta", "delta": delta_txt }));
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
                                        send_sse(tx, json!({ "type": "text_delta", "delta": txt }));
                                    }
                                }
                            } else if btype == "tool_use" {
                                let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("Tool");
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
                            send_sse(tx, json!({ "type": "text_delta", "delta": res_txt }));
                        }
                    }
                }
            }
        }

        let status = child.wait().ok();
        if emitted_text || status.map(|s| s.success()).unwrap_or(false) {
            return true;
        }
    }

    false
}

fn execute_agent_tool(
    root_opt: Option<&Path>,
    name: &str,
    input: &Value,
    auto_apply: bool,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
) -> Result<String, String> {
    let trace_id = next_id("tr");
    if name == "read_file" {
        let Some(root) = root_opt else {
            return Err("No project workspace folder is open. Open a local folder first.".to_string());
        };
        let rel = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let full = resolve_confined_path(root, rel)?;
        let txt = fs::read_to_string(full).map_err(|e| e.to_string())?;
        send_sse(
            tx,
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
        Ok(txt)
    } else if name == "propose_file_edit" {
        let Some(root) = root_opt else {
            return Err("No project workspace folder is open. Open a local folder first.".to_string());
        };
        let rel = input
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim_start_matches('/')
            .replace('\\', "/");
        let new_content = input.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let summary = input
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("Update file");

        let full_target = resolve_confined_path(root, &rel)?;
        let original = fs::read_to_string(&full_target).unwrap_or_default();
        let status_str = if auto_apply { "applied" } else { "pending" };
        if auto_apply {
            if let Some(parent) = full_target.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::write(&full_target, new_content).map_err(|e| e.to_string())?;
        }
        let proposal = json!({
            "id": next_id("diff"),
            "filePath": rel,
            "originalContent": original,
            "proposedContent": new_content,
            "summary": summary,
            "status": status_str,
            "createdAt": now_ms()
        });
        send_sse(
            tx,
            json!({
                "type": "tool_trace",
                "trace": {
                    "id": trace_id,
                    "toolName": "Edit",
                    "inputSummary": rel,
                    "status": if auto_apply { "completed" } else { "queued" },
                    "outputSummary": if auto_apply { "Applied to disk" } else { "Queued in Diff Reviewer" }
                }
            }),
        );
        send_sse(tx, json!({ "type": "diff_proposal", "proposal": proposal }));
        Ok(if auto_apply {
            format!("Applied edit to {rel}.")
        } else {
            format!("Queued diff proposal for {rel} in Diff Reviewer.")
        })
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
            let exec_cwd = root_opt
                .map(|p| p.to_path_buf())
                .unwrap_or_else(default_fallback_dir);
            let exec_res = run_terminal_command(&exec_cwd, cmd, 30);
            send_sse(
                tx,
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

fn run_ollama_native_chat(
    root_opt: Option<&Path>,
    effective_ollama_url: &str,
    chosen_model: &str,
    context_len: usize,
    sampling: SamplingParams,
    system_prompt: &str,
    prompt: &str,
    auto_apply: bool,
    auto_run_terminal: bool,
    tx: &mpsc::Sender<Vec<u8>>,
) {
    send_sse(
        tx,
        json!({ "type": "mode", "label": format!("Ollama Stream API ({chosen_model})") }),
    );

    let tools = json!([
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file inside the project workspace.",
                "parameters": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "propose_file_edit",
                "description": "Propose or write the complete updated content for a file in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" },
                        "summary": { "type": "string" }
                    },
                    "required": ["path", "content", "summary"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_terminal",
                "description": "Run a shell/terminal command in the workspace root.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" },
                        "reason": { "type": "string" }
                    },
                    "required": ["command"]
                }
            }
        }
    ]);

    let mut messages = vec![
        json!({ "role": "system", "content": system_prompt }),
        json!({ "role": "user", "content": prompt }),
    ];

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build();
    let endpoint = format!("{}/api/chat", effective_ollama_url.trim_end_matches('/'));
    let num_ctx = context_len.clamp(4096, 64000);

    for _turn in 0..5 {
        let req_body = json!({
            "model": chosen_model,
            "stream": true,
            "keep_alive": "15m",
            "tools": tools,
            "messages": messages,
            "options": {
                "num_ctx": num_ctx,
                "temperature": sampling.temperature,
                "top_p": sampling.top_p,
                "repeat_penalty": sampling.repeat_penalty
            }
        });

        let resp = match agent.post(&endpoint).send_json(req_body) {
            Ok(r) => r,
            Err(e) => {
                send_sse(tx, json!({ "type": "error", "message": format!("Ollama chat error: {e}") }));
                break;
            }
        };

        let mut full_content = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();
        let reader = BufReader::new(resp.into_reader());

        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(chunk) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if let Some(msg) = chunk.get("message") {
                if let Some(txt) = msg.get("content").and_then(|v| v.as_str()) {
                    if !txt.is_empty() {
                        full_content.push_str(txt);
                        send_sse(tx, json!({ "type": "text_delta", "delta": txt }));
                    }
                }
                if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        tool_calls.push(tc.clone());
                    }
                }
            }
            if chunk.get("done").and_then(|v| v.as_bool()).unwrap_or(false) {
                break;
            }
        }

        if tool_calls.is_empty() {
            break;
        }

        messages.push(json!({
            "role": "assistant",
            "content": full_content,
            "tool_calls": tool_calls
        }));
        for call in tool_calls {
            let func = call.get("function").cloned().unwrap_or(json!({}));
            let name = func.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = func.get("arguments").cloned().unwrap_or(json!({}));
            let out = execute_agent_tool(root_opt, name, &args, auto_apply, auto_run_terminal, tx)
                .unwrap_or_else(|e| format!("Error: {e}"));
            messages.push(json!({
                "role": "tool",
                "content": out
            }));
        }
    }
}

struct StreamedBlock {
    kind: String,
    text: String,
    tool_id: String,
    tool_name: String,
    input_json: String,
}

fn parse_anthropic_sse_response(
    resp: ureq::Response,
    tx: &mpsc::Sender<Vec<u8>>,
) -> Result<(Vec<Value>, String, bool), String> {
    let content_type = resp
        .header("Content-Type")
        .unwrap_or("")
        .to_lowercase();

    if content_type.contains("application/json") {
        let val = resp
            .into_json::<Value>()
            .map_err(|e| format!("Invalid JSON from Ollama /v1/messages: {e}"))?;
        let blocks = val
            .get("content")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default();
        let stop_reason = val
            .get("stop_reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        return Ok((blocks, stop_reason, false));
    }

    let mut blocks_map: HashMap<usize, StreamedBlock> = HashMap::new();
    let mut stop_reason = String::new();
    let reader = BufReader::new(resp.into_reader());

    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if !trimmed.starts_with("data:") {
            continue;
        }
        let payload = trimmed.trim_start_matches("data:").trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if ev_type == "content_block_start" {
            let idx = ev.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let cb = ev.get("content_block").cloned().unwrap_or(json!({}));
            let kind = cb
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string();
            let initial_text = cb
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !initial_text.is_empty() {
                send_sse(tx, json!({ "type": "text_delta", "delta": initial_text }));
            }
            let tool_id = cb
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tool_name = cb
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            blocks_map.insert(
                idx,
                StreamedBlock {
                    kind,
                    text: initial_text,
                    tool_id,
                    tool_name,
                    input_json: String::new(),
                },
            );
        } else if ev_type == "content_block_delta" {
            let idx = ev.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let delta = ev.get("delta").cloned().unwrap_or(json!({}));
            let d_type = delta.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if d_type == "text_delta" {
                if let Some(txt) = delta.get("text").and_then(|v| v.as_str()) {
                    if !txt.is_empty() {
                        send_sse(tx, json!({ "type": "text_delta", "delta": txt }));
                        let entry = blocks_map.entry(idx).or_insert_with(|| StreamedBlock {
                            kind: "text".to_string(),
                            text: String::new(),
                            tool_id: String::new(),
                            tool_name: String::new(),
                            input_json: String::new(),
                        });
                        entry.text.push_str(txt);
                    }
                }
            } else if d_type == "input_json_delta" {
                if let Some(part) = delta.get("partial_json").and_then(|v| v.as_str()) {
                    if let Some(entry) = blocks_map.get_mut(&idx) {
                        entry.input_json.push_str(part);
                    }
                }
            }
        } else if ev_type == "message_delta" {
            if let Some(sr) = ev
                .get("delta")
                .and_then(|d| d.get("stop_reason"))
                .and_then(|v| v.as_str())
            {
                stop_reason = sr.to_string();
            }
        }
    }

    let mut keys: Vec<usize> = blocks_map.keys().copied().collect();
    keys.sort_unstable();
    let mut blocks = Vec::new();
    for k in keys {
        if let Some(b) = blocks_map.remove(&k) {
            if b.kind == "tool_use" {
                let parsed_input = if b.input_json.trim().is_empty() {
                    json!({})
                } else {
                    serde_json::from_str::<Value>(&b.input_json).unwrap_or(json!({}))
                };
                blocks.push(json!({
                    "type": "tool_use",
                    "id": b.tool_id,
                    "name": b.tool_name,
                    "input": parsed_input
                }));
            } else {
                blocks.push(json!({
                    "type": "text",
                    "text": b.text
                }));
            }
        }
    }

    Ok((blocks, stop_reason, true))
}

fn run_agent_stream(
    root_opt: Option<PathBuf>,
    body: Value,
    tx: mpsc::Sender<Vec<u8>>,
) {
    let prompt = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if prompt.is_empty() {
        send_sse(&tx, json!({ "type": "error", "message": "Prompt cannot be empty." }));
        return;
    }

    let raw_url = body
        .get("ollamaUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("http://127.0.0.1:11434");
    let ollama_url = match validate_local_ollama_url(raw_url) {
        Ok(u) => u,
        Err(e) => {
            send_sse(&tx, json!({ "type": "error", "message": e }));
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
    let auto_apply = body
        .get("autoApplyEdits")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let auto_run_terminal = body
        .get("autoRunTerminal")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let active_file = body
        .get("activeFilePath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut rag_context = String::new();
    if use_rag {
        if let Some(root) = root_opt.as_deref() {
            let (hits, _) = query_vectors(root, &prompt, &ollama_url, &embedding_model, 3);
            if !hits.is_empty() {
                send_sse(&tx, json!({ "type": "rag_hits", "hits": hits }));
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
            json!({
                "type": "error",
                "message": format!(
                    "Ollama daemon not reachable at {}. Start Ollama on your PC (e.g. ollama serve) and click Refresh in the Agent panel.",
                    ollama_url
                )
            }),
        );
        send_sse(&tx, json!({ "type": "done" }));
        return;
    }

    let effective_ollama_url = status
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or(&ollama_url)
        .to_string();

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
        file_list.truncate(40);
    }

    let augmented_prompt = [
        active_file
            .as_ref()
            .map(|f| format!("Active file in editor: {f}"))
            .unwrap_or_default(),
        if rag_context.is_empty() {
            String::new()
        } else {
            format!("Relevant workspace context:\n{rag_context}")
        },
        format!("User request:\n{prompt}"),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");

    if try_official_claude_cli(
        root_opt.as_deref(),
        &effective_ollama_url,
        &chosen_model,
        context_len,
        sampling,
        &augmented_prompt,
        auto_apply,
        auto_run_terminal,
        &tx,
    ) {
        send_sse(&tx, json!({ "type": "done" }));
        return;
    }

    send_sse(
        &tx,
        json!({ "type": "mode", "label": format!("Anthropic Stream -> Ollama ({chosen_model})") }),
    );

    let workspace_line = match root_opt.as_deref() {
        Some(r) => format!(
            "operating strictly inside {}.\nProject files:\n{}",
            r.to_string_lossy(),
            file_list.join("\n")
        ),
        None => "No project folder is currently open. You can still answer questions or propose terminal commands.".to_string(),
    };

    let system_prompt = format!(
        "You are ForgeCode Local, an offline coding assistant {}.\n{}\n{}\nUse tools to read files, propose edits, or run terminal commands inside the workspace.",
        workspace_line,
        active_file
            .as_ref()
            .map(|f| format!("Active file in editor: {f}"))
            .unwrap_or_default(),
        if rag_context.is_empty() {
            String::new()
        } else {
            format!("Relevant code context:\n{rag_context}")
        }
    );

    let tools = json!([
        {
            "name": "read_file",
            "description": "Read a file inside the project workspace.",
            "input_schema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "propose_file_edit",
            "description": "Propose or write the complete updated content for a file in the workspace.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "summary": { "type": "string" }
                },
                "required": ["path", "content", "summary"]
            }
        },
        {
            "name": "run_terminal",
            "description": "Run a shell/terminal command in the workspace root to build, test, or execute code.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["command"]
            }
        }
    ]);

    let mut messages = vec![json!({ "role": "user", "content": prompt })];
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build();
    let endpoint = format!("{}/v1/messages", effective_ollama_url.trim_end_matches('/'));

    for turn in 0..5 {
        let req_body = json!({
            "model": chosen_model,
            "max_tokens": 4096,
            "temperature": sampling.temperature,
            "top_p": sampling.top_p,
            "stream": true,
            "system": system_prompt,
            "tools": tools,
            "messages": messages,
        });

        let resp = match agent
            .post(&endpoint)
            .set("x-api-key", "ollama")
            .set("anthropic-version", "2023-06-01")
            .send_json(req_body)
        {
            Ok(r) => r,
            Err(ureq::Error::Status(404, _)) if turn == 0 => {
                run_ollama_native_chat(
                    root_opt.as_deref(),
                    &effective_ollama_url,
                    &chosen_model,
                    context_len,
                    sampling,
                    &system_prompt,
                    &prompt,
                    auto_apply,
                    auto_run_terminal,
                    &tx,
                );
                break;
            }
            Err(e) => {
                send_sse(&tx, json!({ "type": "error", "message": format!("Ollama error: {e}") }));
                break;
            }
        };

        let (content_blocks, stop_reason, already_streamed) =
            match parse_anthropic_sse_response(resp, &tx) {
                Ok(parsed) => parsed,
                Err(err_msg) => {
                    send_sse(&tx, json!({ "type": "error", "message": err_msg }));
                    break;
                }
            };

        let mut tool_results = Vec::new();
        for block in &content_blocks {
            let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if btype == "text" && !already_streamed {
                if let Some(txt) = block.get("text").and_then(|v| v.as_str()) {
                    send_sse(&tx, json!({ "type": "text_delta", "delta": txt }));
                }
            } else if btype == "tool_use" {
                let tool_id = block.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let input = block.get("input").cloned().unwrap_or(json!({}));

                match execute_agent_tool(
                    root_opt.as_deref(),
                    name,
                    &input,
                    auto_apply,
                    auto_run_terminal,
                    &tx,
                ) {
                    Ok(out) => {
                        tool_results.push(json!({
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": out
                        }));
                    }
                    Err(err_msg) => {
                        tool_results.push(json!({
                            "type": "tool_result",
                            "tool_use_id": tool_id,
                            "content": err_msg,
                            "is_error": true
                        }));
                    }
                }
            }
        }

        if tool_results.is_empty() || stop_reason == "end_turn" {
            break;
        }
        messages.push(json!({ "role": "assistant", "content": content_blocks }));
        messages.push(json!({ "role": "user", "content": tool_results }));
    }

    send_sse(&tx, json!({ "type": "done" }));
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

fn cors_headers() -> Vec<Header> {
    vec![
        Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
        Header::from_bytes(
            &b"Access-Control-Allow-Methods"[..],
            &b"GET, POST, DELETE, OPTIONS"[..],
        )
        .unwrap(),
        Header::from_bytes(
            &b"Access-Control-Allow-Headers"[..],
            &b"Content-Type"[..],
        )
        .unwrap(),
    ]
}

fn json_response(status: u16, body: Value) -> Response<io::Cursor<Vec<u8>>> {
    let mut resp = Response::from_string(body.to_string()).with_status_code(StatusCode(status));
    resp.add_header(Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).unwrap());
    for h in cors_headers() {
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

    thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let state = Arc::clone(&state);
            thread::spawn(move || {
                if *request.method() == Method::Options {
                    let mut resp = Response::empty(204);
                    for h in cors_headers() {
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
                    let _ = request.as_reader().read_to_string(&mut body_str);
                }
                let body_json: Value = serde_json::from_str(&body_str).unwrap_or(json!({}));

                if path == "/api/health" && method == Method::Get {
                    let (info, _) = build_workspace_info(&state);
                    let _ = request.respond(json_response(200, json!({ "ok": true, "workspace": info })));
                } else if path == "/api/workspace" && method == Method::Get {
                    let (info, tree) = build_workspace_info(&state);
                    let _ = request.respond(json_response(
                        200,
                        json!({
                            "info": info,
                            "tree": tree
                        }),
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
                        ));
                        return;
                    }
                    *state.workspace_root.lock().unwrap() = Some(target);
                    let (info, tree) = build_workspace_info(&state);
                    let _ = request.respond(json_response(200, json!({ "info": info, "tree": tree })));
                } else if path == "/api/workspace/file" && method == Method::Get {
                    let rel = query.get("path").cloned().unwrap_or_default();
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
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
                            ));
                        }
                        _ => {
                            let _ = request.respond(json_response(
                                404,
                                json!({ "error": format!("File not found: {rel}") }),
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
                        ));
                        return;
                    };
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
                        ));
                        return;
                    };
                    match resolve_confined_path(&root, rel) {
                        Ok(full) => {
                            if let Some(parent) = full.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            if let Err(e) = fs::write(&full, content_str) {
                                let _ = request.respond(json_response(400, json!({ "error": e.to_string() })));
                                return;
                            }
                            let size = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
                            let (_, tree) = build_workspace_info(&state);
                            let _ = request.respond(json_response(
                                200,
                                json!({ "saved": { "path": rel, "size": size }, "tree": tree }),
                            ));
                        }
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e })));
                        }
                    }
                } else if path == "/api/workspace/file" && method == Method::Delete {
                    let rel = query.get("path").cloned().unwrap_or_default();
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "No project workspace folder is currently open." }),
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
                            let _ = request.respond(json_response(200, json!({ "ok": true, "tree": tree })));
                        }
                        _ => {
                            let _ = request.respond(json_response(
                                400,
                                json!({ "error": format!("Failed to delete: {rel}") }),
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
                    ));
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
                    let _ = request.respond(json_response(200, json!(stats)));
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
                            let _ = request.respond(json_response(400, json!({ "error": e })));
                            return;
                        }
                    };
                    let maybe_root = state.workspace_root.lock().unwrap().clone();
                    let Some(root) = maybe_root else {
                        let _ = request.respond(json_response(
                            400,
                            json!({ "error": "Open a project folder before indexing vectors." }),
                        ));
                        return;
                    };
                    match index_workspace_vectors(&root, &clean_url, model) {
                        Ok(stats) => {
                            let _ = request.respond(json_response(200, json!(stats)));
                        }
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e })));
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
                        ));
                        return;
                    };
                    if q.is_empty() {
                        let stats = get_vector_stats(&root, model);
                        let _ = request.respond(json_response(
                            200,
                            json!({ "hits": [], "stats": stats }),
                        ));
                        return;
                    }
                    let clean_url = match validate_local_ollama_url(raw_url) {
                        Ok(u) => u,
                        Err(e) => {
                            let _ = request.respond(json_response(400, json!({ "error": e })));
                            return;
                        }
                    };
                    let (hits, stats) = query_vectors(&root, q, &clean_url, model, limit);
                    let _ = request.respond(json_response(
                        200,
                        json!({ "hits": hits, "stats": stats }),
                    ));
                } else if path == "/api/ollama/status" && method == Method::Get {
                    let raw_url = query
                        .get("url")
                        .cloned()
                        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
                    let status = check_ollama_status(&raw_url);
                    let _ = request.respond(json_response(200, status));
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
                    let _ = request.respond(json_response(200, result));
                } else if path == "/api/agent/stream" && method == Method::Post {
                    let (tx, rx) = mpsc::channel();
                    let root_opt = state.workspace_root.lock().unwrap().clone();
                    thread::spawn(move || run_agent_stream(root_opt, body_json, tx));

                    let mut headers = vec![
                        Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream; charset=utf-8"[..]).unwrap(),
                        Header::from_bytes(&b"Cache-Control"[..], &b"no-cache, no-transform"[..]).unwrap(),
                        Header::from_bytes(&b"Connection"[..], &b"keep-alive"[..]).unwrap(),
                    ];
                    headers.extend(cors_headers());
                    let reader = SseStreamReader {
                        receiver: rx,
                        current_buffer: io::Cursor::new(Vec::new()),
                    };
                    let resp = Response::new(StatusCode(200), headers, reader, None, None);
                    let _ = request.respond(resp);
                } else if path == "/api/app/update-check" && method == Method::Get {
                    let repo = query
                        .get("repo")
                        .cloned()
                        .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string());
                    let info = check_app_update(&repo);
                    let _ = request.respond(json_response(200, info));
                } else if path == "/api/app/update-install" && method == Method::Post {
                    let url = body_json
                        .get("downloadUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    match install_app_update(url) {
                        Ok(res) => {
                            let _ = request.respond(json_response(200, res));
                        }
                        Err(err) => {
                            let _ = request.respond(json_response(400, json!({ "error": err })));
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
                    let _ = request.respond(json_response(404, json!({ "error": "Not found" })));
                }
            });
        }
    });

    base_url
}
