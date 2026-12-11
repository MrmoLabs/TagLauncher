import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VideoPreviewBody } from "./VideoPreviewBody";
import type { ItemWithTags } from "../../types";
import * as db from "../../lib/db";
import type { VideoProbeInfo } from "../../lib/db";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => `asset://${p}` }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../lib/db", () => ({
  probeVideoPlayback: vi.fn(),
  prepareVideoPreview: vi.fn(),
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

function probe(overrides: Partial<VideoProbeInfo>): VideoProbeInfo {
  return {
    mode: "remux",
    videoCodec: "h264",
    audioCodec: "aac",
    container: "mp4",
    detail: null,
    ...overrides,
  };
}

const prepared = (path: string, mode: "remux" | "transcode" = "remux") => ({
  path,
  converted: true,
  from_cache: false,
  mode,
});

describe("VideoPreviewBody 格式策略", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("mkv 探测到可换壳：直接无损换壳后播放，不转码", async () => {
    vi.mocked(db.probeVideoPlayback).mockResolvedValueOnce(probe({ mode: "remux" }));
    vi.mocked(db.prepareVideoPreview).mockResolvedValueOnce(prepared("C:\\Cache\\v.mp4", "remux"));
    const { container } = render(
      <VideoPreviewBody
        item={videoItem("D:\\Videos\\片段.mkv")}
        info={null}
        posterUrl={null}
        onTagSelect={() => {}}
        onOpenExternal={() => {}}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("正在检查视频格式");

    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe("asset://C:/Cache/v.mp4"),
    );
    expect(db.prepareVideoPreview).toHaveBeenCalledWith("D:\\Videos\\片段.mkv", "mp4", false);
  });

  it("原生可播容器先用原文件，不探测也不处理", () => {
    const { container } = render(
      <VideoPreviewBody
        item={videoItem("D:\\Videos\\片段.mp4")}
        info={null}
        posterUrl={null}
        onTagSelect={() => {}}
        onOpenExternal={() => {}}
      />,
    );
    expect(container.querySelector("video")?.getAttribute("src")).toBe("asset://D:/Videos/片段.mp4");
    expect(db.probeVideoPlayback).not.toHaveBeenCalled();
    expect(db.prepareVideoPreview).not.toHaveBeenCalled();
  });

  it("rmvb 这类必须重编码的：不自动转码，先给外部播放器，用户点按后才转码", async () => {
    vi.mocked(db.probeVideoPlayback).mockResolvedValueOnce(
      probe({
        mode: "reencode",
        videoCodec: "rv40",
        audioCodec: "cook",
        container: null,
        detail: "该文件的视频编码（rv40）无法在应用内直接解码",
      }),
    );
    vi.mocked(db.prepareVideoPreview).mockResolvedValueOnce(prepared("C:\\Cache\\rv.mp4", "transcode"));
    const onOpenExternal = vi.fn();
    const { container } = render(
      <VideoPreviewBody
        item={videoItem("D:\\Videos\\老片.rmvb")}
        info={null}
        posterUrl={null}
        onTagSelect={() => {}}
        onOpenExternal={onOpenExternal}
      />,
    );

    // 默认等待用户选择：不自动转码
    await waitFor(() => expect(screen.getByText(/需要重新编码/)).toBeTruthy());
    expect(db.prepareVideoPreview).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "用外部播放器打开" }));
    expect(onOpenExternal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /在应用内转码播放/ }));
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe("asset://C:/Cache/rv.mp4"),
    );
    expect(db.prepareVideoPreview).toHaveBeenCalledWith("D:\\Videos\\老片.rmvb", "mp4", true);
  });

  it("缺少 ffmpeg 时转码按钮不可用", async () => {
    vi.mocked(db.probeVideoPlayback).mockResolvedValueOnce(
      probe({ mode: "unavailable", videoCodec: null, audioCodec: null, container: null, detail: "未检测到 ffmpeg" }),
    );
    render(
      <VideoPreviewBody
        item={videoItem("D:\\Videos\\老片.wmv")}
        info={null}
        posterUrl={null}
        onTagSelect={() => {}}
        onOpenExternal={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText(/没有可用的转换工具/)).toBeTruthy());
    expect(screen.getByRole("button", { name: /在应用内转码播放/ })).toBeDisabled();
    expect(db.prepareVideoPreview).not.toHaveBeenCalled();
  });
});
