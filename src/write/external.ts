/**
 * `@use` 的 IO 层：把纯函数解析出来的指令变成**读好的文本**。
 *
 * 分两段，顺序有讲究：
 *   ① 展开 —— 只算出「要读哪些文件」（stat 一下确认存在），不读内容
 *   ② 读取 —— 逐个读成 ExternalSegment，截断与告警按规则来
 *
 * 为什么先展开再读：`@use! .` 在大项目上会命中上百个文件，先全读再问「要不要继续」
 * 是白费力气 —— 清单先出来，用户在确认框里看到规模，点了继续才真读。
 *
 * 三条纪律：
 *   · 路径不存在 / 符号找不到 → **报错并中止**，不静默跳过。静默跳过会让用户以为
 *     给了上下文，实际模型没看到 —— 比不给更糟，因为用户会误判结果的可信度。
 *   · 读到的每个文件都要在 OutputChannel 留一行，让人能一眼看出「读了什么、多少行」。
 *   · 只有读，没有写。这一层不碰编辑器缓冲区。
 */

import * as vscode from 'vscode';
import type { ExternalSegment } from './context';
import {
  USE_BANG_WARN_LINES,
  USE_TRUNCATE_LINES,
  type UseDirective,
  type UseRange,
  type UseSpec,
} from './edit';

/** `@use!` 总量上限（按 4 字符 ≈ 1 token 粗估）。超了弹确认框 */
export const USE_TOKEN_BUDGET = 150_000;
/** 字符/token 的粗估比。中英混排误差 ±30%，只用来拦「明显过量」，不当精确值用 */
const CHARS_PER_TOKEN = 4;
/** 一次最多读多少个文件，超了弹确认 */
export const USE_MAX_FILES = 100;
/** `@use 目录/`（不带 `!`）的展开上限 */
export const USE_DIR_MAX_FILES = 20;
/** 递归扫目录的深度上限：防符号链接成环 */
const MAX_SCAN_DEPTH = 8;
/** 扫目录时最多看多少个条目：防病态目录树把激活卡住 */
const MAX_SCAN_ENTRIES = 5000;

/** 扫目录/工作区时认的文本扩展名。后缀白名单比内容探测便宜，且能挡住图片与编译产物 */
const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.swift',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.fs',
  '.rb', '.php', '.lua', '.pl', '.r', '.jl', '.dart', '.scala', '.ex', '.exs',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.sql',
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
  '.json', '.jsonc', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.md', '.markdown', '.txt', '.rst', '.xml', '.csv',
  '.proto', '.graphql', '.gql', '.tf', '.gradle',
]);

/** 永远不读的目录名。这些里面全是别人的代码或产物，读进来只稀释注意力 */
const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'dist', 'build',
  'out', 'output', 'coverage', '.next', '.nuxt', '.cache', '.turbo', '__pycache__',
  '.venv', 'venv', 'env', '.tox', 'target', 'bin', 'obj', '.gradle', '.idea',
  '.vscode', '.tandem', 'vendor', '.pytest_cache', '.mypy_cache',
]);

/** 语言 → 扩展名。`@use 目录/`（不带 `!`）只展开同语言文件 */
const LANG_EXTENSIONS: Record<string, string[]> = {
  typescript: ['.ts', '.tsx', '.mts', '.cts'],
  typescriptreact: ['.tsx', '.ts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  javascriptreact: ['.jsx', '.js'],
  python: ['.py', '.pyi'],
  go: ['.go'],
  rust: ['.rs'],
  java: ['.java'],
  csharp: ['.cs'],
  cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.h'],
  c: ['.c', '.h'],
  ruby: ['.rb'],
  php: ['.php'],
  swift: ['.swift'],
  kotlin: ['.kt', '.kts'],
  lua: ['.lua'],
  shellscript: ['.sh', '.bash', '.zsh'],
  sql: ['.sql'],
  html: ['.html', '.htm'],
  css: ['.css', '.scss', '.less'],
  json: ['.json', '.jsonc'],
  markdown: ['.md', '.markdown'],
  yaml: ['.yml', '.yaml'],
};

/** 一个待读的文件（展开阶段的产物，还没读内容） */
interface PlannedFile {
  uri: vscode.Uri;
  /** 面板与报错里显示的名字（工作区相对路径） */
  rel: string;
  /** 带 `!`：不截断 */
  bang: boolean;
  /** 只要这个符号的完整定义 */
  symbol?: string;
  /** 1-based 行范围 */
  range?: UseRange;
  /**
   * 用户明确点名要的文件。
   * 扫描展开出来的（目录/工作区）为 false —— 那些读不了就静默略过，
   * 明确点名的读不了必须报错。
   */
  explicit: boolean;
}

// ---------------------------------------------------------------- 入口

/**
 * 把 `@use` 指令读成上下文段。
 *
 * 返回 undefined 表示**这次生成要中止**（语法错、路径不存在、符号找不到、用户取消）。
 * 中止而不是降级：用户划定了上下文却没给到，生成出来的代码不可信。
 */
export async function resolveUses(
  directives: readonly UseDirective[],
  fromUri: vscode.Uri,
  output: vscode.OutputChannel,
): Promise<ExternalSegment[] | undefined> {
  const planned: PlannedFile[] = [];
  const seen = new Set<string>();
  const baseDir = dirUri(fromUri);

  for (const directive of directives) {
    const spec = directive.spec;
    if (!spec) {
      const why = directive.error ?? '无法解析';
      output.appendLine(`[write] @use 语法错误 · 第 ${directive.line + 1} 行「${directive.raw}」：${why}`);
      void vscode.window.showErrorMessage(
        `Tandem: @use 写错了（第 ${directive.line + 1} 行）—— ${why}`,
      );
      return undefined;
    }

    const files = await expandOne(spec, directive, baseDir, output);
    if (!files) return undefined;

    for (const file of files) {
      // 同一条路径写两遍（`@use a.ts` + `@use! a.ts`）只读一次，省 token
      const key = `${file.uri.toString()}|${file.symbol ?? ''}|${file.range ? `${file.range.start}-${file.range.end}` : ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      planned.push(file);
    }
  }

  if (planned.length === 0) {
    output.appendLine('[write] @use 没有匹配到任何文件');
    void vscode.window.showWarningMessage('Tandem: @use 没有匹配到任何文件，这次没有额外上下文');
    return [];
  }

  if (!(await confirmBudget(planned, output))) return undefined;

  const segments = await readAll(planned, output);
  return segments;
}

/**
 * 把读到的清单渲染成 OutputChannel 面板。
 *
 * 掌控权的落地：用户得能一眼看出「读了什么、多少行、哪些被截断了」。
 * 不是可选项 —— 看不见的自动行为就是失控，哪怕它只读不写。
 */
export function formatUseReport(segments: readonly ExternalSegment[]): string[] {
  if (segments.length === 0) return [];
  const totalLines = segments.reduce((n, s) => n + s.lines.length, 0);
  const width = Math.min(48, Math.max(...segments.map((s) => s.label.length)));
  const rows = segments.map((s) => {
    const note = s.truncated ? `  ← 超 ${USE_TRUNCATE_LINES} 行截断（原 ${s.totalLines} 行）` : '';
    return `        ${s.label.padEnd(width)}  ${String(s.lines.length).padStart(4)} 行${note}`;
  });
  return [`[write] @use · ${segments.length} 个文件 · ${totalLines} 行`, ...rows];
}

// ---------------------------------------------------------------- ① 展开

async function expandOne(
  spec: UseSpec,
  directive: UseDirective,
  baseDir: vscode.Uri,
  output: vscode.OutputChannel,
): Promise<PlannedFile[] | undefined> {
  const lineNo = directive.line + 1;

  if (spec.directory) {
    // `.` = 整个工作区。多根工作区要逐根扫，只扫第一根会静默漏掉一半项目
    const roots =
      spec.path === '.'
        ? (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri)
        : [await locate(spec.path, baseDir, lineNo, output, spec.raw)].filter(
            (uri): uri is vscode.Uri => uri !== undefined,
          );
    if (spec.path !== '.' && roots.length === 0) return undefined;
    if (roots.length === 0) roots.push(baseDir);

    const files: PlannedFile[] = [];
    for (const root of roots) {
      const part = await expandDirectory(root, spec, output);
      if (part === undefined) return undefined;
      files.push(...part);
    }
    if (files.length === 0) {
      output.appendLine(`[write] @use 「${spec.raw}」没扫到可读的文本文件`);
      void vscode.window.showWarningMessage(`Tandem: ${spec.raw} 下没扫到可读的文本文件`);
    }
    return files;
  }

  const uri = await locate(spec.path, baseDir, lineNo, output, spec.raw);
  if (!uri) return undefined;

  return [
    {
      uri,
      rel: labelOf(uri),
      bang: spec.bang,
      symbol: spec.symbol,
      range: spec.range,
      explicit: true,
    },
  ];
}

/**
 * 把用户写的路径变成 uri。
 *
 * 先按**工作区根**解析，再按**当前文件所在目录**解析 —— 两种写法用户都会用，
 * 而「哪个先」不该由用户记。两条都不存在才报错，并给出模糊匹配候选。
 */
async function locate(
  rawPath: string,
  baseDir: vscode.Uri,
  lineNo: number,
  output: vscode.OutputChannel,
  rawLine: string,
): Promise<vscode.Uri | undefined> {
  const candidates: vscode.Uri[] = [];
  if (/^[A-Za-z]:\//.test(rawPath) || rawPath.startsWith('/')) {
    candidates.push(vscode.Uri.file(rawPath));
  } else {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      candidates.push(vscode.Uri.joinPath(folder.uri, rawPath));
    }
    candidates.push(vscode.Uri.joinPath(baseDir, rawPath));
  }

  for (const uri of candidates) {
    if (await exists(uri)) return uri;
  }

  // 找不到就报错 + 给候选。这一条是「不静默跳过」的核心
  const base = rawPath.split('/').pop() ?? rawPath;
  const near = await fuzzyCandidates(base);
  const hint = near.length > 0 ? `\n是不是其中之一？\n${near.map((p) => `  · ${p}`).join('\n')}` : '';
  output.appendLine(
    `[write] @use 路径不存在 · 第 ${lineNo} 行「${rawLine}」${near.length > 0 ? ` · 候选 ${near.join(', ')}` : ''}`,
  );
  void vscode.window.showErrorMessage(
    `Tandem: 找不到 ${rawPath}（@use 第 ${lineNo} 行）。` +
      (near.length > 0 ? `同名的有：${near.join(' / ')}` : '工作区里没有同名文件'),
  );
  if (hint) output.appendLine(hint);
  return undefined;
}

/** 按 basename 搜同名文件，给「路径写错了」的人一条出路 */
async function fuzzyCandidates(basename: string): Promise<string[]> {
  try {
    const found = await vscode.workspace.findFiles(`**/${basename}`, undefined, 8);
    return found.map((uri) => labelOf(uri));
  } catch {
    return [];
  }
}

async function expandDirectory(
  root: vscode.Uri,
  spec: UseSpec,
  output: vscode.OutputChannel,
): Promise<PlannedFile[] | undefined> {
  const all = await walk(root, output);
  const ignore = await loadIgnoreRules(root);

  const kept = all.filter((uri) => {
    if (spec.bang) {
      // `@use!`：递归全部文本文件，排除 .gitignore 命中项
      if (!TEXT_EXTENSIONS.has(extOf(uri))) return false;
      // 相对**扫描根**算路径：.gitignore 里的规则是相对仓库根写的，
      // 拿工作区相对路径去比，多根工作区里会整片失配
      return !isIgnored(relTo(root, uri), ignore);
    }
    // `@use`（不带 !）：只展开同语言文件
    return sameLanguage(uri);
  });

  // 不带 `!` 时只取前 20 个：用户没说「我要全部」，扫出一屏文件不是他要的
  const limit = spec.bang ? kept.length : USE_DIR_MAX_FILES;
  if (!spec.bang && kept.length > limit) {
    output.appendLine(
      `[write] @use 「${spec.raw}」命中 ${kept.length} 个同语言文件，只取前 ${limit} 个（要全读就写 \`@use! ${spec.path}/\`）`,
    );
  }

  return kept.slice(0, limit).map((uri) => ({
    uri,
    rel: labelOf(uri),
    bang: spec.bang,
    explicit: false,
  }));
}

/**
 * `@use 目录/` 的「同语言」判定：用当前编辑器的 languageId 查扩展名表，
 * 查不到就退回「只要文本文件」。宁可多给几个，也不要给一屏图片和编译产物。
 */
function sameLanguage(uri: vscode.Uri): boolean {
  const ext = extOf(uri);
  const active = vscode.window.activeTextEditor?.document.languageId;
  const wanted = active ? LANG_EXTENSIONS[active] : undefined;
  if (wanted && wanted.length > 0) return wanted.includes(ext);
  return TEXT_EXTENSIONS.has(ext);
}

async function walk(root: vscode.Uri, output: vscode.OutputChannel): Promise<vscode.Uri[]> {
  const out: vscode.Uri[] = [];
  let seen = 0;
  let truncated = false;

  const visit = async (dir: vscode.Uri, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || truncated) return;
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(dir);
    } catch {
      return; // 权限不足之类：扫不到就算了，不是用户写错了
    }
    for (const [name, type] of entries) {
      seen += 1;
      if (seen > MAX_SCAN_ENTRIES) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(name)) continue;
      const child = vscode.Uri.joinPath(dir, name);
      if (type & vscode.FileType.Directory) {
        await visit(child, depth + 1);
      } else if (type & vscode.FileType.File) {
        out.push(child);
      }
    }
  };

  await visit(root, 0);
  if (truncated) {
    output.appendLine(`[write] @use 扫描到 ${MAX_SCAN_ENTRIES} 个条目就停了，更深的目录没读`);
  }
  return out;
}

// ---------------------------------------------------------------- ② 预算闸门

async function confirmBudget(
  planned: readonly PlannedFile[],
  output: vscode.OutputChannel,
): Promise<boolean> {
  let bytes = 0;
  for (const file of planned) {
    try {
      const stat = await vscode.workspace.fs.stat(file.uri);
      bytes += stat.size;
    } catch {
      // stat 失败留给读取阶段报错，这里不重复处理
    }
  }

  const tokens = Math.ceil(bytes / CHARS_PER_TOKEN);
  const overCount = planned.length > USE_MAX_FILES;
  const overTokens = tokens > USE_TOKEN_BUDGET;
  if (!overCount && !overTokens) return true;

  const reasons = [
    overCount ? `${planned.length} 个文件（上限 ${USE_MAX_FILES}）` : '',
    overTokens ? `约 ${Math.round(tokens / 1000)}k token（上限 ${Math.round(USE_TOKEN_BUDGET / 1000)}k）` : '',
  ].filter((s) => s.length > 0);

  output.appendLine(`[write] @use 超出预算 · ${reasons.join(' · ')}，等待确认`);

  const pick = await vscode.window.showWarningMessage(
    `Tandem: 这次 @use 要读 ${reasons.join('、')}。` +
      '上下文里无关内容越多，模型越容易走神 —— 读多了反而可能更差。继续吗？',
    { modal: true },
    '继续',
    '取消',
  );
  if (pick !== '继续') {
    output.appendLine('[write] @use 已取消');
    void vscode.window.showInformationMessage('Tandem: 已取消这次生成（@use 上下文没读）');
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- ③ 读取

async function readAll(
  planned: readonly PlannedFile[],
  output: vscode.OutputChannel,
): Promise<ExternalSegment[] | undefined> {
  const segments: ExternalSegment[] = [];
  let warnedLong = false;

  for (const file of planned) {
    const text = await readText(file.uri);
    if (text === undefined) {
      if (file.explicit) {
        output.appendLine(`[write] @use 读不出来 · ${file.rel}（不是文本文件或无法解码）`);
        void vscode.window.showErrorMessage(
          `Tandem: 读不了 ${file.rel}（可能不是文本文件）。这次生成已中止`,
        );
        return undefined;
      }
      continue; // 扫描出来的二进制/无权限文件：静默略过
    }

    const lines = text.split(/\r?\n/);
    const total = lines.length;

    // `#符号`：符号找不到必须报错并列出顶层符号，不能退化成整文件
    let startLine = 1;
    let endLine = total;
    if (file.symbol) {
      const span = await symbolSpan(file.uri, file.symbol);
      if (!span) {
        const names = await topLevelNames(file.uri);
        output.appendLine(
          `[write] @use 找不到符号 · ${file.rel}#${file.symbol} · 顶层符号：${names.join(', ') || '（没有）'}`,
        );
        void vscode.window.showErrorMessage(
          `Tandem: ${file.rel} 里没有符号 ${file.symbol}。` +
            (names.length > 0 ? `这个文件的顶层符号有：${names.join('、')}` : '这个文件里没有可识别的顶层符号'),
        );
        return undefined;
      }
      startLine = span.startLine;
      endLine = span.endLine;
    } else if (file.range) {
      if (file.range.start > total) {
        output.appendLine(
          `[write] @use 行范围超出文件 · ${file.rel}:${file.range.start}-${file.range.end}（共 ${total} 行）`,
        );
        void vscode.window.showErrorMessage(
          `Tandem: ${file.rel} 只有 ${total} 行，` +
            `@use 要的第 ${file.range.start} 行不存在`,
        );
        return undefined;
      }
      startLine = file.range.start;
      endLine = Math.min(file.range.end, total);
    }

    let truncated = false;
    if (!file.symbol && !file.range && !file.bang && total > USE_TRUNCATE_LINES) {
      endLine = Math.min(endLine, USE_TRUNCATE_LINES);
      truncated = true;
    }
    // `@use!` 超长只警告一次：用户明确说了「我要全的」，不该被反复打扰。
    // 只读符号/行范围时不告警 —— 那时并没有把整个大文件塞进去。
    if (file.bang && !file.symbol && !file.range && total > USE_BANG_WARN_LINES && !warnedLong) {
      warnedLong = true;
      output.appendLine(
        `[write] @use! 单文件超 ${USE_BANG_WARN_LINES} 行 · ${file.rel} 共 ${total} 行，仍全读`,
      );
      void vscode.window.showWarningMessage(
        `Tandem: ${file.rel} 有 ${total} 行，超过 ${USE_BANG_WARN_LINES} 行的建议上限，仍然全读。` +
          '如果结果变差，考虑改成行范围（`@use ' +
          `${file.rel}:1-${USE_BANG_WARN_LINES}\`)`,
      );
    }

    const slice = lines.slice(startLine - 1, endLine);
    segments.push({
      label: labelFor(file, startLine, endLine),
      lines: slice,
      startLine,
      endLine: startLine + slice.length - 1,
      totalLines: total,
      truncated,
    });
  }

  return segments;
}

/** 面板/标题里的标签：整文件用路径，带范围/符号就带上限定 */
function labelFor(file: PlannedFile, startLine: number, endLine: number): string {
  if (file.symbol) return `${file.rel}#${file.symbol}`;
  if (file.range) return `${file.rel}:${startLine}-${endLine}`;
  return file.rel;
}

/**
 * 读文本。
 *
 * 打开着的文档优先 —— 用户可能刚改了还没存，磁盘上是旧的，读旧的会让模型基于
 * 过期代码写实现。UTF-8 解出替换字符时再交给 VS Code 按 `files.encoding` 重解
 * （GBK 项目里直接按 UTF-8 读会得到一屏乱码，比不给上下文更糟）。
 */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
  const open = vscode.workspace.textDocuments.find((d) => norm(d.uri.fsPath) === norm(uri.fsPath));
  if (open) return open.getText();

  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const text = new TextDecoder('utf-8').decode(bytes);
    if (!text.includes('\uFFFD')) return text.includes('\u0000') ? undefined : text;
  } catch {
    // 落到下面的 openTextDocument
  }

  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const text = doc.getText();
    return text.includes('\u0000') ? undefined : text;
  } catch {
    return undefined;
  }
}

interface SymbolSpan {
  /** 1-based */
  startLine: number;
  /** 1-based */
  endLine: number;
}

/** 用 DocumentSymbol 定位符号的完整定义（含函数体，不是只看签名） */
async function symbolSpan(uri: vscode.Uri, name: string): Promise<SymbolSpan | undefined> {
  const symbols = await documentSymbols(uri);
  const hit = findSymbol(symbols, name);
  if (!hit) return undefined;
  return { startLine: hit.range.start.line + 1, endLine: hit.range.end.line + 1 };
}

function findSymbol(
  symbols: readonly vscode.DocumentSymbol[],
  name: string,
): vscode.DocumentSymbol | undefined {
  for (const symbol of symbols) {
    if (symbol.name === name) return symbol;
    const nested = findSymbol(symbol.children ?? [], name);
    if (nested) return nested;
  }
  return undefined;
}

async function documentSymbols(uri: vscode.Uri): Promise<vscode.DocumentSymbol[]> {
  try {
    const result = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      uri,
    );
    return Array.isArray(result) ? result.filter((s) => s !== undefined && s !== null) : [];
  } catch {
    return [];
  }
}

/** 报错时列出顶层符号，让人知道这个文件里有什么 */
async function topLevelNames(uri: vscode.Uri): Promise<string[]> {
  const symbols = await documentSymbols(uri);
  return symbols.map((s) => s.name).filter((n) => n.length > 0);
}

// ---------------------------------------------------------------- .gitignore

export interface IgnoreRule {
  re: RegExp;
  negate: boolean;
}

/**
 * 读目录下的 .gitignore。
 *
 * 为什么自己解析而不是靠 `findFiles`：findFiles 认的是 `files.exclude` /
 * `search.exclude`，那是用户**编辑器**的设置，和项目**仓库**的约定是两回事。
 * 项目里被 ignore 的东西（构建产物、本地配置）不该进上下文。
 */
async function loadIgnoreRules(root: vscode.Uri): Promise<IgnoreRule[]> {
  const uri = vscode.Uri.joinPath(root, '.gitignore');
  const text = await readText(uri);
  if (!text) return [];
  return parseGitignore(text);
}

export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    // 目录规则（`dist/`）去掉尾斜杠后按前缀匹配，命中目录本身及其内容
    if (line.endsWith('/')) line = line.replace(/\/+$/, '');
    const anchored = line.startsWith('/');
    if (anchored) line = line.slice(1);
    if (line.length === 0) continue;

    const body = globToRegExpSource(line);
    // 不含 `/` 的规则匹配任意层级（git 的语义）；命中目录时其内容也一并命中
    const prefix = anchored || line.includes('/') ? '^' : '(?:^|.*/)';
    try {
      rules.push({ re: new RegExp(`${prefix}${body}(?:/.*)?$`), negate });
    } catch {
      // 写坏的正则（极少数奇怪 pattern）跳过，不影响其它规则
    }
  }
  return rules;
}

function globToRegExpSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] ?? '';
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // `**/` 匹配任意层目录（含零层），单独的 `**` 匹配任意字符
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function isIgnored(relPath: string, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.re.test(relPath)) ignored = !rule.negate; // 后面的规则覆盖前面的
  }
  return ignored;
}

// ---------------------------------------------------------------- 小工具

function dirUri(uri: vscode.Uri): vscode.Uri {
  const path = uri.path;
  const cut = path.lastIndexOf('/');
  if (cut <= 0) return uri;
  return uri.with({ path: path.slice(0, cut) });
}

function extOf(uri: vscode.Uri): string {
  const name = uri.path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/** 给人看的路径：工作区内用相对路径，工作区外退回绝对路径 */
function labelOf(uri: vscode.Uri): string {
  const inWorkspace = vscode.workspace.getWorkspaceFolder(uri) !== undefined;
  const raw = inWorkspace ? vscode.workspace.asRelativePath(uri, false) : uri.fsPath;
  return raw.replace(/\\/g, '/');
}

/** 相对某个根目录算路径，给 .gitignore 规则比对用 */
function relTo(root: vscode.Uri, uri: vscode.Uri): string {
  const base = root.path.endsWith('/') ? root.path : `${root.path}/`;
  return uri.path.startsWith(base) ? uri.path.slice(base.length) : labelOf(uri);
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
