import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VideoPreviewBody } from "./VideoPreviewBody";
import type { ItemWithTags } from "../../types";
import * as db from "../../lib/db";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => `asset://${p}` }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../lib/db", () => ({
  prepareVideoPreview: vi.fn(async () => ({ path: "C:\\Cache\\v.mp4", converted: true, from_cache: false })),
}));

function videoItem(path: string): ItemWithTags {
  return {
    id: 1,
    name: "片段",
    path,
    type: "video",
    created_at: "2026-10-08 00:00:00",
    is_favorite: false,
    tags: [],
  };
}

describe("VideoPreviewBody 格式兜底", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("mkv 等容器直接走转码：先显示转码提示，完成后换成缓存片源", async () => {
    const { container } = render(
      <VideoPreviewBody item={videoItem("D:\\Videos\\片段.mkv")} info={null} posterUrl={null} onTagSelect={() => {}} />,
    );
    expect(screen.getByRole("status").textContent).toContain("正在转码");

    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe("asset://C:/Cache/v.mp4"),
    );
    expect(db.prepareVideoPreview).toHaveBeenCalledWith("D:\\Videos\\片段.mkv");
  });

  it("原生可播容器先用原文件，不触发转码", () => {
    const { container } = render(
      <VideoPreviewBody item={videoItem("D:\\Videos\\片段.mp4")} info={null} posterUrl={null} onTagSelect={() => {}} />,
    );
    expect(container.querySelector("video")?.getAttribute("src")).toBe("asset://D:/Videos/片段.mp4");
    expect(db.prepareVideoPreview).not.toHaveBeenCalled();
  });

  it("转码失败时显示原因而不是空白舞台", async () => {
    vi.mocked(db.prepareVideoPreview).mockRejectedValueOnce(
      new Error("未找到 ffmpeg，无法在应用内播放该格式。"),
    );
    render(
      <VideoPreviewBody item={videoItem("D:\\Videos\\老片.rmvb")} info={null} posterUrl={null} onTagSelect={() => {}} />,
    );
    await waitFor(() => expect(screen.getByText(/未找到 ffmpeg/)).toBeTruthy());
  });
});
