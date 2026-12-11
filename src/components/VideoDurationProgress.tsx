// ============================================================================
// components/VideoDurationProgress.tsx — 按时长排序时补齐视频时长的进度
// ============================================================================
// 探测在后台多线程执行，只在耗时超过 ~250ms 时出现；完成后自动重查视图。
// 总数未知（首个进度事件到达前）显示不确定态动画。
// ============================================================================

export function VideoDurationProgress({ state }: { state: { done: number; total: number } }) {
  const determinate = state.total > 0;
  const percent = determinate ? Math.min(100, Math.round((state.done / state.total) * 100)) : 0;

  return (
    <div
      role="status"
      aria-live="polite"
      data-video-duration-progress=""
      className="pointer-events-none fixed bottom-20 left-1/2 z-[60] w-[min(380px,calc(100vw-2rem))] -translate-x-1/2"
    >
      <div className="surface-card px-4 py-3 shadow-[var(--shadow-dropdown)]">
        <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-[var(--text-primary)]">
          正在读取视频时长
        </p>
        <p className="mt-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] text-[var(--text-muted)]">
          {determinate
            ? `已完成 ${state.done} / ${state.total}，读取后按视频时长排列`
            : "读取文件属性后会自动按时长排列"}
        </p>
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
