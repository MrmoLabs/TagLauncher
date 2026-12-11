// ============================================================================
// components/preview/VideoPreviewBody.tsx — 影：16:9 播放框是主体
// ============================================================================
// 有片源用 <video controls>；WebView 放不出来的容器（mkv / avi / rmvb 等）先经
// 后端 ffmpeg 转成缓存 mp4 再播，转换期间显示进度。仍失败时用中性灰底 + 说明文字，
// 打开动作统一收到底栏主按钮。
// ============================================================================

import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { LoaderCircle, VideoOff } from "lucide-react";
import { formatBytes } from "../../lib/itemQuery";
import * as db from "../../lib/db";
import type { ObjectPreviewFileInfo } from "../../lib/db";
import type { ItemWithTags } from "../../types";
import { PreviewMetaFootnote } from "./PreviewMetaFootnote";
import { PreviewTagPills } from "./PreviewTagPills";
import { formatClock, formatLocalDateTime, formatPixelSize, toAssetUrl } from "./previewFormat";

/** WebView2 一定放不出来的容器：直接转码，避免先闪一次「无法预览」。 */
const TRANSCODE_FIRST_EXTENSIONS = new Set([
  "mkv", "avi", "rmvb", "rm", "wmv", "flv", "asf", "divx", "vob",
  "mts", "m2ts", "mpg", "mpeg", "mpe", "m2v", "3gp", "3g2", "f4v", "mxf",
]);

/** 转码进度事件名（与 Rust `video_preview_service::PROGRESS_EVENT` 一致）。 */
const PROGRESS_EVENT = "video-preview-progress";

type Phase = "native" | "converting" | "converted" | "failed";

function fileExtension(path: string): string {
  const normalised = path.replace(/\\/g, "/");
  const name = normalised.slice(normalised.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function mediaErrorText(video: HTMLVideoElement | null): string {
  const err = video?.error;
  if (!err) return "";
  const labels: Record<number, string> = { 1: "加载被中断", 2: "网络错误", 3: "解码失败", 4: "格式不支持" };
  const label = labels[err.code] ?? "未知错误";
  return err.message ? `错误码 ${err.code}（${label}）：${err.message}` : `错误码 ${err.code}（${label}）`;
}

export function VideoPreviewBody({
  item,
  info,
  posterUrl,
  onTagSelect,
}: {
  item: ItemWithTags;
  info: ObjectPreviewFileInfo | null;
  posterUrl: string | null;
  onTagSelect: (tagId: number) => void;
}) {
  const needsTranscode = TRANSCODE_FIRST_EXTENSIONS.has(fileExtension(item.path));
  const [phase, setPhase] = useState<Phase>(needsTranscode ? "converting" : "native");
  const [src, setSrc] = useState<string | null>(() => (needsTranscode ? null : toAssetUrl(item.path)));
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [resolution, setResolution] = useState<string | null>(null);
  // mp4 解不了（如系统缺 H.264 解码器）时自动再试一次 WebM（VP8/Opus，Chromium 自带软解）
  const [attempt, setAttempt] = useState<"mp4" | "webm">("mp4");

  // 转码：带上进度事件订阅，结束后把缓存文件交给 <video>
  useEffect(() => {
    if (phase !== "converting") return;
    let cancelled = false;

    const unlisten = listen<{ path: string; ratio: number | null }>(PROGRESS_EVENT, (event) => {
      if (cancelled) return;
      if (event.payload?.path !== item.path) return;
      setProgress(event.payload.ratio ?? null);
    }).catch(() => null);

    void (async () => {
      try {
        const result = await db.prepareVideoPreview(item.path, attempt);
        if (cancelled) return;
        const url = toAssetUrl(result.path);
        if (!url) throw new Error("无法生成可播放地址");
        setSrc(url);
        setPhase("converted");
        setProgress(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setPhase("failed");
        setProgress(null);
      }
    })();

    return () => {
      cancelled = true;
      void unlisten.then((off) => off?.()).catch(() => {});
    };
  }, [phase, item.path, attempt]);

  const failed = phase === "failed";

  return (
    <div>
      <div className="preview-video-stage" data-failed={failed ? "" : undefined}>
        {src && (
          <video
            controls
            preload="metadata"
            src={src}
            poster={posterUrl ?? undefined}
            className={failed || !ready ? "hidden" : "h-full w-full object-contain"}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
              const label = formatPixelSize(el.videoWidth, el.videoHeight);
              if (label) setResolution(label);
              setReady(true);
            }}
            onError={(event) => {
              const detail = mediaErrorText(event.currentTarget);
              console.error("[preview] video error", { src, phase, attempt, detail });
              // 原文件直接播失败 → 自动转码一次
              if (phase === "native") {
                setSrc(null);
                setReady(false);
                setPhase("converting");
                return;
              }
              // mp4 转码结果解不了 → 再试 WebM（覆盖系统缺 H.264 解码器的机器）
              if (attempt === "mp4") {
                setSrc(null);
                setReady(false);
                setAttempt("webm");
                setPhase("converting");
                return;
              }
              setError(
                `转码后的文件仍无法播放${detail ? `（${detail}）` : ""}，可用底栏「打开」调用外部播放器`,
              );
              setPhase("failed");
            }}
          />
        )}
        {phase === "converting" && <ConvertingChrome progress={progress} compat={attempt === "webm"} />}
        {failed && <VideoFailChrome message={error} />}
      </div>
      <div className="preview-body-pad space-y-2">
        <PreviewMetaFootnote
          parts={[
            duration != null ? formatClock(duration) : null,
            resolution,
            info?.size != null ? formatBytes(info.size) : null,
            info?.modified_at_secs ? formatLocalDateTime(info.modified_at_secs) : null,
          ]}
        />
        <PreviewTagPills tags={item.tags} onTagSelect={onTagSelect} />
      </div>
    </div>
  );
}

function ConvertingChrome({ progress, compat }: { progress: number | null; compat: boolean }) {
  return (
    <div className="preview-video-fail items-center justify-center gap-3 px-6 text-center" role="status">
      <LoaderCircle
        size={34}
        strokeWidth={1.6}
        aria-hidden="true"
        className="animate-spin text-[var(--accent-primary)]"
      />
      <p className="preview-video-fail-hint text-sm">
        {compat ? "正在转码为兼容格式" : "正在转码以便在应用内播放"}
        {progress != null ? `… ${Math.round(progress * 100)}%` : "…"}
      </p>
      <p className="text-[length:calc(12px*var(--ui-font-scale,1))] text-[color-mix(in_srgb,var(--bg-elevated)_70%,transparent)]">
        首次播放需要等待；同一文件再次预览会直接用缓存
      </p>
    </div>
  );
}

function VideoFailChrome({ message }: { message?: string | null }) {
  return (
    <div className="preview-video-fail items-center justify-center gap-3 px-6 text-center">
      <VideoOff
        size={40}
        strokeWidth={1.5}
        aria-hidden="true"
        className="text-[color-mix(in_srgb,var(--bg-elevated)_78%,transparent)]"
      />
      <p className="preview-video-fail-hint text-sm">
        {message ?? "无法在应用内预览该格式，可用底栏「打开」调用外部播放器"}
      </p>
    </div>
  );
}
