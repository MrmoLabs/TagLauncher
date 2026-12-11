// ============================================================================
// components/FolderImportProgress.tsx — 文件夹批量导入进度条
// ============================================================================
// 导入按 500 一项一批自动推进；这里只负责显示进度与取消按钮。
// scanning 阶段总数未知：进度条走不确定态动画，只报「正在统计」。
// ============================================================================

import { X } from "lucide-react";
import type { FolderImportProgressState } from "../hooks/useFolderImport";

export function FolderImportProgress({
  state,
  onCancel,
}: {
  state: FolderImportProgressState;
  onCancel: () => void;
}) {
  const determinate = state.phase === "importing" && state.total > 0;
  const percent = determinate ? Math.min(100, Math.round((state.done / state.total) * 100)) : 0;

  return (
    <div
      role="status"
      aria-live="polite"
      data-folder-import-progress=""
      className="pointer-events-none fixed bottom-20 left-1/2 z-[60] w-[min(440px,calc(100vw-2rem))] -translate-x-1/2"
    >
      <div className="surface-card pointer-events-auto px-4 py-3 shadow-[var(--shadow-dropdown)]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-[var(--text-primary)]">
              {determinate ? `正在导入 ${state.total.toLocaleString()} 个项目` : "正在统计文件夹里的文件…"}
            </p>
            <p className="mt-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--text-muted)]">
              {determinate
                ? `已完成 ${state.done.toLocaleString()} / ${state.total.toLocaleString()}（${percent}%）`
                : "大文件夹需要一点时间，统计完成后会自动分批导入"}
            </p>
          </div>
          <button
            type="button"
            className="icon-button shrink-0"
            title="取消导入（当前这一批完成后停止）"
            aria-label="取消导入"
            onClick={onCancel}
          >
            <X aria-hidden="true" size={15} strokeWidth={1.8} />
          </button>
        </div>

        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-recessed)]">
          {determinate ? (
            <div
              className="h-full rounded-full bg-[var(--accent-primary)] transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          ) : (
            <div className="h-full w-1/3 animate-pulse rounded-full bg-[var(--accent-primary)]" />
          )}
        </div>
      </div>
    </div>
  );
}
