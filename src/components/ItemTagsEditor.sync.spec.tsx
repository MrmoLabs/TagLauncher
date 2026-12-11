import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ItemWithTags } from "../types";

vi.mock("../lib/db", () => ({
  folderTagTargetCount: vi.fn(async () => 3),
  applyFolderItemTags: vi.fn(async () => ({ updated: 4, itemIds: [1, 2, 3, 4] })),
}));

import * as db from "../lib/db";
import { ItemTagsEditor } from "./ItemTagsEditor";

const folder: ItemWithTags = {
  id: 1,
  name: "文件夹",
  path: "D:/folder",
  type: "folder",
  created_at: "2026-01-01",
  is_favorite: false,
  tags: [{ id: 1, name: "已有", color: "#3b82f6" }],
};

const tags = [
  { id: 1, name: "已有", color: "#3b82f6" },
  { id: 2, name: "子标签", color: "#22c55e" },
];

describe("文件夹标签同步默认开启", () => {
  it("默认勾选同步到子项，保存时走批量同步而不是只改文件夹自身", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => {});
    render(
      <ItemTagsEditor
        item={folder}
        tags={tags}
        onSave={onSave}
        onAddNewTag={vi.fn(async () => [])}
        onClose={vi.fn()}
      />,
    );

    await screen.findByText(/库内 3 项/);
    const label = screen.getByText("同时同步到该文件夹下的所有子文件与子文件夹").closest("label");
    const checkbox = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.checked).toBe(true);

    await user.click(screen.getByRole("checkbox", { name: "子标签" }));
    await user.click(screen.getByRole("button", { name: "保存", exact: true }));

    await waitFor(() => expect(vi.mocked(db.applyFolderItemTags)).toHaveBeenCalledWith(1, [2], []));
    expect(onSave).not.toHaveBeenCalled();
  });
});
