// ============================================================================
// hooks/useFolderImport.ts — 添加路径时若含文件夹，让用户选择入库方式
// ============================================================================

import { useCallback, useRef, useState } from "react";
import * as db from "../lib/db";
import { showToast } from "../lib/toast";
import {
  LINKED_CABINET_IMPORT_NOTICE,
  planNestedImport,
  importPlacementBanner,
  snapshotImportPlacement,
  toAddItemsContext,
  type ImportPlacement,
} from "../lib/importContext";
import { useAppStore } from "../stores/appStore";

const FOLDER_IMPORT_MODE_KEY = "taglauncher.folder_import_mode";

export type FolderImportMode = "folder" | "contents" | "both";

/** 每批交给后端的路径数：大到足够摊薄 IPC，小到进度条与取消都够灵敏。 */
const IMPORT_CHUNK = 500;

export interface FolderImportProgressState {
  /** scanning：正在遍历文件夹统计条目；importing：已知总数，正在分批入库 */
  phase: "scanning" | "importing";
  done: number;
  total: number;
}

export interface FolderImportDialogProps {
  open: boolean;
  folderNames: string[];
  fileCount: number;
  defaultMode: FolderImportMode;
  /** 当前柜 / 标签落点说明，无落点时为 null */
  contextBanner: string | null;
  onConfirm: (mode: FolderImportMode, remember: boolean) => Promise<void>;
  onCancel: () => void;
}

function readLastMode(): FolderImportMode {
  try {
    const value = localStorage.getItem(FOLDER_IMPORT_MODE_KEY);
    if (value === "contents" || value === "both" || value === "folder") return value;
    return "folder";
  } catch {
    return "folder";
  }
}

function persistMode(mode: FolderImportMode): void {
  try {
    localStorage.setItem(FOLDER_IMPORT_MODE_KEY, mode);
  } catch {
    // ignore
  }
}

function currentPlacement(): ImportPlacement {
  const state = useAppStore.getState();
  return snapshotImportPlacement({
    selectedCabinetId: state.selectedCabinetId,
    cabinets: state.cabinets,
    selectedTagIds: state.selectedTagIds,
    excludedTagIds: state.excludedTagIds,
    searchQuery: state.searchQuery,
  });
}

function bannerFor(placement: ImportPlacement): string | null {
  const state = useAppStore.getState();
  const cabinet =
    state.cabinets.find((entry) => entry.id === state.selectedCabinetId) ?? null;
  const tagNames = placement.tagIds
    .map((id) => state.tags.find((tag) => tag.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  return importPlacementBanner({
    placement,
    cabinetName: cabinet?.name ?? null,
    tagNames,
  });
}

function noticeLinkedCabinet(placement: ImportPlacement): void {
  if (placement.linkedCabinetBlocked) {
    showToast(LINKED_CABINET_IMPORT_NOTICE, "info");
  }
}

export function useFolderImport(
  addItems: (
    paths: string[],
    context?: db.AddItemsContext,
    options?: { silent?: boolean },
  ) => Promise<{ created: number; existing: number; failed: number }>,
) {
  const [pendingPaths, setPendingPaths] = useState<string[] | null>(null);
  const [folderNames, setFolderNames] = useState<string[]>([]);
  const [fileCount, setFileCount] = useState(0);
  const [defaultMode, setDefaultMode] = useState<FolderImportMode>("folder");
  const [contextBanner, setContextBanner] = useState<string | null>(null);
  const [progress, setProgress] = useState<FolderImportProgressState | null>(null);
  const placementRef = useRef<ImportPlacement | null>(null);
  const classifiedFilesRef = useRef<string[]>([]);
  const cancelRef = useRef(false);

  /**
   * 自动分批导入：按 500 一批调用 addItems（每批仍是后端单事务），逐批推进进度。
   * 任一批失败由 addItems 统一提示并中断；取消在当前批次结束后生效。
   */
  const importInBatches = useCallback(
    async (
      paths: string[],
      baseContext: db.AddItemsContext,
      hidePaths: string[],
    ): Promise<void> => {
      const hideSet = new Set(hidePaths);
      setProgress({ phase: "importing", done: 0, total: paths.length });
      let created = 0;
      let existing = 0;
      let failed = 0;
      for (let offset = 0; offset < paths.length; offset += IMPORT_CHUNK) {
        if (cancelRef.current) {
          showToast(
            `已取消导入：已导入 ${offset} 个，剩余 ${paths.length - offset} 个未导入`,
            "info",
          );
          return;
        }
        const chunk = paths.slice(offset, offset + IMPORT_CHUNK);
        const chunkHide = hidePaths.length > 0 ? chunk.filter((path) => hideSet.has(path)) : [];
        const result = await addItems(
          chunk,
          chunkHide.length > 0 ? { ...baseContext, hideFromAllPaths: chunkHide } : baseContext,
          { silent: true },
        );
        created += result.created;
        existing += result.existing;
        failed += result.failed;
        setProgress({
          phase: "importing",
          done: Math.min(offset + chunk.length, paths.length),
          total: paths.length,
        });
      }
      const parts = [`已导入 ${created} 个对象`];
      if (existing > 0) parts.push(`${existing} 个已存在跳过`);
      if (failed > 0) parts.push(`${failed} 个失败`);
      showToast(parts.join("，"), failed > 0 ? "warning" : "success");
    },
    [addItems],
  );

  const cancelImport = useCallback(() => {
    cancelRef.current = true;
  }, []);

  const requestAddPaths = useCallback(async (paths: string[]) => {
    const normalized = Array.from(new Set(paths.map((path) => path.trim()).filter((path) => path.length > 0)));
    if (normalized.length === 0) return;

    const placement = currentPlacement();
    placementRef.current = placement;

    try {
      const classified = await db.classifyImportPaths(normalized);
      if (classified.folders.length === 0) {
        noticeLinkedCabinet(placement);
        await addItems(classified.files, toAddItemsContext(placement, []));
        return;
      }

      setFolderNames(classified.folders);
      setFileCount(classified.files.length);
      classifiedFilesRef.current = classified.files;
      setDefaultMode(readLastMode());
      setContextBanner(bannerFor(placement));
      setPendingPaths(normalized);
    } catch (error) {
      showToast(`导入失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }, [addItems]);

  const handleCancel = useCallback(() => {
    setPendingPaths(null);
    setContextBanner(null);
    placementRef.current = null;
    classifiedFilesRef.current = [];
  }, []);

  const handleConfirm = useCallback(async (mode: FolderImportMode, remember: boolean) => {
    const paths = pendingPaths;
    const folders = folderNames;
    const placement = placementRef.current ?? currentPlacement();
    const droppedFiles = classifiedFilesRef.current;
    setPendingPaths(null);
    setContextBanner(null);
    placementRef.current = null;
    classifiedFilesRef.current = [];
    if (!paths || paths.length === 0) return;

    if (remember) persistMode(mode);
    noticeLinkedCabinet(placement);
    // 每次确认都从「未取消」开始：统计阶段点取消也会在第一批前生效
    cancelRef.current = false;
    try {
      if (mode === "folder") {
        const plan = planNestedImport({
          mode,
          droppedFolders: folders,
          droppedFiles,
          expandedFiles: [],
        });
        await addItems(plan.paths, toAddItemsContext(placement, plan.hideFromAllPaths));
        return;
      }

      setProgress({ phase: "scanning", done: 0, total: 0 });
      const expanded = await db.expandFolderImport(paths);
      if (expanded.truncated) {
        showToast(
          "文件夹里的条目超过 50,000 个，只导入前 50,000 个；更大的目录请用「监视此文件夹」或关联文件柜。",
          "warning",
        );
      }

      const plan = planNestedImport({
        mode,
        droppedFolders: folders,
        droppedFiles,
        expandedFiles: expanded.paths,
      });
      if (plan.paths.length === 0) {
        showToast(mode === "both" ? "这些文件夹里没有可导入的项目" : "这些文件夹里没有可导入的文件", "info");
        return;
      }
      await importInBatches(plan.paths, toAddItemsContext(placement, []), plan.hideFromAllPaths);
    } catch (error) {
      showToast(`导入失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      setProgress(null);
    }
  }, [addItems, folderNames, importInBatches, pendingPaths]);

  return {
    requestAddPaths,
    importProgress: progress,
    cancelImport,
    folderImportDialog: {
      open: pendingPaths !== null,
      folderNames,
      fileCount,
      defaultMode,
      contextBanner,
      onConfirm: handleConfirm,
      onCancel: handleCancel,
    } satisfies FolderImportDialogProps,
  };
}
