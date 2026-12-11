// ============================================================================
// components/PreviewPane.tsx — 右侧常驻预览窗格（类似资源管理器的预览窗格）
// ============================================================================
// 与空格打开的快速预览共用同一套主体组件（PreviewBody），只是嵌在列表面板右侧、
// 随选中项即时切换，不需要每次按空格/点开弹窗。
// ============================================================================

import { Eye, PanelRightClose, ScanSearch, StickyNote, TriangleAlert } from "lucide-react";
import { itemDisplayName, itemNameTitle } from "../lib/itemDisplay";
import { getTypeLabel } from "../lib/itemUtils";
import type { ItemWithTags } from "../types";
import { PreviewBody } from "./preview/PreviewBody";

export function PreviewPane({
  item,
  onLaunch,
  onAddItems,
  onTagSelect,
  onEditTags,
  onClose,
}: {
  /** 当前选中对象；未选中/多选时为 undefined */
  item: ItemWithTags | undefined;
  onLaunch: (id: number) => void;
  onAddItems?: (paths: string[]) => Promise<void>;
  onTagSelect: (tagId: number) => void;
  onEditTags: (id: number) => void;
  onClose: () => void;
}) {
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

      <div className="min-h-0 flex-1 overflow-auto bg-[var(--surface-recessed)]">
        {!item ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[var(--text-faint)]">
            <Eye aria-hidden="true" size={28} strokeWidth={1.4} />
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))]">选中一个对象即可在这里预览</p>
            <p className="text-[length:calc(12px*var(--ui-font-scale,1))]">图片、视频、音频、文件夹与文档详情都会即时显示</p>
          </div>
        ) : item.is_missing ? (
          <div role="alert" className="m-3 flex items-start gap-2 border border-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] bg-[var(--status-warning-bg)] p-3 text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--color-warning-ink)]">
            <TriangleAlert aria-hidden="true" size={16} strokeWidth={1.8} className="mt-0.5 shrink-0" />
            <p>项目已失效，无法预览当前文件。归类仍保留，文件恢复后会自动关联。</p>
          </div>
        ) : (
          <PreviewBody
            item={item}
            onAddItems={onAddItems}
            onOpenExternal={() => onLaunch(item.id)}
            onTagSelect={onTagSelect}
          />
        )}
      </div>

      {item && (
        <footer className="flex flex-col gap-2 border-t border-[var(--line-hairline)] px-3 py-2">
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
