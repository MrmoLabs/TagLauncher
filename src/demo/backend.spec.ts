import { expect, it } from "vitest";
import { handleInvoke } from "./backend";
import type { ItemWithTags } from "../types";

it("演示模式读取项目时保留用户保存的标签顺序", async () => {
  const original = await handleInvoke<ItemWithTags>("get_item", { id: 7 });
  const reordered = [...original.tags.map((tag) => tag.id)].reverse();
  try {
    await handleInvoke("set_item_tags", { itemId: 7, tagIds: reordered });
    const item = await handleInvoke<ItemWithTags>("get_item", { id: 7 });
    expect(item.tags.map((tag) => tag.id)).toEqual(reordered);
  } finally {
    await handleInvoke("set_item_tags", { itemId: 7, tagIds: original.tags.map((tag) => tag.id) });
  }
});

it("演示模式批量重命名支持同目录互换，并能换回", async () => {
  type Report = { renamed: { id: number }[]; failed: { id: number; error: string }[] };
  const before = await Promise.all([9, 10].map((id) => handleInvoke<ItemWithTags>("get_item", { id })));
  const occupied = await handleInvoke<Report>("rename_items", { renames: [{ id: 9, newName: "Git批量更新.ps1" }], dryRun: true });
  expect(occupied.failed).toEqual([{ id: 9, error: "「Git批量更新.ps1」已存在" }]);
  try {
    const swap = await handleInvoke<Report>("rename_items", {
      renames: [{ id: 9, newName: "Git批量更新.ps1" }, { id: 10, newName: "启动开发环境.bat" }],
      dryRun: false,
    });
    expect(swap.failed).toEqual([]);
    const swapped = await Promise.all([9, 10].map((id) => handleInvoke<ItemWithTags>("get_item", { id })));
    expect(swapped.map((item) => item.path)).toEqual([before[1].path, before[0].path]);
  } finally {
    await handleInvoke("rename_items", {
      renames: [{ id: 9, newName: "启动开发环境.bat" }, { id: 10, newName: "Git批量更新.ps1" }],
      dryRun: false,
    });
  }
  const restored = await Promise.all([9, 10].map((id) => handleInvoke<ItemWithTags>("get_item", { id })));
  expect(restored.map((item) => item.path)).toEqual(before.map((item) => item.path));
});

it("文件夹标签同步：一次写入文件夹与其下全部库内子对象", async () => {
  type SyncResult = { updated: number; itemIds: number[] };
  const folderBefore = await handleInvoke<ItemWithTags>("get_item", { id: 1 });
  const child = await handleInvoke<ItemWithTags>("add_item", {
    path: "C:\\Users\\Ryu\\Documents\\工作文档\\同步子项.txt",
  });
  const allTags = await handleInvoke<Array<{ id: number }>>("get_tags");
  // 选一个文件夹还没有的标签，才能验证「文件夹自身也被改写」
  const tagId = allTags.find((tag) => !folderBefore.tags.some((owned) => owned.id === tag.id))!.id;
  try {
    const count = await handleInvoke<number>("folder_tag_target_count", { id: 1 });
    expect(count).toBeGreaterThan(0);

    const result = await handleInvoke<SyncResult>("apply_folder_item_tags", {
      id: 1,
      addTagIds: [tagId],
      removeTagIds: [],
    });
    expect(result.itemIds).toContain(1);
    expect(result.itemIds).toContain(child.id);
    expect(result.updated).toBe(result.itemIds.length);

    const folderAfter = await handleInvoke<ItemWithTags>("get_item", { id: 1 });
    const childAfter = await handleInvoke<ItemWithTags>("get_item", { id: child.id });
    expect(folderAfter.tags.map((tag) => tag.id)).toContain(tagId);
    expect(childAfter.tags.map((tag) => tag.id)).toContain(tagId);

    // 移除同样作用于子对象
    await handleInvoke("apply_folder_item_tags", { id: 1, addTagIds: [], removeTagIds: [tagId] });
    const childCleared = await handleInvoke<ItemWithTags>("get_item", { id: child.id });
    expect(childCleared.tags.map((tag) => tag.id)).not.toContain(tagId);
  } finally {
    await handleInvoke("remove_items", { ids: [child.id] }).catch(() => {});
    await handleInvoke("set_item_tags", {
      itemId: 1,
      tagIds: folderBefore.tags.map((tag) => tag.id),
    });
  }
});
