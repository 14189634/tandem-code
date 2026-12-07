/**
 * 报错差分 · 纯函数层（M1）
 *
 * 这一层不 import vscode —— 目的是能被 node 直接跑单测。
 * VS Code 相关的部分全在 watcher.ts。
 *
 * 三条设计铁律（对应《具体实施.md》§3）：
 *
 * 1. key = (文件, code, 归一化 message)，**绝不含行号**。
 *    改一个空行会让后面所有行号 +1；用行号做 key 就会报「修掉 20、新增 20」，
 *    而你其实什么都没改。这是这个功能唯一的致命 bug 来源。
 *
 * 2. 用多重集计数，不用集合。
 *    同一个文件里两处一模一样的错是真实存在的（复制粘贴的代码）。
 *    用 Set 会把 2 条压成 1 条，修掉一条时报「无变化」。
 *
 * 3. 归一化宁可过分裂，不可错合并。
 *    合并错了会把两个不同的错误当成同一个，让你以为修好了。
 *    分裂了最多是多显示几行，人一眼能看出是同一个问题。
 */

export type Severity = 'error' | 'warning' | 'info' | 'hint';

const SEVERITY_RANK: Record<Severity, number> = { error: 3, warning: 2, info: 1, hint: 0 };

/** 快照最多保留多少条，防止超大项目把 workspaceState 撑爆 */
export const MAX_ENTRIES = 3000;

/** key 分隔符：用 NUL，因为 message 里不可能出现 */
const KEY_SEP = '\u0000';

export interface RawDiagnostic {
  /** 已归一化的路径（工作区相对、/ 分隔） */
  file: string;
  /** 原始 code，可能是 string / number / { value } */
  code: unknown;
  message: string;
  severity: Severity;
}

export interface DiagnosticEntry {
  key: string;
  file: string;
  code: string;
  message: string;
  severity: Severity;
  /** 同一 key 出现了几次 */
  count: number;
}

export interface Snapshot {
  savedAt: number;
  /** 原始诊断条数（含重复） */
  total: number;
  errorCount: number;
  warningCount: number;
  entries: DiagnosticEntry[];
  /** 超过 MAX_ENTRIES 被截断 */
  truncated: boolean;
}

export interface DiffItem {
  file: string;
  code: string;
  message: string;
  severity: Severity;
  /** 基线里的条数 */
  before: number;
  /** 当前的条数 */
  after: number;
  /** after - before：负数是修掉了 */
  delta: number;
}

export interface DiffResult {
  baseline: { total: number; errorCount: number; warningCount: number; savedAt: number; truncated: boolean };
  current: { total: number; errorCount: number; warningCount: number; truncated: boolean };
  fixed: DiffItem[];
  added: DiffItem[];
  persisted: DiffItem[];
  /** 修掉的条数（多重集差） */
  fixedCount: number;
  /** 新增的条数 */
  addedCount: number;
  /** 两边都在的条数 */
  persistedCount: number;
  unchanged: boolean;
}

// ---------------------------------------------------------------- 归一化

/**
 * 把 VS Code 的 Diagnostic.code 统一成字符串。
 * 可能是 string、number，或 { value, target } 对象。
 */
export function normalizeCode(code: unknown): string {
  if (code === undefined || code === null) return '';
  if (typeof code === 'string') return code.trim();
  if (typeof code === 'number') return String(code);
  if (typeof code === 'object' && 'value' in code) {
    const v = (code as { value: unknown }).value;
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return '';
}

/**
 * 去掉消息里的位置信息，保留真正的语义。
 *
 * 只去掉**明确是位置**的片段：`(12,5)`、`[3,10]`、`line 42`、`Ln 7, Col 3`。
 * 普通数字一律保留 —— 因为「Expected 3 arguments, but got 2」里的 3 和 2 是语义的一部分，
 * 抹掉它会让两种不同的错误合并成一种。
 */
export function normalizeMessage(raw: string): string {
  if (!raw) return '';
  let s = raw.replace(/\s+/g, ' ').trim();
  // (12,5) / ( 12 , 5 )
  s = s.replace(/\(\s*\d+\s*,\s*\d+\s*\)/g, '');
  // [12,5]
  s = s.replace(/\[\s*\d+\s*,\s*\d+\s*\]/g, '');
  // line 42 / line 42, column 7 / at line 42
  s = s.replace(/\bline\s+\d+(?:\s*,\s*col(?:umn)?\s*\d+)?/gi, '');
  // Ln 7, Col 3
  s = s.replace(/\bLn\s+\d+(?:\s*,\s*Col\s*\d+)?/gi, '');
  return s.replace(/\s+/g, ' ').trim();
}

/** 路径归一化：反斜杠转正斜杠，去掉开头的 ./ */
export function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function makeKey(file: string, code: string, message: string): string {
  return `${file}${KEY_SEP}${code}${KEY_SEP}${message}`;
}

// ---------------------------------------------------------------- 快照

function compareEntries(a: DiagnosticEntry, b: DiagnosticEntry): number {
  const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (bySeverity !== 0) return bySeverity;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

export function buildSnapshot(items: readonly RawDiagnostic[], savedAt: number): Snapshot {
  const map = new Map<string, DiagnosticEntry>();
  let errorCount = 0;
  let warningCount = 0;

  for (const item of items) {
    const file = normalizePath(item.file);
    const code = normalizeCode(item.code);
    const message = normalizeMessage(item.message);
    const key = makeKey(file, code, message);

    if (item.severity === 'error') errorCount += 1;
    else if (item.severity === 'warning') warningCount += 1;

    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[existing.severity]) {
        existing.severity = item.severity;
      }
    } else {
      map.set(key, { key, file, code, message, severity: item.severity, count: 1 });
    }
  }

  const all = [...map.values()].sort(compareEntries);
  const truncated = all.length > MAX_ENTRIES;

  return {
    savedAt,
    total: items.length,
    errorCount,
    warningCount,
    entries: truncated ? all.slice(0, MAX_ENTRIES) : all,
    truncated,
  };
}

// ---------------------------------------------------------------- 差分

export function diffSnapshots(baseline: Snapshot, current: Snapshot): DiffResult {
  const before = new Map(baseline.entries.map((e) => [e.key, e] as const));
  const after = new Map(current.entries.map((e) => [e.key, e] as const));

  const fixed: DiffItem[] = [];
  const added: DiffItem[] = [];
  const persisted: DiffItem[] = [];
  let fixedCount = 0;
  let addedCount = 0;
  let persistedCount = 0;

  for (const [key, b] of before) {
    const a = after.get(key);
    const ac = a?.count ?? 0;
    if (ac < b.count) {
      fixed.push({ ...pick(b), before: b.count, after: ac, delta: ac - b.count });
      fixedCount += b.count - ac;
    } else if (ac > b.count) {
      added.push({ ...pick(a ?? b), before: b.count, after: ac, delta: ac - b.count });
      addedCount += ac - b.count;
    }
    if (ac > 0) {
      persisted.push({ ...pick(a ?? b), before: b.count, after: ac, delta: 0 });
      persistedCount += Math.min(b.count, ac);
    }
  }

  // 基线里完全没有的 key
  for (const [key, a] of after) {
    if (before.has(key)) continue;
    added.push({ ...pick(a), before: 0, after: a.count, delta: a.count });
    addedCount += a.count;
  }

  const sortItems = (list: DiffItem[]): DiffItem[] => list.sort(compareDiffItems);
  sortItems(fixed);
  sortItems(added);
  sortItems(persisted);

  return {
    baseline: {
      total: baseline.total,
      errorCount: baseline.errorCount,
      warningCount: baseline.warningCount,
      savedAt: baseline.savedAt,
      truncated: baseline.truncated,
    },
    current: {
      total: current.total,
      errorCount: current.errorCount,
      warningCount: current.warningCount,
      truncated: current.truncated,
    },
    fixed,
    added,
    persisted,
    fixedCount,
    addedCount,
    persistedCount,
    unchanged: fixedCount === 0 && addedCount === 0,
  };
}

function pick(e: DiagnosticEntry): Omit<DiffItem, 'before' | 'after' | 'delta'> {
  return { file: e.file, code: e.code, message: e.message, severity: e.severity };
}

function compareDiffItems(a: DiffItem, b: DiffItem): number {
  const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (bySeverity !== 0) return bySeverity;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

// ---------------------------------------------------------------- 呈现

/**
 * 状态栏一行摘要。
 * 例：`25 → 9 · 修掉 16`、`9 → 12 · 新增 3`、`9 · 无变化`
 */
export function formatSummary(diff: DiffResult): string {
  const b = diff.baseline.errorCount;
  const c = diff.current.errorCount;
  if (diff.unchanged) return `${c} · 无变化`;
  const parts: string[] = [`${b} → ${c}`];
  if (diff.fixedCount > 0) parts.push(`修掉 ${diff.fixedCount}`);
  if (diff.addedCount > 0) parts.push(`新增 ${diff.addedCount}`);
  return parts.join(' · ');
}

/** 完整差分报告，写进输出面板 */
export function describeDiff(diff: DiffResult): string[] {
  const lines: string[] = [];
  const b = diff.baseline;
  const c = diff.current;

  lines.push('');
  lines.push('================ 报错变化 ================');
  lines.push(`基线          ${b.total} 条（${b.errorCount} 错误 · ${b.warningCount} 警告） · ${new Date(b.savedAt).toLocaleString()}`);
  lines.push(`当前          ${c.total} 条（${c.errorCount} 错误 · ${c.warningCount} 警告）`);
  lines.push(`差分          修掉 ${diff.fixedCount} · 新增 ${diff.addedCount} · 遗留 ${diff.persistedCount}`);
  if (b.truncated || c.truncated) {
    lines.push(`⚠ 条目超过 ${MAX_ENTRIES} 条被截断，差分结果只覆盖前 ${MAX_ENTRIES} 条。`);
  }

  if (diff.unchanged) {
    lines.push('');
    lines.push('结论：没有变化。');
    lines.push('==========================================');
    return lines;
  }

  appendSection(lines, '新增', diff.added);
  appendSection(lines, '修掉', diff.fixed);
  appendSection(lines, '遗留', diff.persisted);

  lines.push('');
  if (diff.addedCount > 0) {
    lines.push('结论：有新增报错。先确认是不是刚才那次修改引起的 —— 如果是，Ctrl+Z 退回比继续往下修更省事。');
  } else {
    lines.push('结论：只减不增，这一轮改得干净。');
  }
  lines.push('==========================================');
  return lines;
}

function appendSection(lines: string[], title: string, items: readonly DiffItem[]): void {
  if (items.length === 0) return;
  lines.push('');
  lines.push(`— ${title}（${items.length} 类）—`);
  for (const item of items) {
    const times = item.delta === 0 ? '' : item.before === 0 ? ` ×${item.after}` : ` ×${Math.abs(item.delta)}`;
    const code = item.code ? ` [${item.code}]` : '';
    const sev = item.severity === 'error' ? 'E' : item.severity === 'warning' ? 'W' : 'I';
    lines.push(`  ${sev} ${item.file}${code}${times}`);
    if (item.message) lines.push(`      ${item.message}`);
  }
}
