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
}

/** 行注释前缀。`//` 覆盖 C 系，`#` 覆盖 Python/Shell，`--` 覆盖 SQL/Lua */
const COMMENT_PREFIXES = ['//', '#', '--'];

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

    out.push({
      line: i,
      indent: line.slice(0, line.length - trimmedStart.length),
      instruction,
      raw: line.trim(),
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
