/**
 * 符号大纲 → 一屏能看完的扁平列表（M3）
 *
 * 纯函数，不依赖 vscode：输入是「符号树」，输出是「带缩进与行号的平铺列表」。
 * 这样「612 行文件一屏看完」和「光标高亮跟随」这两条验收标准都能用单测钉住。
 *
 * 为什么扁平化：DocumentSymbol 是树，但一屏看完要的是紧凑的一列。
 * 扁平化时保留 depth 用来画缩进，顺序保持文档顺序。
 */

/** vscode.SymbolKind 的数值 → 中文标签。自己映射，避免纯函数层依赖 vscode */
const KIND_LABELS: Record<number, string> = {
  0: '文件',
  1: '模块',
  2: '命名空间',
  3: '包',
  4: '类',
  5: '方法',
  6: '属性',
  7: '字段',
  8: '构造函数',
  9: '枚举',
  10: '接口',
  11: '函数',
  12: '变量',
  13: '常量',
  14: '字符串',
  15: '数字',
  16: '布尔',
  17: '数组',
  18: '对象',
  19: '键',
  20: '空',
  21: '枚举成员',
  22: '结构体',
  23: '事件',
  24: '运算符',
  25: '类型参数',
};

export function kindLabel(raw: number): string {
  return KIND_LABELS[raw] ?? '符号';
}

export interface SymbolNode {
  name: string;
  /** vscode.SymbolKind 原始数值 */
  kind: number;
  /** 0-based */
  line: number;
  /** 0-based */
  endLine: number;
  children: readonly SymbolNode[];
}

export interface FlatSymbol {
  id: string;
  name: string;
  kind: string;
  /** 1-based，用于显示和跳转 */
  line: number;
  /** 1-based */
  endLine: number;
  depth: number;
  /** 这个符号占了多少行，用来判断"是不是个大块" */
  span: number;
}

/**
 * 扁平化。id 用「路径式」编号（0、0-1、0-1-2），
 * 同一棵树每次得到同样的 id，前端高亮才能稳定对应。
 */
export function flatten(nodes: readonly SymbolNode[], depth = 0, parentId = ''): FlatSymbol[] {
  const out: FlatSymbol[] = [];
  nodes.forEach((node, index) => {
    const id = parentId.length === 0 ? String(index) : `${parentId}-${index}`;
    out.push({
      id,
      name: node.name,
      kind: kindLabel(node.kind),
      line: node.line + 1,
      endLine: node.endLine + 1,
      depth,
      span: node.endLine - node.line + 1,
    });
    if (node.children.length > 0) {
      out.push(...flatten(node.children, depth + 1, id));
    }
  });
  return out;
}

/**
 * 光标落在哪个符号上。
 *
 * 取「包含光标行且范围最小」的那个 —— 也就是最内层。
 * 找不到返回 -1（光标在文件顶部的空行、或在两个符号之间）。
 */
export function activeIndex(flat: readonly FlatSymbol[], cursorLine0: number): number {
  const cursor = cursorLine0 + 1;
  let best = -1;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (let i = 0; i < flat.length; i += 1) {
    const s = flat[i];
    if (!s) continue;
    if (cursor < s.line || cursor > s.endLine) continue;
    if (s.span < bestSpan) {
      best = i;
      bestSpan = s.span;
    }
  }
  return best;
}

/**
 * 估算一屏能放多少行。用来在符号太多时给用户一句提醒，
 * 而不是真的截断 —— 截断会让"一屏看完"变成"看一半"。
 */
export function fitsOneScreen(count: number, screenLines = 45): boolean {
  return count <= screenLines;
}

/** 统计各级符号数量，用于面板标题（如「12 个函数 · 3 个类」） */
export function summarizeByKind(flat: readonly FlatSymbol[]): string {
  const counts = new Map<string, number>();
  for (const s of flat) {
    if (s.depth > 0) continue; // 只统计顶层，避免把方法也算进函数里
    counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
  }
  if (counts.size === 0) return '无符号';
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, n]) => `${n} 个${kind}`)
    .join(' · ');
}
