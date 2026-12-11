import { assert, test, run } from "./__testutil";
import { isDurationTwinAt, DURATION_TWIN_TOLERANCE_MS } from "./durationTwins";
import type { ItemWithTags } from "../types";
import type { SortMode } from "./itemQuery";

function item(id: number, duration: number | null | undefined, type: ItemWithTags["type"] = "video"): ItemWithTags {
  return {
    id,
    name: `v${id}`,
    path: `D:\\v${id}.mp4`,
    type,
    created_at: "2026-01-01",
    is_favorite: false,
    tags: [],
    duration_ms: duration,
  };
}

function twinAt(entries: ItemWithTags[], index: number, mode: SortMode): boolean {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return isDurationTwinAt(entries.map((entry) => entry.id), index, (id) => byId.get(id), mode);
}

test("durationTwins：只在按时长排序时启用", () => {
  const entries = [item(1, 1000), item(2, 1000)];
  assert.equal(twinAt(entries, 0, "name"), false);
  assert.equal(twinAt(entries, 0, "duration"), true);
  assert.equal(twinAt(entries, 1, "duration-desc"), true);
});

test("durationTwins：相同或差值在容差内标记，超出容差不标记", () => {
  const exact = [item(1, 5000), item(2, 5000)];
  assert.equal(twinAt(exact, 0, "duration"), true);
  assert.equal(twinAt(exact, 1, "duration"), true);

  const edge = [item(1, 5000), item(2, 5000 + DURATION_TWIN_TOLERANCE_MS)];
  assert.equal(twinAt(edge, 0, "duration"), true, "正好 1 秒也算接近");

  const outside = [item(1, 5000), item(2, 5000 + DURATION_TWIN_TOLERANCE_MS + 1)];
  assert.equal(twinAt(outside, 0, "duration"), false, "超过 1 秒不标记");
});

test("durationTwins：只看相邻项，相隔较远的同长不算", () => {
  const entries = [item(1, 1000), item(2, 5000), item(3, 1000)];
  assert.equal(twinAt(entries, 0, "duration"), false);
  assert.equal(twinAt(entries, 1, "duration"), false);
  assert.equal(twinAt(entries, 2, "duration"), false);
});

test("durationTwins：非视频、无时长、未加载的邻居不会误标", () => {
  const withImage = [item(1, 1000), item(2, 1000, "image"), item(3, 1000)];
  assert.equal(twinAt(withImage, 0, "duration"), false);
  assert.equal(twinAt(withImage, 2, "duration"), false);

  const withUnknown = [item(1, 1000), item(2, null), item(3, 1000)];
  assert.equal(twinAt(withUnknown, 0, "duration"), false);

  // id 99 未加载：1 与 99 不比较，99 与 2 也不比较
  const byId = new Map([[1, item(1, 1000)], [2, item(2, 1000)]]);
  assert.equal(isDurationTwinAt([1, 99, 2], 0, (id) => byId.get(id), "duration"), false);
  assert.equal(isDurationTwinAt([1, 99, 2], 1, (id) => byId.get(id), "duration"), false);
});

await run("durationTwins");
