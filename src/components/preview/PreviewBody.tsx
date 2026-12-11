// ============================================================================
// components/preview/PreviewBody.tsx — 预览主体（快速预览弹窗与右侧预览窗格共用）
// ============================================================================
// 按对象类型分派到图片/音频/视频/文件夹/属性四种主体；文件信息与音频元数据都在
// 这里按需拉取，调用方只负责外壳（弹窗或侧栏）。
// ============================================================================

import { useEffect, useState } from "react";
import * as db from "../../lib/db";
import { useItemVisual } from "../../hooks/useItemVisual";
import type { ItemWithTags } from "../../types";
import { AudioPreviewBody } from "./AudioPreviewBody";
import { FolderPreviewBody } from "./FolderPreviewBody";
import { ImagePreviewBody } from "./ImagePreviewBody";
import { PreviewPropertyList } from "./PreviewPropertyList";
import { VideoPreviewBody } from "./VideoPreviewBody";
import { toAssetUrl } from "./previewFormat";

export function PreviewBody({
  item,
  onTagSelect,
  onAddItems,
  onOpenExternal,
}: {
  item: ItemWithTags;
  onTagSelect: (tagId: number) => void;
  onAddItems?: (paths: string[]) => Promise<void>;
  onOpenExternal: () => void;
}) {
  const iconPath = useItemVisual(item);
  const [info, setInfo] = useState<db.ObjectPreviewFileInfo | null>(null);
  const [audio, setAudio] = useState<db.AudioPreviewInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setInfo(null);
    setAudio(null);
    setLoading(true);

    void (async () => {
      try {
        const fileInfo = await db.getObjectFileInfo(item.path);
        if (cancelled) return;
        setInfo(fileInfo);
        if (item.type === "audio") {
          const preview = await db.getAudioPreview(item.path);
          if (!cancelled) setAudio(preview);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [item.id, item.path, item.type]);

  const fill = item.type === "folder";

  if (loading && !error) {
    return <PreviewSkeleton type={item.type} />;
  }

  return (
    <div className={fill ? "flex min-h-0 flex-1 flex-col" : "space-y-4"}>
      {error && <p className="px-4 text-sm text-[var(--color-danger-ink)]">{error}</p>}
      {item.type === "image" && (
        <ImagePreviewBody key={item.id} item={item} info={info} onTagSelect={onTagSelect} />
      )}
      {item.type === "audio" && (
        <AudioPreviewBody
          key={item.id}
          item={item}
          info={info}
          audio={audio}
          coverFallbackUrl={toAssetUrl(iconPath)}
          onTagSelect={onTagSelect}
        />
      )}
      {item.type === "video" && (
        <VideoPreviewBody
          key={item.id}
          item={item}
          info={info}
          posterUrl={toAssetUrl(iconPath)}
          onTagSelect={onTagSelect}
          onOpenExternal={onOpenExternal}
        />
      )}
      {item.type === "folder" && (
        <FolderPreviewBody
          key={item.id}
          item={item}
          info={info}
          onTagSelect={onTagSelect}
          onAddItems={onAddItems}
        />
      )}
      {item.type !== "image" && item.type !== "audio" && item.type !== "video" && item.type !== "folder" && (
        <PreviewPropertyList item={item} info={info} onTagSelect={onTagSelect} />
      )}
    </div>
  );
}

function PreviewSkeleton({ type }: { type: string }) {
  if (type === "image") {
    return <div className="preview-image-stage skeleton-block rounded-none" aria-busy="true" aria-label="加载预览" />;
  }
  if (type === "video") {
    return <div className="preview-video-stage skeleton-block rounded-none" aria-busy="true" aria-label="加载预览" />;
  }
  if (type === "folder") {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3" aria-busy="true" aria-label="加载预览">
        <div className="skeleton-block h-4 w-48 rounded" />
        <div className="skeleton-block h-3 w-72 rounded" />
        <div className="skeleton-block min-h-0 flex-1 rounded-[var(--radius-md)]" />
      </div>
    );
  }
  return (
    <div className="space-y-4" aria-busy="true" aria-label="加载预览">
      <div className="skeleton-block h-24 rounded-[var(--radius-md)]" />
      <div className="space-y-2">
        <div className="skeleton-block h-3 w-24 rounded" />
        <div className="skeleton-block h-3 w-full rounded" />
        <div className="skeleton-block h-3 w-2/3 rounded" />
      </div>
    </div>
  );
}
