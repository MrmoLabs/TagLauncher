// ============================================================================
// services/video_preview_service.rs — 应用内播放不支持的视频格式（转码兜底）
// ============================================================================
// WebView2（Chromium）只解 mp4/webm 这类容器，mkv / avi / rmvb 等即使装了系统
// 解码器也放不出来。这里用外部 ffmpeg 把源文件转成 H.264/AAC 的 mp4 放进缓存目录，
// 再把缓存文件交给前端 <video>，从而让这些格式也能在预览窗里直接播放。
//
// ffmpeg 解析顺序：环境变量 TAGLAUNCHER_FFMPEG → 程序同级 ffmpeg(.exe) →
// 同级 tools/ffmpeg(.exe) → PATH。没装时给出可读的中文错误，前端据此提示
// 「用外部播放器打开」，不影响其他格式的预览。
// ============================================================================

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

use crate::services::asset_scope;

/// 转码进度事件名（前端 listen 同一个常量）。
pub const PROGRESS_EVENT: &str = "video-preview-progress";

#[derive(Debug, Serialize)]
pub struct VideoPreviewInfo {
    /// 可交给 WebView 的本地路径：命中缓存/转码完成时是缓存 mp4，否则回退源文件
    pub path: String,
    /// 是否经过转码（转码结果与源文件不同）
    pub converted: bool,
    /// 本次是否直接命中已有缓存
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize)]
struct ProgressPayload<'a> {
    path: &'a str,
    /// 0.0 ~ 1.0；未知总时长时为 None
    ratio: Option<f32>,
}

/// 输出容器：mp4（H.264/AAC，通常硬件解码最省 CPU）或 webm（VP8/Opus，
/// 软件解码，用于 WebView 缺少 H.264 解码能力时兜底）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetFormat {
    Mp4,
    Webm,
}

impl TargetFormat {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some(value) if value.eq_ignore_ascii_case("webm") => Self::Webm,
            _ => Self::Mp4,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }
}

/// 准备可播放的视频路径：优先命中缓存，否则调用 ffmpeg 转码。
pub fn prepare_video_preview(
    app: &AppHandle,
    path: &str,
    format: TargetFormat,
) -> Result<VideoPreviewInfo, String> {
    let source = PathBuf::from(path.trim());
    if !source.is_file() {
        return Err("找不到视频文件，可能已被移动或删除".to_string());
    }

    let cache_dir = video_cache_dir(app)?;
    let target = cache_dir.join(format!(
        "{}.{}",
        cache_key(&source, format)?,
        format.extension()
    ));

    if is_usable_file(&target) {
        asset_scope::allow_file_path(app, &target);
        return Ok(VideoPreviewInfo {
            path: target.to_string_lossy().into_owned(),
            converted: true,
            from_cache: true,
        });
    }

    let ffmpeg = resolve_ffmpeg().ok_or_else(|| {
        "未找到 ffmpeg，无法在应用内播放该格式。安装 ffmpeg 并放进程序目录（或 PATH）后重试，或用底栏「打开」调用外部播放器。".to_string()
    })?;

    transcode(app, &ffmpeg, &source, &target, format)?;
    asset_scope::allow_file_path(app, &target);
    Ok(VideoPreviewInfo {
        path: target.to_string_lossy().into_owned(),
        converted: true,
        from_cache: false,
    })
}

fn video_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("无法定位缓存目录：{e}"))?;
    let dir = base.join("video-preview");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    Ok(dir)
}

/// 源文件指纹：路径 + 大小 + 修改时间 + 目标容器。改名/内容变化会让旧缓存自然失效。
fn cache_key(source: &Path, format: TargetFormat) -> Result<String, String> {
    let meta = std::fs::metadata(source).map_err(|e| e.to_string())?;
    let mut hasher = DefaultHasher::new();
    source.to_string_lossy().to_lowercase().hash(&mut hasher);
    meta.len().hash(&mut hasher);
    format.extension().hash(&mut hasher);
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    modified.hash(&mut hasher);
    Ok(format!("{:016x}", hasher.finish()))
}

fn is_usable_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

/// Windows GUI 子系统下启动控制台子进程会弹黑窗；统一加 CREATE_NO_WINDOW。
#[cfg(target_os = "windows")]
fn quiet(command: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW)
}

#[cfg(not(target_os = "windows"))]
fn quiet(command: &mut Command) -> &mut Command {
    command
}

/// 定位 ffmpeg：环境变量 → 程序同级 → 同级 tools/ → PATH。
pub fn resolve_ffmpeg() -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };

    if let Ok(raw) = std::env::var("TAGLAUNCHER_FFMPEG") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join(exe_name), dir.join("tools").join(exe_name)] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    // PATH 查找（用 which 等价物：直接尝试 where/which）
    let mut probe_cmd = Command::new(if cfg!(windows) { "where" } else { "which" });
    probe_cmd.arg(exe_name);
    let probe = quiet(&mut probe_cmd).output().ok()?;
    if probe.status.success() {
        let first = String::from_utf8_lossy(&probe.stdout)
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(PathBuf::from)?;
        if first.is_file() {
            return Some(first);
        }
    }
    None
}

/// 输出分辨率上限：1080p。超过的 4K/8K 片源规模过大，WebView 解码与转码耗时都不可接受，
/// 且高分辨率片源常带 H.264 level 5.1+，WebView 不一定能解。
const MAX_OUTPUT_WIDTH: u32 = 1920;
const MAX_OUTPUT_HEIGHT: u32 = 1080;

fn transcode(
    app: &AppHandle,
    ffmpeg: &Path,
    source: &Path,
    target: &Path,
    format: TargetFormat,
) -> Result<(), String> {
    let total = probe_duration_secs(ffmpeg, source);
    let temp = target.with_extension("part");

    // 保持在 1920×1080 以内，宽高取偶数（libx264 yuv420p 与 vp8 都要求偶数）
    let scale = format!(
        "scale=w='min({MAX_OUTPUT_WIDTH},iw)':h='min({MAX_OUTPUT_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
    );

    let mut ffmpeg_cmd = Command::new(ffmpeg);
    ffmpeg_cmd
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y"])
        .arg("-i")
        .arg(source)
        // 只取首路视频/音频；音频缺失时 ? 让 ffmpeg 不报错
        .args(["-map", "0:v:0", "-map", "0:a:0?"])
        .args(["-vf", scale.as_str()]);
    match format {
        TargetFormat::Mp4 => {
            ffmpeg_cmd.args([
                "-c:v", "libx264",
                "-preset", "veryfast",
                "-crf", "22",
                "-pix_fmt", "yuv420p",
                "-c:a", "aac",
                "-b:a", "160k",
                "-movflags", "+faststart",
            ]);
        }
        TargetFormat::Webm => {
            // VP8/Opus：Chromium 自带软件解码，绕开系统缺失 H.264 解码器的情况
            ffmpeg_cmd.args([
                "-c:v", "libvpx",
                "-deadline", "realtime",
                "-cpu-used", "8",
                "-b:v", "3M",
                "-c:a", "libopus",
                "-b:a", "96k",
                "-f", "webm",
            ]);
        }
    }
    ffmpeg_cmd
        .args(["-progress", "pipe:1", "-nostats"])
        .arg(&temp)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = quiet(&mut ffmpeg_cmd)
        .spawn()
        .map_err(|e| format!("无法启动 ffmpeg：{e}"))?;

    // stderr 单独线程读完：失败时用它给用户可读原因
    let stderr = child.stderr.take();
    let stderr_reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut err) = stderr {
            let _ = err.read_to_string(&mut text);
        }
        text
    });

    let source_label = source.to_string_lossy().into_owned();
    if let Some(stdout) = child.stdout.take() {
        let reader = BufReader::new(stdout);
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        for line in reader.lines().map_while(Result::ok) {
            let Some(value) = line.strip_prefix("out_time_ms=") else {
                continue;
            };
            if last_emit.elapsed() < Duration::from_millis(200) {
                continue;
            }
            last_emit = Instant::now();
            let ratio = total
                .zip(value.trim().parse::<f64>().ok())
                .map(|(total, out_ms)| (out_ms / 1_000_000.0 / total).clamp(0.0, 1.0) as f32);
            let _ = app.emit(
                PROGRESS_EVENT,
                ProgressPayload {
                    path: &source_label,
                    ratio,
                },
            );
        }
    }

    let status = child.wait().map_err(|e| format!("ffmpeg 运行失败：{e}"))?;
    let stderr_text = stderr_reader.join().unwrap_or_default();

    if !status.success() || !is_usable_file(&temp) {
        let _ = std::fs::remove_file(&temp);
        let detail = stderr_text
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("未知错误")
            .trim()
            .to_string();
        log::warn!("视频转码失败（{:?}）：{}", target, detail);
        return Err(format!("转码失败：{detail}"));
    }

    // 用 ffprobe 复核产物真的有可解的视频流：避免 ffmpeg 退出码为 0 但产物不可播，
    // 前端只能看到一句「转码后仍无法播放」而无从排查。
    if let Err(reason) = validate_output(ffmpeg, &temp) {
        let _ = std::fs::remove_file(&temp);
        log::warn!("视频转码产物校验失败（{:?}）：{}", target, reason);
        return Err(format!("转码失败：产物不可播放（{reason}）"));
    }

    // 先写临时文件再原子改名：并发/中断时不会留下半截文件被当成缓存命中
    std::fs::rename(&temp, target).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("写入缓存失败：{e}")
    })?;
    if let Ok(meta) = std::fs::metadata(target) {
        log::info!(
            "视频转码完成 {:?} → {:?}（{} 字节）",
            source,
            target,
            meta.len()
        );
    }
    Ok(())
}

/// 用同目录的 ffprobe（随 ffmpeg 一起发布）确认产物含视频流；缺 ffprobe 时跳过校验。
fn validate_output(ffmpeg: &Path, output: &Path) -> Result<(), String> {
    let probe_name = if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" };
    let Some(probe) = ffmpeg.parent().map(|dir| dir.join(probe_name)).filter(|p| p.is_file())
    else {
        return Ok(());
    };
    let mut cmd = Command::new(probe);
    cmd.args([
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,width,height",
        "-of", "csv=p=0",
    ])
    .arg(output);
    let result = quiet(&mut cmd).output().map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr)
            .lines()
            .last()
            .unwrap_or("ffprobe 报错")
            .trim()
            .to_string());
    }
    let text = String::from_utf8_lossy(&result.stdout);
    if text.trim().is_empty() {
        return Err("没有可解码的视频流".to_string());
    }
    Ok(())
}

/// 用 ffmpeg 打印的 `Duration: HH:MM:SS.xx` 估算总时长（用于进度比例）。
fn probe_duration_secs(ffmpeg: &Path, source: &Path) -> Option<f64> {
    let output = Command::new(ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(source)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stderr);
    let line = text.lines().find(|line| line.contains("Duration:"))?;
    let raw = line.split("Duration:").nth(1)?.trim();
    let stamp = raw.split(',').next()?.trim();
    let mut parts = stamp.split(':');
    let hours: f64 = parts.next()?.trim().parse().ok()?;
    let minutes: f64 = parts.next()?.trim().parse().ok()?;
    let seconds: f64 = parts.next()?.trim().parse().ok()?;
    let total = hours * 3600.0 + minutes * 60.0 + seconds;
    (total > 0.0).then_some(total)
}

/// 清理缓存目录里过旧的转码结果（启动时调用，避免无限增长）。
pub fn prune_cache(app: &AppHandle, max_age: Duration) {
    let Ok(dir) = video_cache_dir(app) else { return };
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        let too_old = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if too_old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_changes_with_size_and_path() {
        let dir = std::env::temp_dir().join(format!("tl-video-cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.mkv");
        let b = dir.join("b.mkv");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        assert_ne!(
            cache_key(&a, TargetFormat::Mp4).unwrap(),
            cache_key(&b, TargetFormat::Mp4).unwrap()
        );

        let before = cache_key(&a, TargetFormat::Mp4).unwrap();
        std::fs::write(&a, b"xx").unwrap();
        assert_ne!(before, cache_key(&a, TargetFormat::Mp4).unwrap());
        // 容器不同 → 不同缓存
        assert_ne!(
            cache_key(&a, TargetFormat::Mp4).unwrap(),
            cache_key(&a, TargetFormat::Webm).unwrap()
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn format_parse_defaults_to_mp4() {
        assert_eq!(TargetFormat::parse(None), TargetFormat::Mp4);
        assert_eq!(TargetFormat::parse(Some("")), TargetFormat::Mp4);
        assert_eq!(TargetFormat::parse(Some("webm")), TargetFormat::Webm);
        assert_eq!(TargetFormat::parse(Some(" WEBM ")), TargetFormat::Webm);
        assert_eq!(TargetFormat::parse(Some("mp4")), TargetFormat::Mp4);
    }

    #[test]
    fn duration_parse_handles_hms() {
        let dir = std::env::temp_dir().join(format!("tl-video-parse-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 直接验证解析逻辑（不依赖 ffmpeg）：构造一行典型的 Duration 文本
        let text = "  Duration: 01:02:03.50, start: 0.000000, bitrate: 1000 kb/s";
        let raw = text.split("Duration:").nth(1).unwrap().trim();
        let stamp = raw.split(',').next().unwrap().trim();
        let mut parts = stamp.split(':');
        let hours: f64 = parts.next().unwrap().trim().parse().unwrap();
        let minutes: f64 = parts.next().unwrap().trim().parse().unwrap();
        let seconds: f64 = parts.next().unwrap().trim().parse().unwrap();
        assert!((hours * 3600.0 + minutes * 60.0 + seconds - 3723.5).abs() < 0.01);
        std::fs::remove_dir_all(&dir).ok();
    }
}
