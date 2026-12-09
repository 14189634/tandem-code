/**
 * 报错归因 · VS Code 集成层（M2）
 *
 * 这一层只做一件事：把 `vscode.Diagnostic` 变成 `DiagnosticAnchor`。
 * 换句话说，把「第 12 行第 5 列有个错」变成「这个错落在 User.id 上」。
 *
 * 靠两次 LSP 往返：
 *   1. executeDefinitionProvider —— 诊断位置的词，定义在哪（最准）
 *   2. executeDocumentSymbolProvider —— 这个位置被哪个符号包着（次准，兜底）
 *
 * 性能纪律（验收要求 P95 < 3s）：
 *   - 每个文件的 DocumentSymbol 只取一次（缓存）
 *   - 逐条定义查询限制在 maxDefinitionLookups 以内，超出的只做 enclosing
 *   - 并发 8，不串行
 */

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyReferenceCounts,
  clusterByRootCause,
  symbolKey,
  type AttributionResult,
  type DiagnosticAnchor,
  type RootCause,
  type SymbolKindLabel,
  type SymbolRef,
} from './attribution';
import { makeKey, normalizeCode, normalizeMessage, normalizePath, type Severity } from './diagnostics';

const CONCURRENCY = 8;
/** 本次扩展宿主会话内第几次归因 —— 冷启动与热态的差别靠它区分 */
let runSeq = 0;
/** 超过这么多条诊断就不逐条查定义了 —— LSP 会拖到几秒以上 */
const DEFAULT_MAX_DEFINITION_LOOKUPS = 300;
/** 诊断 range 覆盖的文本超过这个长度，就不在里面找词了（多半是整个函数） */
const MAX_RANGE_TEXT = 200;

export interface AnalyzeOptions {
  scope: 'workspace' | 'all';
  maxDefinitionLookups?: number;
  token?: vscode.CancellationToken;
  /**
   * 只归因到这个严重度以上。缺省 'all'（纯函数层保持中立，默认值由调用方从设置读）。
   *
   * 'error' → 只算错误；'warning' → 错误 + 警告；'all' → 连提示也算。
   * 真实项目里 markdownlint/eslint 能刷出几百条警告，不滤掉就会把真正的错误挤出视野。
   */
  minSeverity?: 'error' | 'warning' | 'all';
}

/** 定义位置缓存：查引用时需要「符号定义在哪个位置」 */
interface DefSite {
  uri: vscode.Uri;
  position: vscode.Position;
}

export async function analyzeDiagnostics(
  options: AnalyzeOptions,
  output: vscode.OutputChannel,
): Promise<AttributionResult> {
  runSeq += 1;
  const started = Date.now();
  const raw = collectRaw(options.scope, output, options.minSeverity);
  const tCollect = Date.now();
  if (raw.length === 0) {
    // 空结果必须自证：否则「算法没算出根因」和「根本没读到诊断」在用户那里长得一样
    reportEmpty(output);
    return { causes: [], totalDiagnostics: 0, totalFiles: 0, attributedCount: 0, coarseCount: 0 };
  }

  const symbolCache = new Map<string, vscode.DocumentSymbol[]>();
  const defSites = new Map<string, DefSite>();
  const limit = options.maxDefinitionLookups ?? DEFAULT_MAX_DEFINITION_LOOKUPS;

  let lookupBudget = limit;
  let skippedLookups = 0;

  const anchors = await mapLimit(raw, CONCURRENCY, async (item) => {
    const { uri, diag } = item;
    const rel = normalizePath(vscode.workspace.asRelativePath(uri, false));
    const doc = await vscode.workspace.openTextDocument(uri);

    const base: DiagnosticAnchor = {
      id: makeKey(rel, normalizeCode(diag.code), normalizeMessage(diag.message)),
      file: rel,
      line: diag.range.start.line + 1,
      column: diag.range.start.character + 1,
      code: normalizeCode(diag.code),
      message: normalizeMessage(diag.message),
      severity: mapSeverity(diag.severity),
    };

    // ① 所属符号（本地计算，不花 LSP 预算）
    const symbols = await getSymbols(uri, symbolCache);
    const located = findInnermost(symbols, diag.range.start);
    if (located) base.enclosingSymbol = toSymbolRef(rel, located.symbol, located.parent);

    // ② 定义跳转（花 LSP 预算，最准）
    if (lookupBudget > 0) {
      lookupBudget -= 1;
      const defined = await resolveDefinition(doc, rel, diag.range, symbolCache, defSites);
      if (defined) base.definedSymbol = defined;
    } else {
      skippedLookups += 1;
    }

    return base;
  });

  let result = clusterByRootCause(anchors);
  const tAttr = Date.now();

  // ③ 只给强归因的根因查扇入（enclosing/coarse 查引用没有意义）
  const targets = result.causes.filter((c) => c.attribution === 'definition' && c.symbol);
  if (targets.length > 0) {
    const counts = new Map<string, { refs: number; files: number }>();
    await mapLimit(targets, 4, async (cause) => {
      const site = cause.symbol ? defSites.get(symbolKey(cause.symbol)) : undefined;
      if (!site) return;
      const hit = await countReferences(site.uri, site.position);
      if (hit) counts.set(cause.id, hit);
    });
    result = { ...result, causes: applyReferenceCounts(result.causes, counts) };
  }

  // ④ 把定义行补回根因，M6 批量修复要靠它定位
  const withDefLines: RootCause[] = result.causes.map((c) => {
    if (!c.symbol) return c;
    const site = defSites.get(symbolKey(c.symbol));
    return site ? { ...c, defLine: site.position.line } : c;
  });
  result = { ...result, causes: withDefLines };

  const tRefs = Date.now();
  const elapsed = tRefs - started;

  // 分段耗时。冷启动时 tsserver 首次响应要付整个 project 加载的代价，
  // 而这件事从「总耗时 2 秒」这一个数字上看不出来 —— 只有拆开才知道钱花在哪。
  const seg = {
    collect: tCollect - started,
    symbol: tAttr - tCollect,
    refs: tRefs - tAttr,
  };
  output.appendLine(
    `[归因] ${raw.length} 条诊断 → ${result.causes.length} 个根因 · 耗时 ${elapsed} ms` +
      (skippedLookups > 0 ? ` · ${skippedLookups} 条未做定义跳转（超过 ${limit} 条上限）` : ''),
  );
  output.appendLine(
    `[归因] 分段：采集 ${seg.collect}ms · 符号+定义 ${seg.symbol}ms · 扇入引用 ${seg.refs}ms` +
      ` · 本次会话第 ${runSeq} 次`,
  );
  writeLatencyLog({
    seq: runSeq,
    diags: raw.length,
    causes: result.causes.length,
    collectMs: seg.collect,
    symbolMs: seg.symbol,
    refsMs: seg.refs,
    totalMs: elapsed,
  });

  return result;
}

/**
 * 把每次归因的耗时追加到 .tandem/logs/latency.log（一行一条 JSON）。
 *
 * 存在的理由很具体：用户感知到的「慢」只有一个总数，而「冷启动」和「算法笨」
 * 在总数上长得一模一样。落盘之后，跑几次就能拿第 1 次和第 2 次的差证明是谁。
 * 日志写失败绝不影响归因，所以整段包在 try 里。
 */
function writeLatencyLog(entry: Record<string, number>): void {
  // 没有工作区（用户只开了单个文件）时回落到系统临时目录 ——
  // 否则「打开单文件」这个最常见的用法会让日志静默写不出来。
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
  try {
    const dir = path.join(root, '.tandem', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    fs.appendFileSync(path.join(dir, 'latency.log'), line + '\n', 'utf8');
  } catch {
    // 只读工作区、磁盘满、权限不足 —— 都不该让归因失败
  }
}

// ---------------------------------------------------------------- 采集

interface RawItem {
  uri: vscode.Uri;
  diag: vscode.Diagnostic;
}

/** 按严重度闸门判断一条诊断要不要计入归因 */
function passesSeverity(
  severity: vscode.DiagnosticSeverity | undefined,
  min: 'error' | 'warning' | 'all',
): boolean {
  if (min === 'all') return true;
  if (severity === vscode.DiagnosticSeverity.Error) return true;
  return min === 'warning' && severity === vscode.DiagnosticSeverity.Warning;
}

function collectRaw(
  scope: 'workspace' | 'all',
  output?: vscode.OutputChannel,
  minSeverity: 'error' | 'warning' | 'all' = 'all',
): RawItem[] {
  const out: RawItem[] = [];
  let allFiles = 0;
  let allDiags = 0;
  let keptFiles = 0;
  let filteredBySeverity = 0;
  const sample: string[] = [];

  // 没打开文件夹时，任何文件都是「游离文件」，getWorkspaceFolder 一律返回 undefined。
  // 此时若仍守着 scope=workspace，会把全部诊断滤成空 —— 用户看到的是「功能不工作」。
  // 所以降级到 all，并在输出里说明，不静默改行为。
  const hasFolder = (vscode.workspace.workspaceFolders ?? []).length > 0;
  const effective = scope === 'workspace' && !hasFolder ? 'all' : scope;

  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (diags.length === 0) continue;
    allFiles += 1;
    allDiags += diags.length;
    if (effective !== 'all' && !vscode.workspace.getWorkspaceFolder(uri)) continue;

    const kept: vscode.Diagnostic[] = [];
    for (const diag of diags) {
      if (passesSeverity(diag.severity, minSeverity)) kept.push(diag);
      else filteredBySeverity += 1;
    }
    if (kept.length === 0) continue;

    keptFiles += 1;
    if (sample.length < 8) {
      sample.push(`${vscode.workspace.asRelativePath(uri, false)}(${kept.length})`);
    }
    for (const diag of kept) out.push({ uri, diag });
  }

  if (output) {
    output.appendLine(`[归因] 读到诊断：${allFiles} 个文件 / ${allDiags} 条（scope=${scope}）`);
    if (!hasFolder) {
      output.appendLine('[归因] 当前没有打开文件夹，scope 已降级为 all —— 游离文件也会被归因。');
    } else if (allFiles > keptFiles) {
      output.appendLine(`[归因] 其中工作区内 ${keptFiles} 个文件（其余在工作区外，已按 scope 跳过）`);
    }
    if (filteredBySeverity > 0) {
      output.appendLine(
        `[归因] 按 minSeverity=${minSeverity} 滤掉 ${filteredBySeverity} 条低级别提示` +
          '（要连着警告一起看，改设置 tandem.diagnostics.minSeverity）',
      );
    }
    if (sample.length > 0) output.appendLine(`[归因] 参与归因的文件：${sample.join('  ')}`);
  }
  return out;
}

/**
 * 读到 0 条诊断时的自检报告。
 *
 * 这一段的全部意义：把「算法没算出根因」和「根本没读到诊断」这两件事分开。
 * 少了它，两种情况在用户眼里都是「当前没有报错」，而后者其实是环境问题。
 */
function reportEmpty(output: vscode.OutputChannel): void {
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  output.appendLine('[归因] 没有读到任何诊断。');
  output.appendLine(`[归因] 当前工作区根：${folders.length ? folders.join('  |  ') : '（没有打开文件夹）'}`);
  output.appendLine('       自检顺序：');
  output.appendLine('       ① 「扩展开发宿主」窗口里按 Ctrl+Shift+M 打开问题面板 —— 那里有几条红？');
  output.appendLine('       ② 若那里同样为 0：出问题的文件没被 TypeScript 服务接管。');
  output.appendLine('          在宿主窗口里重新打开那个文件（不是原窗口），或按 Ctrl+Shift+P 跑 TypeScript: 重启 TS 服务器。');
  output.appendLine('       ③ 若那里有红而这里为 0：语言服务没把诊断报给 VS Code，检查文件是否在工作区内。');
}


// ---------------------------------------------------------------- 符号

async function getSymbols(
  uri: vscode.Uri,
  cache: Map<string, vscode.DocumentSymbol[]>,
): Promise<vscode.DocumentSymbol[]> {
  const key = uri.toString();
  const hit = cache.get(key);
  if (hit) return hit;
  let symbols: vscode.DocumentSymbol[] = [];
  try {
    const result = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      uri,
    );
    if (Array.isArray(result)) {
      symbols = result.filter((s) => s !== undefined && s !== null);
    }
  } catch {
    // 语言服务没起来 / 不支持符号，退化成「没有符号信息」
  }
  cache.set(key, symbols);
  return symbols;
}

export interface LocatedSymbol {
  symbol: vscode.DocumentSymbol;
  parent?: vscode.DocumentSymbol;
}

/**
 * 最内层包住这个位置的符号（深度优先，取范围最小的那个）。
 * 顺带返回直接父符号 —— VS Code 的 DocumentSymbol 没有 parent 指针，
 * 而 `Foo.bar` 和 `bar` 必须是两个不同的符号，否则聚类会把它们合成一个。
 */
export function findInnermost(
  symbols: readonly vscode.DocumentSymbol[],
  pos: vscode.Position,
): LocatedSymbol | undefined {
  let best: LocatedSymbol | undefined;
  let bestSize = Number.POSITIVE_INFINITY;

  const visit = (list: readonly vscode.DocumentSymbol[], parent?: vscode.DocumentSymbol): void => {
    for (const s of list) {
      if (!contains(s.range, pos)) continue;
      const size = s.range.end.line - s.range.start.line;
      if (size < bestSize) {
        best = parent ? { symbol: s, parent } : { symbol: s };
        bestSize = size;
      }
      if (s.children.length > 0) visit(s.children, s);
    }
  };

  visit(symbols);
  return best;
}

function contains(range: vscode.Range, pos: vscode.Position): boolean {
  return pos.isAfterOrEqual(range.start) && pos.isBeforeOrEqual(range.end);
}

function toSymbolRef(
  relFile: string,
  sym: vscode.DocumentSymbol,
  parent?: vscode.DocumentSymbol,
): SymbolRef {
  return {
    file: relFile,
    name: sym.name,
    kind: mapSymbolKind(sym.kind),
    ...(parent ? { container: parent.name } : {}),
  };
}

async function resolveDefinition(
  doc: vscode.TextDocument,
  relFile: string,
  diagRange: vscode.Range,
  symbolCache: Map<string, vscode.DocumentSymbol[]>,
  defSites: Map<string, DefSite>,
): Promise<SymbolRef | undefined> {
  const word = pickWord(doc, diagRange);
  if (!word) return undefined;

  let locations: (vscode.Location | vscode.LocationLink)[] | undefined;
  try {
    locations = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
      'vscode.executeDefinitionProvider',
      doc.uri,
      word.start,
    );
  } catch {
    return undefined;
  }
  if (!locations || locations.length === 0) return undefined;

  const first = locations[0];
  if (!first) return undefined;
  const targetUri = 'targetUri' in first ? first.targetUri : first.uri;
  const targetRange = 'targetRange' in first ? first.targetRange : first.range;

  let targetDoc: vscode.TextDocument;
  try {
    targetDoc = await vscode.workspace.openTextDocument(targetUri);
  } catch {
    return undefined;
  }

  const targetRel = normalizePath(vscode.workspace.asRelativePath(targetUri, false));
  const symbols = await getSymbols(targetUri, symbolCache);

  // 优先用 DocumentSymbol 给出精确的 kind 与容器
  const located = findInnermost(symbols, targetRange.start);
  let ref: SymbolRef;
  if (located) {
    ref = toSymbolRef(targetRel, located.symbol, located.parent);
  } else {
    // 退化成从文本里取词
    const text = doc.getText(targetRange).trim();
    const name = /^[A-Za-z_$][\w$]*$/.test(text) ? text : wordText(doc, word) ?? 'unknown';
    ref = { file: targetRel, name, kind: 'other' };
  }

  // 记录定义位置，供后面查引用
  const key = symbolKey(ref);
  if (!defSites.has(key)) {
    defSites.set(key, { uri: targetUri, position: targetRange.start });
  }
  return ref;
}

/**
 * 从诊断 range 里挑一个「最可能是出错的那个词」。
 *
 * 诊断 range 常常覆盖一个表达式（`u.id.toFixed`）。
 * 这时 range 里最后一个标识符（`toFixed`）通常才是真正出问题的那个，
 * 而不是第一个（`u`，跳到它的声明没有意义）。
 */
function pickWord(doc: vscode.TextDocument, range: vscode.Range): vscode.Range | undefined {
  const spanned = doc.getText(range);
  if (spanned.length > 0 && spanned.length <= MAX_RANGE_TEXT) {
    const words = [...spanned.matchAll(/[A-Za-z_$][\w$]*/g)];
    const last = words[words.length - 1];
    if (last && words.length >= 2 && last.index !== undefined) {
      const start = doc.positionAt(doc.offsetAt(range.start) + last.index);
      const r = doc.getWordRangeAtPosition(start);
      if (r) return r;
    }
  }
  return doc.getWordRangeAtPosition(range.start) ?? doc.getWordRangeAtPosition(range.end);
}

function wordText(doc: vscode.TextDocument, range: vscode.Range): string | undefined {
  const t = doc.getText(range);
  return t.length > 0 ? t : undefined;
}

// ---------------------------------------------------------------- 引用

async function countReferences(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<{ refs: number; files: number } | undefined> {
  try {
    const result = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeReferenceProvider',
      uri,
      position,
    );
    if (!Array.isArray(result)) return undefined;
    const files = new Set(result.map((l) => l.uri.toString()));
    return { refs: result.length, files: files.size };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- 工具

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) continue;
      out[index] = await fn(item);
    }
  });
  await Promise.all(workers);
  return out;
}

function mapSeverity(s: vscode.DiagnosticSeverity): Severity {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    default:
      return 'hint';
  }
}

function mapSymbolKind(kind: vscode.SymbolKind): SymbolKindLabel {
  switch (kind) {
    case vscode.SymbolKind.Class:
      return 'class';
    case vscode.SymbolKind.Interface:
      return 'interface';
    case vscode.SymbolKind.Function:
      return 'function';
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
      return 'method';
    case vscode.SymbolKind.Property:
      return 'property';
    case vscode.SymbolKind.Variable:
    case vscode.SymbolKind.Constant:
      return 'variable';
    case vscode.SymbolKind.Enum:
      return 'enum';
    case vscode.SymbolKind.Module:
    case vscode.SymbolKind.Namespace:
      return 'module';
    default:
      return 'other';
  }
}

/** 供命令层复用：找出「最值得先修」的那个根因 */
export function topCause(causes: readonly RootCause[]): RootCause | undefined {
  return causes[0];
}
