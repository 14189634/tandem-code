/**
 * 摘要缓存（M3）
 *
 * 目的只有一个：同一个文件不重复花钱。验收要求命中率 > 90%。
 *
 * 缓存键 = 文件相对路径 + 内容哈希。内容变了自动失效，不需要手动清。
 * 落盘在 <工作区>/.tandem/cache/summaries.json（.tandem/ 已在 .gitignore）。
 *
 * 这一层不 import vscode，目录路径由调用方传入，所以能直接用 node 跑单测。
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface CacheEntry {
  /** 内容哈希，用来判断是否失效 */
  hash: string;
  /** 模型生成的摘要正文 */
  text: string;
  model: string;
  createdAt: number;
  /** 被命中过几次 */
  hits: number;
}

export interface CacheStats {
  /** 累计请求次数（含未命中） */
  requests: number;
  /** 累计命中次数 */
  hits: number;
}

export interface CacheFile {
  version: 1;
  entries: Record<string, CacheEntry>;
  stats: CacheStats;
}

export const CACHE_VERSION = 1;

export function emptyCache(): CacheFile {
  return { version: CACHE_VERSION, entries: {}, stats: { requests: 0, hits: 0 } };
}

/** 内容哈希取前 16 位就够区分了，缓存键不需要密码学强度 */
export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/** 摘要键：一个文件的摘要只有一个，内容变了换 hash */
export function summaryKey(relPath: string): string {
  return `file:${relPath}`;
}

export interface LookupResult {
  hit: boolean;
  text?: string;
  /** 命中但内容已变，需要重新生成 */
  stale: boolean;
}

/**
 * 查缓存。**不改缓存**——统计的累加由调用方决定（命中要记，未命中也要记）。
 */
export function lookup(cache: CacheFile, key: string, hash: string): LookupResult {
  const entry = cache.entries[key];
  if (!entry) return { hit: false, stale: false };
  if (entry.hash !== hash) return { hit: false, stale: true };
  return { hit: true, text: entry.text, stale: false };
}

/** 记一次请求，返回新对象（不改入参） */
export function recordRequest(cache: CacheFile, hit: boolean): CacheFile {
  return {
    ...cache,
    stats: {
      requests: cache.stats.requests + 1,
      hits: cache.stats.hits + (hit ? 1 : 0),
    },
  };
}

/** 写入/更新一条，返回新对象 */
export function put(
  cache: CacheFile,
  key: string,
  hash: string,
  text: string,
  model: string,
  now: number = Date.now(),
): CacheFile {
  const prev = cache.entries[key];
  const entry: CacheEntry = {
    hash,
    text,
    model,
    createdAt: now,
    hits: (prev?.hits ?? 0) + 1,
  };
  return { ...cache, entries: { ...cache.entries, [key]: entry } };
}

/** 命中率，0–1。没请求过时为 0 */
export function hitRate(cache: CacheFile): number {
  return cache.stats.requests === 0 ? 0 : cache.stats.hits / cache.stats.requests;
}

/** 清掉内容已失效的条目，返回新对象 */
export function pruneStale(cache: CacheFile, live: ReadonlyMap<string, string>): CacheFile {
  const entries: Record<string, CacheEntry> = {};
  let removed = 0;
  for (const [key, entry] of Object.entries(cache.entries)) {
    const hash = live.get(key);
    if (hash !== undefined && hash === entry.hash) entries[key] = entry;
    else removed += 1;
  }
  return removed === 0 ? cache : { ...cache, entries };
}

// ---------------------------------------------------------------- 落盘

export function cachePath(dir: string): string {
  return join(dir, 'summaries.json');
}

export async function loadCache(dir: string): Promise<CacheFile> {
  try {
    const raw = await readFile(cachePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!isCacheFile(parsed)) return emptyCache();
    return parsed;
  } catch {
    // 文件不存在、坏了、权限不够 —— 都当成空缓存，不阻塞主流程
    return emptyCache();
  }
}

export async function saveCache(dir: string, cache: CacheFile): Promise<void> {
  const file = cachePath(dir);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
}

function isCacheFile(v: unknown): v is CacheFile {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o.version !== CACHE_VERSION) return false;
  if (typeof o.entries !== 'object' || o.entries === null) return false;
  const stats = o.stats;
  if (typeof stats !== 'object' || stats === null) return false;
  const s = stats as Record<string, unknown>;
  return typeof s.requests === 'number' && typeof s.hits === 'number';
}
