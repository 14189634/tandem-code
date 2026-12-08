/**
 * 快照（M6 的安全网）
 *
 * 批量修复是这个扩展里唯一会一次动多处代码的功能，所以动手之前先把原文存下来。
 * 落盘在 `<工作区>/.tandem/snapshots/<时间戳>/manifest.json`，`path` 是工作区相对路径。
 *
 * 不依赖 git：目标项目可能根本不是 git 仓库（设计要求里明确写了要能降级）。
 * 就算项目是 git 仓库，快照也比 `git stash` 更直接——恢复是覆盖写，不需要懂 git。
 *
 * 纯逻辑（时间戳格式、校验）和 IO（读写目录）分开，前者能单测。
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SNAPSHOT_VERSION = 1;

/** 单个文件超过这个大小就不进快照，避免把仓库撑爆 */
export const MAX_FILE_BYTES = 512 * 1024;

export interface SnapshotFile {
  /** 工作区相对路径，正斜杠 */
  path: string;
  content: string;
}

export interface SnapshotManifest {
  version: 1;
  createdAt: number;
  label: string;
  files: SnapshotFile[];
  /** 因为太大或读不了而没存的路径 */
  skipped: string[];
}

export interface SnapshotEntry {
  /** 快照目录名，如 20261208-192500 */
  name: string;
  /** 绝对路径 */
  dir: string;
  manifest: SnapshotManifest;
}

/** 目录名：20261208-192500（本地时间，按字典序就是时间序） */
export function snapshotStamp(now: number): string {
  const d = new Date(now);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 相对路径必须留在工作区内 */
export function isSafeRelativePath(p: string): boolean {
  if (p.length === 0) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  return !p.split(/[\\/]/).includes('..');
}

export function manifestValid(v: unknown): v is SnapshotManifest {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o.version !== SNAPSHOT_VERSION) return false;
  if (typeof o.createdAt !== 'number') return false;
  if (typeof o.label !== 'string') return false;
  if (!Array.isArray(o.files)) return false;
  if (!Array.isArray(o.skipped)) return false;
  return o.files.every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const file = f as Record<string, unknown>;
    return typeof file.path === 'string' && typeof file.content === 'string';
  });
}

export function snapshotsRoot(root: string): string {
  return join(root, '.tandem', 'snapshots');
}

/** 写一份快照，返回快照目录的绝对路径 */
export async function createSnapshot(
  root: string,
  label: string,
  files: readonly SnapshotFile[],
  skipped: readonly string[] = [],
  now: number = Date.now(),
): Promise<string> {
  // 先把父目录建出来。否则下面 mkdir(dir) 抛的是 ENOENT，会被误判成「已存在」而无限重试
  const base = snapshotsRoot(root);
  await mkdir(base, { recursive: true });

  let name = snapshotStamp(now);
  let dir = join(base, name);
  let suffix = 1;

  for (;;) {
    try {
      await mkdir(dir);
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      // 只有「已存在」才换名字重试；别的错误（权限、磁盘满）直接上抛
      if (code !== 'EEXIST') throw err;
      suffix += 1;
      if (suffix > 50) throw new Error('无法创建快照目录：同一秒内创建过多');
      name = `${snapshotStamp(now)}-${suffix}`;
      dir = join(base, name);
    }
  }

  const manifest: SnapshotManifest = {
    version: SNAPSHOT_VERSION,
    createdAt: now,
    label,
    files: [...files],
    skipped: [...skipped],
  };
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return dir;
}

/** 列出全部快照，新的在前 */
export async function listSnapshots(root: string): Promise<SnapshotEntry[]> {
  const base = snapshotsRoot(root);
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }

  const out: SnapshotEntry[] = [];
  for (const name of names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))) {
    const dir = join(base, name);
    try {
      const raw = await readFile(join(dir, 'manifest.json'), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (manifestValid(parsed)) out.push({ name, dir, manifest: parsed });
    } catch {
      // 目录损坏就当它不存在，不阻塞列表
    }
  }
  return out;
}

export interface RestoreResult {
  restored: string[];
  failed: Array<{ path: string; reason: string }>;
}

/** 把快照里的内容写回文件（覆盖） */
export async function restoreSnapshot(root: string, entry: SnapshotEntry): Promise<RestoreResult> {
  const restored: string[] = [];
  const failed: Array<{ path: string; reason: string }> = [];

  for (const file of entry.manifest.files) {
    if (!isSafeRelativePath(file.path)) {
      failed.push({ path: file.path, reason: '路径越界，已拒绝' });
      continue;
    }
    try {
      const abs = join(root, file.path);
      await mkdir(join(abs, '..'), { recursive: true });
      await writeFile(abs, file.content, 'utf8');
      restored.push(file.path);
    } catch (err) {
      failed.push({ path: file.path, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { restored, failed };
}

/** 从磁盘读一组文件，做好大小过滤，供 createSnapshot 直接用 */
export async function readForSnapshot(
  root: string,
  relPaths: readonly string[],
): Promise<{ files: SnapshotFile[]; skipped: string[] }> {
  const files: SnapshotFile[] = [];
  const skipped: string[] = [];

  for (const rel of relPaths) {
    if (!isSafeRelativePath(rel)) {
      skipped.push(rel);
      continue;
    }
    try {
      const content = await readFile(join(root, rel), 'utf8');
      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
        skipped.push(rel);
        continue;
      }
      files.push({ path: rel, content });
    } catch {
      skipped.push(rel);
    }
  }

  return { files, skipped };
}
