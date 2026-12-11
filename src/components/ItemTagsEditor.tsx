import { compareSortOrder } from "../lib/sidebarOrder";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, X } from "lucide-react";
import { createPortal } from "react-dom";
import type { AddNewTagResult, ItemWithTags, Tag } from "../types";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { useImeComposition } from "../hooks/useImeComposition";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isImeKeyboardEvent, compareNames } from "../lib/itemQuery";
import { tagFilterPlaceholder } from "../lib/itemActionCopy";
import { showToast } from "../lib/toast";
import { DialogHeader } from "./DialogHeader";
import { flattenTagTree, type TagTreeRow } from "../lib/tagTree";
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
const TAG_ROW_HEIGHT = 38;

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
  depth: 0 | 1 | 2;
  index: number;
  selected: boolean;
  disabled: boolean;
  active?: boolean;
  onToggle: (id: number) => void;
  onHover?: (index: number) => void;
}

const TagOptionRow = memo(function TagOptionRow({
  tag,
  depth,
  index,
  selected,
  disabled,
  active = false,
  onToggle,
  onHover,
}: TagOptionRowProps) {
  return (
    <button
      type="button"
      onClick={() => onToggle(tag.id)}
      onMouseEnter={() => onHover?.(index)}
      disabled={disabled}
      role="checkbox"
      aria-checked={selected}
      aria-label={tag.name}
      title={selected ? `取消选择「${tag.name}」` : `选择「${tag.name}」`}
      className={`flex min-h-9 w-full items-center gap-2.5 rounded-[var(--radius-sm)] pr-3 text-left text-[length:calc(13px*var(--ui-font-scale,1))] transition-colors ${selected
        ? "bg-[var(--accent-primary-bg-light)] font-medium text-[var(--text-primary)]"
        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"} ${active ? "ring-1 ring-inset ring-[var(--accent-primary)]" : ""}`}
      style={{
        paddingLeft: `${12 + depth * 18}px`,
      }}
    >
      <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${selected ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-invert)]" : "border-[var(--border-strong)]"}`}>
        {selected && <Check size={11} strokeWidth={2.5} />}
      </span>
      <span className="tag-pill min-w-0 truncate px-2 py-0.5" style={{ "--tag-color": tag.color } as CSSProperties} title={tag.name}>{tag.name}</span>
      {selected && (
        <span className="ml-auto shrink-0 text-[length:calc(10px*var(--ui-font-scale,1))] font-medium text-[var(--accent-primary)]">
          已选
        </span>
      )}
    </button>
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
  // 转全局只对当时的「当前层 + 过滤词」有效（见 scopeSearchKey）
  const [searchGlobalKey, setSearchGlobalKey] = useState<string | null>(null);
  const [pinyinReady, setPinyinReady] = useState(() => getPinyinFn() !== null);
  // 文件夹：可选把本次标签改动同步到库内该文件夹下的全部子对象
  const isFolder = item.type === "folder";
  const [syncDescendants, setSyncDescendants] = useState(false);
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
  const listScrollRef = useRef<HTMLDivElement>(null);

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
    const syncMode = isFolder && syncDescendants;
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
  const tagRows = useMemo(
    () => flattenTagTree(tags, tagRelations, compareEditorTags, { uniqueIds: true }),
    [tags, tagRelations],
  );

  const tagQuery = appliedTagFilter.trim().toLowerCase();
  const searchKey = scopeSearchKey(scopeIds, tagQuery);
  const searchGlobal = searchGlobalKey === searchKey;
  const setSearchGlobal = (global: boolean) => setSearchGlobalKey(global ? searchKey : null);

  const tagSearch = useMemo(
    () =>
      scopedTagSearch(
        tagRows,
        tagRelations,
        scopeIds,
        tagQuery,
        (name) => matchesNameQuery(name, tagQuery, pinyinReady),
        searchGlobal,
        true,
      ),
    [tagRows, tagRelations, scopeIds, tagQuery, pinyinReady, searchGlobal],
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

  const virtualizer = useVirtualizer({
    count: visibleTagRows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => TAG_ROW_HEIGHT,
    overscan: 10,
  });
  const virtualItems = visibleTagRows.length > VIRTUAL_TAG_THRESHOLD ? virtualizer.getVirtualItems() : [];
  const useVirtual = visibleTagRows.length > VIRTUAL_TAG_THRESHOLD && virtualItems.length > 0;

  // 过滤词/结果变化后回到第一行，避免高亮停在已不存在的行上
  useEffect(() => {
    setActiveIndex(0);
  }, [appliedTagFilter, visibleTagRows.length]);

  // 让键盘高亮行始终可见（虚拟列表走 scrollToIndex）
  useEffect(() => {
    if (visibleTagRows.length === 0) return;
    const index = Math.min(activeIndex, visibleTagRows.length - 1);
    if (useVirtual) {
      virtualizer.scrollToIndex(index, { align: "auto" });
      return;
    }
    const row = listScrollRef.current?.querySelector<HTMLElement>(`[data-tag-row-index="${index}"]`);
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  }, [activeIndex, visibleTagRows.length, useVirtual, virtualizer]);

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
        className="modal-surface dialog-panel w-[560px] max-w-[calc(100vw-2rem)]"
        role="dialog"
        aria-modal="true"
        aria-label="管理项目标签"
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHeader title={`${item.name}的标签`} onClose={handleClose} disabled={disabled} />

        <div className="dialog-body">
        <section aria-label="已有标签" onKeyDown={handleListKeyDown}>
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
              className="mb-2 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]"
            />
          )}
          {tagSearch.scope !== "all" && (
            <TagScopeNotice scope={tagSearch.scope} scopeLabel={scopeLabel} subtreeCount={tagSearch.subtreeCount}
              globalCount={tagSearch.globalCount} onGlobal={() => setSearchGlobal(true)} onSubtree={() => setSearchGlobal(false)} />
          )}
          <div className="mb-2 flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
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
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">↑↓ 移动 · Enter 勾选</span>
          </div>
          {selectedIds.length > 0 && (
            <div className="mb-4 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto" aria-label="已选标签">
              {selectedTags.map((tag) => (
                <button key={tag.id} type="button" className="tag-pill gap-1.5 px-2 py-1 text-[length:calc(12px*var(--ui-font-scale,1))]" style={{ "--tag-color": tag.color } as CSSProperties}
                  disabled={disabled} onClick={() => toggleTag(tag.id)} aria-label={`移除已选标签「${tag.name}」`}>
                  {tag.name}<X size={12} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {recentTags.length > 0 && (
            <div className="mb-4" aria-label="最近使用的标签">
              <p className="mb-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-[var(--text-faint)]">最近使用</p>
              <div className="flex flex-wrap gap-1.5">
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
                      className={`tag-pill inline-flex items-center gap-1 px-2 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] ${active ? "ring-1 ring-[var(--accent-primary)]" : ""}`}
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
            <label className="mb-3 flex cursor-pointer items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-2 text-[length:calc(12px*var(--ui-font-scale,1))] leading-5 text-[var(--text-secondary)]">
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
            <div ref={listScrollRef} className="max-h-[min(46vh,420px)] space-y-0.5 overflow-y-auto pr-1" role="group" aria-label="按层级排列的标签">
              {useVirtual ? (
                <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                  {virtualItems.map((vRow) => {
                    const row: TagTreeRow<Tag> = visibleTagRows[vRow.index];
                    return (
                      <div
                        key={row.tag.id}
                        data-tag-row-index={vRow.index}
                        className="absolute inset-x-0 top-0"
                        style={{ height: TAG_ROW_HEIGHT, transform: `translateY(${vRow.start}px)` }}
                      >
                        <TagOptionRow
                          tag={row.tag}
                          depth={row.depth}
                          index={vRow.index}
                          selected={selectedIdSet.has(row.tag.id)}
                          active={vRow.index === activeIndex}
                          disabled={disabled}
                          onToggle={toggleTag}
                          onHover={setActiveIndex}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                visibleTagRows.map((row, index) => (
                  <div key={row.tag.id} data-tag-row-index={index}>
                    <TagOptionRow
                      tag={row.tag}
                      depth={row.depth}
                      index={index}
                      selected={selectedIdSet.has(row.tag.id)}
                      active={index === activeIndex}
                      disabled={disabled}
                      onToggle={toggleTag}
                      onHover={setActiveIndex}
                    />
                  </div>
                ))
              )}
            </div>
          )}
        </section>

        <section className="mt-5 border-t border-[var(--border-subtle)] pt-4" aria-label="新建标签">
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
