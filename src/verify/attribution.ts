/**
 * 报错归因 · 纯函数层（M2）
 *
 * 解决的问题：改了一处，冒出 11 条报错。人看到的是 11 个问题，
 * 实际上只有 1 个根因。这一层把 11 条聚成 1 个根因，并告诉你先修哪一处。
 *
 * 三条关键决策：
 *
 * 1. 聚类键是**符号**，不是报错文本。
 *    11 条「类型 string 不能赋值给 number」如果文本不完全一样（变量名不同），
 *    按文本聚会散成 11 堆。按符号聚才对——它们都指向同一个 `User.id`。
 *
 * 2. 归因强度分三级，强的优先：
 *    definition（诊断位置上的标识符跳定义到了哪个符号）> enclosing（所在函数/类）> coarse（文件+错误码）
 *    强的能查引用、能定位修复点；弱的只能告诉你"这片区域有问题"。
 *
 * 3. 优先级按「修它能消掉多少条红」排，不按「这个符号多重要」排。
 *    你的目标是让编译通过，不是先重构核心模块。扇入（被引用次数）只作为次级排序，
 *    因为它决定"改这个东危险性"，不决定"该不该现在改"。
 *
 * 和 M1 同样的纪律：**行号只用于展示，绝不参与 key**。
 */

import type { Severity } from './diagnostics';

export type SymbolKindLabel =
  | 'class'
  | 'interface'
  | 'function'
  | 'method'
  | 'property'
  | 'variable'
  | 'type'
  | 'enum'
  | 'module'
  | 'other';

export interface SymbolRef {
  /** 工作区相对路径 */
  file: string;
  name: string;
  kind: SymbolKindLabel;
  /** 所属容器，如类名 / 命名空间。用于把 `Foo.bar` 和 `bar` 区分开 */
  container?: string;
}

/** 归因强度，从强到弱 */
export type AttributionKind = 'definition' | 'enclosing' | 'coarse';

export interface DiagnosticAnchor {
  /** 复用 M1 的诊断 key，用于和差分结果对齐 */
  id: string;
  file: string;
  /** 仅用于展示与跳转，**不参与任何 key** */
  line: number;
  column: number;
  code: string;
  message: string;
  severity: Severity;
  /** 诊断位置上的标识符，跳定义跳到了哪个符号 */
  definedSymbol?: SymbolRef;
  /** 最内层包住这条诊断的符号 */
  enclosingSymbol?: SymbolRef;
}

export interface RootCause {
  /** 稳定 id：同一批代码重复分析应得到同样的 id（M6 批量修复要靠它） */
  id: string;
  /** 根因符号；coarse 归因为 undefined */
  symbol?: SymbolRef;
  attribution: AttributionKind;
  /** 属于这个根因的报错 */
  diagnostics: DiagnosticAnchor[];
  /** 涉及的文件（去重、排序） */
  files: string[];
  /** 扇入：这个符号被引用多少次。只有 definition 级能查到，其余为 null */
  inboundRefs: number | null;
  /** 引用分布在多少个文件里 */
  inboundFiles: number | null;
  /** 1 = 优先修 */
  order: number;
  /**
   * 根因符号的**定义行**（0-based）。
   * 只有 definition 级、且 LSP 真的跳到了定义才有。
   * M6 的批量修复靠它定位到「去哪儿改」，但它**不参与聚类**（和行号纪律一致）。
   */
  defLine?: number;
}

export interface AttributionResult {
  causes: RootCause[];
  totalDiagnostics: number;
  totalFiles: number;
  /** 归因成功（definition/enclosing）的条数 */
  attributedCount: number;
  /** 只能粗归因的条数 */
  coarseCount: number;
}

// ---------------------------------------------------------------- 符号

export function symbolKey(sym: SymbolRef): string {
  const qualified = sym.container ? `${sym.container}.${sym.name}` : sym.name;
  return `${sym.file}#${qualified}`;
}

export function describeSymbol(sym: SymbolRef): string {
  const qualified = sym.container ? `${sym.container}.${sym.name}` : sym.name;
  const kind = KIND_LABEL[sym.kind];
  return `${qualified}（${kind}）· ${sym.file}`;
}

const KIND_LABEL: Record<SymbolKindLabel, string> = {
  class: '类',
  interface: '接口',
  function: '函数',
  method: '方法',
  property: '属性',
  variable: '变量',
  type: '类型别名',
  enum: '枚举',
  module: '模块',
  other: '符号',
};

// ---------------------------------------------------------------- 聚类

/**
 * 一条诊断的聚类键。
 *
 * 注意优先级：definition > enclosing > coarse。
 * definition 缺失时退到 enclosing，是「知道自己被谁包着」而不是「完全不知道」。
 */
export function clusterKeyOf(anchor: DiagnosticAnchor): string {
  if (anchor.definedSymbol) return `def:${symbolKey(anchor.definedSymbol)}`;
  if (anchor.enclosingSymbol) return `enc:${symbolKey(anchor.enclosingSymbol)}`;
  return `coarse:${anchor.file}#${anchor.code}`;
}

export function attributionOf(anchor: DiagnosticAnchor): AttributionKind {
  if (anchor.definedSymbol) return 'definition';
  if (anchor.enclosingSymbol) return 'enclosing';
  return 'coarse';
}

export function clusterByRootCause(anchors: readonly DiagnosticAnchor[]): AttributionResult {
  const buckets = new Map<string, DiagnosticAnchor[]>();
  for (const a of anchors) {
    const key = clusterKeyOf(a);
    const list = buckets.get(key);
    if (list) list.push(a);
    else buckets.set(key, [a]);
  }

  const causes: RootCause[] = [];
  let attributedCount = 0;
  let coarseCount = 0;
  const allFiles = new Set<string>();

  for (const [, group] of buckets) {
    const first = group[0];
    if (!first) continue;

    const attribution = attributionOf(first);
    if (attribution === 'coarse') coarseCount += group.length;
    else attributedCount += group.length;

    const files = [...new Set(group.map((d) => d.file))].sort();
    for (const f of files) allFiles.add(f);

    const symbol = first.definedSymbol ?? first.enclosingSymbol;

    causes.push({
      id: symbol ? `${attribution}:${symbolKey(symbol)}` : `${attribution}:${first.file}#${first.code}`,
      ...(symbol ? { symbol } : {}),
      attribution,
      diagnostics: [...group].sort(compareDiagnostics),
      files,
      inboundRefs: null,
      inboundFiles: null,
      order: 0,
    });
  }

  return {
    causes: resortCauses(causes),
    totalDiagnostics: anchors.length,
    totalFiles: allFiles.size,
    attributedCount,
    coarseCount,
  };
}

const ATTRIBUTION_RANK: Record<AttributionKind, number> = { definition: 3, enclosing: 2, coarse: 1 };

function countErrors(c: RootCause): number {
  let n = 0;
  for (const d of c.diagnostics) if (d.severity === 'error') n += 1;
  return n;
}

/**
 * 排序：能消掉最多**错误**的优先 → 总条数多者优先 → 扇入大的优先 → 强归因优先 → id 字典序兜底。
 *
 * 第一键必须是错误数，不是总条数。真实项目里 markdownlint / eslint 能刷出几百条警告，
 * 一条「表格管道风格」警告和一条「类型不匹配」错误在用户那里的分量天差地别。
 * 少了这一键，一个装 14 条格式警告的 Markdown 标题会稳稳压住扛着 9 条类型错误的 User.id ——
 * 数字上它确实"扛得更多"，但那 14 条一条都不值得修。
 */
function compareCauses(a: RootCause, b: RootCause): number {
  const ae = countErrors(a);
  const be = countErrors(b);
  if (be !== ae) return be - ae;

  if (b.diagnostics.length !== a.diagnostics.length) return b.diagnostics.length - a.diagnostics.length;
  const ar = a.inboundRefs ?? -1;
  const br = b.inboundRefs ?? -1;
  if (br !== ar) return br - ar;
  if (ATTRIBUTION_RANK[b.attribution] !== ATTRIBUTION_RANK[a.attribution]) {
    return ATTRIBUTION_RANK[b.attribution] - ATTRIBUTION_RANK[a.attribution];
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 重排并重写 order。
 *
 * 必须能被单独调用：扇入是次级排序键，但引用数要查完 LSP 才知道，
 * 而排序发生在聚类那一刻。填完值不重排，这个键就等于没生效。
 */
export function resortCauses(causes: readonly RootCause[]): RootCause[] {
  return [...causes].sort(compareCauses).map((c, i) => ({ ...c, order: i + 1 }));
}

/** 填引用信息（由 VS Code 侧查完 LSP 后回填，纯函数不碰网络/LSP） */
export function applyReferenceCounts(
  causes: readonly RootCause[],
  counts: ReadonlyMap<string, { refs: number; files: number }>,
): RootCause[] {
  const filled = causes.map((c) => {
    const hit = counts.get(c.id);
    if (!hit) return c;
    return { ...c, inboundRefs: hit.refs, inboundFiles: hit.files };
  });
  return resortCauses(filled);
}

function compareDiagnostics(a: DiagnosticAnchor, b: DiagnosticAnchor): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.column !== b.column) return a.column - b.column;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
}

// ---------------------------------------------------------------- 呈现

const ATTRIBUTION_LABEL: Record<AttributionKind, string> = {
  definition: '定义跳转（强）',
  enclosing: '所属符号（中）',
  coarse: '同文件同错误码（弱）',
};

/**
 * 完整归因报告。
 * 一条报错都没有时返回空数组 —— 调用方自己决定说什么。
 */
export function describeAttribution(result: AttributionResult): string[] {
  if (result.totalDiagnostics === 0) return [];

  const lines: string[] = [];
  lines.push('');
  lines.push('================ 报错归因 ================');
  lines.push(
    `${result.totalDiagnostics} 条报错 · ${result.totalFiles} 个文件 → ${result.causes.length} 个根因`,
  );
  lines.push(
    `归因质量            强/中 ${result.attributedCount} 条 · 弱 ${result.coarseCount} 条` +
      (result.coarseCount > 0 ? `（弱的那些只能定位到"哪个文件哪个错误码"，修法还需你自己判断）` : ''),
  );

  for (const cause of result.causes) {
    lines.push('');
    lines.push(dividerFor(cause));
    if (cause.symbol) {
      lines.push(`  ${cause.order}. ${describeSymbol(cause.symbol)}`);
    } else {
      const first = cause.diagnostics[0];
      lines.push(`  ${cause.order}. 未归因 · ${first?.file ?? '?'} #${first?.code ?? '?'}`);
    }
    lines.push(`     归因方式  ${ATTRIBUTION_LABEL[cause.attribution]}`);
    lines.push(
      `     关联报错  ${cause.diagnostics.length} 条 · 分布在 ${cause.files.length} 个文件`,
    );
    if (cause.inboundRefs !== null) {
      lines.push(
        `     扇入      ${cause.inboundRefs} 处引用 · ${cause.inboundFiles ?? 0} 个文件` +
          (cause.inboundRefs >= 20 ? '　← 改它要小心，波及面大' : ''),
      );
    }

    // 每个文件最多列 3 条，避免一个根因刷满屏
    const shown = limitPerFile(cause.diagnostics, 3);
    for (const d of shown) {
      const sev = d.severity === 'error' ? 'E' : d.severity === 'warning' ? 'W' : 'I';
      lines.push(`     ${sev} ${d.file}:${d.line}:${d.column}  ${truncate(d.message, 70)}`);
    }
    if (shown.length < cause.diagnostics.length) {
      lines.push(`     … 还有 ${cause.diagnostics.length - shown.length} 条同类报错`);
    }
  }

  lines.push('');
  lines.push('— 该先修哪个 —');
  const top = result.causes[0];
  if (top) {
    if (top.symbol) {
      lines.push(`  先修 ${describeSymbol(top.symbol)}，它一个人扛着 ${top.diagnostics.length} 条报错。`);
    } else {
      lines.push(`  先处理 ${top.files.length} 个文件里的 ${top.diagnostics.length} 条同类报错（未能归因到具体符号）。`);
    }
    if (result.causes.length > 1) {
      const rest = result.causes.slice(1).reduce((n, c) => n + c.diagnostics.length, 0);
      lines.push(`  剩下 ${result.causes.length - 1} 个根因共 ${rest} 条，修完第一个再看，多半会少几条。`);
    }
  }
  lines.push('提示：这个报告是确定性计算的结果，没有调用任何模型。');
  lines.push('==========================================');

  return lines;
}

function dividerFor(cause: RootCause): string {
  const head = cause.attribution === 'coarse' ? '──── 弱归因 ' : '──── ';
  return `${head}${'─'.repeat(3)}`;
}

function limitPerFile(items: readonly DiagnosticAnchor[], perFile: number): DiagnosticAnchor[] {
  const seen = new Map<string, number>();
  const out: DiagnosticAnchor[] = [];
  for (const d of items) {
    const n = seen.get(d.file) ?? 0;
    if (n >= perFile) continue;
    seen.set(d.file, n + 1);
    out.push(d);
  }
  return out;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
