/**
 * @tandem 生成时的上下文组装
 *
 * 原来只取注释上方 25 行。长文件里这会丢掉两样最关键的东西：
 *   ① 文件头部的 import 与类型/接口声明 —— 模型不知道 `User` 是什么形状
 *   ② 当前符号的声明行 —— 模型不知道它写在哪个类里、继承谁
 *
 * 结果就是模型「看不见」却要写代码，只能靠猜。
 *
 * 这里把三段合并成一份带省略标记的上下文：文件头部 + 当前符号声明 + 注释上方。
 * 纯函数，不碰 vscode，可直接用 node 跑断言。
 */

export interface ContextSegment {
  /** 给人看的段落标题（合并段用 ` + ` 连接） */
  label: string;
  /** 0-based，含 */
  startLine: number;
  /** 0-based，含 */
  endLine: number;
}

export interface ContextBundle {
  /** 已渲染好的 markdown，直接塞进 prompt */
  markdown: string;
  segments: ContextSegment[];
  /** 送进去的**本文件**行数（不含省略标记，也不含 @use 外部段） */
  lineCount: number;
  /** 外部 `@use` 段的正文行数；没有 @use 时为 0 */
  externalLineCount: number;
  /** 外部 `@use` 段清单，给 OutputChannel 打「读了什么」的清单 */
  external: ExternalSegment[];
}

/**
 * 一段来自**别的文件**的上下文（`@use` 读出来的）。
 *
 * 行号是**源文件里**的真实行号（1-based），不是当前文件的 —— 标注错了模型会把
 * 「第 40 行」当成当前文件的位置去猜。
 */
export interface ExternalSegment {
  /** 段落标签：`src/types.ts` / `src/store.ts#Store` / `src/api/client.ts:10-40` */
  label: string;
  /** 这段正文（已按截断规则切好） */
  lines: readonly string[];
  /** 1-based：这段在源文件里的起始行 */
  startLine: number;
  /** 1-based：这段在源文件里的结束行 */
  endLine: number;
  /** 源文件总行数（截断时用来标注「原 N 行」） */
  totalLines: number;
  /** 被截断：只送了前 USE_TRUNCATE_LINES 行 */
  truncated: boolean;
}

export interface BuildContextArgs {
  lines: readonly string[];
  /** 0-based：@tandem 注释所在行 */
  markerLine: number;
  /** 0-based：当前符号的起始行（注释写在符号内部时才有） */
  symbolStart?: number;
  /** 注释上方取多少行 */
  nearLines?: number;
  /** 文件头部取多少行 */
  headLines?: number;
  /**
   * `@use` 引入的外部文件内容。
   * 由调用方（IO 层）读好再传进来 —— 这个函数不碰磁盘，测试里能直接喂假数据。
   */
  external?: readonly ExternalSegment[];
}

export const DEFAULT_NEAR_LINES = 25;
export const DEFAULT_HEAD_LINES = 40;
/** 符号声明行只取前几行，够看清「写在哪个类/继承谁」就行 */
const SYMBOL_LINES = 4;

interface Span {
  startLine: number;
  endLine: number;
  labels: string[];
}

export function buildContext(args: BuildContextArgs): ContextBundle {
  const { lines, markerLine } = args;
  const nearLines = Math.max(1, args.nearLines ?? DEFAULT_NEAR_LINES);
  const headLines = Math.max(1, args.headLines ?? DEFAULT_HEAD_LINES);
  const last = Math.max(0, lines.length - 1);
  const marker = Math.min(Math.max(0, markerLine), last);

  const spans: Span[] = [];

  // ① 文件头部：import、类型、接口通常都在这里
  const headEnd = Math.min(headLines - 1, marker - 1, last);
  if (headEnd >= 0) {
    spans.push({ startLine: 0, endLine: headEnd, labels: ['文件头部（import / 类型 / 接口）'] });
  }

  // ② 当前符号的声明行：让模型知道这段代码写在哪个类里、继承谁
  if (args.symbolStart !== undefined && args.symbolStart < marker) {
    const end = Math.min(args.symbolStart + SYMBOL_LINES - 1, marker - 1, last);
    if (end >= args.symbolStart) {
      spans.push({ startLine: args.symbolStart, endLine: end, labels: ['当前符号的声明'] });
    }
  }

  // ③ 注释上方：最贴近、信息量最大的一段
  const nearStart = Math.max(0, marker - nearLines);
  const nearEnd = Math.min(marker - 1, last);
  if (nearEnd >= nearStart) {
    spans.push({ startLine: nearStart, endLine: nearEnd, labels: ['注释上方的代码'] });
  }

  const merged = mergeSpans(spans);
  const segments: ContextSegment[] = merged.map((s) => ({
    label: s.labels.join(' + '),
    startLine: s.startLine,
    endLine: s.endLine,
  }));

  const external = [...(args.external ?? [])];
  const localMarkdown = render(lines, segments);
  const externalMarkdown = renderExternal(external);

  return {
    markdown: [localMarkdown, externalMarkdown].filter((s) => s.length > 0).join('\n\n'),
    segments,
    lineCount: segments.reduce((n, s) => n + (s.endLine - s.startLine + 1), 0),
    externalLineCount: external.reduce((n, s) => n + s.lines.length, 0),
    external,
  };
}

/**
 * 渲染外部段。
 *
 * 每段一个 `### 标签（第 N–M 行）` 标题，和本文件段的格式保持一致 —— 模型对
 * 「标题 + 围栏」这套结构的理解已经在现有 prompt 里验证过了，不另起格式。
 * 截断的说明放在标题里（围栏外）：写进围栏里会被模型当成代码抄出去。
 */
function renderExternal(segments: readonly ExternalSegment[]): string {
  return segments
    .map((s) => {
      const label = s.truncated ? `${s.label} · 已截断（原 ${s.totalLines} 行）` : s.label;
      return (
        `### ${label}（第 ${s.startLine}–${s.endLine} 行）\n` +
        '```\n' +
        s.lines.join('\n') +
        '\n```'
      );
    })
    .join('\n\n');
}

/** 相邻或重叠的段合并，标签也合并 —— 否则同一段代码会被送两遍 */
function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort(
    (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
  );
  const out: Span[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev && s.startLine <= prev.endLine + 1) {
      prev.endLine = Math.max(prev.endLine, s.endLine);
      for (const label of s.labels) {
        if (!prev.labels.includes(label)) prev.labels.push(label);
      }
    } else {
      out.push({ startLine: s.startLine, endLine: s.endLine, labels: [...s.labels] });
    }
  }
  return out;
}

function render(lines: readonly string[], segments: readonly ContextSegment[]): string {
  if (segments.length === 0) return '';
  const blocks: string[] = [];
  let cursor = 0;
  for (const seg of segments) {
    if (seg.startLine > cursor) {
      blocks.push(`// …（省略第 ${cursor + 1}–${seg.startLine} 行）`);
    }
    const body = lines.slice(seg.startLine, seg.endLine + 1).join('\n');
    blocks.push(
      `### ${seg.label}（第 ${seg.startLine + 1}–${seg.endLine + 1} 行）\n` +
        '```\n' +
        body +
        '\n```',
    );
    cursor = seg.endLine + 1;
  }
  return blocks.join('\n\n');
}
