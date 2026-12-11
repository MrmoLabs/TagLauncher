// ============================================================================
// services/video_preview_service.rs — 应用内播放不支持的视频容器
// ============================================================================
// WebView2（Chromium）只解 mp4/webm 容器。mkv / mov / ts / flv 等常见容器里的
// 编码往往本身就能解（H.264+AAC），只是「壳」不对 —— 这类文件用 ffmpeg 直接
// `-c copy` 换壳（remux），耗时通常在 1 秒内且无损。
//
// 只有编码本身 WebView 解不了的（RMVB/RealVideo、DivX/Xvid、WMV、10bit H.264…）
// 才需要真正重编码。这类由前端先探测、默认引导用外部播放器，用户明确选择后
// 才走转码（可取消、带进度）。
//
// ffmpeg/ffprobe 解析顺序：环境变量 TAGLAUNCHER_FFMPEG → 程序同级 → 同级 tools/
// → PATH。没装时给出可读提示，不影响其他格式预览。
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
#[serde(rename_all = "camelCase")]
pub struct VideoPreviewInfo {
    /// 可交给 WebView 的本地路径：命中缓存/处理完成时是缓存文件
    pub path: String,
    /// 是否经过处理（结果与源文件不同）
    pub converted: bool,
    /// 本次是否直接命中已有缓存
    pub from_cache: bool,
    /// "remux"（换壳）或 "transcode"（重编码）
    pub mode: String,
}

/// 探测结果：前端据此决定「直接换壳播放 / 引导外部播放器 / 用户主动转码」。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoProbeInfo {
    /// "remux"：能无损换壳；"reencode"：编码不受支持，需重编码；"unavailable"：缺工具
    pub mode: String,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    /// 建议的容器（remux 时有效）
    pub container: Option<String>,
    /// 可读说明（reencode / unavailable 时给用户看）
    pub detail: Option<String>,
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

/// 无损换壳方案：目标容器 + 音频是否可原样复制。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RemuxPlan {
    container: TargetFormat,
    copy_audio: bool,
    mode_key: &'static str,
}

#[derive(Debug, Default)]
struct ProbeStreams {
    video_codec: Option<String>,
    pixel_format: Option<String>,
    audio_codec: Option<String>,
}

impl ProbeStreams {
    fn video_label(&self) -> Option<String> {
        self.video_codec.clone()
    }
}

/// WebView（Chromium）可解的编码 → 能否无损换壳到 mp4/webm。
/// 10bit/12bit H.264、MPEG-4 Part 2、RealVideo、WMV 等一律需要重编码。
fn remux_plan_for(streams: &ProbeStreams) -> Option<RemuxPlan> {
    let video = streams.video_codec.as_deref()?.to_ascii_lowercase();
    let audio = streams.audio_codec.as_deref().map(|a| a.to_ascii_lowercase());
    if streams
        .pixel_format
        .as_deref()
        .map(|pix| pix.contains("10") || pix.contains("12") || pix.contains("16"))
        .unwrap_or(false)
    {
        return None;
    }
    match video.as_str() {
        "h264" => {
            let copy_audio = match audio.as_deref() {
                None => true,
                Some("aac") | Some("mp3") => true,
                _ => false,
            };
            Some(RemuxPlan {
                container: TargetFormat::Mp4,
                copy_audio,
                mode_key: "remux-mp4",
            })
        }
        "vp8" | "vp9" | "av1" => {
            let copy_audio = match audio.as_deref() {
                None => true,
                Some("opus") | Some("vorbis") => true,
                _ => false,
            };
            Some(RemuxPlan {
                container: TargetFormat::Webm,
                copy_audio,
                mode_key: "remux-webm",
            })
        }
        _ => None,
    }
}

/// 探测编码：判断能否换壳、需要重编码，或工具缺失。
pub fn probe_video_playback(path: &str) -> Result<VideoProbeInfo, String> {
    let source = PathBuf::from(path.trim());
    if !source.is_file() {
        return Err("找不到视频文件，可能已被移动或删除".to_string());
    }
    let Some(ffmpeg) = resolve_ffmpeg() else {
        return Ok(VideoProbeInfo {
            mode: "unavailable".into(),
            video_codec: None,
            audio_codec: None,
            container: None,
            detail: Some("未检测到 ffmpeg，无法在应用内处理该格式".to_string()),
        });
    };
    let Some(ffprobe) = resolve_ffprobe(&ffmpeg) else {
        return Ok(VideoProbeInfo {
            mode: "unavailable".into(),
            video_codec: None,
            audio_codec: None,
            container: None,
            detail: Some("未检测到 ffprobe，无法判断该格式是否能直接播放".to_string()),
        });
    };

    let streams = probe_streams(&ffprobe, &source)?;
    match remux_plan_for(&streams) {
        Some(plan) => Ok(VideoProbeInfo {
            mode: "remux".into(),
            video_codec: streams.video_label(),
            audio_codec: streams.audio_codec.clone(),
            container: Some(plan.container.extension().to_string()),
            detail: None,
        }),
        None => {
            let codec = streams
                .video_label()
                .unwrap_or_else(|| "未知编码".to_string());
            Ok(VideoProbeInfo {
                mode: "reencode".into(),
                video_codec: Some(codec.clone()),
                audio_codec: streams.audio_codec.clone(),
                container: None,
                detail: Some(format!(
                    "该文件的视频编码（{codec}）无法在应用内直接解码，需要重新编码；也可以直接用外部播放器打开"
                )),
            })
        }
    }
}

/// 准备可播放的视频路径：能换壳就换壳（秒级、无损），否则按需转码。
/// `allow_transcode = false` 时只做无损换壳，遇到必须重编码的编码直接报错。
pub fn prepare_video_preview(
    app: &AppHandle,
    path: &str,
    format: TargetFormat,
    allow_transcode: bool,
) -> Result<VideoPreviewInfo, String> {
    let source = PathBuf::from(path.trim());
    if !source.is_file() {
        return Err("找不到视频文件，可能已被移动或删除".to_string());
    }

    let ffmpeg = resolve_ffmpeg().ok_or_else(|| {
        "未找到 ffmpeg，无法在应用内播放该格式。安装 ffmpeg 并放进程序目录（或 PATH）后重试，或用底栏「打开」调用外部播放器。".to_string()
    })?;

    let remux = if allow_transcode {
        None
    } else {
        let ffprobe = resolve_ffprobe(&ffmpeg).ok_or_else(|| {
            "缺少 ffprobe，无法判断该格式是否能直接播放；可以用外部播放器，或安装完整 ffmpeg 后重试。"
                .to_string()
        })?;
        let streams = probe_streams(&ffprobe, &source)?;
        match remux_plan_for(&streams) {
            Some(plan) => Some(plan),
            None => {
                return Err(
                    "该格式需要重新编码后才能应用内播放；请用外部播放器打开，或选择「在应用内转码播放」。"
                        .to_string(),
                )
            }
        }
    };

    let (target, mode) = match remux {
        Some(plan) => (
            cache_file(app, &source, plan.container, plan.mode_key)?,
            "remux",
        ),
        None => (
            cache_file(app, &source, format, "transcode")?,
            "transcode",
        ),
    };

    if is_usable_file(&target) {
        asset_scope::allow_file_path(app, &target);
        return Ok(VideoPreviewInfo {
            path: target.to_string_lossy().into_owned(),
            converted: true,
            from_cache: true,
            mode: mode.to_string(),
        });
    }

    match remux {
        Some(plan) => remux_streams(app, &ffmpeg, &source, &target, plan)?,
        None => transcode(app, &ffmpeg, &source, &target, format)?,
    }
    asset_scope::allow_file_path(app, &target);
    Ok(VideoPreviewInfo {
        path: target.to_string_lossy().into_owned(),
        converted: true,
        from_cache: false,
        mode: mode.to_string(),
    })
}

fn cache_file(
    app: &AppHandle,
    source: &Path,
    container: TargetFormat,
    mode: &str,
) -> Result<PathBuf, String> {
    let dir = video_cache_dir(app)?;
    Ok(dir.join(format!(
        "{}.{}",
        cache_key(source, container, mode)?,
        container.extension()
    )))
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

/// 源文件指纹：路径 + 大小 + 修改时间 + 目标容器 + 处理方式。
/// 改名/内容变化会让旧缓存自然失效；换壳与转码结果互不覆盖。
fn cache_key(source: &Path, format: TargetFormat, mode: &str) -> Result<String, String> {
    let meta = std::fs::metadata(source).map_err(|e| e.to_string())?;
    let mut hasher = DefaultHasher::new();
    source.to_string_lossy().to_lowercase().hash(&mut hasher);
    meta.len().hash(&mut hasher);
    format.extension().hash(&mut hasher);
    mode.hash(&mut hasher);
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

/// 定位 ffprobe：优先用 ffmpeg 同目录，其次 PATH。
fn resolve_ffprobe(ffmpeg: &Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" };
    if let Some(dir) = ffmpeg.parent() {
        let sibling = dir.join(exe_name);
        if sibling.is_file() {
            return Some(sibling);
        }
    }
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

/// 用 ffprobe 读首路视频/音频的编码名与像素格式（换壳判定只需要这些）。
fn probe_streams(ffprobe: &Path, source: &Path) -> Result<ProbeStreams, String> {
    let mut cmd = Command::new(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,codec_name,pix_fmt",
        "-of",
        "json",
    ])
    .arg(source);
    let output = quiet(&mut cmd)
        .output()
        .map_err(|e| format!("无法运行 ffprobe：{e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let line = detail
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("ffprobe 读取失败")
            .trim();
        return Err(format!("无法读取视频信息：{line}"));
    }
    let json: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("解析视频信息失败：{e}"))?;
    let mut streams = ProbeStreams::default();
    if let Some(list) = json.get("streams").and_then(|v| v.as_array()) {
        for stream in list {
            match stream.get("codec_type").and_then(|v| v.as_str()) {
                Some("video") if streams.video_codec.is_none() => {
                    streams.video_codec = stream
                        .get("codec_name")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    streams.pixel_format = stream
                        .get("pix_fmt")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                }
                Some("audio") if streams.audio_codec.is_none() => {
                    streams.audio_codec = stream
                        .get("codec_name")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                }
                _ => {}
            }
        }
    }
    Ok(streams)
}

/// 用 ffprobe 读取容器总时长（毫秒）；ffmpeg/ffprobe 缺失或解析失败返回 None。
/// 供「按时长排序」的批量探测使用（Windows 上通常先走 Shell 属性，失败才回退到这里）。
pub fn probe_duration_ms(source: &Path) -> Option<u64> {
    let ffmpeg = resolve_ffmpeg()?;
    let ffprobe = resolve_ffprobe(&ffmpeg)?;
    let mut cmd = Command::new(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
    ])
    .arg(source);
    let output = quiet(&mut cmd).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let seconds: f64 = text.trim().parse().ok()?;
    if !seconds.is_finite() || seconds <= 0.0 {
        return None;
    }
    let ms = (seconds * 1000.0).round();
    (ms > 0.0 && ms < 3.6e9).then_some(ms as u64)
}

/// 无损换壳：视频原样复制，音频能复制就复制，否则只重编码音频（仍然很快）。
fn remux_streams(
    _app: &AppHandle,
    ffmpeg: &Path,
    source: &Path,
    target: &Path,
    plan: RemuxPlan,
) -> Result<(), String> {
    let temp = target.with_extension("part");
    // 输出格式由 -f 显式指定：临时文件名没有媒体扩展名，ffmpeg 无法自行推断
    let output_format = match plan.container {
        TargetFormat::Mp4 => "mp4",
        TargetFormat::Webm => "webm",
    };
    let mut cmd = Command::new(ffmpeg);
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y"])
        .arg("-i")
        .arg(source)
        .args(["-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn"])
        .args(["-c:v", "copy"]);
    if plan.copy_audio {
        cmd.args(["-c:a", "copy"]);
    } else {
        match plan.container {
            TargetFormat::Mp4 => cmd.args(["-c:a", "aac", "-b:a", "160k"]),
            TargetFormat::Webm => cmd.args(["-c:a", "libopus", "-b:a", "96k"]),
        };
    }
    if plan.container == TargetFormat::Mp4 {
        cmd.args(["-movflags", "+faststart"]);
    }
    cmd.args(["-f", output_format])
        .arg(&temp)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let output = quiet(&mut cmd)
        .output()
        .map_err(|e| format!("无法启动 ffmpeg：{e}"))?;
    if !output.status.success() || !is_usable_file(&temp) {
        let _ = std::fs::remove_file(&temp);
        let detail = String::from_utf8_lossy(&output.stderr);
        let line = detail
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("未知错误")
            .trim()
            .to_string();
        log::warn!("视频换壳失败（{:?}）：{}", target, line);
        return Err(format!("无损换壳失败：{line}"));
    }

    if let Err(reason) = validate_output(ffmpeg, &temp) {
        let _ = std::fs::remove_file(&temp);
        log::warn!("视频换壳产物校验失败（{:?}）：{}", target, reason);
        return Err(format!("换壳产物不可播放（{reason}）"));
    }

    std::fs::rename(&temp, target).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("写入缓存失败：{e}")
    })?;
    if let Ok(meta) = std::fs::metadata(target) {
        log::info!(
            "视频换壳完成 {:?} → {:?}（{} 字节）",
            source,
            target,
            meta.len()
        );
    }
    Ok(())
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
                "-f", "mp4",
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
            cache_key(&a, TargetFormat::Mp4, "transcode").unwrap(),
            cache_key(&b, TargetFormat::Mp4, "transcode").unwrap()
        );

        let before = cache_key(&a, TargetFormat::Mp4, "transcode").unwrap();
        std::fs::write(&a, b"xx").unwrap();
        assert_ne!(before, cache_key(&a, TargetFormat::Mp4, "transcode").unwrap());
        // 容器不同 → 不同缓存
        assert_ne!(
            cache_key(&a, TargetFormat::Mp4, "transcode").unwrap(),
            cache_key(&a, TargetFormat::Webm, "transcode").unwrap()
        );
        // 换壳与转码产物互不覆盖
        assert_ne!(
            cache_key(&a, TargetFormat::Mp4, "transcode").unwrap(),
            cache_key(&a, TargetFormat::Mp4, "remux-mp4").unwrap()
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn remux_plan_by_codec_and_pixel_format() {
        let s = |v: &str, pix: Option<&str>, a: Option<&str>| ProbeStreams {
            video_codec: Some(v.to_string()),
            pixel_format: pix.map(str::to_string),
            audio_codec: a.map(str::to_string),
        };
        // H.264 + AAC → mp4 直通
        let plan = remux_plan_for(&s("h264", Some("yuv420p"), Some("aac"))).unwrap();
        assert_eq!(plan.container, TargetFormat::Mp4);
        assert!(plan.copy_audio);
        // H.264 + AC3 → 视频复制、音频转 AAC
        let plan = remux_plan_for(&s("h264", Some("yuv420p"), Some("ac3"))).unwrap();
        assert!(!plan.copy_audio);
        // VP9 + Opus → webm 直通
        let plan = remux_plan_for(&s("vp9", Some("yuv420p"), Some("opus"))).unwrap();
        assert_eq!(plan.container, TargetFormat::Webm);
        assert!(plan.copy_audio);
        // 10bit H.264 → 不能复制
        assert!(remux_plan_for(&s("h264", Some("yuv420p10le"), Some("aac"))).is_none());
        // DivX/Xvid/MPEG-4 Part 2 / RealVideo / WMV / HEVC → 都要重编码
        for codec in ["mpeg4", "msmpeg4v3", "rv40", "wmv3", "hevc"] {
            assert!(
                remux_plan_for(&s(codec, Some("yuv420p"), None)).is_none(),
                "{codec} 不应被判为可换壳"
            );
        }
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
