// ============================================================================
// lib/durationTwins.ts — 按时长排序时标记「同长 / 时长很接近」的视频
// ============================================================================
// 只做「疑似重复素材」的视觉提示，不自动合并、不删除。按时长排序后，某个视频
// 只要与相邻项时长相同或差值在容差内，就标记为「同长」，方便并排核对。
// 逐卡片按邻居计算（O(可见项)），不订阅分页数据、不扫描全库。
// ============================================================================

import type { ItemWithTags } from "../types";
import type { SortMode } from "./itemQuery";

/** 视为「时长很接近」的容差：同一视频的副本通常完全相等，重编码一般也只差几十毫秒。 */
export const DURATION_TWIN_TOLERANCE_MS = 1000;

function durationOf(item: ItemWithTags | undefined): number | null {
  if (!item || item.type !== "video" || item.duration_ms == null || !Number.isFinite(item.duration_ms)) {
    return null;
  }
  return item.duration_ms;
}

/**
 * 当前项是否与排序后的前/后邻居「同长或相差 ≤ tolerance」。
 * 只在按时长排序时生效；未加载的邻居直接跳过（滚到附近加载后会自动出现标记）。
 */
export function isDurationTwinAt(
  ids: readonly number[],
  index: number,
  getItem: (id: number) => ItemWithTags | undefined,
  sortMode: SortMode,
  tolerance = DURATION_TWIN_TOLERANCE_MS,
): boolean {
  if (sortMode !== "duration" && sortMode !== "duration-desc") return false;
  const current = durationOf(getItem(ids[index]));
  if (current == null) return false;
  for (const neighborIndex of [index - 1, index + 1]) {
    if (neighborIndex < 0 || neighborIndex >= ids.length) continue;
    const neighbor = durationOf(getItem(ids[neighborIndex]));
    if (neighbor != null && Math.abs(current - neighbor) <= tolerance) return true;
  }
  return false;
}
