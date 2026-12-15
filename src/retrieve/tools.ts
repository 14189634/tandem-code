/**
 * 6 个只读检索工具的 VS Code 适配层。
 *
 * 只读铁律：这里**只调用读 API**（executeWorkspaceSymbolProvider /
 * executeReferenceProvider / openTextDocument / findFiles / readDirectory /
 * fs.stat / fs.readFile / getDiagnostics）。没有写文件、改 buffer、执行命令。
 *
 * 纯逻辑（schema、参数校验、格式化、截断口径）在 toolspec.ts，那边能脱离
 * VS Code 单测；本文件只做 API 调用与结果拼装。
 */

import * as vscode from 'vscode';
import type { ToolOutput } from './loop';
import {
  DIAGNOSTICS_MAX_RESULTS,
  GREP_MAX_FILE_BYTES,
  GREP_MAX_FILES,
  GREP_MAX_HITS,
  GREP_MAX_LINE_CHARS,
  LIST_FILES_DEFAULT_DEPTH,
  LIST_FILES_MAX_ENTRIES,
  READ_FILE_MAX_LINES,
  REFERENCES_MAX_RESULTS,
  SYMBOL_MAX_RESULTS,
  TOOL_DEFINITIONS,
  collapseOneLine,
  formatDiagnosticLine,
  formatDiagnosticsResult,
  formatFileListing,
  formatFileSlice,
  formatGrepLine,
  formatGrepResult,
  formatListEntry,
  formatReferenceLine,
  formatReferencesResult,
  formatSymbolHit,
  symbolKindLabel,
  validateToolArgs,
  type GetDiagnosticsArgs,
  type GrepArgs,
  type ListFilesArgs,
  type ReadFileArgs,
  type ToolArgs,
  type ToolName,
  type FindReferencesArgs,
  type FindSymbolArgs,
} from './toolspec';

export { TOOL_DEFINITIONS };
export type { ToolDefinition } from '../llm/client';

export interface ExecuteToolOptions {
  /** 工具失败时记一行日志（可选） */
  output?: vscode.OutputChannel;
  /** 用户取消信号 */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------- 共享助手

function workspaceRoot(): vscode.WorkspaceFolder {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('当前没有打开文件夹（工作区），无法执行检索工具');
  }
  return folder;
}

/** 工作区相对路径（已校验安全）→ Uri */
function uriFor(rel: string): vscode.Uri {
  const root = workspaceRoot();
  const parts = rel.split('/').filter((s) => s.length > 0);
  return vscode.Uri.joinPath(root.uri, ...parts);
}

/** Uri → 工作区相对路径；不在工作区内返回 undefined */
function toRelPath(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string | undefined {
  const rootPath = folder.uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const full = uri.fsPath.replace(/\\/g, '/');
  const ci = process.platform === 'win32';
  const a = ci ? full.toLowerCase() : full;
  const b = ci ? rootPath.toLowerCase() : rootPath;
  if (a === b) return '';
  if (a.startsWith(`${b}/`)) return full.slice(rootPath.length + 1);
  return undefined;
}

function sameFileUri(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.fsPath === b.fsPath) return true;
  return process.platform === 'win32' && a.fsPath.toLowerCase() === b.fsPath.toLowerCase();
}

function isSameRelPath(a: string, b: string): boolean {
  if (a === b) return true;
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase();
}

function displayPath(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string {
  return toRelPath(folder, uri) ?? uri.fsPath.replace(/\\/g, '/');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 拿一个文件的 TextDocument：优先已打开的缓冲区（未保存的编辑才是真相），
 * 没打开再 openTextDocument（只读，不改任何东西）。
 */
async function getDocument(uri: vscode.Uri, rel: string): Promise<vscode.TextDocument> {
  const open = vscode.workspace.textDocuments.find((d) => sameFileUri(d.uri, uri));
  if (open) return open;
  try {
    return await vscode.workspace.openTextDocument(uri);
  } catch (err) {
    throw new Error(
      `读不到文件 ${rel}：${errorMessage(err)}（路径相对工作区根目录、用正斜杠；文件可能不存在、是目录或无权读取）`,
    );
  }
}

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('检索已取消：用户中止了本次检索');
}

// ---------------------------------------------------------------- find_symbol

async function findSymbol(args: FindSymbolArgs): Promise<ToolOutput> {
  const root = workspaceRoot();
  const raw = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
    'vscode.executeWorkspaceSymbolProvider',
    args.query,
  );
  const all = Array.isArray(raw) ? raw : [];
  if (all.length === 0) {
    return {
      text: `没有找到匹配「${args.query}」的符号。可以换更短的名字片段，或先用 list_files / grep 探查。`,
      lines: 0,
    };
  }

  const out: string[] = [];
  let truncated = false;
  for (const s of all) {
    if (out.length >= SYMBOL_MAX_RESULTS) {
      truncated = true;
      break;
    }
    const uri = s.location?.uri;
    if (!uri) continue;
    const rel = displayPath(root, uri);
    const line = (s.location.range?.start?.line ?? 0) + 1;
    out.push(formatSymbolHit(rel, line, s.name, symbolKindLabel(s.kind)));
  }

  if (out.length === 0) {
    return { text: `没有找到匹配「${args.query}」的符号。`, lines: 0 };
  }
  let text = out.join('\n');
  if (truncated) {
    text += `\n[已截断：只列出前 ${SYMBOL_MAX_RESULTS} 个符号，请换更精确的 query]`;
  }
  return { text, lines: out.length };
}

// ---------------------------------------------------------------- find_references

function normalizeLocations(raw: unknown): vscode.Location[] {
  if (!Array.isArray(raw)) return [];
  const out: vscode.Location[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const it = item as {
      uri?: vscode.Uri;
      range?: vscode.Range;
      targetUri?: vscode.Uri;
      targetRange?: vscode.Range;
      targetSelectionRange?: vscode.Range;
    };
    if (it.uri && it.range) {
      out.push(new vscode.Location(it.uri, it.range));
      continue;
    }
    if (it.targetUri) {
      const range = it.targetSelectionRange ?? it.targetRange;
      if (range) out.push(new vscode.Location(it.targetUri, range));
    }
  }
  return out;
}

async function findReferences(args: FindReferencesArgs): Promise<ToolOutput> {
  const root = workspaceRoot();
  const uri = uriFor(args.path);
  // schema 里的 line / character 是 1 起始（给人/模型看的口径），VS Code 的 Position 是 0 起始
  const position = new vscode.Position(Math.max(0, args.line - 1), Math.max(0, args.character - 1));

  let locations: vscode.Location[] = [];
  try {
    const raw = await vscode.commands.executeCommand<unknown>(
      'vscode.executeReferenceProvider',
      uri,
      position,
    );
    locations = normalizeLocations(raw);
  } catch (err) {
    return {
      text: formatReferencesResult([], 'provider_error', errorMessage(err)),
      lines: 0,
    };
  }

  if (locations.length === 0) {
    return { text: formatReferencesResult([], 'empty'), lines: 0 };
  }

  const out: string[] = [];
  let truncated = false;
  for (const loc of locations) {
    if (out.length >= REFERENCES_MAX_RESULTS) {
      truncated = true;
      break;
    }
    const rel = displayPath(root, loc.uri);
    const lineNo = loc.range.start.line + 1;
    let context = '（无法读取该行内容）';
    try {
      const doc = await getDocument(loc.uri, rel);
      if (loc.range.start.line < doc.lineCount) {
        const rawLine = doc.lineAt(loc.range.start.line).text;
        context = collapseOneLine(rawLine, GREP_MAX_LINE_CHARS) || '（空行）';
      }
    } catch {
      // 读不到上下文就保留占位，不因一处引用读失败而丢掉整份结果
    }
    out.push(formatReferenceLine(rel, lineNo, context));
  }

  let text = formatReferencesResult(out, 'ok');
  if (truncated) {
    text += `\n[已截断：只列出前 ${REFERENCES_MAX_RESULTS} 处引用]`;
  }
  return { text, lines: out.length };
}

// ---------------------------------------------------------------- read_file

async function readFile(args: ReadFileArgs): Promise<ToolOutput> {
  const uri = uriFor(args.path);
  const doc = await getDocument(uri, args.path);
  const total = doc.lineCount;

  if (total === 0) {
    return {
      text: formatFileSlice({ path: args.path, totalLines: 0, startLine: 1, lines: [] }),
      lines: 0,
    };
  }

  const start = args.start_line ?? 1;
  if (start > total) {
    return {
      text: `读不到 ${args.path}：start_line=${start} 超出了文件总行数 ${total}。`,
      lines: 0,
    };
  }

  // 单次最多读 READ_FILE_MAX_LINES 行：既护上下文，也保护文件本身不整本读入
  const requestedEnd = args.end_line ?? start + READ_FILE_MAX_LINES - 1;
  const end = Math.min(total, requestedEnd, start + READ_FILE_MAX_LINES - 1);

  const lines: string[] = [];
  for (let i = start; i <= end; i += 1) {
    lines.push(doc.lineAt(i - 1).text);
  }

  return {
    text: formatFileSlice({ path: args.path, totalLines: total, startLine: start, lines }),
    lines: lines.length,
  };
}

// ---------------------------------------------------------------- grep

async function readTextForGrep(uri: vscode.Uri): Promise<{ ok: true; text: string } | { ok: false; skipped: true }> {
  // 已打开的文档优先（未保存编辑是真相）
  const open = vscode.workspace.textDocuments.find((d) => sameFileUri(d.uri, uri));
  if (open) {
    const text = open.getText();
    if (text.includes('\u0000')) return { ok: false, skipped: true };
    return { ok: true, text };
  }

  let size = -1;
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    size = stat.size;
  } catch {
    return { ok: false, skipped: true };
  }
  if (size > GREP_MAX_FILE_BYTES) return { ok: false, skipped: true };

  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(uri);
  } catch {
    return { ok: false, skipped: true };
  }
  if (bytes.length > GREP_MAX_FILE_BYTES) return { ok: false, skipped: true };
  // 前 8KB 里出现 NUL 就当作二进制文件，跳过（避免把图片/编译产物当文本扫）
  const probe = bytes.length > 8192 ? bytes.subarray(0, 8192) : bytes;
  for (const b of probe) {
    if (b === 0) return { ok: false, skipped: true };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8').decode(bytes);
  } catch {
    return { ok: false, skipped: true };
  }
  return { ok: true, text };
}

async function grepWorkspace(args: GrepArgs, signal?: AbortSignal): Promise<ToolOutput> {
  let regex: RegExp;
  try {
    regex = new RegExp(args.pattern);
  } catch (err) {
    throw new Error(`正则不合法：${errorMessage(err)}（pattern=${JSON.stringify(args.pattern)}）`);
  }

  const root = workspaceRoot();
  const include = args.glob ?? '**/*';
  const exclude = '**/{node_modules,.git}/**';

  let uris: vscode.Uri[];
  try {
    uris = await vscode.workspace.findFiles(include, exclude, GREP_MAX_FILES + 1);
  } catch (err) {
    throw new Error(`搜索文件失败（glob=${JSON.stringify(include)}）：${errorMessage(err)}`);
  }
  const filesTruncated = uris.length > GREP_MAX_FILES;
  if (filesTruncated) uris = uris.slice(0, GREP_MAX_FILES);

  const hits: string[] = [];
  let scanned = 0;
  let skipped = 0;
  let hitsTruncated = false;

  scan: for (const uri of uris) {
    ensureActive(signal);
    if (hits.length >= GREP_MAX_HITS) {
      hitsTruncated = true;
      break;
    }
    const loaded = await readTextForGrep(uri);
    if (!loaded.ok) {
      skipped += 1;
      continue;
    }
    scanned += 1;
    const rel = displayPath(root, uri);
    const lines = loaded.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i] ?? '';
      if (!regex.test(rawLine)) continue;
      hits.push(formatGrepLine(rel, i + 1, collapseOneLine(rawLine, GREP_MAX_LINE_CHARS)));
      if (hits.length >= GREP_MAX_HITS) {
        hitsTruncated = true;
        break scan;
      }
    }
  }

  return {
    text: formatGrepResult({
      pattern: args.pattern,
      hits,
      scannedFiles: scanned,
      truncated: hitsTruncated || filesTruncated,
      limit: GREP_MAX_HITS,
      skippedFiles: skipped,
    }),
    lines: hits.length,
  };
}

// ---------------------------------------------------------------- list_files

const LIST_SKIP_DIRS = new Set(['node_modules', '.git']);

async function listFiles(args: ListFilesArgs, signal?: AbortSignal): Promise<ToolOutput> {
  const root = workspaceRoot();
  const startRel = args.path;
  const baseUri = startRel ? uriFor(startRel) : root.uri;
  const depth = args.depth ?? LIST_FILES_DEFAULT_DEPTH;

  try {
    const stat = await vscode.workspace.fs.stat(baseUri);
    if (stat.type !== vscode.FileType.Unknown && (stat.type & vscode.FileType.Directory) === 0) {
      throw new Error(`${startRel ?? '.'} 不是目录`);
    }
  } catch (err) {
    const msg = errorMessage(err);
    if (msg.endsWith('不是目录')) throw err;
    throw new Error(`目录不存在或读不到：${startRel ?? '.'}（${msg}）`);
  }

  const out: string[] = [];
  let truncated = false;
  const prefix = startRel ?? '';

  const walk = async (uri: vscode.Uri, relPrefix: string, remainingDepth: number): Promise<void> => {
    ensureActive(signal);
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(uri);
    } catch (err) {
      if (relPrefix === prefix) {
        throw new Error(`读取目录失败：${relPrefix || '.'}（${errorMessage(err)}）`);
      }
      return; // 子目录读不了就跳过，不拖垮整次列举
    }

    // 目录在前、文件在后，同类按名字排 —— 输出稳定，模型好应对
    entries.sort((a, b) => {
      const aDir = (a[1] & vscode.FileType.Directory) !== 0 ? 0 : 1;
      const bDir = (b[1] & vscode.FileType.Directory) !== 0 ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });

    for (const [name, kind] of entries) {
      if (out.length >= LIST_FILES_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      const isDir = (kind & vscode.FileType.Directory) !== 0;
      if (isDir && LIST_SKIP_DIRS.has(name)) continue;
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      out.push(formatListEntry(rel, isDir));
      if (isDir && remainingDepth > 1) {
        await walk(vscode.Uri.joinPath(uri, name), rel, remainingDepth - 1);
        if (truncated) return;
      }
    }
  };

  await walk(baseUri, prefix, depth);

  return {
    text: formatFileListing(out, truncated, LIST_FILES_MAX_ENTRIES),
    lines: out.length,
  };
}

// ---------------------------------------------------------------- get_diagnostics

interface DiagRow {
  rel: string;
  line: number;
  severity: number;
  message: string;
}

async function getDiagnostics(args: GetDiagnosticsArgs): Promise<ToolOutput> {
  const root = workspaceRoot();
  const target = args.path;
  const all = vscode.languages.getDiagnostics();
  const rows: DiagRow[] = [];

  for (const [uri, diags] of all) {
    const rel = toRelPath(root, uri);
    if (rel === undefined || rel.length === 0) continue; // 只看工作区内的文件
    if (target !== undefined && !isSameRelPath(rel, target)) continue;
    for (const d of diags) {
      rows.push({
        rel,
        line: d.range.start.line + 1,
        severity: d.severity,
        message: collapseOneLine(d.message, GREP_MAX_LINE_CHARS),
      });
    }
  }

  // 稳定排序（路径 → 行号 → 严重度），保证截断后的前 N 条可复现
  rows.sort((a, b) => {
    if (a.rel !== b.rel) return a.rel < b.rel ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.severity - b.severity;
  });

  const truncated = rows.length > DIAGNOSTICS_MAX_RESULTS;
  const kept = truncated ? rows.slice(0, DIAGNOSTICS_MAX_RESULTS) : rows;
  const lines = kept.map((r) => formatDiagnosticLine(r.rel, r.line, r.severity, r.message));

  return {
    text: formatDiagnosticsResult({
      lines,
      truncated,
      limit: DIAGNOSTICS_MAX_RESULTS,
      scopeLabel: target ?? '工作区',
    }),
    lines: lines.length,
  };
}

// ---------------------------------------------------------------- 入口

/**
 * 执行一个检索工具。未知工具名、参数不合法、路径越界一律抛 Error（中文、
 * 可读）；循环（retrieve/loop.ts）会 catch 并转成 tool 消息，不会挂。
 *
 * 返回的 `lines` 是**这次实际返回的数据行数**，计入循环的 maxLines 预算；
 * 这里不做预算截断（预算归循环判），只做各工具自己的单次上限。
 */
export async function executeTool(
  name: string,
  rawArgs: Record<string, unknown>,
  opts: ExecuteToolOptions = {},
): Promise<ToolOutput> {
  let args: ToolArgs;
  try {
    args = validateToolArgs(name, rawArgs);
  } catch (err) {
    opts.output?.appendLine(`[tool] ${String(name)} 参数校验失败：${errorMessage(err)}`);
    throw err;
  }

  ensureActive(opts.signal);
  try {
    switch (args.name) {
      case 'find_symbol':
        return await findSymbol(args);
      case 'find_references':
        return await findReferences(args);
      case 'read_file':
        return await readFile(args);
      case 'grep':
        return await grepWorkspace(args, opts.signal);
      case 'list_files':
        return await listFiles(args, opts.signal);
      case 'get_diagnostics':
        return await getDiagnostics(args);
      default:
        throw new Error(`未知工具：${String((args as { name?: unknown }).name)}`);
    }
  } catch (err) {
    opts.output?.appendLine(`[tool] ${args.name} 执行失败：${errorMessage(err)}`);
    throw err;
  }
}

export const KNOWN_TOOL_NAMES: readonly ToolName[] = TOOL_DEFINITIONS.map(
  (d) => d.function.name as ToolName,
);
