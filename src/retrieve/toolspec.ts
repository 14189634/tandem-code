/**
 * 6 个只读检索工具的**纯定义层**：JSON Schema、参数校验、结果格式化。
 *
 * **这个文件运行期不 import 任何东西**（只做 `import type`，会被擦除）。
 * 原因同 src/retrieve/format.ts / loop.ts：测试用 `node --no-warnings test/*.mts`
 * 直跑，import 必须带 `.ts` 扩展名；而 tsc 的 `module: Node16` 禁止相对 import
 * 带扩展名。能被 node 直测的纯逻辑必须自包含 —— 所以 vscode API 的调用全在
 * tools.ts，这里只留能脱离 vs code 单测的那部分。
 *
 * 这里所有工具都是**只读**的：schema 里没有任何写操作，校验层也拒绝越界路径。
 */

import type { ToolDefinition } from '../llm/client';

export type ToolName =
  | 'find_symbol'
  | 'find_references'
  | 'read_file'
  | 'grep'
  | 'list_files'
  | 'get_diagnostics';

export const TOOL_NAMES: readonly ToolName[] = [
  'find_symbol',
  'find_references',
  'read_file',
  'grep',
  'list_files',
  'get_diagnostics',
];

// ---------------------------------------------------------------- 上限口径
// 单个工具结果的硬上限（防止单个工具结果撑爆上下文）。
// 注意：这些是各工具的「单次」保护，不是循环的 maxLines 预算，循环预算由
// retrieve/loop.ts 判定（这里不调 truncateLines）。

/** read_file 单次最多返回的行数（不指定 end_line 时的默认窗口） */
export const READ_FILE_MAX_LINES = 400;
/** list_files 最多列出的条目数 */
export const LIST_FILES_MAX_ENTRIES = 500;
/** list_files 的默认递归深度 */
export const LIST_FILES_DEFAULT_DEPTH = 2;
/** list_files 允许的最大递归深度（校验层拒绝更大的值） */
export const LIST_FILES_MAX_DEPTH = 10;
/** grep 最多扫描的文件数 */
export const GREP_MAX_FILES = 400;
/** grep 最多返回的命中数 */
export const GREP_MAX_HITS = 200;
/** grep 跳过的单文件字节上限 */
export const GREP_MAX_FILE_BYTES = 512 * 1024;
/** grep 每行原文展示的最大字符数 */
export const GREP_MAX_LINE_CHARS = 300;
/** find_symbol 最多返回的符号数 */
export const SYMBOL_MAX_RESULTS = 100;
/** find_references 最多返回的引用数 */
export const REFERENCES_MAX_RESULTS = 200;
/** get_diagnostics 最多返回的诊断条数 */
export const DIAGNOSTICS_MAX_RESULTS = 300;
/** 诊断消息单行展示的最大字符数 */
export const DIAGNOSTIC_MAX_MESSAGE_CHARS = 240;

// ---------------------------------------------------------------- JSON Schema

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description:
        '按名字查找工作区里的符号（函数、类、接口、变量等）定义位置。当你知道要找的符号叫什么（比如 findUser、UserService），' +
        '想先定位它在哪个文件哪一行、再去读实现时用这个工具；不知道确切名字时先用 list_files 或 grep。' +
        '返回每行「相对路径:行: 符号名（类型）」。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '符号名或名字的一部分（例如 findUser、UserService）',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_references',
      description:
        '查找某个符号被引用的所有位置。需要传入定义处的文件路径和 1 起始的行号、列号（通常来自 find_symbol 的结果）。' +
        '当你想知道改某个函数会影响谁、某个字段在哪里被使用时用这个工具。' +
        '注意：某些语言或文件未打开时 VS Code 的引用提供者可能返回空或失败，结果不保证完整——返回空不等于没人引用。' +
        '返回每行「相对路径:行: 该行原文」。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '工作区相对路径，正斜杠（例如 src/user-model.ts）',
          },
          line: {
            type: 'number',
            description: '1 起始的行号（find_symbol 返回的行号可直接用）',
          },
          character: {
            type: 'number',
            description: '1 起始的列号（该行内字符位置）',
          },
        },
        required: ['path', 'line', 'character'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        '读取工作区里一个文本文件的内容，按行返回（行号从 1 起，看到的是包含未保存编辑的最新内容）。' +
        '当你要看具体实现、配置值、函数上下文时用这个工具。一次最多返回 400 行；' +
        '文件更长时用 start_line / end_line 分段读，不要一次把大文件全读进来。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '工作区相对路径，正斜杠（例如 src/user-model.ts）',
          },
          start_line: {
            type: 'number',
            description: '起始行号（1 起始，含该行）；省略表示从第 1 行开始',
          },
          end_line: {
            type: 'number',
            description: '结束行号（1 起始，含该行）；省略表示最多读 400 行',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description:
        '用正则表达式在工作区的文本里搜索，返回匹配的「相对路径:行: 匹配行」。' +
        '当你只知道一段字符串或关键字（报错文本、配置项名、某句话）想找它出现在哪些文件哪些行时用；' +
        '已知符号名要定位定义优先用 find_symbol。可以加 glob 限定文件范围（如 src/**/*.ts）。',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: '正则表达式（JavaScript 语法），例如 "function\\s+\\w+" 或 "tandem\\.provider"',
          },
          glob: {
            type: 'string',
            description:
              '可选的 glob，限定搜索哪些文件，例如 src/**/*.ts、*.json；省略表示全部文件（跳过 node_modules/.git）',
          },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        '列出工作区某个目录下的文件和子目录（相对路径列表，目录以 / 结尾）。' +
        '当你不清楚项目结构、不知道要找的文件叫什么，或想先浏览有哪些文件时用；' +
        '可以指定 path 和 depth 控制范围。自动跳过 .git 和 node_modules，结果有数量上限。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '要列出的工作区相对目录；省略表示工作区根目录',
          },
          depth: {
            type: 'number',
            description: '递归深度（1 表示只看直接子项；默认 2，最大 10）',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_diagnostics',
      description:
        '读取 VS Code 当前报告的语言诊断（错误、警告、提示），可按文件过滤。' +
        '当用户提到「报错/有红波浪线/类型不对」，或你想确认某个文件当前有哪些问题时用。' +
        '返回每行「相对路径:行: 严重度: 消息」。只包含 VS Code 已经收集到的诊断，语言服务没跑起来时可能为空。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '只看这个工作区相对路径文件的诊断；省略表示整个工作区',
          },
        },
        required: [],
      },
    },
  },
];

// ---------------------------------------------------------------- 路径安全

/**
 * 工作区相对路径安全判定：拒绝绝对路径、盘符、`..` 段与 NUL 字符。
 * 与 src/write/snapshot.ts 的 isSafeRelativePath 同思路（那边负责写通道，这里自包含副本）。
 */
export function isSafeRelativePath(p: string): boolean {
  if (p.length === 0) return false;
  if (p.includes('\0')) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  return !p.split(/[\\/]/).includes('..');
}

/** 规整工作区相对路径：去首尾空白、反斜杠转正斜杠、去 `./` 前缀、压缩重复斜杠。 */
export function normalizeRelativePath(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// ---------------------------------------------------------------- 参数校验

export interface FindSymbolArgs {
  name: 'find_symbol';
  query: string;
}
export interface FindReferencesArgs {
  name: 'find_references';
  path: string;
  line: number;
  character: number;
}
export interface ReadFileArgs {
  name: 'read_file';
  path: string;
  start_line?: number;
  end_line?: number;
}
export interface GrepArgs {
  name: 'grep';
  pattern: string;
  glob?: string;
}
export interface ListFilesArgs {
  name: 'list_files';
  path?: string;
  depth?: number;
}
export interface GetDiagnosticsArgs {
  name: 'get_diagnostics';
  path?: string;
}

export type ToolArgs =
  | FindSymbolArgs
  | FindReferencesArgs
  | ReadFileArgs
  | GrepArgs
  | ListFilesArgs
  | GetDiagnosticsArgs;

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return '未提供';
  if (Array.isArray(v)) return '数组';
  switch (typeof v) {
    case 'string':
      return '字符串';
    case 'number':
      return '数字';
    case 'boolean':
      return '布尔值';
    case 'object':
      return '对象';
    default:
      return typeof v;
  }
}

function missingField(tool: string, field: string, expected: string): Error {
  return new Error(`${tool} 缺少必填字段 ${field}（应为${expected}）`);
}

function wrongType(tool: string, field: string, expected: string, got: unknown): Error {
  return new Error(`${tool} 的字段 ${field} 应为${expected}，收到的是${typeName(got)}`);
}

function requiredRawString(tool: string, args: Record<string, unknown>, field: string): string {
  const v = args[field];
  if (v === undefined || v === null) throw missingField(tool, field, '字符串');
  if (typeof v !== 'string') throw wrongType(tool, field, '字符串', v);
  if (v.trim().length === 0) throw new Error(`${tool} 的字段 ${field} 不能为空字符串`);
  return v;
}

function optionalString(tool: string, args: Record<string, unknown>, field: string): string | undefined {
  const v = args[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw wrongType(tool, field, '字符串', v);
  const trimmed = v.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function optionalInt(
  tool: string,
  args: Record<string, unknown>,
  field: string,
  min: number,
  max?: number,
): number | undefined {
  const v = args[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw wrongType(tool, field, '数字', v);
  if (!Number.isInteger(v)) throw new Error(`${tool} 的字段 ${field} 应为整数，收到的是 ${v}`);
  if (v < min) throw new Error(`${tool} 的字段 ${field} 应不小于 ${min}，收到的是 ${v}`);
  if (max !== undefined && v > max) {
    throw new Error(`${tool} 的字段 ${field} 应不大于 ${max}，收到的是 ${v}`);
  }
  return v;
}

function requiredInt(tool: string, args: Record<string, unknown>, field: string, min: number): number {
  const v = optionalInt(tool, args, field, min);
  if (v === undefined) throw missingField(tool, field, '数字');
  return v;
}

function checkPath(tool: string, field: string, raw: string): string {
  const normalized = normalizeRelativePath(raw);
  if (normalized.length === 0 || normalized === '.') {
    throw new Error(`${tool} 的字段 ${field} 要指向工作区内的具体路径，收到的是空路径或 "."`);
  }
  if (!isSafeRelativePath(normalized)) {
    throw new Error(
      `${tool} 的字段 ${field} 必须是工作区内的相对路径（正斜杠，不含 ..，不能是绝对路径或盘符）：收到 ${JSON.stringify(raw)}`,
    );
  }
  return normalized;
}

function requiredPath(tool: string, args: Record<string, unknown>, field: string): string {
  const v = args[field];
  if (v === undefined || v === null) throw missingField(tool, field, '工作区相对路径字符串');
  if (typeof v !== 'string') throw wrongType(tool, field, '工作区相对路径字符串', v);
  if (v.trim().length === 0) throw new Error(`${tool} 的字段 ${field} 不能为空字符串`);
  return checkPath(tool, field, v);
}

function optionalPath(tool: string, args: Record<string, unknown>, field: string): string | undefined {
  const v = args[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw wrongType(tool, field, '字符串', v);
  const trimmed = v.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === './') return undefined;
  return checkPath(tool, field, trimmed);
}

/**
 * 校验并归一化模型给的参数。不合法一律抛 Error（中文、点名字段）；
 * 未知工具名同样抛错，消息里带工具名与可用工具清单。
 *
 * 宽松点：args 里多出来的未知字段忽略；可选字段为 null 视作省略。
 * 这样不完美的模型输出（常见：给可选字段塞 null）不会白白浪费一轮检索。
 */
export function validateToolArgs(name: string, raw: unknown): ToolArgs {
  const tool = typeof name === 'string' ? name.trim() : '';
  if (tool.length === 0) {
    throw new Error(`工具名为空。可用的工具：${TOOL_NAMES.join(', ')}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${tool} 的参数必须是 JSON 对象，收到的是${typeName(raw)}`);
  }
  const args = raw as Record<string, unknown>;

  switch (tool) {
    case 'find_symbol':
      return { name: 'find_symbol', query: requiredRawString(tool, args, 'query').trim() };

    case 'find_references': {
      const path = requiredPath(tool, args, 'path');
      const line = requiredInt(tool, args, 'line', 1);
      const character = requiredInt(tool, args, 'character', 1);
      return { name: 'find_references', path, line, character };
    }

    case 'read_file': {
      const path = requiredPath(tool, args, 'path');
      const start_line = optionalInt(tool, args, 'start_line', 1);
      const end_line = optionalInt(tool, args, 'end_line', 1);
      if (start_line !== undefined && end_line !== undefined && end_line < start_line) {
        throw new Error(
          `read_file 的字段 end_line（${end_line}）不能小于 start_line（${start_line}）`,
        );
      }
      return { name: 'read_file', path, start_line, end_line };
    }

    case 'grep': {
      const pattern = requiredRawString(tool, args, 'pattern');
      const glob = optionalString(tool, args, 'glob');
      return { name: 'grep', pattern, glob };
    }

    case 'list_files': {
      const path = optionalPath(tool, args, 'path');
      const depth = optionalInt(tool, args, 'depth', 1, LIST_FILES_MAX_DEPTH);
      return { name: 'list_files', path, depth };
    }

    case 'get_diagnostics': {
      const path = optionalPath(tool, args, 'path');
      return { name: 'get_diagnostics', path };
    }

    default:
      throw new Error(`未知工具：${tool}。可用的工具：${TOOL_NAMES.join(', ')}`);
  }
}

// ---------------------------------------------------------------- 结果格式化（纯）

/** 把多行文本压成一行（空白折叠），超长截断加省略号。 */
export function collapseOneLine(text: string, maxChars: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars))}…`;
}

/** VS Code DiagnosticSeverity（0-3）→ 中文严重度。 */
export function severityLabel(severity: number): string {
  switch (severity) {
    case 0:
      return '错误';
    case 1:
      return '警告';
    case 2:
      return '信息';
    case 3:
      return '提示';
    default:
      return '未知';
  }
}

/** VS Code SymbolKind（0-25）→ 中文类型名。 */
const SYMBOL_KIND_LABELS: readonly string[] = [
  '文件',
  '模块',
  '命名空间',
  '包',
  '类',
  '方法',
  '属性',
  '字段',
  '构造函数',
  '枚举',
  '接口',
  '函数',
  '变量',
  '常量',
  '字符串',
  '数字',
  '布尔',
  '数组',
  '对象',
  '键',
  '空值',
  '枚举成员',
  '结构体',
  '事件',
  '运算符',
  '类型参数',
];

export function symbolKindLabel(kind: number): string {
  if (!Number.isFinite(kind)) return '符号';
  const i = Math.trunc(kind);
  if (i < 0 || i >= SYMBOL_KIND_LABELS.length) return '符号';
  return SYMBOL_KIND_LABELS[i] ?? '符号';
}

/** 每行 `相对路径:行: 符号名（类型）` */
export function formatSymbolHit(path: string, line: number, name: string, kindLabel: string): string {
  return `${path}:${line}: ${name}（${kindLabel}）`;
}

/** 每行 `相对路径:行: 上下文那一行文本` */
export function formatReferenceLine(path: string, line: number, contextLine: string): string {
  return `${path}:${line}: ${contextLine}`;
}

/** 每行 `相对路径:行: 匹配行` */
export function formatGrepLine(path: string, line: number, lineText: string): string {
  return `${path}:${line}: ${lineText}`;
}

/** 每行 `相对路径:行: 严重度: 消息` */
export function formatDiagnosticLine(path: string, line: number, severity: number, message: string): string {
  return `${path}:${line}: ${severityLabel(severity)}: ${collapseOneLine(message, DIAGNOSTIC_MAX_MESSAGE_CHARS)}`;
}

/** 带行号前缀的源码行：`行号 | 文本`（1 起始，firstLineNumber 为首行行号）。 */
export function renderNumberedLines(lines: readonly string[], firstLineNumber: number): string {
  return lines.map((t, i) => `${firstLineNumber + i} | ${t}`).join('\n');
}

export interface FileSliceView {
  path: string;
  totalLines: number;
  /** 本次展示的起始行号（1 起始） */
  startLine: number;
  lines: readonly string[];
}

/**
 * read_file 的整段文本：首行说明文件总行数与展示区间，每行带行号前缀，
 * 后面还有未读行时在末尾提示怎么接着读。
 */
export function formatFileSlice(v: FileSliceView): string {
  const header = `${v.path}（共 ${v.totalLines} 行）`;
  if (v.totalLines === 0) return `${header}\n（空文件）`;
  if (v.lines.length === 0) return header;

  const end = v.startLine + v.lines.length - 1;
  const parts = [header, `以下第 ${v.startLine}–${end} 行：`, renderNumberedLines(v.lines, v.startLine)];
  if (end < v.totalLines) {
    parts.push(`（还有 ${v.totalLines - end} 行未读，需要的话传 start_line=${end + 1}）`);
  }
  return parts.join('\n');
}

export interface GrepResultView {
  pattern: string;
  hits: readonly string[];
  scannedFiles: number;
  truncated: boolean;
  limit: number;
  skippedFiles?: number;
}

/** grep 的整段结果：命中行 + 空结果说明 + 截断说明。 */
export function formatGrepResult(v: GrepResultView): string {
  const skipNote =
    v.skippedFiles && v.skippedFiles > 0 ? `，跳过 ${v.skippedFiles} 个超大或二进制文件` : '';
  if (v.hits.length === 0) {
    return `没有匹配 ${JSON.stringify(v.pattern)} 的行（扫描了 ${v.scannedFiles} 个文件${skipNote}）。可以换个 pattern 或加/去掉 glob 再试。`;
  }
  const parts = [...v.hits];
  if (v.truncated) {
    parts.push(
      `[已截断：只保留前 ${v.limit} 处命中（扫描了 ${v.scannedFiles} 个文件${skipNote}）；请让 pattern 更精确或加 glob 缩小范围]`,
    );
  }
  return parts.join('\n');
}

/** list_files 的单个条目：目录以 `/` 结尾。 */
export function formatListEntry(relPath: string, isDirectory: boolean): string {
  return isDirectory ? `${relPath}/` : relPath;
}

/** list_files 的整段结果：路径列表 + 空目录/截断说明。 */
export function formatFileListing(
  paths: readonly string[],
  truncated: boolean,
  limit: number,
): string {
  if (paths.length === 0) return '（目录为空，没有文件）';
  const parts = [...paths];
  if (truncated) {
    parts.push(`[已截断：已达到 ${limit} 条上限，请缩小 path 或 depth 再查]`);
  }
  return parts.join('\n');
}

export type ReferencesStatus = 'ok' | 'empty' | 'provider_error';

/**
 * find_references 的整段结果。
 * 空数组 / 提供者报错都必须**如实说明结果可能不完整**，不能静默当成功。
 */
export function formatReferencesResult(
  lines: readonly string[],
  status: ReferencesStatus,
  detail?: string,
): string {
  if (status === 'ok') {
    if (lines.length === 0) {
      return '该语言/该位置没有返回引用提供者，或提供者尚未就绪，结果可能不完整（返回空不等于没有引用）。';
    }
    return lines.join('\n');
  }
  const incomplete =
    '该语言/该位置没有返回引用提供者，或提供者尚未就绪，结果可能不完整（返回空不等于没有引用）。';
  if (status === 'provider_error') {
    return `引用提供者执行出错${detail ? `：${detail}` : ''}。${incomplete}`;
  }
  return incomplete;
}

export interface DiagnosticsResultView {
  lines: readonly string[];
  truncated: boolean;
  limit: number;
  scopeLabel: string;
}

/** get_diagnostics 的整段结果：诊断行 + 空结果说明 + 截断说明。 */
export function formatDiagnosticsResult(v: DiagnosticsResultView): string {
  if (v.lines.length === 0) return `没有诊断信息（范围：${v.scopeLabel}）。`;
  const parts = [...v.lines];
  if (v.truncated) {
    parts.push(`[已截断：只列出前 ${v.limit} 条诊断（范围：${v.scopeLabel}）]`);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------- 轨迹摘要（纯）

function oneLine(text: string, maxChars: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * 把一次工具调用压成轨迹里可读的摘要，如 `read_file(src/user-model.ts:1-30)`。
 * 参数解析失败时退化为原始串（截断），不抛错 —— 轨迹打印不能因模型乱给参数而挂。
 */
export function summarizeToolCall(name: string, rawArguments: string): string {
  let args: Record<string, unknown> = {};
  let parsed = false;
  const src = typeof rawArguments === 'string' ? rawArguments.trim() : '';
  if (src.length === 0) {
    parsed = true;
  } else {
    try {
      const v: unknown = JSON.parse(src);
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        args = v as Record<string, unknown>;
        parsed = true;
      }
    } catch {
      // fallthrough：参数不是合法 JSON，下面走原始串展示
    }
  }

  if (!parsed) {
    return oneLine(`${name}(${src.length > 0 ? src : '参数解析失败'})`, 90);
  }

  const str = (k: string): string | undefined => {
    const v = args[k];
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t.length === 0 ? undefined : t;
  };
  const num = (k: string): number | undefined => {
    const v = args[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };

  let body: string;
  switch (name) {
    case 'find_symbol':
      body = str('query') ?? '?';
      break;
    case 'find_references':
      body = `${str('path') ?? '?'}:${num('line') ?? '?'}:${num('character') ?? '?'}`;
      break;
    case 'read_file': {
      const p = str('path') ?? '?';
      const s = num('start_line') ?? 1;
      const e = num('end_line') ?? s + READ_FILE_MAX_LINES - 1;
      body = `${p}:${s}-${e}`;
      break;
    }
    case 'grep': {
      const pat = str('pattern') ?? '?';
      const g = str('glob');
      body = g ? `${pat} in ${g}` : pat;
      break;
    }
    case 'list_files': {
      const p = str('path') ?? '.';
      const d = num('depth');
      body = d !== undefined ? `${p} (depth ${d})` : p;
      break;
    }
    case 'get_diagnostics':
      body = str('path') ?? '(全部)';
      break;
    default:
      body = oneLine(src, 60);
      break;
  }
  return oneLine(`${name}(${body})`, 90);
}
