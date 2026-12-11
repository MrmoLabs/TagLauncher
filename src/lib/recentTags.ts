// ============================================================================
// lib/recentTags.ts — 最近使用过的标签（本地记忆）
// ============================================================================
// 标签一多，「最近用过的几个」往往就是当前要用的。这里只保存 id 顺序，
// 名称/颜色仍以标签列表为准（改名/删除自动失效），最多 8 个。
// ============================================================================

const STORAGE_KEY = "taglauncher.recent_tag_ids";
const MAX_RECENT = 8;

export function getRecentTagIds(): number[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is number => typeof value === "number" && Number.isFinite(value)).slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

/** 记住本次用到的标签（最近的在前，去重，最多 8 个）。 */
export function rememberRecentTags(ids: readonly number[]): void {
  if (ids.length === 0) return;
  try {
    const merged = [...new Set([...ids, ...getRecentTagIds()])].slice(0, MAX_RECENT);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // 隐私模式 / 存储已满：只是少一个便利入口，不影响标签操作
  }
}
