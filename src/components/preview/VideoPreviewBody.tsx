// ============================================================================
// components/preview/VideoPreviewBody.tsx — 影：16:9 播放框是主体
// ============================================================================
// 流程：探测编码 → 能无损换壳就换壳（秒级）→ 交给 <video>；
// 编码本身解不了的（RMVB/DivX/WMV/10bit…）不自动等待转码，而是给出
// 「用外部播放器打开」（默认）与「在应用内转码播放（较慢）」两个选择。
// ============================================================================

import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ExternalLink, LoaderCircle, VideoOff } from "lucide-react";
import { formatBytes } from "../../lib/itemQuery";
import * as db from "../../lib/db";
import type { ObjectPreviewFileInfo } from "../../lib/db";
import type { ItemWithTags } from "../../types";
import { PreviewMetaFootnote } from "./PreviewMetaFootnote";
import { PreviewTagPills } from "./PreviewTagPills";
import { formatClock, formatLocalDateTime, formatPixelSize, toAssetUrl } from "./previewFormat";

/** WebView2 一定放不出来的容器：先探测，能换壳就换壳。 */
const TRANSCODE_FIRST_EXTENSIONS = new Set([
  "mkv", "avi", "rmvb", "rm", "wmv", "flv", "asf", "divx", "vob",
  "mts", "m2ts", "mpg", "mpeg", "mpe", "m2v", "3gp", "3g2", "f4v", "mxf",
]);

/** 转码进度事件名（与 Rust `video_preview_service::PROGRESS_EVENT` 一致）。 */
const PROGRESS_EVENT = "video-preview-progress";

type Phase = "native" | "probing" | "preparing" | "converted" | "choice" | "failed";
type PreparePlan = "remux" | "transcode";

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
  onOpenExternal,
}: {
  item: ItemWithTags;
  info: ObjectPreviewFileInfo | null;
  posterUrl: string | null;
  onTagSelect: (tagId: number) => void;
  /** 用系统关联程序打开（外部播放器） */
  onOpenExternal: () => void;
}) {
  const needsTranscode = TRANSCODE_FIRST_EXTENSIONS.has(fileExtension(item.path));
  const [phase, setPhase] = useState<Phase>(needsTranscode ? "probing" : "native");
  const [src, setSrc] = useState<string | null>(() => (needsTranscode ? null : toAssetUrl(item.path)));
  const [probe, setProbe] = useState<db.VideoProbeInfo | null>(null);
  const [plan, setPlan] = useState<PreparePlan>("remux");
  const [attempt, setAttempt] = useState<"mp4" | "webm">("mp4");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [resolution, setResolution] = useState<string | null>(null);

  // 1) 探测编码：能换壳就直接换壳，解不了的交给用户选外部播放器或转码
  useEffect(() => {
    if (phase !== "probing") return;
    let cancelled = false;
    void db
      .probeVideoPlayback(item.path)
      .then((result) => {
        if (cancelled) return;
        setProbe(result);
        if (result.mode === "remux") {
          setPlan("remux");
          setPhase("preparing");
        } else {
          setPhase("choice");
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setPhase("choice");
      });
    return () => {
      cancelled = true;
    };
  }, [phase, item.path]);

  // 2) 准备片源：换壳（快）或转码（慢，用户主动选择后）
  useEffect(() => {
    if (phase !== "preparing") return;
    let cancelled = false;

    const unlisten = listen<{ path: string; ratio: number | null }>(PROGRESS_EVENT, (event) => {
      if (cancelled) return;
      if (event.payload?.path !== item.path) return;
      setProgress(event.payload.ratio ?? null);
    }).catch(() => null);

    void (async () => {
      try {
        const result = await db.prepareVideoPreview(
          item.path,
          plan === "transcode" ? attempt : "mp4",
          plan === "transcode",
        );
        if (cancelled) return;
        const url = toAssetUrl(result.path);
        if (!url) throw new Error("无法生成可播放地址");
        setSrc(url);
        setPhase("converted");
        setProgress(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setProgress(null);
        // 换壳失败（少见）也给选择面板；转码失败保持失败态
        setPhase(plan === "remux" ? "choice" : "failed");
      }
    })();

    return () => {
      cancelled = true;
      void unlisten.then((off) => off?.()).catch(() => {});
    };
  }, [phase, item.path, plan, attempt]);

  const startTranscode = () => {
    setError(null);
    setProgress(null);
    setPlan("transcode");
    setAttempt("mp4");
    setPhase("preparing");
  };

  const failed = phase === "failed";
  const choice = phase === "choice";
  const busy = phase === "probing" || phase === "preparing";

  return (
    <div>
      <div className="preview-video-stage" data-failed={failed || choice ? "" : undefined}>
        {src && (
          <video
            controls
            preload="metadata"
            src={src}
            poster={posterUrl ?? undefined}
            className={failed || choice || !ready ? "hidden" : "h-full w-full object-contain"}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
              const label = formatPixelSize(el.videoWidth, el.videoHeight);
              if (label) setResolution(label);
              setReady(true);
            }}
            onError={(event) => {
              const detail = mediaErrorText(event.currentTarget);
              console.error("[preview] video error", { src, phase, plan, attempt, detail });
              // 原文件直接播失败 → 先探测
              if (phase === "native") {
                setSrc(null);
                setReady(false);
                setPhase("probing");
                return;
              }
              // 转码出的 mp4 解不了（系统缺 H.264）→ 再试 WebM
              if (phase === "converted" && plan === "transcode" && attempt === "mp4") {
                setSrc(null);
                setReady(false);
                setAttempt("webm");
                setPhase("preparing");
                return;
              }
              setError(`无法在应用内播放该文件${detail ? `（${detail}）` : ""}`);
              setPhase("choice");
            }}
          />
        )}
        {busy && (
          <BusyChrome
            title={
              phase === "probing"
                ? "正在检查视频格式…"
                : plan === "remux"
                  ? "正在准备播放（无损换装）…"
                  : attempt === "webm"
                    ? "正在转码为兼容格式…"
                    : "正在转码以便在应用内播放…"
            }
            progress={phase === "preparing" && plan === "transcode" ? progress : null}
            hint={
              phase === "probing"
                ? "马上就好"
                : plan === "remux"
                  ? "只更换封装格式，不重新编码，通常 1 秒内完成"
                  : "首次播放需要等待；同一文件再次预览会直接用缓存"
            }
          />
        )}
        {choice && (
          <ChoiceChrome
            probe={probe}
            error={error}
            onOpenExternal={onOpenExternal}
            onTranscode={startTranscode}
          />
        )}
        {failed && <FailChrome message={error} onOpenExternal={onOpenExternal} />}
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

function BusyChrome({
  title,
  hint,
  progress,
}: {
  title: string;
  hint: string;
  progress: number | null;
}) {
  return (
    <div className="preview-video-fail items-center justify-center gap-3 px-6 text-center" role="status">
      <LoaderCircle
        size={32}
        strokeWidth={1.6}
        aria-hidden="true"
        className="animate-spin text-[var(--accent-primary)]"
      />
      <p className="preview-video-fail-hint text-sm">
        {title}
        {progress != null ? ` ${Math.round(progress * 100)}%` : ""}
      </p>
      <p className="text-[length:calc(12px*var(--ui-font-scale,1))] text-[color-mix(in_srgb,var(--bg-elevated)_70%,transparent)]">
        {hint}
      </p>
    </div>
  );
}

function ChoiceChrome({
  probe,
  error,
  onOpenExternal,
  onTranscode,
}: {
  probe: db.VideoProbeInfo | null;
  error: string | null;
  onOpenExternal: () => void;
  onTranscode: () => void;
}) {
  const unavailable = probe?.mode === "unavailable";
  const codec = probe?.videoCodec
    ? `视频编码 ${probe.videoCodec}${probe.audioCodec ? ` / 音频 ${probe.audioCodec}` : ""}`
    : null;
  return (
    <div className="preview-video-fail items-center justify-center gap-2.5 px-6 text-center">
      <VideoOff
        size={34}
        strokeWidth={1.5}
        aria-hidden="true"
        className="text-[color-mix(in_srgb,var(--bg-elevated)_78%,transparent)]"
      />
      <p className="preview-video-fail-hint text-sm">
        {unavailable ? "没有可用的转换工具，无法在应用内播放该格式" : "这个文件需要重新编码才能在应用内播放"}
      </p>
      {(codec || error || probe?.detail) && (
        <p className="max-w-[520px] text-[length:calc(12px*var(--ui-font-scale,1))] leading-5 text-[color-mix(in_srgb,var(--bg-elevated)_72%,transparent)]">
          {error ?? probe?.detail ?? codec}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <button type="button" className="action-button action-button-primary" onClick={onOpenExternal}>
          <ExternalLink aria-hidden="true" size={15} strokeWidth={1.8} />
          用外部播放器打开
        </button>
        <button
          type="button"
          className="action-button"
          disabled={unavailable}
          title={unavailable ? "需要安装 ffmpeg（ffprobe）后才能应用内转码" : "重新编码后可在应用内播放，较慢"}
          onClick={onTranscode}
        >
          在应用内转码播放（较慢）
        </button>
      </div>
      {unavailable && (
        <p className="text-[length:calc(11px*var(--ui-font-scale,1))] text-[color-mix(in_srgb,var(--bg-elevated)_62%,transparent)]">
          把 ffmpeg 放进程序目录或系统 PATH 后重试
        </p>
      )}
    </div>
  );
}

function FailChrome({ message, onOpenExternal }: { message: string | null; onOpenExternal: () => void }) {
  return (
    <div className="preview-video-fail items-center justify-center gap-3 px-6 text-center">
      <VideoOff
        size={38}
        strokeWidth={1.5}
        aria-hidden="true"
        className="text-[color-mix(in_srgb,var(--bg-elevated)_78%,transparent)]"
      />
      <p className="preview-video-fail-hint text-sm">{message ?? "无法在应用内预览该格式"}</p>
      <button type="button" className="action-button" onClick={onOpenExternal}>
        <ExternalLink aria-hidden="true" size={15} strokeWidth={1.8} />
        用外部播放器打开
      </button>
    </div>
  );
}
