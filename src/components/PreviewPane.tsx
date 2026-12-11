// ============================================================================
// components/PreviewPane.tsx — 右侧常驻预览窗格（类似资源管理器的预览窗格）
// ============================================================================
// 文档 / 文本类优先宿主 Windows Shell 预览处理器（与资源管理器预览窗格同一套）；
// 处理器不存在或初始化失败时自动回退到应用内预览。图片/音视频/文件夹始终用
// 应用内预览（更快，也能播放/逐级浏览）。
// ============================================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, FileWarning, PanelRightClose, ScanSearch, StickyNote, TriangleAlert } from "lucide-react";
import { itemDisplayName, itemNameTitle } from "../lib/itemDisplay";
import { getTypeLabel } from "../lib/itemUtils";
import type { ItemWithTags } from "../types";
import { PreviewBody } from "./preview/PreviewBody";
import { PreviewTagPills } from "./preview/PreviewTagPills";
import * as db from "../lib/db";

/** 这些类型优先用系统预览处理器渲染（应用内只能显示属性 / 静态图）。 */
const SYSTEM_PREVIEW_TYPES = new Set(["text", "document", "image"]);

type SystemMode = "off" | "opening" | "on";

export function PreviewPane({
  item,
  onLaunch,
  onAddItems,
  onTagSelect,
  onEditTags,
  onClose,
  suspended = false,
}: {
  /** 当前选中对象；未选中/多选时为 undefined */
  item: ItemWithTags | undefined;
  onLaunch: (id: number) => void;
  onAddItems?: (paths: string[]) => Promise<void>;
  onTagSelect: (tagId: number) => void;
  onEditTags: (id: number) => void;
  onClose: () => void;
  /** 覆盖层（快速预览/设置等）打开时暂停系统预览，避免原生窗口盖住浮层 */
  suspended?: boolean;
}) {
  const [systemAvailable, setSystemAvailable] = useState(false);
  const [systemMode, setSystemMode] = useState<SystemMode>("off");
  const [useSystem, setUseSystem] = useState(true);
  const [systemFailed, setSystemFailed] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);

  const isSystemType = Boolean(item && SYSTEM_PREVIEW_TYPES.has(item.type));
  const itemId = item?.id;
  const itemPath = item?.path;

  // 该文件是否有系统预览处理器（注册表只读，很快）
  useEffect(() => {
    setSystemAvailable(false);
    setSystemFailed(false);
    setUseSystem(true);
    if (!itemPath || !isSystemType) return;
    let cancelled = false;
    void db
      .hasSystemPreview(itemPath)
      .then((ok) => {
        if (!cancelled) setSystemAvailable(ok);
      })
      .catch(() => {
        if (!cancelled) setSystemAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [itemPath, isSystemType]);

  const measure = useCallback((): db.PreviewRect | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return null;
    const dpr = window.devicePixelRatio || 1;
    return {
      x: Math.round(rect.left * dpr),
      y: Math.round(rect.top * dpr),
      width: Math.max(1, Math.round(rect.width * dpr)),
      height: Math.max(1, Math.round(rect.height * dpr)),
    };
  }, []);

  const wantSystem = Boolean(
    itemPath && isSystemType && systemAvailable && useSystem && !systemFailed && !suspended,
  );

  // 打开/关闭系统预览，并跟随窗格尺寸变化更新区域
  useEffect(() => {
    let cancelled = false;
    if (!wantSystem || !itemPath) {
      setSystemMode("off");
      void db.closeSystemPreview().catch(() => {});
      return;
    }
    const rect = measure();
    if (!rect) {
      setSystemMode("off");
      return;
    }
    setSystemMode("opening");
    void db
      .openSystemPreview(itemPath, rect)
      .then(() => {
        if (cancelled) return;
        setSystemMode("on");
      })
      .catch(() => {
        if (cancelled) return;
        setSystemMode("off");
        setSystemFailed(true);
        setUseSystem(false);
      });

    let raf = 0;
    const sync = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const next = measure();
        if (next) void db.setSystemPreviewBounds(next).catch(() => {});
      });
    };
    const el = stageRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(sync);
      observer.observe(el);
    }
    window.addEventListener("resize", sync);

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", sync);
      void db.closeSystemPreview().catch(() => {});
      setSystemMode("off");
    };
  }, [wantSystem, itemPath, itemId, measure]);

  // 卸载时兜底关闭原生窗口
  useEffect(() => () => { void db.closeSystemPreview().catch(() => {}); }, []);

  return (
    <aside
      aria-label="预览窗格"
      data-region="preview-pane"
      className="flex h-full min-h-0 w-[360px] shrink-0 flex-col border-l border-[var(--line-hairline)] bg-[var(--bg-surface)] xl:w-[420px]"
    >
      <header className="flex min-h-[52px] items-center gap-2 border-b border-[var(--line-hairline)] px-3 py-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent-primary-bg)] text-[var(--accent-primary)]">
          <ScanSearch aria-hidden="true" size={15} strokeWidth={1.8} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="instrument-label">{item ? getTypeLabel(item.type) : "预览"}</p>
          <p
            className="truncate text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-[var(--text-primary)]"
            title={item ? itemNameTitle(item) : undefined}
          >
            {item ? itemDisplayName(item) : "未选择对象"}
          </p>
        </div>
        {item && systemAvailable && (
          <button
            type="button"
            className="control-chip h-6 min-h-6 shrink-0 px-2 text-[length:calc(11px*var(--ui-font-scale,1))]"
            aria-pressed={useSystem && !systemFailed}
            title={useSystem && !systemFailed ? "当前使用系统预览（右键可切回应用内）" : "改用 Windows 系统预览"}
            onClick={() => {
              setSystemFailed(false);
              setUseSystem((value) => !value);
            }}
          >
            {useSystem && !systemFailed ? "系统预览" : "应用内预览"}
          </button>
        )}
        <button
          type="button"
          className="icon-button shrink-0"
          title="关闭预览窗格"
          aria-label="关闭预览窗格"
          onClick={onClose}
        >
          <PanelRightClose aria-hidden="true" size={16} strokeWidth={1.8} />
        </button>
      </header>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-[var(--surface-recessed)]">
        {/* 系统预览的原生窗口会覆盖这块区域 */}
        <div ref={stageRef} className="absolute inset-0" aria-hidden="true" />
        {!item ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-[var(--text-faint)]">
            <Eye aria-hidden="true" size={28} strokeWidth={1.4} />
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))]">选中一个对象即可在这里预览</p>
            <p className="text-[length:calc(12px*var(--ui-font-scale,1))]">图片、视频、音频、文件夹与文档详情都会即时显示</p>
          </div>
        ) : item.is_missing ? (
          <div role="alert" className="absolute inset-0 m-3 flex items-start gap-2 border border-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] bg-[var(--status-warning-bg)] p-3 text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--color-warning-ink)]">
            <TriangleAlert aria-hidden="true" size={16} strokeWidth={1.8} className="mt-0.5 shrink-0" />
            <p>项目已失效，无法预览当前文件。归类仍保留，文件恢复后会自动关联。</p>
          </div>
        ) : wantSystem ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-[var(--text-faint)]">
            {systemMode === "on" ? null : (
              <>
                <ScanSearch aria-hidden="true" size={24} strokeWidth={1.5} />
                <p className="text-[length:calc(12px*var(--ui-font-scale,1))]">
                  {systemFailed ? "系统预览不可用，已切换为应用内预览" : "正在加载系统预览…"}
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="absolute inset-0 overflow-auto">
            {systemFailed && (
              <p className="flex items-center gap-1.5 px-3 pt-2 text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">
                <FileWarning aria-hidden="true" size={12} strokeWidth={1.8} />
                系统预览不可用，已切换为应用内预览
              </p>
            )}
            <PreviewBody
              item={item}
              onAddItems={onAddItems}
              onOpenExternal={() => onLaunch(item.id)}
              onTagSelect={onTagSelect}
            />
          </div>
        )}
      </div>

      {item && (
        <footer className="flex flex-col gap-2 border-t border-[var(--line-hairline)] px-3 py-2">
          {/* 系统预览覆盖画面区时不渲染应用内主体，标签在这里补上 */}
          {wantSystem && <PreviewTagPills tags={item.tags} onTagSelect={onTagSelect} />}
          <p className="flex items-start gap-1.5 text-[length:calc(12px*var(--ui-font-scale,1))] leading-5 text-[var(--text-muted)]">
            <StickyNote aria-hidden="true" size={13} strokeWidth={1.8} className="mt-0.5 shrink-0 text-[var(--text-faint)]" />
            <span className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap break-words">
              {item.note || "暂无备注"}
            </span>
          </p>
          <div className="flex gap-2">
            <button type="button" className="action-button action-button-primary min-h-8 flex-1 px-2.5 text-xs" onClick={() => onLaunch(item.id)}>
              打开
            </button>
            <button type="button" className="action-button min-h-8 px-2.5 text-xs" onClick={() => onEditTags(item.id)}>
              编辑标签
            </button>
          </div>
        </footer>
      )}
    </aside>
  );
}
