import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FolderImportProgress } from "./FolderImportProgress";

describe("FolderImportProgress", () => {
  it("导入阶段显示已导入数量与百分比，进度条按比例填充", () => {
    const { container } = render(
      <FolderImportProgress
        state={{ phase: "importing", done: 500, total: 2000 }}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByText(/500 \/ 2,000/)).toBeTruthy();
    expect(screen.getByText(/25%/)).toBeTruthy();
    const bar = container.querySelector<HTMLElement>("[data-folder-import-progress] .bg-\\[var\\(--accent-primary\\)\\]");
    expect(bar?.style.width).toBe("25%");
  });

  it("统计阶段不显示百分比，取消按钮可用", () => {
    const onCancel = vi.fn();
    render(
      <FolderImportProgress state={{ phase: "scanning", done: 0, total: 0 }} onCancel={onCancel} />,
    );
    expect(screen.getByText(/正在统计文件夹里的文件/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消导入" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
