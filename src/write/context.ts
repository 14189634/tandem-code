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
  /** 送进去的总行数（不含省略标记） */
  lineCount: number;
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

  return {
    markdown: render(lines, segments),
    segments,
    lineCount: segments.reduce((n, s) => n + (s.endLine - s.startLine + 1), 0),
  };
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
