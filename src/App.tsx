import { lazy, Suspense, useState, useCallback, useEffect, useMemo, useRef } from "react";
import { Import } from "lucide-react";
import { ask } from "@tauri-apps/plugin-dialog";
import { Sidebar } from "./components/Sidebar";
import { TitleBar } from "./components/TitleBar";
import { SearchBar } from "./components/SearchBar";
import { ItemGrid } from "./components/ItemGrid";
import { ItemListView } from "./components/ItemListView";
import { WorkspaceLoadError } from "./components/WorkspaceEmptyState";
import { ThemeProvider } from "./components/ThemeProvider";
import { MigrationDialog } from "./components/MigrationDialog";
import { InternalDragGhost, ItemDropActions } from "./components/InternalDragOverlays";
import { BatchSelectionToolbar } from "./components/BatchSelectionToolbar";
import { RemoveFromAppConfirmDialog } from "./components/RemoveFromAppConfirmDialog";
import { NoteEditorDialog } from "./components/NoteEditorDialog";
import { AliasEditorDialog } from "./components/AliasEditorDialog";
import { ItemTagsEditor } from "./components/ItemTagsEditor";
import { RenameDialog } from "./components/RenameDialog";
import { BatchRenameDialog } from "./components/BatchRenameDialog";
import { AddFolderImportDialog } from "./components/AddFolderImportDialog";
import { FolderImportProgress } from "./components/FolderImportProgress";
import { VideoDurationProgress } from "./components/VideoDurationProgress";
import { NewFolderDialog } from "./components/NewFolderDialog";
import { AiTaggingModal } from "./components/AiTaggingModal";
import { StatusBar } from "./components/StatusBar";
import { TagFilterBar } from "./components/TagFilterBar";
import { WorkspaceScopeHeader } from "./components/WorkspaceScopeHeader";
import { useItems } from "./hooks/useItems";
import { useTags } from "./hooks/useTags";
import { useCabinets } from "./hooks/useCabinets";
import { TagColorSlotSync } from "./hooks/useTagColorSlotSync";
import { useTagRelations } from "./hooks/useTagRelations";
import { useExternalFileDrop } from "./hooks/useExternalFileDrop";
import { useFolderImport } from "./hooks/useFolderImport";
import { useSidebarPanels } from "./hooks/useSidebarPanels";
import { useItemTagActions } from "./hooks/useItemTagActions";
import { useItemRemoval } from "./hooks/useItemRemoval";
import { useBatchSelection } from "./hooks/useBatchSelection";
import { useAiTagOrchestration } from "./hooks/useAiTagOrchestration";
import { useCardPointerHighlight } from "./hooks/useCardPointerHighlight";
import { useAppStore } from "./stores/appStore";
import { useQuickLocate } from "./hooks/useQuickLocate";
import { useInternalDragStore } from "./stores/internalDragStore";
import { setVisualLoadingPaused } from "./lib/itemVisualCache";
import { copyText } from "./lib/clipboard";
import { formatPathCopy, idsNeedingFavoriteToggle } from "./lib/itemQuery";
import { ensurePinyin } from "./lib/pinyinProvider";
import { useVersionCheck } from "./hooks/useVersionCheck";
import { useStartupMaintenance } from "./hooks/useStartupMaintenance";
import { useWorkspaceHotkeys } from "./hooks/useWorkspaceHotkeys";
import { resetWorkspaceSearchInput } from "./lib/workspaceChrome";
import { browseDirForFolderWithinRoot, isUnderDir, parentBrowseDir } from "./lib/cabinetBrowse";
import { orderByView } from "./lib/itemView";
import { useLoadedItemState, useLoadedItems, useLoadedItemsState } from "./hooks/useLoadedItems";
import { initModApi, notifySelectionChanged, onModWrite } from "./lib/modApi";
import { initModRuntime } from "./lib/modRuntime";
import { ToastContainer } from "./components/ToastContainer";
import { FloatingPanels } from "./components/FloatingPanels";
import * as db from "./lib/db";
import { showToast } from "./lib/toast";
import { installListDiagHotkey } from "./lib/listDiagnostics";

const WELCOME_HIDE_KEY = "taglauncher.hide_welcome_modal";

// 低频界面在首次打开时加载，首屏只解析工作台所需代码。
const WelcomeModal = lazy(() => import("./components/WelcomeModal").then((module) => ({ default: module.WelcomeModal })));
const SettingsPanel = lazy(() => import("./components/SettingsPanel").then((module) => ({ default: module.SettingsPanel })));
const CommandPalette = lazy(() => import("./components/CommandPalette").then((module) => ({ default: module.CommandPalette })));
const QuickPreview = lazy(() => import("./components/QuickPreview").then((module) => ({ default: module.QuickPreview })));
const PreviewPane = lazy(() => import("./components/PreviewPane").then((module) => ({ default: module.PreviewPane })));
const ShortcutsHelp = lazy(() => import("./components/ShortcutsHelp").then((module) => ({ default: module.ShortcutsHelp })));
const TagGraphView = lazy(() => import("./components/TagGraphView").then((module) => ({ default: module.TagGraphView })));

const NO_IDS: number[] = [];

function App() {
  const {
    view,
    libraryTotal,
    stats,
    dataEpoch,
    loadItems,
    typeahead,
    loading,
    cabinetPending,
    loadError,
    addItems,
    removeItems,
    updateItemIcon,
    setItemTags,
    setManyItemTags,
    setItemNote,
    setItemAlias,
    renameItem,
    batchRename,
    undoBatchRename,
    launchItem,
    toggleFavorite,
    setFavorites,
    clearRecent,
    addItemToCabinet,
    addItemsToCabinet,
    removeItemFromCabinet,
    removeItemsFromCabinet,
    findItemById,
    refresh,
    relocateMissing,
    confirmSignatureRelocations,
    browseDir,
    linkedMissingIds,
    durationProbe,
  } = useItems();
  const { tags, addTag, updateTag, removeTag, reorderTags, refresh: refreshTags } = useTags();
  const { addCabinet, updateCabinet, removeCabinet, setCabinetFolder, setCabinetParent, reorderCabinets, refresh: refreshCabinets } = useCabinets();
  const { addRelation: addTagRelation, removeRelation: removeTagRelation, moveParent: moveTagParent } = useTagRelations();
  const viewMode = useAppStore((state) => state.viewMode);
  const tagGraphOpen = useAppStore((state) => state.tagGraphOpen);
  const commandPaletteOpen = useAppStore((state) => state.commandPaletteOpen);
  const shortcutsHelpOpen = useAppStore((state) => state.shortcutsHelpOpen);
  const previewItemId = useAppStore((state) => state.previewItemId);
  const noteEditorItemId = useAppStore((state) => state.noteEditorItemId);
  const { item: noteEditorItem, settled: noteEditorSettled } = useLoadedItemState(view, noteEditorItemId, dataEpoch);
  const aliasEditorItemId = useAppStore((state) => state.aliasEditorItemId);
  const { item: aliasEditorItem, settled: aliasEditorSettled } = useLoadedItemState(view, aliasEditorItemId, dataEpoch);
  const renameItemId = useAppStore((state) => state.renameItemId);
  const { item: renameTarget, settled: renameSettled } = useLoadedItemState(view, renameItemId, dataEpoch);
  const tagEditorItemId = useAppStore((state) => state.tagEditorItemId);
  const { item: tagEditorTarget, settled: tagEditorSettled } = useLoadedItemState(view, tagEditorItemId, dataEpoch);
  const { item: previewItem, settled: previewSettled } = useLoadedItemState(view, previewItemId, dataEpoch);

  // 编辑弹窗目标对象若被外部删除，确认不存在后立即清掉 store ID，避免快捷键被永久锁死
  useEffect(() => {
    const store = useAppStore.getState();
    if (noteEditorItemId !== null && noteEditorSettled && noteEditorItem === undefined) {
      store.setNoteEditorItemId(null);
    }
    if (aliasEditorItemId !== null && aliasEditorSettled && aliasEditorItem === undefined) {
      store.setAliasEditorItemId(null);
    }
    if (renameItemId !== null && renameSettled && renameTarget === undefined) {
      store.setRenameItemId(null);
    }
    if (tagEditorItemId !== null && tagEditorSettled && tagEditorTarget === undefined) {
      store.setTagEditorItemId(null);
    }
  }, [
    noteEditorItemId,
    noteEditorSettled,
    noteEditorItem,
    aliasEditorItemId,
    aliasEditorSettled,
    aliasEditorItem,
    renameItemId,
    renameSettled,
    renameTarget,
    tagEditorItemId,
    tagEditorSettled,
    tagEditorTarget,
  ]);
  const batchRenameOpen = useAppStore((state) => state.batchRenameOpen);
  const hasBatchRenameUndo = useAppStore((state) => state.lastBatchRename !== null);
  const restartOverlay = useAppStore((state) => state.restartOverlay);
  const clearWorkspaceFilters = useAppStore((state) => state.clearWorkspaceFilters);
  const cabinets = useAppStore((state) => state.cabinets);
  const selectedCabinetId = useAppStore((state) => state.selectedCabinetId);
  const selectedCabinetLinked = useAppStore((state) =>
    state.cabinets.some((cabinet) => cabinet.id === state.selectedCabinetId && cabinet.folder_path !== null),
  );
  const selectedTagIds = useAppStore((state) => state.selectedTagIds);
  const isDraggingItem = useInternalDragStore((state) => state.drag?.kind === "item");

  const [selectedItemIds, setSelectedItemIds] = useState<number[]>([]);
  // 快速搜索窗「在主窗定位」：清空筛选后选中并滚动到目标
  useQuickLocate(view, setSelectedItemIds);
  // 首屏标记在列表组件里（useViewData：首页对象数据提交后）

  useCardPointerHighlight();

  // 向 Mod 同步当前复选集合，使 Mod 可读取选择上下文并监听变化（onSelectionChanged）
  useEffect(() => {
    notifySelectionChanged(selectedItemIds);
  }, [selectedItemIds]);

  // 可见列表（items）变化时清理失效选中项。SelectionCanvas 内部有同样逻辑，但
  // 空列表分支会将其卸载、清理不再执行——此处兜底，避免筛选/删除为空后工具栏
  // 仍显示旧计数、且能对不可见项执行批量操作。
  useEffect(() => {
    setSelectedItemIds((current) => {
      if (current.length === 0) return current;
      const next = current.filter((id) => view.indexOf(id) >= 0);
      return next.length === current.length ? current : next;
    });
    // 只随视图 ID 列表变化清理（对象页加载不影响选中）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.ids]);

  // 选中对象（按视图顺序）：可能含未缓存对象（全选后批量操作），按 ID 取齐
  const orderedSelectedIds = useMemo(
    () => orderByView(view, selectedItemIds),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view.ids, selectedItemIds],
  );
  const { items: selectedItems, settled: selectedItemsSettled } = useLoadedItemsState(view, orderedSelectedIds, dataEpoch);
  // 预览窗格跟随单选：多选/无选中时显示占位
  const paneItemId = orderedSelectedIds.length === 1 ? orderedSelectedIds[0] : null;
  const { item: paneItem } = useLoadedItemState(view, paneItemId, dataEpoch);
  const resolveSelectedItems = useCallback(async () => {
    if (orderedSelectedIds.length === 0) return [];
    if (selectedItemsSettled) return selectedItems;
    const loaded = await loadItems(orderedSelectedIds);
    const byId = new Map(loaded.map((item) => [item.id, item]));
    return orderedSelectedIds.flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    });
  }, [orderedSelectedIds, selectedItemsSettled, selectedItems, loadItems]);

  // 桥接 Mod 数据变更到主 UI：mod 调用 api.addTag/removeTag/setItemTags/removeItem 等写操作后，
  // 主界面自动刷新对应数据，避免界面陈旧到重启。
  // 注意：只订阅 Mod 写入事件（onModWrite），不能订阅面向 Mod 的 notify*Changed 广播——
  // 宿主自身刷新也会触发该广播，订阅它会形成自维持无限刷新回路。
  useEffect(() => {
    return onModWrite((kind) => {
      if (kind === "items") void refresh();
      else if (kind === "tags") void refreshTags();
      else void refreshCabinets();
    });
  }, [refresh, refreshTags, refreshCabinets]);

  const recentLaunchRef = useRef<Map<number, number>>(new Map());
  const [showSettings, setShowSettings] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const fileClipboard = useAppStore((state) => state.fileClipboard);
  // 右侧常驻预览窗格（类似资源管理器）：默认关，打开后随单选即时切换
  const [previewPaneOpen, setPreviewPaneOpen] = useState(() => {
    try {
      return localStorage.getItem("taglauncher.preview_pane") === "1";
    } catch {
      return false;
    }
  });
  const togglePreviewPane = useCallback(() => {
    setPreviewPaneOpen((open) => {
      const next = !open;
      try {
        localStorage.setItem("taglauncher.preview_pane", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // 滚动时暂停缩略图生成（停 220ms 后恢复）：避免滚动中持续取图/解码造成顿挫
  useEffect(() => {
    let timer: number | undefined;
    const onScroll = () => {
      setVisualLoadingPaused(true);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        setVisualLoadingPaused(false);
      }, 220);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      if (timer !== undefined) window.clearTimeout(timer);
      setVisualLoadingPaused(false);
    };
  }, []);

  // 有弹窗/浮层时暂停系统预览，否则原生窗口会盖在浮层之上
  const overlaySuspendsPreview =
    useAppStore(
      (state) =>
        state.previewItemId !== null ||
        state.commandPaletteOpen ||
        state.tagGraphOpen ||
        state.shortcutsHelpOpen ||
        state.noteEditorItemId !== null ||
        state.tagEditorItemId !== null ||
        state.aliasEditorItemId !== null ||
        state.renameItemId !== null ||
        state.batchRenameOpen ||
        state.missingReviewOpen,
    ) ||
    showSettings;

  // Alt+P（与资源管理器一致）切换右侧预览窗格；输入中/覆盖层打开时不抢键
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "p") return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']")) return;
      if (previewItemId !== null || commandPaletteOpen) return;
      event.preventDefault();
      togglePreviewPane();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [togglePreviewPane, previewItemId, commandPaletteOpen]);
  const { migration, dismissMigration } = useVersionCheck();
  // 启动期后台维护：在线更新检查（24h 节流）+ 自动云备份（需在设置中开启）
  useStartupMaintenance();
  const [showWelcomeModal, setShowWelcomeModal] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WELCOME_HIDE_KEY) !== "1";
    } catch {
      return true;
    }
  });

  const { requestAddPaths, folderImportDialog, importProgress, cancelImport } = useFolderImport(addItems);

  // 外部文件拖拽导入（原生 + DOM 双通道，dragOver 遮罩 + 落点去重）
  const { dragOver, dragHandlers } = useExternalFileDrop(requestAddPaths);

  // Sidebar 位置的 Mod 面板
  const sidebarPanels = useSidebarPanels();

  useEffect(() => {
    initModApi();
    // 初始化 mod 运行时：注入所有已启用 mod 的 CSS / JS / Theme
    void db.getMods().then(initModRuntime).catch(() => {
      window.dispatchEvent(new Event("taglauncher:mods-settled"));
    });
    // 首屏后空闲预热拼音分片与高频浮层，消除首次中文/拼音搜索高亮与打开面板的懒加载等待
    const prewarmPinyin = window.setTimeout(() => {
      void ensurePinyin().catch(() => {});
    }, 350);
    const prefetch = window.setTimeout(() => {
      void import("./components/SettingsPanel");
      void import("./components/CommandPalette");
    }, 1200);
    return () => {
      window.clearTimeout(prewarmPinyin);
      window.clearTimeout(prefetch);
    };
  }, []);

  useEffect(() => {
    const preventNativeContextMenu = (event: MouseEvent) => {
      // 输入框/文本域/可编辑区域放行原生右键菜单（复制粘贴等），其余仍拦截。
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target.isContentEditable
        ) {
          return;
        }
      }
      event.preventDefault();
    };

    window.addEventListener("contextmenu", preventNativeContextMenu, true);
    return () => window.removeEventListener("contextmenu", preventNativeContextMenu, true);
  }, []);

  // 单对象标签动作：增删标签、新建并追加、清除当前筛选归类。
  const { addTagToItem, removeTagFromItem, addNewTagToItem, clearCurrentFilter, clearCurrentFilterForItems } = useItemTagActions({
    loadItems,
    setItemTags,
    setManyItemTags,
    addTag,
    removeItemFromCabinet,
    removeItemsFromCabinet,
  });

  // 对象移除确认流（单个 / 批量）：读取"本次跳过"标记，需确认时挂起并交由弹窗渲染。
  const { requestRemoveFromApp, requestBatchRemoveFromApp, removeDialog } = useItemRemoval({
    removeItems,
    selectedItemIds,
    setSelectedItemIds,
    loadItems,
  });

  // 启动去抖：同一对象 300ms 内只真正启动一次，避免双击重复拉起进程。
  // 同时清理 1 分钟前的过期去抖记录，防止 recentLaunchRef 长期无限增长。
  const handleLaunchItem = useCallback(
    async (itemId: number) => {
      const now = Date.now();
      if (recentLaunchRef.current.size > 200) {
        for (const [id, ts] of recentLaunchRef.current) {
          if (now - ts > 60_000) recentLaunchRef.current.delete(id);
        }
      }
      const last = recentLaunchRef.current.get(itemId) ?? 0;
      if (now - last < 300) {
        useAppStore.getState().setActivityNotice("仍在打开，请稍候");
        return;
      }
      recentLaunchRef.current.set(itemId, now);
      const name = findItemById(itemId)?.name;
      useAppStore.getState().setActivityNotice(name ? `正在打开「${name}」` : "正在打开");
      try {
        await launchItem(itemId);
      } catch {
        recentLaunchRef.current.delete(itemId);
      } finally {
        const notice = useAppStore.getState().activityNotice;
        if (notice?.startsWith("正在打开") || notice === "仍在打开，请稍候") {
          useAppStore.getState().setActivityNotice(null);
        }
      }
    },
    [findItemById, launchItem],
  );

  // 关联柜 / 库内目录：双击或 Enter 文件夹进入该层（清掉会让目录视图失效的搜索与标签筛选）；
  // 搜索命中的隐藏对象导航到所在目录。其余对象照常启动。
  const handleOpenItem = useCallback(
    async (itemId: number) => {
      const state = useAppStore.getState();
      const root = state.cabinets.find((cabinet) => cabinet.id === state.selectedCabinetId)?.folder_path;
      const item = findItemById(itemId) ?? (await loadItems([itemId]))[0];
      if (root && item && item.type === "folder" && !item.is_missing && isUnderDir(item.path, root)) {
        if (state.searchQuery || state.searchInputValue) {
          state.setSearchQuery("");
          resetWorkspaceSearchInput();
        }
        if (state.selectedTagIds.length > 0 || state.excludedTagIds.length > 0) {
          useAppStore.setState({ selectedTagIds: [], excludedTagIds: [] });
        }
        state.setCabinetFlat(false);
        state.setCabinetDir(item.path);
        setSelectedItemIds([]);
        return;
      }
      // 已在库内目录浏览中：点到当前根之下的子文件夹 → 保持根不变，只下钻一层，
      // 这样面包屑能累积多级、上级也可点（否则每次都会把该文件夹重设为新根）。
      const withinRoot = item && state.selectedCabinetId === null
        ? browseDirForFolderWithinRoot(state.libraryBrowseRoot, item)
        : null;
      if (withinRoot) {
        if (state.searchQuery || state.searchInputValue) {
          state.setSearchQuery("");
          resetWorkspaceSearchInput();
        }
        if (state.selectedTagIds.length > 0 || state.excludedTagIds.length > 0) {
          useAppStore.setState({ selectedTagIds: [], excludedTagIds: [] });
        }
        state.setLibraryBrowseDir(withinRoot);
        setSelectedItemIds([]);
        return;
      }
      // 只有文件夹与隐藏对象可能需要逐级浏览，其余直接启动（不为每次启动多一次后端查询）
      if (item && state.selectedCabinetId === null && (item.type === "folder" || item.hide_from_all)) {
        const target = await db.browseTarget(itemId).catch(() => null);
        if (target) {
          if (state.searchQuery || state.searchInputValue) {
            state.setSearchQuery("");
            resetWorkspaceSearchInput();
          }
          if (state.selectedTagIds.length > 0 || state.excludedTagIds.length > 0) {
            useAppStore.setState({ selectedTagIds: [], excludedTagIds: [] });
          }
          state.setLibraryBrowseRoot(target.root);
          state.setLibraryBrowseDir(target.dir);
          setSelectedItemIds([]);
          return;
        }
      }
      await handleLaunchItem(itemId);
    },
    [findItemById, loadItems, handleLaunchItem, setSelectedItemIds],
  );

  const handleNavigateUp = useCallback(() => {
    const state = useAppStore.getState();
    const root = state.cabinets.find((cabinet) => cabinet.id === state.selectedCabinetId)?.folder_path;
    if (root && browseDir !== null) {
      const parent = parentBrowseDir(root, state.cabinetDir);
      if (parent === undefined) return false;
      state.setCabinetDir(parent);
      setSelectedItemIds([]);
      return true;
    }
    if (state.libraryBrowseRoot) {
      const parent = parentBrowseDir(state.libraryBrowseRoot, state.libraryBrowseDir);
      if (parent === undefined) {
        state.setLibraryBrowseRoot(null);
      } else {
        state.setLibraryBrowseDir(parent);
      }
      setSelectedItemIds([]);
      return true;
    }
    return false;
  }, [browseDir, setSelectedItemIds]);

  // 手动刷新（刷新按钮/命令面板「刷新」）：显式触发对账 + 图标重取；
  // 内部级联仍走 refresh() 无参形态（纯读 + 图标失效）
  const handleManualRefresh = useCallback(() => refresh({ reconcile: true }), [refresh]);

  const handleSelectItems = useCallback((itemIds: number[]) => {
    setSelectedItemIds(itemIds);
  }, []);

  // ---- 关联文件夹内的文件操作（新建 / 剪切 / 复制 / 粘贴） ----
  const linkedCabinetId = selectedCabinetLinked ? selectedCabinetId : null;
  const linkedCabinetFolder = cabinets.find((cabinet) => cabinet.id === selectedCabinetId)?.folder_path ?? null;
  const linkedCurrentDir = linkedCabinetId !== null ? (browseDir ?? linkedCabinetFolder) : null;
  const linkedParentLabel = linkedCurrentDir
    ? linkedCurrentDir.split(/[\\/]/).filter(Boolean).pop() ?? linkedCurrentDir
    : "关联文件夹";

  const refreshAfterFileOp = useCallback(() => {
    // 立即对账（移动可被文件 ID 追踪），再等监视同步把新文件纳入库
    handleManualRefresh();
    window.setTimeout(() => {
      void refresh();
    }, 1200);
  }, [handleManualRefresh, refresh]);

  const handleCreateFolder = useCallback(
    async (name: string) => {
      if (linkedCabinetId === null || !linkedCurrentDir) throw new Error("当前不在关联文件夹里");
      await db.createFolderInCabinet(linkedCabinetId, linkedCurrentDir, name);
      showToast(`已创建文件夹「${name}」，正在同步…`, "success");
      refreshAfterFileOp();
    },
    [linkedCabinetId, linkedCurrentDir, refreshAfterFileOp],
  );

  const handleClipboardFiles = useCallback(
    (mode: "cut" | "copy") => {
      if (linkedCabinetId === null) return;
      const paths = selectedItems.map((item) => item.path);
      if (paths.length === 0) return;
      useAppStore.getState().setFileClipboard({ mode, paths, cabinetId: linkedCabinetId });
      showToast(
        mode === "cut"
          ? `已剪切 ${paths.length} 项：进入目标文件夹后点「粘贴」`
          : `已复制 ${paths.length} 项：进入目标文件夹后点「粘贴」`,
        "info",
      );
    },
    [linkedCabinetId, selectedItems],
  );

  const handlePasteFiles = useCallback(async () => {
    const clipboard = useAppStore.getState().fileClipboard;
    if (linkedCabinetId === null || !linkedCurrentDir || !clipboard) return;
    try {
      const result = await db.transferCabinetEntries(
        linkedCabinetId,
        clipboard.paths,
        linkedCurrentDir,
        clipboard.mode === "cut" ? "move" : "copy",
      );
      if (result.done > 0) {
        showToast(
          clipboard.mode === "cut" ? `已移动 ${result.done} 项` : `已复制 ${result.done} 项`,
          "success",
        );
      }
      if (result.failed.length > 0) {
        showToast(`${result.failed.length} 项失败：${result.failed[0].error}`, "warning");
      }
      if (clipboard.mode === "cut" && result.failed.length === 0) {
        useAppStore.getState().setFileClipboard(null);
      }
      refreshAfterFileOp();
    } catch (error) {
      showToast(`粘贴失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }, [linkedCabinetId, linkedCurrentDir, refreshAfterFileOp]);

  // 复选集合的批量动作 + 可移除标签并集。
  const {
    selectedItemsTags,
    batchAddTags,
    batchRemoveTags,
    batchAddToCabinet,
    batchRemoveFromCabinet,
  } = useBatchSelection({
    selectedItems,
    selectedItemIds: orderedSelectedIds,
    resolveSelectedItems,
    setSelectedItemIds,
    setManyItemTags,
    addItemsToCabinet,
    removeItemsFromCabinet,
  });

  const handleCloseWelcome = useCallback((hideNextTime: boolean) => {
    setShowWelcomeModal(false);
    try {
      if (hideNextTime) {
        localStorage.setItem(WELCOME_HIDE_KEY, "1");
      } else {
        localStorage.removeItem(WELCOME_HIDE_KEY);
      }
    } catch {
      // ignore storage failures
    }
  }, []);

  const handleOpenAbout = useCallback(() => {
    setShowWelcomeModal(true);
  }, []);

  const handleClearFilters = useCallback(() => {
    clearWorkspaceFilters();
    resetWorkspaceSearchInput();
  }, [clearWorkspaceFilters]);

  // AI 自动打标编排（一键打标 + 新对象后台自动打标）
  const { state: aiTagState, cancel: aiTagCancel, reset: aiTagReset } = useAiTagOrchestration({
    loadItems,
    addTag,
    setItemTags,
  });

  const aiModalOpen = (aiTagState.running || aiTagState.done > 0) && !aiTagState.silent;
  const overlaysBlocked =
    showSettings ||
    showWelcomeModal ||
    tagGraphOpen ||
    removeDialog.open ||
    migration.show ||
    aiModalOpen ||
    commandPaletteOpen ||
    shortcutsHelpOpen ||
    restartOverlay !== null;

  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileSidebarOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [mobileSidebarOpen]);

  // 库内失效对象（文件丢失/跨盘移动）：状态栏待处理列表 + 手动找回
  // 状态栏只需计数；对象本体只在审阅对话框打开时取（失效很多时不把整批对象拉进前端）
  const missingIds = stats?.missingIds ?? NO_IDS;
  const missingReviewOpen = useAppStore((state) => state.missingReviewOpen);
  const missingItems = useLoadedItems(view, missingReviewOpen ? missingIds : NO_IDS, dataEpoch);

  // 批量收藏（Ctrl+D 与批量工具条共用）：有未收藏项则全部收藏，否则全部取消收藏；
  // 分页全选尚未取齐时默认按「收藏」展示，避免闪烁「取消收藏」
  const selectedNeedsFavorite = useMemo(
    () =>
      (!selectedItemsSettled && selectedItems.length < orderedSelectedIds.length) ||
      selectedItems.some((item) => !item.is_favorite),
    [orderedSelectedIds.length, selectedItems, selectedItemsSettled],
  );
  const handleToggleSelectedFavorite = useCallback(() => {
    void resolveSelectedItems()
      .then((items) => {
        if (items.length === 0) return;
        const target = items.some((item) => !item.is_favorite);
        const ids = idsNeedingFavoriteToggle(items);
        return setFavorites(ids, target).catch(() => {});
      })
      .catch((error: unknown) => {
        showToast(`读取选中项目失败：${error instanceof Error ? error.message : String(error)}`, "error");
      });
  }, [resolveSelectedItems, setFavorites]);

  const handleCopySelectedPaths = useCallback(() => {
    void resolveSelectedItems()
      .then((items) => {
        const payload = formatPathCopy(items.map((item) => item.path));
        if (payload) return copyText(payload.text, payload.message);
      })
      .catch((error: unknown) => {
        showToast(`复制路径失败：${error instanceof Error ? error.message : String(error)}`, "error");
      });
  }, [resolveSelectedItems]);

  // 多选时右键菜单作用于整个选中集（单选/未选为 null，菜单回退单对象语义）
  const contextSelection = useMemo(() => {
    if (selectedItemIds.length <= 1) return null;
    return {
      ids: orderedSelectedIds,
      paths: selectedItems.map((item) => item.path),
      favoriteTarget: selectedNeedsFavorite,
      onToggleFavorite: handleToggleSelectedFavorite,
      onCopyPaths: handleCopySelectedPaths,
    };
  }, [selectedItemIds.length, orderedSelectedIds, selectedItems, selectedNeedsFavorite, handleToggleSelectedFavorite, handleCopySelectedPaths]);

  // F19 取证：Ctrl+Alt+Shift+L 复制主列表诊断
  useEffect(() => installListDiagHotkey(), []);

  useWorkspaceHotkeys({
    blocked: overlaysBlocked,
    view,
    selectedItems,
    previewItem,
    typeahead,
    selectedItemIds,
    setSelectedItemIds,
    onLaunch: (id) => { void handleOpenItem(id); },
    onNavigateUp: handleNavigateUp,
    onRemoveSelected: () => { void requestBatchRemoveFromApp(); },
    onToggleSelectedFavorite: handleToggleSelectedFavorite,
    onToggleItemFavorite: (id: number) => { void toggleFavorite(id); },
    onCopySelectedPaths: handleCopySelectedPaths,
    onOpenSettings: () => setShowSettings(true),
  });

  // 回收标签编辑器取消时未落库的新建空标签（逐个删除，removeTag 内部已同步清理筛选状态）
  const recycleNewTags = useCallback(
    async (tagIds: number[]) => {
      for (const id of tagIds) {
        await removeTag(id).catch(() => {});
      }
    },
    [removeTag],
  );

  const viewProps = {
    view,
    contextSelection,
    tags,
    cabinets,
    loading: loading || cabinetPending,
    // 关联柜的成员由文件夹决定：不提供「移出当前文件柜」类操作
    currentCabinetId: selectedCabinetLinked ? null : selectedCabinetId,
    onLaunch: handleOpenItem,
    onSetTags: setItemTags,
    onSetManyTags: setManyItemTags,
    onRemoveTagFromItem: removeTagFromItem,
    onAddNewTagToItem: addNewTagToItem,
    onRecycleNewTags: recycleNewTags,
    onToggleFavorite: toggleFavorite,
    onSetFavorites: setFavorites,
    onAddItemToCabinet: addItemToCabinet,
    onAddItemsToCabinet: addItemsToCabinet,
    onRemoveItemFromCabinet: removeItemFromCabinet,
    onRemoveItemsFromCabinet: removeItemsFromCabinet,
    onClearCurrentFilter: clearCurrentFilter,
    onClearCurrentFilters: clearCurrentFilterForItems,
    onRequestRemoveFromApp: requestRemoveFromApp,
    onRequestBatchRemoveFromApp: requestBatchRemoveFromApp,
    onUpdateThumbnail: updateItemIcon,
    selectedItemIds,
    onSelectItems: handleSelectItems,
    libraryEmpty: libraryTotal === 0,
    onClearFilters: handleClearFilters,
    onAddItems: requestAddPaths,
    onRefreshWorkspace: handleManualRefresh,
  };

  return (
    <ThemeProvider>
    <TagColorSlotSync />
    <div data-region="root" className="select-none" style={{ fontFamily: "var(--font-family)" }}>
      <a href="#workspace-main" className="skip-link">
        跳到主工作区
      </a>
      <div
        data-region="bg-decoration"
        className="fixed inset-0 pointer-events-none"
        style={{ background: "var(--bg-gradient)", zIndex: "var(--z-bg-decoration)" }}
      />
      <TitleBar
        sidebarOpen={mobileSidebarOpen}
        onToggleSidebar={() => setMobileSidebarOpen((value) => !value)}
      />
      <div data-region="app-body">
      {mobileSidebarOpen && (
        <button
          type="button"
          className="mobile-sidebar-overlay"
          aria-label="关闭资源导航"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}
      <Sidebar
        mobileOpen={mobileSidebarOpen}
        loading={loading}
        tags={tags}
        cabinets={cabinets}
        onAddTag={addTag}
        onUpdateTag={updateTag}
        onRemoveTag={removeTag}
        onAddCabinet={addCabinet}
        onUpdateCabinet={updateCabinet}
        onRemoveCabinet={removeCabinet}
        onReorderTags={reorderTags}
        onReorderCabinets={reorderCabinets}
        onSetCabinetFolder={setCabinetFolder}
        onSetCabinetParent={setCabinetParent}
        onAddTagToItem={addTagToItem}
        onAddTagRelation={addTagRelation}
        onRemoveTagRelation={removeTagRelation}
        onMoveTagParent={moveTagParent}
        stats={stats}
        dataEpoch={dataEpoch}
        modPanels={sidebarPanels}
      />
      <main
        id="workspace-main"
        data-region="main"
        aria-labelledby="workspace-heading"
        tabIndex={-1}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]"
        {...dragHandlers}
      >
        <h1 id="workspace-heading" className="sr-only">
          TagLauncher 启动工作台
        </h1>
        <SearchBar onAddItems={requestAddPaths} onRefresh={handleManualRefresh} onOpenAbout={handleOpenAbout} onOpenSettings={() => setShowSettings(true)} hasLibraryItems={libraryTotal > 0} />
        {libraryTotal > 0 && <TagFilterBar />}
        {libraryTotal > 0 && <WorkspaceScopeHeader
            visibleCount={view.ids.length}
            pending={cabinetPending}
            browseDir={browseDir}
            missingIds={linkedMissingIds}
            previewPaneOpen={previewPaneOpen}
            onTogglePreviewPane={togglePreviewPane}
            linkedFileActions={selectedCabinetLinked ? {
              selectedCount: selectedItems.length,
              clipboardMode: fileClipboard?.mode ?? null,
              onCreateFolder: () => setNewFolderOpen(true),
              onCut: () => handleClipboardFiles("cut"),
              onCopy: () => handleClipboardFiles("copy"),
              onPaste: () => { void handlePasteFiles(); },
            } : undefined}
            onCleanMissing={(ids) => { void requestBatchRemoveFromApp({ itemIds: ids, forceDialog: true }); }}
            onClearRecent={() => {
              void ask("清除全部对象的最近使用记录？默认排序将不再参考使用时间。", { title: "清除最近使用", kind: "warning" })
                .then((confirmed) => (confirmed ? clearRecent() : undefined))
                .catch(() => {});
            }}
          />}
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 加载失败且本地无任何缓存时渲染可重试的错误面板；有缓存时保留旧列表，
            失败已由 toast 提示，避免把可用数据替换成错误页。 */}
        {loadError && !loading && libraryTotal === 0 ? (
          <WorkspaceLoadError message={loadError} onRetry={() => { void refresh(); }} />
        ) : viewMode === "list" ? (
          <ItemListView {...viewProps} />
        ) : (
          <ItemGrid {...viewProps} />
        )}
        <BatchSelectionToolbar
          suppressed={previewItemId !== null || commandPaletteOpen}
          selectedCount={isDraggingItem ? 0 : selectedItemIds.length}
          totalCount={view.ids.length}
          tags={tags}
          removableTags={selectedItemsTags}
          selectedItems={selectedItems}
          cabinets={cabinets}
          canRemoveFromCabinet={selectedCabinetId !== null && !selectedCabinetLinked}
          onAddTags={batchAddTags}
          onRemoveTags={batchRemoveTags}
          onAddToCabinet={batchAddToCabinet}
          onRemoveFromCabinet={batchRemoveFromCabinet}
          onRemoveFromApp={requestBatchRemoveFromApp}
          favoriteLabel={selectedNeedsFavorite ? "收藏" : "取消收藏"}
          onToggleFavorite={handleToggleSelectedFavorite}
          onRename={() => {
            const store = useAppStore.getState();
            if (orderedSelectedIds.length > 1) {
              store.setBatchRenameOpen(true);
              return;
            }
            void resolveSelectedItems()
              .then(([single]) => {
                if (!single) return;
                if (single.is_missing) showToast("失效对象不能重命名", "warning");
                else store.setRenameItemId(single.id);
              })
              .catch((error: unknown) => {
                showToast(`读取选中项目失败：${error instanceof Error ? error.message : String(error)}`, "error");
              });
          }}
          onCopyPaths={handleCopySelectedPaths}
          onSelectAll={() => setSelectedItemIds([...view.ids])}
          onClearSelection={() => setSelectedItemIds([])}
        />
          </div>
          {previewPaneOpen && (
            <Suspense fallback={null}>
              <PreviewPane
                item={paneItem}
                onLaunch={(id) => { void handleOpenItem(id); }}
                onAddItems={requestAddPaths}
                onTagSelect={(tagId) => useAppStore.getState().setSelectedTagIds([tagId])}
                onEditTags={(id) => useAppStore.getState().setTagEditorItemId(id)}
                onClose={togglePreviewPane}
                suspended={overlaySuspendsPreview}
              />
            </Suspense>
          )}
        </div>
        <StatusBar
          missingCount={missingIds.length}
          missingItems={missingItems}
          onRelocateMissing={relocateMissing}
          onConfirmRelocations={confirmSignatureRelocations}
          onRemoveMissing={removeItems}
        />
        <ItemDropActions
          visible={isDraggingItem}
          mode={selectedTagIds.length > 0 ? "tags" : "cabinet"}
          enabled={selectedTagIds.length > 0 || (selectedCabinetId !== null && !selectedCabinetLinked)}
        />
        {dragOver && (
          <div className="absolute inset-4 z-50 flex items-center justify-center rounded-[calc(var(--radius-xl)+6px)] border-2 border-dashed border-[color-mix(in_srgb,var(--accent-primary)_58%,transparent)] bg-[var(--accent-primary-bg-light)] pointer-events-none">
            <div className="surface-card px-8 py-7 text-center">
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-[var(--radius-lg)] bg-[var(--accent-primary-bg)] text-[var(--accent-primary)]">
                <Import aria-hidden="true" size={28} strokeWidth={1.8} />
              </div>
              <p className="text-[var(--accent-primary)] text-base font-semibold">释放以加入库（文件或文件夹）</p>
              <p className="mt-1 text-xs text-[var(--text-muted)]">文件柜是分组，不会移动磁盘上的文件</p>
            </div>
          </div>
        )}
        <InternalDragGhost />
      </main>
      </div>
      <Suspense fallback={null}>
        {showWelcomeModal && <WelcomeModal open onClose={handleCloseWelcome} />}
      </Suspense>
      <Suspense fallback={null}>
        {commandPaletteOpen && <CommandPalette
          selectedItemIds={selectedItemIds}
          onLaunch={(id) => { void handleLaunchItem(id); }}
          onAddItems={requestAddPaths}
          onRefresh={handleManualRefresh}
          onOpenSettings={() => setShowSettings(true)}
          onOpenAbout={handleOpenAbout}
          onUndoBatchRename={hasBatchRenameUndo ? () => { void undoBatchRename().catch(() => {}); } : undefined}
          onTogglePreviewPane={togglePreviewPane}
        />}
      </Suspense>
      <Suspense fallback={null}>
        {previewItemId !== null && (
          <QuickPreview
            item={previewItem}
            gone={previewSettled && previewItem === undefined}
            onLaunch={(id) => { void handleLaunchItem(id); }}
            onAddItems={requestAddPaths}
          />
        )}
      </Suspense>
      {noteEditorItem && (
        <NoteEditorDialog
          key={noteEditorItem.id}
          item={noteEditorItem}
          onSave={(note) => setItemNote(noteEditorItem.id, note)}
          onClose={() => useAppStore.getState().setNoteEditorItemId(null)}
        />
      )}
      {aliasEditorItem && (
        <AliasEditorDialog
          key={aliasEditorItem.id}
          item={aliasEditorItem}
          onSave={(alias) => setItemAlias(aliasEditorItem.id, alias)}
          onClose={() => useAppStore.getState().setAliasEditorItemId(null)}
        />
      )}
      {renameTarget && (
        <RenameDialog
          key={renameTarget.id}
          item={renameTarget}
          onSave={(newName) => renameItem(renameTarget.id, newName)}
          onClose={() => useAppStore.getState().setRenameItemId(null)}
        />
      )}
      {tagEditorTarget && (
        <ItemTagsEditor
          key={tagEditorTarget.id}
          item={tagEditorTarget}
          tags={tags}
          onSave={async (tagIds) => {
            await setItemTags(tagEditorTarget.id, tagIds);
            useAppStore.getState().setTagEditorItemId(null);
          }}
          onAddNewTag={async (name, baseTagIds) => addNewTagToItem(tagEditorTarget.id, name, baseTagIds)}
          onRecycleNewTags={recycleNewTags}
          onClose={() => useAppStore.getState().setTagEditorItemId(null)}
        />
      )}
      {batchRenameOpen && (
        <BatchRenameDialog
          items={selectedItems}
          itemsSettled={selectedItemsSettled}
          itemIds={orderedSelectedIds}
          loadItems={loadItems}
          onExecute={batchRename}
          onUndo={undoBatchRename}
          onClose={() => useAppStore.getState().setBatchRenameOpen(false)}
        />
      )}
      <Suspense fallback={null}>
        {shortcutsHelpOpen && <ShortcutsHelp />}
      </Suspense>
      <RemoveFromAppConfirmDialog {...removeDialog} />
      <AddFolderImportDialog {...folderImportDialog} />
      {newFolderOpen && (
        <NewFolderDialog
          parentLabel={linkedParentLabel}
          onSubmit={handleCreateFolder}
          onClose={() => setNewFolderOpen(false)}
        />
      )}
      {importProgress && <FolderImportProgress state={importProgress} onCancel={cancelImport} />}
      {durationProbe && <VideoDurationProgress state={durationProbe} />}
      <Suspense fallback={null}>
        {showSettings && <SettingsPanel open onClose={() => setShowSettings(false)} />}
      </Suspense>
      <AiTaggingModal
        progress={aiTagState}
        onCancel={aiTagCancel}
        onClose={aiTagReset}
        onViewResults={(ids) => {
          handleSelectItems(ids);
          aiTagReset();
        }}
      />
      <Suspense fallback={null}>
        {tagGraphOpen && <TagGraphView dataEpoch={dataEpoch} />}
      </Suspense>
      <FloatingPanels />
      <ToastContainer />
      {/* 阻断式重启遮罩：数据目录切换/导入/云端恢复成功后激活，自动重启；
          层级低于 titlebar（窗口仍可拖动/关闭）、高于全部业务浮层（含 toast）。 */}
      {restartOverlay && (
        <div
          data-region="restart-overlay"
          role="alertdialog"
          aria-modal="true"
          aria-live="assertive"
          className="fixed inset-0 flex items-center justify-center bg-[var(--bg-base)]"
          style={{ zIndex: "calc(var(--z-titlebar) - 10)" }}
        >
          <div className="surface-card max-w-md px-8 py-7 text-center">
            <p className="text-base font-semibold text-[var(--text-primary)]">
              {restartOverlay.restartFailed ? "请手动重启应用以生效" : "操作完成，应用将重启"}
            </p>
            <p className="mt-2 break-all text-sm text-[var(--text-muted)]">{restartOverlay.message}</p>
          </div>
        </div>
      )}
      <MigrationDialog
        open={migration.show}
        appliedMigrations={migration.appliedMigrations}
        fromVersion={migration.fromVersion}
        toVersion={migration.toVersion}
        onClose={dismissMigration}
      />
    </div>
    </ThemeProvider>
  );
}

export default App;
