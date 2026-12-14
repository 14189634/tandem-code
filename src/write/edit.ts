/**
 * 写代码的纯函数层（M5）
 *
 * 这一层存在的理由：M5 会真的改文件，所以每条铁律都必须是**代码可校验**的，
 * 不能只写在提示词里。模型很听话的时候也不需要这些函数——正是因为模型不总听话。
 *
 * 三条铁律：
 * 1. 用户写的 `@tandem` 注释一个字都不能动。生成实现时替换范围从注释**下一行**开始，
 *    应用后再用 commentsPreserved 复核一遍。
 * 2. 代码必须剥掉 markdown 围栏。模型给代码十次有八次会包 ```。
 * 3. 替换是**整行替换**，行号是 0-based、两端含。
 */

/** 一行 `@tandem` 注释 */
export interface TandemMarker {
  /** 0-based 行号 */
  line: number;
  /** 该行缩进，用于让生成的代码对齐 */
  indent: string;
  /** @tandem 后面写的指令，可能为空 */
  instruction: string;
  /** 完整原行（trim 后），用于校验没被改动 */
  raw: string;
  /** 紧跟其后的 `@use` 指令（按书写顺序，含解析失败的） */
  uses: UseDirective[];
  /**
   * `@use` 块占了几行（含块内空行）。
   * 替换范围必须跳过它们：`@use` 行在 `@tandem` **下方**，而替换从
   * `marker.line + 1` 开始 —— 不减掉这个数，生成的代码会把用户的 `@use` 行覆盖掉。
   */
  useLineCount: number;
  /** `@use` 原行（trim 后），进 preserve 复核，保证生成结果不会破坏它们 */
  useRaws: string[];
  /** `@use` 行多到超过上限、被截掉了：要报出去，不能静默少读 */
  usesTruncated: boolean;
}

/** 行注释前缀。`//` 覆盖 C 系，`#` 覆盖 Python/Shell，`--` 覆盖 SQL/Lua */
const COMMENT_PREFIXES = ['//', '#', '--'];

// ---------------------------------------------------------------- @use 指令
//
// 为什么解析放在这个文件而不是新建 uses.ts：本项目用 `node --no-warnings test/*.mts`
// 直接跑 TS（Node 的类型剥离），ESM 解析要求 import 写全扩展名；而 tsc 的 Node16
// 解析又只接受不带 `.ts` 的写法。两个约束一夹，**被 node 直接加载的纯函数层只能是
// 单个文件**，否则 smoke 会在 import 阶段就挂掉（ERR_MODULE_NOT_FOUND）。
// 所以 `@use` 的解析与标记收集和 findMarkers 共处 edit.ts。

/** `@use` 关键字 */
export const USE_KEYWORD = '@use';

/** 普通 `@use` 单文件行数上限：超了截断，并在标签里标注原行数 */
export const USE_TRUNCATE_LINES = 400;

/** `@use!` 单文件行数告警线：超了警告一次，仍全读 */
export const USE_BANG_WARN_LINES = 3000;

/** 一个 `@tandem` 下面最多认多少行 `@use`（防御：别让整屏注释被当成上下文指令） */
export const USE_BLOCK_MAX_LINES = 24;

export interface UseRange {
  /** 1-based，含 */
  start: number;
  /** 1-based，含 */
  end: number;
}

/** 一条解析成功的 `@use` 指令 */
export interface UseSpec {
  /** trim 后的原行，preserve 复核用 */
  raw: string;
  /** 带 `!`：不截断、强制全读 */
  bang: boolean;
  /** 归一化路径（`\` → `/`）；`.` 表示工作区根 */
  path: string;
  /** 行范围（1-based，两端含） */
  range?: UseRange;
  /** `#符号` 名 */
  symbol?: string;
  /** 目录引用：路径以 `/` 结尾，或就是 `.` */
  directory: boolean;
}

/** 一条 `@use` 行：要么 spec，要么 error —— 没有「静默忽略」这一档 */
export interface UseDirective {
  /** 0-based 行号 */
  line: number;
  /** trim 后的原行 */
  raw: string;
  /** 解析成功时的规格 */
  spec?: UseSpec;
  /** 解析失败的原因（给人看，必须报出去） */
  error?: string;
}

export interface UseBlock {
  directives: UseDirective[];
  /** 这些行占了几行（含中间空行） */
  lineCount: number;
  /** 原行列表，进 preserve 用 */
  raws: string[];
  /** 撞了行数上限、后面还有 `@use` 没读进来 */
  truncated: boolean;
}

/**
 * 解析一行 `@use`。
 *
 * 不是 `@use` 行就返回 undefined —— 这样 `@tandemX`、普通注释都不会被误认。
 * 是 `@use` 行但写错了则返回带 `error` 的指令：**不静默跳过**，
 * 静默跳过会让用户以为给了上下文，实际模型没看到，比不给更糟。
 */
export function parseUseLine(line: string, lineNumber = 0): UseDirective | undefined {
  const trimmedStart = line.trimStart();
  const prefix = COMMENT_PREFIXES.find((p) => trimmedStart.startsWith(p));
  if (!prefix) return undefined;

  const afterPrefix = trimmedStart.slice(prefix.length).trimStart();
  if (!afterPrefix.startsWith(USE_KEYWORD)) return undefined;

  // 必须正好是 `@use` / `@use!`，`@useful` 之类不算
  const rest = afterPrefix.slice(USE_KEYWORD.length);
  const bang = rest.startsWith('!');
  const tail = bang ? rest.slice(1) : rest;
  if (tail.length > 0 && !/^[\s:：]/.test(tail[0] ?? '')) return undefined;

  const raw = line.trim();
  const body = tail.trim();
  if (body.length === 0) {
    return { line: lineNumber, raw, error: '`@use` 后面没写路径' };
  }

  let text = body;
  let range: UseRange | undefined;
  let symbol: string | undefined;

  // ① 行范围：只认**末尾**的 `:起-止`。只看末尾才不会把 Windows 盘符 `C:\…` 切坏。
  const rangeMatch = /^(.*?):\s*(\d*)\s*-\s*(\d*)$/.exec(text);
  if (rangeMatch) {
    const head = rangeMatch[1] ?? '';
    const from = rangeMatch[2] ?? '';
    const to = rangeMatch[3] ?? '';
    if (from.length === 0 || to.length === 0) {
      return { line: lineNumber, raw, error: '行范围要写成 `:起-止`，两端都写（如 `:10-40`）' };
    }
    const start = Number(from);
    const end = Number(to);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      return {
        line: lineNumber,
        raw,
        error: `行范围不合法：${from}-${to}（1-based，且起 ≤ 止）`,
      };
    }
    range = { start, end };
    text = head;
  }

  // ② `#符号`：同样只认末尾
  const hashAt = text.lastIndexOf('#');
  if (hashAt >= 0) {
    const name = text.slice(hashAt + 1).trim();
    if (name.length === 0) return { line: lineNumber, raw, error: '`#` 后面没写符号名' };
    symbol = name;
    text = text.slice(0, hashAt);
  }

  if (range && symbol) {
    return {
      line: lineNumber,
      raw,
      error: '不能同时指定行范围和符号（`#符号` 已经是范围了）',
    };
  }

  const path = text.trim().replace(/\\/g, '/');
  if (path.length === 0) return { line: lineNumber, raw, error: '缺少路径（写成 `@use 路径`）' };

  const directory = path === '.' || path.endsWith('/');
  const clean = directory ? path.replace(/\/+$/, '') || '.' : path;

  return {
    line: lineNumber,
    raw,
    spec: { raw, bang, path: clean, range, symbol, directory },
  };
}

/**
 * 收集 `@tandem` 下方**连续**的 `@use` 行。
 *
 * 空行不算断：用户写
 *   // @tandem 实现
 *
 *   // @use src/types.ts
 * 是常见写法，块要连空行一起跳过（那些行同样不能被生成的代码覆盖）。
 * 一旦遇到既不是空行也不是 `@use` 的行就停 —— 再往下就是用户的代码了。
 */
export function collectUseBlock(lines: readonly string[], markerLine: number): UseBlock {
  const directives: UseDirective[] = [];
  let lastUseLine = markerLine;
  let scanned = 0;
  let truncated = false;

  for (let i = markerLine + 1; i < lines.length; i += 1) {
    if (scanned >= USE_BLOCK_MAX_LINES) {
      // 撞上限了。后面还是不是 `@use`？是就标出来 —— 少读几行也得让人知道
      truncated = parseUseLine(lines[i] ?? '', i) !== undefined;
      break;
    }
    const line = lines[i] ?? '';
    scanned += 1;

    if (line.trim().length === 0) continue; // 空行不结束块，但会被行数覆盖
    const directive = parseUseLine(line, i);
    if (!directive) break;

    directives.push(directive);
    lastUseLine = i;
  }

  return {
    directives,
    lineCount: lastUseLine - markerLine,
    raws: directives.map((d) => d.raw),
    truncated,
  };
}

/**
 * 找出一段文本里所有的 `@tandem` 标记行。
 *
 * 只认**独占一行、行首是注释符**的形式：
 *   // @tandem 实现一个把字符串转驼峰的
 *   #  @tandem 实现
 * 行尾注释（const x = 1; // @tandem ...）不支持——那样无法保证不改动代码行本身。
 */
export function findMarkers(text: string): TandemMarker[] {
  const out: TandemMarker[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((line, i) => {
    const trimmedStart = line.trimStart();
    const prefix = COMMENT_PREFIXES.find((p) => trimmedStart.startsWith(p));
    if (!prefix) return;

    const afterPrefix = trimmedStart.slice(prefix.length).trimStart();
    if (!afterPrefix.startsWith('@tandem')) return;

    // 必须是 @tandem 而不是 @tandemX
    const rest = afterPrefix.slice('@tandem'.length);
    if (rest.length > 0 && /[A-Za-z0-9_]/.test(rest[0] ?? '')) return;

    const instruction = rest
      .replace(/^[\s:：-]+/, '')
      .replace(/\*\/\s*$/, '')
      .trim();

    const block = collectUseBlock(lines, i);

    out.push({
      line: i,
      indent: line.slice(0, line.length - trimmedStart.length),
      instruction,
      raw: line.trim(),
      uses: block.directives,
      useLineCount: block.lineCount,
      useRaws: block.raws,
      usesTruncated: block.truncated,
    });
  });

  return out;
}

/**
 * 剥掉 markdown 围栏并去掉首尾空行。
 * 模型给代码几乎一定包 ```，不剥掉会直接把围栏写进文件。
 */
export function stripCodeFence(raw: string): string {
  const text = raw.trim();
  const m = /```[A-Za-z0-9*+#._-]*\s*\r?\n([\s\S]*?)```/.exec(text);
  const inner = m && m[1] !== undefined ? m[1] : text;
  return dedent(inner.replace(/^\s*\r?\n/, '').replace(/\s+$/, ''));
}

/**
 * 去掉共同的缩进基线。
 * 模型返回的代码常常整体多缩进 2 格，直接插入会让格式歪掉。
 */
export function dedent(code: string): string {
  const lines = code.split(/\r?\n/);
  let min = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < min) min = indent;
  }
  if (!Number.isFinite(min) || min === 0) return code;
  return lines.map((l) => (l.trim().length === 0 ? '' : l.slice(min))).join('\n');
}

export interface Replacement {
  /** 0-based，含 */
  startLine: number;
  /** 0-based，含 */
  endLine: number;
  newText: string;
}

/** 把替换应用到整篇文本。预览和校验都用它，保证和真正落盘的口径一致 */
export function applyReplacement(original: string, r: Replacement): string {
  const lines = original.split(/\r?\n/);

  // 纯插入：startLine > endLine，插在 startLine 之前。用于「注释下面没有现成符号」
  if (r.startLine > r.endLine) {
    if (r.startLine < 0 || r.startLine > lines.length) return original;
    return [
      ...lines.slice(0, r.startLine),
      ...r.newText.split('\n'),
      ...lines.slice(r.startLine),
    ].join('\n');
  }

  if (r.startLine < 0 || r.endLine >= lines.length) return original;
  return [
    ...lines.slice(0, r.startLine),
    ...r.newText.split('\n'),
    ...lines.slice(r.endLine + 1),
  ].join('\n');
}

/**
 * 复核：这些注释行在新文本里必须**原样存在**。
 *
 * 这是「生成的实现没有一次改动注释文本」的机器保证。
 * 应用前先跑一遍：不通过就拒绝写入，而不是写完再道歉。
 */
export function commentsPreserved(markers: readonly string[], updated: string): boolean {
  if (markers.length === 0) return true;
  const lines = updated.split(/\r?\n/).map((l) => l.trim());
  return markers.every((m) => {
    const want = m.trim();
    return want.length === 0 || lines.includes(want);
  });
}

/**
 * 给生成的代码套上正确缩进。
 * marker 的缩进是注释那一行的缩进，生成内容按它对齐。
 */
export function indentCode(code: string, indent: string): string {
  if (indent.length === 0) return code;
  return code
    .split('\n')
    .map((l) => (l.trim().length === 0 ? '' : `${indent}${l}`))
    .join('\n');
}
