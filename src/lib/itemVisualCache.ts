import type { Item } from "../types";
import { getItemVisual } from "./db";
import { registerPerfStats } from "./mainPerf";

type Listener = (path: string | null) => void;
interface Entry {
  item: Item;
  listeners: Set<Listener>;
  running: boolean;
  value?: string | null;
  expiresAt: number;
}

const entries = new Map<string, Entry>();
const MAX_CONCURRENT = 4;
const MAX_CACHED = 8192;
let running = 0;
// 滚动期间暂停新的取图任务：缩略图生成会占 CPU/IO，停下来再补，滚动才跟手
let paused = false;
export function setVisualLoadingPaused(value: boolean): void {
  if (paused === value) return;
  paused = value;
  if (!value) pump();
}
// 待取队列：订阅时只入队，避免每次挂载都遍历整张缓存表（大列表滚动时是主要卡顿源）
const queue: string[] = [];
const queued = new Set<string>();

function enqueue(key: string) {
  if (queued.has(key)) return;
  queued.add(key);
  queue.push(key);
  pump();
}

registerPerfStats("itemVisuals", () => {
  let valueChars = 0;
  let resolved = 0;
  for (const entry of entries.values()) {
    if (typeof entry.value === "string") {
      resolved += 1;
      valueChars += entry.value.length;
    }
  }
  return { entries: entries.size, resolved, valueChars };
});

export function itemVisualKey(item: Item): string {
  return JSON.stringify([item.id, item.path, item.type, item.is_missing, item.icon_path, item.auto_icon_path ?? null]);
}

/** 自定义图标与已缓存的自动缩略图可以直接显示，失效对象保留类型图标。 */
export function immediateItemVisual(item: Item): string | null | undefined {
  if (item.icon_path?.trim()) return item.icon_path.trim();
  if (item.is_missing) return null;
  if (item.auto_icon_path?.trim()) return item.auto_icon_path.trim();
  // 图片不再直接用原图：全尺寸解码会把大图列表拖到卡死，
  // 统一走 256px 缩略图（后端生成并缓存），未就绪时先显示类型图标。
  return undefined;
}

function trimCache() {
  for (const [key, entry] of entries) {
    if (entries.size <= MAX_CACHED) break;
    if (!entry.running && entry.listeners.size === 0) entries.delete(key);
  }
}

function pump() {
  if (paused) return;
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const key = queue.shift()!;
    queued.delete(key);
    const entry = entries.get(key);
    if (!entry || entry.running || entry.value !== undefined || entry.listeners.size === 0) continue;
    entry.running = true;
    running++;
    void getItemVisual(entry.item.id).then((visual) => {
      entry.value = visual.path === entry.item.path ? visual.icon_path : null;
      entry.expiresAt = Date.now() + (entry.value ? 5 * 60_000 : 60_000);
    }, (error: unknown) => {
      console.warn("读取对象图标失败", error);
      entry.value = null;
      // 失败/空值冷却 60s：与后端 .none 冷却（10min）同向收敛，滚动回访不再密集重打 IPC
      entry.expiresAt = Date.now() + 60_000;
    }).finally(() => {
      running--;
      entry.running = false;
      if (entries.get(key) === entry) {
        for (const listener of entry.listeners) listener(entry.value ?? null);
      }
      trimCache();
      pump();
    });
  }
}

/** 可见组件共享请求；组件离屏后撤销尚未开始的任务。 */
export function subscribeItemVisual(item: Item, listener: Listener): () => void {
  const immediate = immediateItemVisual(item);
  if (immediate !== undefined) {
    listener(immediate);
    return () => {};
  }
  const key = itemVisualKey(item);
  let entry = entries.get(key);
  // TTL 只淘汰可丢的缓存。仍有订阅或在途请求时保留同一条目并重新拉取，
  // 避免第二个组件挂载时把第一个组件的 listener 一起删掉。
  if (entry?.value !== undefined && entry.expiresAt <= Date.now()) {
    if (entry.running || entry.listeners.size > 0) {
      entry.value = undefined;
      entry.expiresAt = 0;
    } else {
      entries.delete(key);
      entry = undefined;
    }
  }
  if (!entry) {
    entry = { item, listeners: new Set(), running: false, expiresAt: 0 };
    entries.set(key, entry);
  }
  const subscribed = entry;
  subscribed.listeners.add(listener);
  if (subscribed.value !== undefined) listener(subscribed.value);
  else enqueue(key);
  return () => {
    subscribed.listeners.delete(listener);
    const current = entries.get(key);
    if (current?.listeners === subscribed.listeners && !current.running && current.value === undefined && current.listeners.size === 0) entries.delete(key);
    trimCache();
  };
}

/** 刷新成功时重新读取可见对象，现有订阅持续接收更新。 */
export function invalidateItemVisuals() {
  for (const [key, entry] of entries) {
    if (entry.listeners.size === 0) entries.delete(key);
    else {
      entries.set(key, { item: entry.item, listeners: entry.listeners, running: false, expiresAt: 0 });
      enqueue(key);
    }
  }
}
