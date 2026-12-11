// ============================================================================
// src/components/BatchSelectionToolbar.spec.tsx — 批量操作进行中状态测试
// ============================================================================
// 批量写库操作有可感知耗时：进行中必须禁用全部操作入口防止重复提交，
// 并以 aria-busy + spinner 提供"正在执行"的可感知反馈；完成后恢复可用。
// ============================================================================

import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BatchSelectionToolbar } from "./BatchSelectionToolbar";
import { useAppStore } from "../stores/appStore";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function renderToolbar(overrides: Partial<React.ComponentProps<typeof BatchSelectionToolbar>> = {}) {
  return render(
    <BatchSelectionToolbar
      selectedCount={3}
      totalCount={10}
      tags={[{ id: 1, name: "游戏", color: "#3b82f6" }]}
      selectedItems={[]}
      cabinets={[]}
      canRemoveFromCabinet={false}
      onAddTags={async () => {}}
      onRemoveTags={async () => {}}
      onAddToCabinet={async () => {}}
      onRemoveFromCabinet={async () => {}}
      onRemoveFromApp={async () => {}}
      favoriteLabel="收藏"
      onToggleFavorite={() => {}}
      onRename={() => {}}
      onCopyPaths={() => {}}
      onSelectAll={() => {}}
      onClearSelection={() => {}}
      {...overrides}
    />,
  );
}

describe("BatchSelectionToolbar 覆盖层让位", () => {
  it("suppressed 时不渲染，避免键盘可达", () => {
    renderToolbar({ suppressed: true });
    expect(screen.queryByTestId("batch-toolbar")).not.toBeInTheDocument();
  });

  it("非 suppressed 时仍有 batch-toolbar，选中计数保留", () => {
    renderToolbar({ selectedCount: 11 });
    expect(screen.getByTestId("batch-toolbar")).toBeInTheDocument();
    expect(screen.getByTestId("batch-toolbar").textContent).toContain("11");
    expect(screen.getByTestId("batch-toolbar").textContent).toContain("已选中");
  });
});

describe("BatchSelectionToolbar 重命名", () => {
  it("点击「重命名」交给 onRename 按选中数量分流", async () => {
    const onRename = vi.fn();
    renderToolbar({ onRename });
    await userEvent.click(screen.getByRole("button", { name: "重命名" }));
    expect(onRename).toHaveBeenCalledTimes(1);
  });
});

describe("BatchSelectionToolbar 热键打开加入标签", () => {
  it("batchAddTagOpen 时展开加入标签菜单且不覆写入口", async () => {
    useAppStore.setState({ batchAddTagOpen: true });
    renderToolbar({ selectedCount: 3 });
    expect(await screen.findByText("将加到 3 个对象")).toBeInTheDocument();
    expect(useAppStore.getState().batchAddTagOpen).toBe(false);
  });
});

describe("BatchSelectionToolbar 加入标签已有态", () => {
  it("将加到 N 个对象；全有显示「已全部」；部分显示已标 k/N", async () => {
    const user = userEvent.setup();
    const selectedItems = Array.from({ length: 11 }, (_, index) => ({
      tags: index < 3 ? [{ id: 1 }, { id: 2 }] : [{ id: 1 }],
    }));
    renderToolbar({
      selectedCount: 11,
      tags: [
        { id: 1, name: "游戏", color: "#3b82f6" },
        { id: 2, name: "开发", color: "#22c55e" },
      ],
      selectedItems,
    });

    await user.click(screen.getByRole("button", { name: "加入标签" }));

    expect(screen.getByText("将加到 11 个对象")).toBeInTheDocument();

    const owned = screen.getByRole("menuitemcheckbox", { name: /^游戏/ });
    expect(owned).toHaveAttribute("title", "已全部拥有");
    // 已有状态用文字表达；勾选框只表达「本次将加入」，避免两种勾选混淆
    expect(owned.textContent).toContain("已全部");
    expect(owned).toBeDisabled();

    const partial = screen.getByRole("menuitemcheckbox", { name: /开发/ });
    expect(partial.textContent).toContain("已标 3/11");
    expect(screen.getByText("已标 3/11")).toBeInTheDocument();
  });

  it("同一菜单内切换加入/移除；少量标签也显示过滤框；移除模式只列已有标签", async () => {
    const user = userEvent.setup();
    renderToolbar({
      tags: [
        { id: 1, name: "游戏", color: "#3b82f6" },
        { id: 2, name: "开发", color: "#22c55e" },
      ],
      selectedItems: [{ tags: [{ id: 1 }] }, { tags: [{ id: 1 }] }],
    });

    await user.click(screen.getByRole("button", { name: "移除标签" }));
    expect(screen.getByPlaceholderText("过滤标签")).toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: /^游戏/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitemcheckbox", { name: /开发/ })).not.toBeInTheDocument();

    // 不关菜单直接切到加入
    await user.click(screen.getByRole("button", { name: "加入" }));
    expect(screen.getByRole("menuitemcheckbox", { name: /开发/ })).toBeInTheDocument();
  });

  it("切到移除后应用走移除回调，而不是入口的加入回调", async () => {
    const user = userEvent.setup();
    const onAddTags = vi.fn(async () => {});
    const onRemoveTags = vi.fn(async () => {});
    renderToolbar({
      tags: [{ id: 1, name: "游戏", color: "#3b82f6" }],
      selectedItems: [{ tags: [{ id: 1 }] }, { tags: [{ id: 1 }] }],
      onAddTags,
      onRemoveTags,
    });

    await user.click(screen.getByRole("button", { name: "加入标签" }));
    await user.click(screen.getByRole("button", { name: "移除" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /^游戏/ }));
    await user.click(screen.getByRole("button", { name: "应用" }));

    expect(onRemoveTags).toHaveBeenCalledWith([1]);
    expect(onAddTags).not.toHaveBeenCalled();
  });

  it("一次勾选多个标签再统一应用（不再点一次只加一个）", async () => {
    const user = userEvent.setup();
    const onAddTags = vi.fn(async () => {});
    renderToolbar({
      selectedCount: 2,
      tags: [
        { id: 1, name: "游戏", color: "#3b82f6" },
        { id: 2, name: "开发", color: "#22c55e" },
        { id: 3, name: "截图", color: "#f59e0b" },
      ],
      selectedItems: [{ tags: [] }, { tags: [] }],
      onAddTags,
    });

    await user.click(screen.getByRole("button", { name: "加入标签" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /游戏/ }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /开发/ }));

    expect(screen.getByText("已选 2 个标签")).toBeInTheDocument();
    expect(onAddTags).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "应用" }));
    expect(onAddTags).toHaveBeenCalledTimes(1);
    expect(onAddTags).toHaveBeenCalledWith([1, 2]);
  });
});

describe("BatchSelectionToolbar 批量操作进行中状态", () => {
  it("从库中移除进行中：aria-busy=true、spinner 可见、全部操作按钮禁用", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = deferred();
    renderToolbar({ onRemoveFromApp: () => promise });

    await user.click(screen.getByRole("button", { name: "从库中移除" }));

    expect(screen.getByTestId("batch-toolbar")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("batch-busy-spinner")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "从库中移除" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "加入标签" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /收藏/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "复制路径" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消选择" })).toBeDisabled();

    resolve();
    await waitFor(() => {
      expect(screen.getByTestId("batch-toolbar")).toHaveAttribute("aria-busy", "false");
    });
  });

  it("操作完成（含失败）后恢复可用，不残留禁用态", async () => {
    const user = userEvent.setup();
    renderToolbar({ onRemoveFromApp: async () => { throw new Error("后端失败"); } });

    await user.click(screen.getByRole("button", { name: "从库中移除" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "从库中移除" })).toBeEnabled();
    });
    expect(screen.getByTestId("batch-toolbar")).toHaveAttribute("aria-busy", "false");
  });

  it("进行中重复点击不触发第二次调用", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = deferred();
    let calls = 0;
    renderToolbar({
      onRemoveFromApp: () => {
        calls += 1;
        return promise;
      },
    });

    const removeButton = screen.getByRole("button", { name: "从库中移除" });
    await user.click(removeButton);
    // disabled 按钮点击不触发，但仍模拟用户狂点
    await user.click(removeButton).catch(() => {});
    expect(calls).toBe(1);

    resolve();
    await waitFor(() => expect(removeButton).toBeEnabled());
  });

  it("菜单动作（加入标签）同样进入进行中状态", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = deferred();
    renderToolbar({ onAddTags: () => promise });

    await user.click(screen.getByRole("button", { name: "加入标签" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /游戏/ }));
    await user.click(screen.getByRole("button", { name: "应用" }));

    expect(screen.getByTestId("batch-toolbar")).toHaveAttribute("aria-busy", "true");

    resolve();
    await waitFor(() => {
      expect(screen.getByTestId("batch-toolbar")).toHaveAttribute("aria-busy", "false");
    });
  });
});
