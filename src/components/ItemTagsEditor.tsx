import { compareSortOrder } from "../lib/sidebarOrder";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { createPortal } from "react-dom";
import type { AddNewTagResult, ItemWithTags, Tag } from "../types";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { useImeComposition } from "../hooks/useImeComposition";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isImeKeyboardEvent, compareNames } from "../lib/itemQuery";
import { tagFilterPlaceholder } from "../lib/itemActionCopy";
import { showToast } from "../lib/toast";
import { DialogHeader } from "./DialogHeader";
import { flattenTagTree, filterCollapsedTagRows, type TagTreeRow } from "../lib/tagTree";
import { useAppStore } from "../stores/appStore";
import { matchesNameQuery } from "../lib/nameMatch";
import { ensurePinyin, getPinyinFn } from "../lib/pinyinProvider";
import { scopedTagSearch, scopeSearchKey } from "../lib/tagScopeSearch";
import { TagScopeNotice } from "./TagScopeNotice";
import * as db from "../lib/db";
import { ITEMS_TAG_SYNC_EVENT } from "../hooks/useItems";
import { getRecentTagIds, rememberRecentTags } from "../lib/recentTags";

// 大规模标签库虚拟滚动启用阈值（小列表及无真实视口高度的测试环境保持直接渲染）
const VIRTUAL_TAG_THRESHOLD = 100;
const TAG_ROW_HEIGHT = 34;

interface ItemTagsEditorProps {
  item: ItemWithTags;
  tags: Tag[];
  onSave: (tagIds: number[]) => Promise<void>;
  onAddNewTag: (name: string, baseTagIds: number[]) => Promise<AddNewTagResult>;
  /** 取消时回收本次会话新建但未落库的空标签 */
  onRecycleNewTags?: (tagIds: number[]) => Promise<void>;
  onClose: () => void;
}

interface TagOptionRowProps {
  tag: Tag;
  depth: number;
  index: number;
  hasChildren: boolean;
  collapsed: boolean;
  selected: boolean;
  disabled: boolean;
  active?: boolean;
  onToggle: (id: number) => void;
  onToggleCollapse: (pathKey: string) => void;
  pathKey: string;
  onHover?: (index: number) => void;
}

const TagOptionRow = memo(function TagOptionRow({
  tag,
  depth,
  index,
  hasChildren,
  collapsed,
  selected,
  disabled,
  active = false,
  onToggle,
  onToggleCollapse,
  pathKey,
  onHover,
}: TagOptionRowProps) {
  // 极深层级只做有限缩进，避免窄窗把标签名挤没
  const visualDepth = Math.min(depth, 10);
  return (
    <div
      data-tag-depth={depth}
      className={`relative flex min-h-8 items-stretch rounded-[var(--radius-sm)] ${active ? "ring-1 ring-inset ring-[var(--accent-primary)]" : ""}`}
      style={{ paddingLeft: `${visualDepth * 18}px` }}
    >
      {/* 层级引导线：每级一条，连续跨行形成树状结构 */}
      {Array.from({ length: visualDepth }, (_, level) => (
        <span
          key={level}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 w-px bg-[var(--border-subtle)]"
          style={{ left: `${level * 18 + 9}px` }}
        />
      ))}
      <span className="flex w-5 shrink-0 items-center justify-center">
        {hasChildren ? (
          <button
            type="button"
            aria-label={`${collapsed ? "展开" : "折叠"} ${tag.name} 的下级标签`}
            aria-expanded={!collapsed}
            disabled={disabled}
            onClick={() => onToggleCollapse(pathKey)}
            className="flex h-6 w-5 items-center justify-center rounded-[3px] text-[var(--text-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            {collapsed
              ? <ChevronRight aria-hidden="true" size={13} strokeWidth={2} />
              : <ChevronDown aria-hidden="true" size={13} strokeWidth={2} />}
          </button>
        ) : null}
      </span>
      <button
        type="button"
        onClick={() => onToggle(tag.id)}
        onMouseEnter={() => onHover?.(index)}
        disabled={disabled}
        role="checkbox"
        aria-checked={selected}
        aria-label={tag.name}
        title={selected ? `取消选择「${tag.name}」` : `选择「${tag.name}」`}
        className={`flex min-h-8 min-w-0 flex-1 items-center gap-2.5 rounded-[var(--radius-sm)] px-2 text-left text-[length:calc(13px*var(--ui-font-scale,1))] transition-colors ${selected
          ? "bg-[var(--accent-primary-bg-light)] font-medium text-[var(--text-primary)]"
          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
      >
        <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${selected ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-invert)]" : "border-[var(--border-strong)]"}`}>
          {selected && <Check size={11} strokeWidth={2.5} />}
        </span>
        <span className="tag-pill min-w-0 truncate px-2 py-0.5" style={{ "--tag-color": tag.color } as CSSProperties} title={tag.name}>{tag.name}</span>
        {collapsed && hasChildren && (
          <span className="shrink-0 text-[length:calc(10px*var(--ui-font-scale,1))] text-[var(--text-faint)]">已折叠</span>
        )}
        {selected && (
          <span className="ml-auto shrink-0 text-[length:calc(10px*var(--ui-font-scale,1))] font-medium text-[var(--accent-primary)]">
            已选
          </span>
        )}
      </button>
    </div>
  );
});

const compareEditorTags = (a: Tag, b: Tag) => compareSortOrder(a, b) || compareNames(a.name, b.name);

export function ItemTagsEditor({ item, tags, onSave, onAddNewTag, onRecycleNewTags, onClose }: ItemTagsEditorProps) {
  const tagRelations = useAppStore((state) => state.tagRelations);
  // F04c：当前层 = 侧栏已选的正向标签；先在其下级里过滤，没有命中再提示转全局
  const scopeIds = useAppStore((state) => state.selectedTagIds);
  const [selectedIds, setSelectedIds] = useState<number[]>(() => item.tags.map((tag) => tag.id));
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTagName, setNewTagName] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  // IME 组合中只更新文本，组合结束才过滤（appliedTagFilter）
  const [appliedTagFilter, setAppliedTagFilter] = useState("");
  // 键盘高亮行：过滤框保持焦点，↑↓ 移动、Enter 勾选，避免来回摸鼠标
  const [activeIndex, setActiveIndex] = useState(0);
  // 最近使用的标签：标签多时先把常用几个放到最上面
  const [recentIds] = useState<number[]>(() => getRecentTagIds());
  // 树状折叠：默认全展开；过滤时忽略折叠，保证搜索能命中全部标签
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());
  // 转全局只对当时的「当前层 + 过滤词」有效（见 scopeSearchKey）
  const [searchGlobalKey, setSearchGlobalKey] = useState<string | null>(null);
  const [pinyinReady, setPinyinReady] = useState(() => getPinyinFn() !== null);
  // 文件夹：可选把本次标签改动同步到库内该文件夹下的全部子对象
  const isFolder = item.type === "folder";
  // 默认同步到子项：给文件夹打标签时，通常希望其下文件一起带上
  const [syncDescendants, setSyncDescendants] = useState(true);
  const [descendantCount, setDescendantCount] = useState<number | null>(null);
  useEffect(() => {
    if (!isFolder) {
      setDescendantCount(null);
      return;
    }
    let cancelled = false;
    void db
      .folderTagTargetCount(item.id)
      .then((count) => {
        if (!cancelled) setDescendantCount(count);
      })
      .catch(() => {
        if (!cancelled) setDescendantCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isFolder, item.id]);
  useEffect(() => {
    if (!appliedTagFilter.trim() || pinyinReady) return;
    let cancelled = false;
    void ensurePinyin().then(() => { if (!cancelled) setPinyinReady(true); }).catch(() => {});
    return () => { cancelled = true; };
  }, [appliedTagFilter, pinyinReady]);
  const tagFilterIme = useImeComposition<string>(setAppliedTagFilter);
  // 仅记录本次会话中通过 quick-create 实际新建的标签 id（复用同名已有标签或外部并发新增的标签绝不计入）
  const createdTagIdsRef = useRef<number[]>([]);
  const trapRef = useFocusTrap<HTMLDivElement>({ active: true });

  const handleClose = () => {
    if (saving || creating) return;
    if (createdTagIdsRef.current.length > 0) {
      void onRecycleNewTags?.(createdTagIdsRef.current);
      createdTagIdsRef.current = [];
    }
    onClose();
  };

  useEscapeKey(() => {
    if (tagFilter) {
      setTagFilter("");
      setAppliedTagFilter("");
      return;
    }
    handleClose();
  }, !saving && !creating);

  const toggleTag = useCallback((id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]));
  }, []);

  const handleSave = async () => {
    if (saving || creating) return;
    setSaving(true);
    const syncMode = isFolder && syncDescendants && descendantCount != null && descendantCount > 0;
    try {
      const selectedSet = new Set(selectedIds);
      const originalIds = item.tags.map((tag) => tag.id);
      const kept = originalIds.filter((id) => selectedSet.has(id));
      const keptSet = new Set(kept);
      const added = selectedIds.filter((id) => !keptSet.has(id));
      const removed = originalIds.filter((id) => !selectedSet.has(id));

      // 文件夹同步：后端一次事务改写文件夹自身 + 其下全部库内子对象
      if (syncMode && (added.length > 0 || removed.length > 0)) {
        const result = await db.applyFolderItemTags(item.id, added, removed);
        createdTagIdsRef.current = [];
        rememberRecentTags(selectedIds);
        window.dispatchEvent(
          new CustomEvent(ITEMS_TAG_SYNC_EVENT, { detail: { itemIds: result.itemIds } }),
        );
        showToast(
          result.updated > 1 ? `已同步标签到 ${result.updated} 项` : "已保存标签",
          "success",
        );
        onClose();
        return;
      }

      await onSave([...kept, ...added]);
      rememberRecentTags(selectedIds);
      createdTagIdsRef.current = [];
    } catch (err) {
      // onSave 链路已由上层统一提示；这里只补同步路径的失败反馈
      if (syncMode) {
        showToast(
          `同步标签失败：${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAddNewTag = async () => {
    const name = newTagName.trim();
    if (!name || saving || creating) return;

    setCreating(true);
    try {
      const result = await onAddNewTag(name, selectedIds);
      const nextIds = Array.isArray(result) ? result : result.tagIds;
      const createdTagId = Array.isArray(result) ? undefined : result.createdTagId;
      if (createdTagId !== undefined && !createdTagIdsRef.current.includes(createdTagId)) {
        createdTagIdsRef.current.push(createdTagId);
      }
      setSelectedIds(nextIds);
      setNewTagName("");
    } catch (err) {
      showToast(`新建标签失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setCreating(false);
    }
  };

  const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  // 打标器保留完整树深；行缩进随层级增加（侧栏仍按 2 级视觉约定）
  const tagRows = useMemo(
    () => flattenTagTree(tags, tagRelations, compareEditorTags, { uniqueIds: true, maxDepth: 64 }),
    [tags, tagRelations],
  );
  const expandablePaths = useMemo(
    () => tagRows.filter((row) => row.hasChildren).map((row) => row.pathKey),
    [tagRows],
  );
  const toggleCollapse = useCallback((pathKey: string) => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(pathKey)) next.delete(pathKey);
      else next.add(pathKey);
      return next;
    });
  }, []);
  const collapseAll = useCallback(() => setCollapsedPaths(new Set(expandablePaths)), [expandablePaths]);
  const expandAll = useCallback(() => setCollapsedPaths(new Set()), []);

  const tagQuery = appliedTagFilter.trim().toLowerCase();
  const searchKey = scopeSearchKey(scopeIds, tagQuery);
  const searchGlobal = searchGlobalKey === searchKey;
  const setSearchGlobal = (global: boolean) => setSearchGlobalKey(global ? searchKey : null);

  // 无过滤词时按折叠状态裁剪；有过滤词时展开全部，保证能搜到被折叠的子标签
  const treeRows = useMemo(
    () => (tagQuery ? tagRows : filterCollapsedTagRows(tagRows, collapsedPaths)),
    [tagRows, tagQuery, collapsedPaths],
  );
  const tagSearch = useMemo(
    () =>
      scopedTagSearch(
        treeRows,
        tagRelations,
        scopeIds,
        tagQuery,
        (name) => matchesNameQuery(name, tagQuery, pinyinReady),
        searchGlobal,
        true,
      ),
    [treeRows, tagRelations, scopeIds, tagQuery, pinyinReady, searchGlobal],
  );
  const visibleTagRows = tagSearch.rows;
  const scopeLabel = useMemo(
    () => scopeIds.map((id) => tagById.get(id)?.name).filter(Boolean).join("、"),
    [scopeIds, tagById],
  );
  const selectedTags = useMemo(
    () => selectedIds.map((id) => tagById.get(id)).filter((tag): tag is Tag => tag !== undefined),
    [selectedIds, tagById],
  );
  const recentTags = useMemo(
    () => recentIds.map((id) => tagById.get(id)).filter((tag): tag is Tag => tag !== undefined).slice(0, 8),
    [recentIds, tagById],
  );
  const disabled = saving || creating;

  // 宽屏双列：按「根标签子树」整段分到两列，树结构不会被从中间切断。
  // 搜索时保持单列（命中项少，单列阅读顺序更自然）。
  const columns = useMemo(() => {
    if (tagQuery || visibleTagRows.length < 18) return [visibleTagRows, [] as TagTreeRow<Tag>[]];
    const segments: TagTreeRow<Tag>[][] = [];
    for (const row of visibleTagRows) {
      if (row.depth === 0 || segments.length === 0) segments.push([]);
      segments[segments.length - 1].push(row);
    }
    if (segments.length < 2) return [visibleTagRows, [] as TagTreeRow<Tag>[]];
    // 顺序切分（不交替）：左列排满前半再排右列，素材编号等顺序在列内保持连续
    const half = Math.ceil(visibleTagRows.length / 2);
    const left: TagTreeRow<Tag>[] = [];
    const right: TagTreeRow<Tag>[] = [];
    for (const segment of segments) {
      if (left.length < half) left.push(...segment);
      else right.push(...segment);
    }
    // 一列明显过空时退回单列，避免左长右短
    if (left.length < 6 || right.length < 6) return [visibleTagRows, [] as TagTreeRow<Tag>[]];
    return [left, right];
  }, [visibleTagRows, tagQuery]);

  const colRef0 = useRef<HTMLDivElement>(null);
  const colRef1 = useRef<HTMLDivElement>(null);
  const virtualizer0 = useVirtualizer({
    count: columns[0].length,
    getScrollElement: () => colRef0.current,
    estimateSize: () => TAG_ROW_HEIGHT,
    overscan: 12,
  });
  const virtualizer1 = useVirtualizer({
    count: columns[1].length,
    getScrollElement: () => colRef1.current,
    estimateSize: () => TAG_ROW_HEIGHT,
    overscan: 12,
  });
  const virtual0 = columns[0].length > VIRTUAL_TAG_THRESHOLD ? virtualizer0.getVirtualItems() : [];
  const virtual1 = columns[1].length > VIRTUAL_TAG_THRESHOLD ? virtualizer1.getVirtualItems() : [];
  const useVirtual0 = columns[0].length > VIRTUAL_TAG_THRESHOLD && virtual0.length > 0;
  const useVirtual1 = columns[1].length > VIRTUAL_TAG_THRESHOLD && virtual1.length > 0;
  const twoColumns = columns[1].length > 0;

  // 过滤词/结果变化后回到第一行，避免高亮停在已不存在的行上
  useEffect(() => {
    setActiveIndex(0);
  }, [appliedTagFilter, visibleTagRows.length]);

  // 让键盘高亮行始终可见（虚拟列表走各自列的 scrollToIndex）
  useEffect(() => {
    if (visibleTagRows.length === 0) return;
    const index = Math.min(activeIndex, visibleTagRows.length - 1);
    const inRight = index >= columns[0].length;
    const local = inRight ? index - columns[0].length : index;
    const virt = inRight ? virtualizer1 : virtualizer0;
    const useVirtual = inRight ? useVirtual1 : useVirtual0;
    if (useVirtual) {
      virt.scrollToIndex(local, { align: "auto" });
      return;
    }
    const container = inRight ? colRef1.current : colRef0.current;
    const row = container?.querySelector<HTMLElement>(`[data-tag-row-local="${local}"]`);
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  }, [activeIndex, visibleTagRows.length, columns, useVirtual0, useVirtual1, virtualizer0, virtualizer1]);

  const handleListKeyDown = (event: React.KeyboardEvent) => {
    if (visibleTagRows.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => {
        const next = event.key === "ArrowDown" ? index + 1 : index - 1;
        return Math.max(0, Math.min(visibleTagRows.length - 1, next));
      });
      return;
    }
    if (event.key !== "Enter" || isImeKeyboardEvent(event)) return;
    // 只在过滤框里接管 Enter；行按钮自己会响应 Enter/Space，避免双触发
    if ((event.target as HTMLElement).getAttribute("type") !== "search") return;
    // 「当前层无结果、可转全局」时 Enter 仍交给过滤框自身处理
    if (tagSearch.scope === "subtree" && tagSearch.subtreeCount === 0 && tagSearch.globalCount > 0) return;
    const row = visibleTagRows[Math.min(activeIndex, visibleTagRows.length - 1)];
    if (!row) return;
    event.preventDefault();
    toggleTag(row.tag.id);
  };

  return createPortal(
    <div
      data-workspace-overlay=""
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ backgroundColor: "var(--overlay-bg)", zIndex: "var(--z-editor-panel)" }}
      onClick={handleClose}
    >
      <div
        ref={trapRef}
        className="modal-surface dialog-panel h-[calc(100dvh-var(--titlebar-height)-32px)] w-[min(880px,calc(100vw-2rem))] max-w-[calc(100vw-2rem)]"
        role="dialog"
        aria-modal="true"
        aria-label="管理项目标签"
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHeader title={`${item.name}的标签`} onClose={handleClose} disabled={disabled} />

        <div className="dialog-body flex min-h-0 flex-1 flex-col" style={{ overflow: "hidden", padding: "14px 16px" }}>
        <section aria-label="已有标签" className="flex min-h-0 flex-1 flex-col" onKeyDown={handleListKeyDown}>
          {tags.length > 0 && (
            <input
              type="search"
              autoFocus
              aria-label={tagFilterPlaceholder}
              placeholder={`${tagFilterPlaceholder}（↑↓ 移动，Enter 勾选）`}
              disabled={disabled}
              value={tagFilter}
              onChange={(event) => { setTagFilter(event.target.value); tagFilterIme.onChange(event.target.value); }}
              onCompositionStart={tagFilterIme.onCompositionStart}
              onCompositionEnd={tagFilterIme.onCompositionEnd}
              onKeyDown={(event) => {
                if (event.key === "Enter" && tagSearch.scope === "subtree" && tagSearch.subtreeCount === 0 && tagSearch.globalCount > 0) {
                  event.preventDefault();
                  setSearchGlobal(true);
                }
              }}
              className="mb-2 w-full shrink-0 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]"
            />
          )}
          {tagSearch.scope !== "all" && (
            <TagScopeNotice scope={tagSearch.scope} scopeLabel={scopeLabel} subtreeCount={tagSearch.subtreeCount}
              globalCount={tagSearch.globalCount} onGlobal={() => setSearchGlobal(true)} onSubtree={() => setSearchGlobal(false)} />
          )}
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
            <span className="flex items-center gap-2">
              已选 {selectedIds.length} 个标签
              {selectedIds.length > 0 && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setSelectedIds([])}
                  className="text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:opacity-50"
                >
                  清空
                </button>
              )}
            </span>
            {expandablePaths.length > 0 && (
              <span className="flex items-center gap-2 text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">
                <button
                  type="button"
                  disabled={disabled || collapsedPaths.size === 0}
                  onClick={expandAll}
                  className="underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:opacity-40"
                >
                  全部展开
                </button>
                <button
                  type="button"
                  disabled={disabled || collapsedPaths.size === expandablePaths.length}
                  onClick={collapseAll}
                  className="underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:opacity-40"
                >
                  全部折叠
                </button>
              </span>
            )}
          </div>
          {selectedIds.length > 0 && (
            <div className="mb-3 flex shrink-0 flex-nowrap gap-1.5 overflow-x-auto pb-1" aria-label="已选标签">
              {selectedTags.map((tag) => (
                <button key={tag.id} type="button" className="tag-pill shrink-0 gap-1.5 px-2 py-1 text-[length:calc(12px*var(--ui-font-scale,1))]" style={{ "--tag-color": tag.color } as CSSProperties}
                  disabled={disabled} onClick={() => toggleTag(tag.id)} aria-label={`移除已选标签「${tag.name}」`}>
                  {tag.name}<X size={12} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {recentTags.length > 0 && (
            <div className="mb-3 shrink-0" aria-label="最近使用的标签">
              <p className="mb-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">最近使用</p>
              <div className="flex flex-nowrap gap-1.5 overflow-x-auto pb-1">
                {recentTags.map((tag) => {
                  const active = selectedIdSet.has(tag.id);
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      disabled={disabled}
                      aria-pressed={active}
                      title={active ? `取消选择「${tag.name}」` : `选择「${tag.name}」`}
                      onClick={() => toggleTag(tag.id)}
                      className={`tag-pill inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] ${active ? "ring-1 ring-[var(--accent-primary)]" : ""}`}
                      style={{ "--tag-color": tag.color } as CSSProperties}
                    >
                      {active && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
                      {tag.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {isFolder && descendantCount != null && descendantCount > 0 && (
            <label className="mb-3 flex shrink-0 cursor-pointer items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-2 text-[length:calc(12px*var(--ui-font-scale,1))] leading-5 text-[var(--text-secondary)]">
              <input
                type="checkbox"
                className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--accent-primary)]"
                checked={syncDescendants}
                disabled={disabled}
                onChange={(event) => setSyncDescendants(event.target.checked)}
              />
              <span>
                同时同步到该文件夹下的所有子文件与子文件夹
                <span className="block text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">
                  库内 {descendantCount} 项；只改 TagLauncher 里的标签，不动磁盘文件
                </span>
              </span>
            </label>
          )}

          {tags.length === 0 ? (
            <p className="py-6 text-center text-sm text-[var(--text-muted)]">当前还没有可用标签</p>
          ) : visibleTagRows.length === 0 ? (
            <p className="py-6 text-center text-sm text-[var(--text-muted)]">无匹配标签</p>
          ) : (
            <div
              className={`grid min-h-0 flex-1 gap-x-6 ${twoColumns ? "grid-cols-2" : "grid-cols-1"}`}
              role="group"
              aria-label="按层级排列的标签"
            >
              {columns.map((rows, columnIndex) => {
                if (rows.length === 0) return null;
                const isRight = columnIndex === 1;
                const offset = isRight ? columns[0].length : 0;
                const useVirtual = isRight ? useVirtual1 : useVirtual0;
                const virtualRows = isRight ? virtual1 : virtual0;
                const virt = isRight ? virtualizer1 : virtualizer0;
                return (
                  <div
                    key={columnIndex}
                    ref={isRight ? colRef1 : colRef0}
                    data-tag-column={columnIndex}
                    className="min-h-0 overflow-y-auto pr-1 [scrollbar-gutter:stable]"
                  >
                    {useVirtual ? (
                      <div className="relative w-full" style={{ height: virt.getTotalSize() }}>
                        {virtualRows.map((vRow) => {
                          const row: TagTreeRow<Tag> = rows[vRow.index];
                          return (
                            <div
                              key={row.pathKey}
                              data-tag-row-index={offset + vRow.index}
                              data-tag-row-local={vRow.index}
                              className="absolute inset-x-0 top-0"
                              style={{ height: TAG_ROW_HEIGHT, transform: `translateY(${vRow.start}px)` }}
                            >
                              <TagOptionRow
                                tag={row.tag}
                                depth={row.depth}
                                index={offset + vRow.index}
                                hasChildren={row.hasChildren}
                                collapsed={collapsedPaths.has(row.pathKey)}
                                pathKey={row.pathKey}
                                selected={selectedIdSet.has(row.tag.id)}
                                active={offset + vRow.index === activeIndex}
                                disabled={disabled}
                                onToggle={toggleTag}
                                onToggleCollapse={toggleCollapse}
                                onHover={setActiveIndex}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      rows.map((row, localIndex) => (
                        <div key={row.pathKey} data-tag-row-index={offset + localIndex} data-tag-row-local={localIndex} className="py-px">
                          <TagOptionRow
                            tag={row.tag}
                            depth={row.depth}
                            index={offset + localIndex}
                            hasChildren={row.hasChildren}
                            collapsed={collapsedPaths.has(row.pathKey)}
                            pathKey={row.pathKey}
                            selected={selectedIdSet.has(row.tag.id)}
                            active={offset + localIndex === activeIndex}
                            disabled={disabled}
                            onToggle={toggleTag}
                            onToggleCollapse={toggleCollapse}
                            onHover={setActiveIndex}
                          />
                        </div>
                      ))
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="mt-3 shrink-0 border-t border-[var(--border-subtle)] pt-3" aria-label="新建标签">
          <h3 className="sr-only">新建标签</h3>
          <div className="flex gap-2">
            <input
              type="text"
              aria-label="新标签名称"
              disabled={disabled}
              value={newTagName}
              onChange={(event) => setNewTagName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                if (isImeKeyboardEvent(event)) return;
                event.preventDefault();
                void handleAddNewTag();
              }}
              placeholder="输入新标签名"
              className="input-frame min-h-10 min-w-0 flex-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder-[var(--text-placeholder)] focus:outline-none"
            />

            <button
              type="button"
              onClick={() => void handleAddNewTag()}
              disabled={!newTagName.trim() || disabled}
              className="action-button action-button-primary disabled:opacity-60"
            >
              {creating ? "创建中…" : "创建"}
            </button>
          </div>
        </section>
        </div>

        <div className="dialog-footer justify-end">
          <button type="button" disabled={disabled} onClick={handleClose} className="action-button">
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={disabled}
            className="action-button action-button-primary disabled:opacity-40"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
