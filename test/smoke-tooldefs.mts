/**
 * 检索工具纯逻辑冒烟测试：src/retrieve/toolspec.ts。
 *
 * VS Code API 在 node 里调不了，所以这里**不测 executeTool 的真实调用**，
 * 只测纯数据（TOOL_DEFINITIONS 的 schema 完整性）与纯逻辑（参数校验错误分支、
 * 格式化/截断/路径安全）。
 *
 * 跑法：node --no-warnings test/smoke-tooldefs.mts
 */

import {
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  validateToolArgs,
  isSafeRelativePath,
  normalizeRelativePath,
  collapseOneLine,
  severityLabel,
  symbolKindLabel,
  formatSymbolHit,
  formatReferenceLine,
  formatGrepLine,
  formatDiagnosticLine,
  renderNumberedLines,
  formatFileSlice,
  formatGrepResult,
  formatFileListing,
  formatListEntry,
  formatReferencesResult,
  formatDiagnosticsResult,
  summarizeToolCall,
  READ_FILE_MAX_LINES,
  LIST_FILES_MAX_DEPTH,
  type FindSymbolArgs,
  type FindReferencesArgs,
  type ReadFileArgs,
  type GrepArgs,
  type ListFilesArgs,
  type GetDiagnosticsArgs,
} from '../src/retrieve/toolspec.ts';

let pass = 0;
const failures: string[] = [];

function ok(cond: boolean, name: string, detail?: unknown): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  }
}

const J = (v: unknown): string => JSON.stringify(v) ?? 'undefined';

/** 捕获同步抛错的错误消息（不抛返回 undefined） */
function errOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function asReadFile(raw: Record<string, unknown>): ReadFileArgs {
  const a = validateToolArgs('read_file', raw);
  if (a.name !== 'read_file') throw new Error('expected read_file');
  return a;
}
function asGrep(raw: Record<string, unknown>): GrepArgs {
  const a = validateToolArgs('grep', raw);
  if (a.name !== 'grep') throw new Error('expected grep');
  return a;
}
function asListFiles(raw: Record<string, unknown>): ListFilesArgs {
  const a = validateToolArgs('list_files', raw);
  if (a.name !== 'list_files') throw new Error('expected list_files');
  return a;
}
function asDiagnostics(raw: Record<string, unknown>): GetDiagnosticsArgs {
  const a = validateToolArgs('get_diagnostics', raw);
  if (a.name !== 'get_diagnostics') throw new Error('expected get_diagnostics');
  return a;
}
function asFindSymbol(raw: Record<string, unknown>): FindSymbolArgs {
  const a = validateToolArgs('find_symbol', raw);
  if (a.name !== 'find_symbol') throw new Error('expected find_symbol');
  return a;
}
function asFindReferences(raw: Record<string, unknown>): FindReferencesArgs {
  const a = validateToolArgs('find_references', raw);
  if (a.name !== 'find_references') throw new Error('expected find_references');
  return a;
}

const VALID_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

// ================================================================ 1 · TOOL_DEFINITIONS
console.log('\n用例 1 · TOOL_DEFINITIONS：6 个工具的 schema 完整性');
{
  ok(TOOL_DEFINITIONS.length === 6, '一共 6 个工具定义', TOOL_DEFINITIONS.length);
  ok(
    J(TOOL_DEFINITIONS.map((d) => d.function.name)) === J(TOOL_NAMES),
    '名字与 TOOL_NAMES 一一对应且顺序一致',
    TOOL_DEFINITIONS.map((d) => d.function.name),
  );
  ok(
    J([...TOOL_NAMES].sort()) ===
      J(['find_references', 'find_symbol', 'get_diagnostics', 'grep', 'list_files', 'read_file']),
    '工具名集合恰为 6 个只读工具（无写操作工具）',
    [...TOOL_NAMES].sort(),
  );
  ok(
    TOOL_DEFINITIONS.every((d) => d.type === 'function'),
    '每个定义的 type 都是 function',
  );
  ok(
    TOOL_DEFINITIONS.every((d) => typeof d.function.description === 'string' && d.function.description.length >= 30),
    '每个 description 非空且足够长',
  );
  ok(
    TOOL_DEFINITIONS.every((d) => d.function.description.includes('用')),
    '每个 description 都写了「什么时候用」的中文指引',
  );

  const params = TOOL_DEFINITIONS.map((d) => d.function.parameters);
  ok(
    params.every((p) => typeof p === 'object' && p !== null && !Array.isArray(p)),
    '每个 parameters 都是对象',
  );
  ok(
    params.every((p) => (p as Record<string, unknown>)['type'] === 'object'),
    '每个 parameters 的 type 都是 object',
  );

  let propsOk = true;
  let propTypesOk = true;
  let propDescOk = true;
  for (const d of TOOL_DEFINITIONS) {
    const properties = (d.function.parameters as { properties?: Record<string, Record<string, unknown>> }).properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      propsOk = false;
      continue;
    }
    for (const [k, v] of Object.entries(properties)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        propsOk = false;
        continue;
      }
      if (typeof v['type'] !== 'string' || !VALID_TYPES.has(v['type'])) {
        propTypesOk = false;
        console.log(`    ! ${d.function.name}.${k} type=${J(v['type'])}`);
      }
      if (typeof v['description'] !== 'string' || (v['description'] as string).trim().length === 0) {
        propDescOk = false;
      }
    }
  }
  ok(propsOk, '每个 properties 都是普通对象');
  ok(propTypesOk, '每个属性都标了合法的 JSON Schema type');
  ok(propDescOk, '每个属性都有非空 description');

  let requiredShapeOk = true;
  let requiredSubsetOk = true;
  for (const d of TOOL_DEFINITIONS) {
    const p = d.function.parameters as {
      properties?: Record<string, unknown>;
      required?: unknown;
    };
    if (!Array.isArray(p.required)) {
      requiredShapeOk = false;
      continue;
    }
    for (const key of p.required) {
      if (typeof key !== 'string' || !p.properties || !(key in p.properties)) requiredSubsetOk = false;
    }
  }
  ok(requiredShapeOk, '每个 parameters 都带有数组形式的 required');
  ok(requiredSubsetOk, 'required 里的字段全部存在于 properties（没有不存在的必填字段）');

  // 各工具 required 的精确口径
  const byName = new Map(TOOL_DEFINITIONS.map((d) => [d.function.name, d.function.parameters as Record<string, unknown>]));
  const req = (n: string): unknown => byName.get(n)?.['required'];
  const props = (n: string): Record<string, unknown> =>
    (byName.get(n)?.['properties'] as Record<string, unknown>) ?? {};

  ok(J(req('find_symbol')) === J(['query']), 'find_symbol 必填仅 query');
  ok(J(req('find_references')) === J(['path', 'line', 'character']), 'find_references 必填 path/line/character');
  ok(J(req('read_file')) === J(['path']), 'read_file 必填仅 path（start_line/end_line 可选）');
  ok('start_line' in props('read_file') && 'end_line' in props('read_file'), 'read_file 的 properties 含 start_line 与 end_line');
  ok(!(req('read_file') as string[]).includes('start_line'), 'read_file 没有把可选的 start_line 列为必填');
  ok(J(req('grep')) === J(['pattern']), 'grep 必填仅 pattern（glob 可选）');
  ok('glob' in props('grep'), 'grep 的 properties 含可选的 glob');
  ok(J(req('list_files')) === J([]), 'list_files 没有必填字段');
  ok(
    'path' in props('list_files') && 'depth' in props('list_files'),
    'list_files 的 properties 含可选的 path 与 depth',
  );
  ok(J(req('get_diagnostics')) === J([]), 'get_diagnostics 没有必填字段');
  ok('path' in props('get_diagnostics'), 'get_diagnostics 的 properties 含可选的 path');
  ok(
    TOOL_NAMES.every((n) => !/write|edit|delete|save|create|execute/i.test(n)),
    '工具名里没有任何写操作语义',
  );
}

// ================================================================ 2 · 参数校验
console.log('\n用例 2 · validateToolArgs：未知工具 / 缺字段 / 类型错');
{
  const m1 = errOf(() => validateToolArgs('no_such_tool', {}));
  ok(
    m1 !== undefined && m1.includes('未知工具') && m1.includes('no_such_tool'),
    '未知工具 → 抛错且消息含工具名',
    m1,
  );
  ok(
    m1 !== undefined && m1.includes('find_symbol') && m1.includes('grep'),
    '未知工具的错误列出可用工具',
    m1,
  );

  const m2 = errOf(() => validateToolArgs('', {}));
  ok(m2 !== undefined && m2.includes('工具名为空'), '空工具名 → 可读错误', m2);

  const m3 = errOf(() => validateToolArgs('read_file', []));
  ok(m3 !== undefined && m3.includes('JSON 对象') && m3.includes('数组'), '参数不是对象（数组）→ 可读错误', m3);
  const m4 = errOf(() => validateToolArgs('read_file', null));
  ok(m4 !== undefined && m4.includes('JSON 对象'), '参数是 null → 可读错误', m4);

  // find_symbol
  const q1 = errOf(() => validateToolArgs('find_symbol', {}));
  ok(q1 !== undefined && q1.includes('find_symbol') && q1.includes('query'), 'find_symbol 缺 query → 点名字段', q1);
  const q2 = errOf(() => validateToolArgs('find_symbol', { query: 123 }));
  ok(m2 !== undefined && q2 !== undefined && q2.includes('query') && q2.includes('字符串'), 'find_symbol query 是数字 → 点明类型错', q2);
  const q3 = errOf(() => validateToolArgs('find_symbol', { query: '   ' }));
  ok(q3 !== undefined && q3.includes('不能为空'), 'find_symbol query 全空白 → 空字符串错误', q3);
  const q4 = errOf(() => validateToolArgs('find_symbol', { query: null }));
  ok(q4 !== undefined && q4.includes('query'), 'find_symbol query 为 null → 按缺少必填处理', q4);

  const s1 = asFindSymbol({ query: '  findUser  ', extra_field: 'ignored' });
  ok(s1.query === 'findUser', 'find_symbol 合法输入：query 被 trim', s1);
  ok(!('extra_field' in s1), '多余的未知字段被忽略、不进入结果', s1);
}

console.log('\n用例 3 · 路径安全：绝对路径 / 盘符 / .. / 规整');
{
  const p1 = errOf(() => validateToolArgs('read_file', {}));
  ok(p1 !== undefined && p1.includes('path'), 'read_file 缺 path → 点名字段', p1);
  const p2 = errOf(() => validateToolArgs('read_file', { path: '/etc/passwd' }));
  ok(p2 !== undefined && p2.includes('相对路径'), '绝对路径（/ 开头）被拒绝', p2);
  const p3 = errOf(() => validateToolArgs('read_file', { path: 'C:/Windows/win.ini' }));
  ok(p3 !== undefined && p3.includes('相对路径'), '盘符路径被拒绝', p3);
  const p4 = errOf(() => validateToolArgs('read_file', { path: 'src/../../secret.txt' }));
  ok(p4 !== undefined && p4.includes('相对路径'), '.. 逃逸被拒绝', p4);
  const p5 = errOf(() => validateToolArgs('read_file', { path: '..\\secret.txt' }));
  ok(p5 !== undefined && p5.includes('相对路径'), '反斜杠形式的 .. 逃逸被拒绝', p5);
  const p6 = asReadFile({ path: 'src\\retrieve\\tools.ts' });
  ok(p6.path === 'src/retrieve/tools.ts', '反斜杠被规整为正斜杠', p6.path);
  const p7 = asReadFile({ path: './src//retrieve/tools.ts' });
  ok(p7.path === 'src/retrieve/tools.ts', './ 前缀与重复斜杠被规整', p7.path);
  const p8 = errOf(() => validateToolArgs('read_file', { path: '.' }));
  ok(p8 !== undefined, '路径 "."（目录）被拒绝', p8);
  const p9 = errOf(() => validateToolArgs('read_file', { path: '   ' }));
  ok(p9 !== undefined && p9.includes('不能为空'), '空路径被拒绝', p9);

  ok(isSafeRelativePath('src/a.ts') === true, 'isSafeRelativePath: src/a.ts → true');
  ok(isSafeRelativePath('a\\b.ts') === true, 'isSafeRelativePath: a\\b.ts → true（反斜杠在规整后安全）');
  ok(isSafeRelativePath('../a') === false, 'isSafeRelativePath: ../a → false');
  ok(isSafeRelativePath('a/../b') === false, 'isSafeRelativePath: a/../b → false');
  ok(isSafeRelativePath('/a') === false, 'isSafeRelativePath: /a → false');
  ok(isSafeRelativePath('C:\\a') === false, 'isSafeRelativePath: C:\\a → false');
  ok(isSafeRelativePath('') === false, 'isSafeRelativePath: 空串 → false');
  ok(isSafeRelativePath('a\0b') === false, 'isSafeRelativePath: 含 NUL → false');

  ok(normalizeRelativePath('./src//a.ts') === 'src/a.ts', 'normalizeRelativePath: ./src//a.ts → src/a.ts');
  ok(normalizeRelativePath('  src\\a\\b.ts  ') === 'src/a/b.ts', 'normalizeRelativePath: 反斜杠与空白规整');
  ok(normalizeRelativePath('src/') === 'src', 'normalizeRelativePath: 尾斜杠被去掉');
}

console.log('\n用例 4 · read_file / find_references 的行列与类型校验');
{
  const r0 = asReadFile({ path: 'src/a.ts' });
  ok(r0.start_line === undefined && r0.end_line === undefined, 'read_file 省略可选字段 → undefined');
  const r1 = asReadFile({ path: 'src/a.ts', start_line: null, end_line: null });
  ok(r1.start_line === undefined && r1.end_line === undefined, 'read_file 可选字段为 null → 视作省略');
  const r2 = asReadFile({ path: 'src/a.ts', start_line: 10, end_line: 20 });
  ok(r2.start_line === 10 && r2.end_line === 20, 'read_file 显式起止行被保留');

  const r3 = errOf(() => validateToolArgs('read_file', { path: 'src/a.ts', start_line: '10' }));
  ok(r3 !== undefined && r3.includes('start_line') && r3.includes('数字'), 'read_file start_line 是字符串 → 报错', r3);
  const r4 = errOf(() => validateToolArgs('read_file', { path: 'src/a.ts', end_line: 3.5 }));
  ok(r4 !== undefined && r4.includes('end_line') && r4.includes('整数'), 'read_file end_line 非整数 → 报错', r4);
  const r5 = errOf(() => validateToolArgs('read_file', { path: 'src/a.ts', start_line: 0 }));
  ok(r5 !== undefined && r5.includes('start_line') && r5.includes('不小于 1'), 'read_file start_line=0 → 报错', r5);
  const r6 = errOf(() => validateToolArgs('read_file', { path: 'src/a.ts', start_line: 30, end_line: 10 }));
  ok(r6 !== undefined && r6.includes('end_line') && r6.includes('start_line'), 'read_file end_line < start_line → 报错', r6);

  const f1 = asFindReferences({ path: 'src/a.ts', line: 12, character: 5 });
  ok(f1.path === 'src/a.ts' && f1.line === 12 && f1.character === 5, 'find_references 合法输入被保留');
  const f2 = errOf(() => validateToolArgs('find_references', { path: 'src/a.ts', line: 0, character: 1 }));
  ok(f2 !== undefined && f2.includes('line') && f2.includes('不小于 1'), 'find_references line=0 → 报错（1 起始）', f2);
  const f3 = errOf(() => validateToolArgs('find_references', { path: 'src/a.ts', line: 1 }));
  ok(f3 !== undefined && f3.includes('character'), 'find_references 缺 character → 点名字段', f3);
  const f4 = errOf(() => validateToolArgs('find_references', { path: 'src/a.ts', line: 1, character: 1.5 }));
  ok(f4 !== undefined && f4.includes('character') && f4.includes('整数'), 'find_references 非整数列号 → 报错', f4);
}

console.log('\n用例 5 · grep / list_files / get_diagnostics 参数校验');
{
  const g1 = errOf(() => validateToolArgs('grep', {}));
  ok(g1 !== undefined && g1.includes('pattern'), 'grep 缺 pattern → 点名字段', g1);
  const g2 = errOf(() => validateToolArgs('grep', { pattern: 42 }));
  ok(g2 !== undefined && g2.includes('pattern') && g2.includes('字符串'), 'grep pattern 是数字 → 报错', g2);
  const g3 = errOf(() => validateToolArgs('grep', { pattern: '   ' }));
  ok(g3 !== undefined && g3.includes('不能为空'), 'grep pattern 全空白 → 报错', g3);
  const g4 = asGrep({ pattern: ' foo ', glob: '  src/**/*.ts  ' });
  ok(g4.pattern === ' foo ' && g4.glob === 'src/**/*.ts', 'grep pattern 原样保留（不 trim），glob 被 trim', g4);
  const g5 = asGrep({ pattern: 'x' });
  ok(g5.glob === undefined, 'grep 省略 glob → undefined');
  const g6 = errOf(() => validateToolArgs('grep', { pattern: 'x', glob: 7 }));
  ok(g6 !== undefined && g6.includes('glob') && g6.includes('字符串'), 'grep glob 类型不对 → 报错', g6);

  const l0 = asListFiles({});
  ok(l0.path === undefined && l0.depth === undefined, 'list_files 无参数合法（path/depth 可选）');
  const l1 = asListFiles({ path: '.', depth: 3 });
  ok(l1.path === undefined && l1.depth === 3, 'list_files path="." 视为根目录，depth 保留');
  const l2 = asListFiles({ path: 'src/retrieve' });
  ok(l2.path === 'src/retrieve' && l2.depth === undefined, 'list_files 合法 path');
  const l3 = errOf(() => validateToolArgs('list_files', { depth: 0 }));
  ok(l3 !== undefined && l3.includes('depth') && l3.includes('不小于 1'), 'list_files depth=0 → 报错', l3);
  const l4 = errOf(() => validateToolArgs('list_files', { depth: LIST_FILES_MAX_DEPTH + 1 }));
  ok(l4 !== undefined && l4.includes('depth') && l4.includes('不大于'), 'list_files depth 超上限 → 报错', l4);
  const l5 = errOf(() => validateToolArgs('list_files', { depth: 1.5 }));
  ok(l5 !== undefined && l5.includes('整数'), 'list_files depth 非整数 → 报错', l5);

  const d0 = asDiagnostics({});
  ok(d0.path === undefined, 'get_diagnostics 无参数合法');
  const d1 = asDiagnostics({ path: 'src/a.ts' });
  ok(d1.path === 'src/a.ts', 'get_diagnostics path 被保留');
  const d2 = errOf(() => validateToolArgs('get_diagnostics', { path: '../x' }));
  ok(d2 !== undefined && d2.includes('相对路径'), 'get_diagnostics 越界路径被拒绝', d2);
}

// ================================================================ 3 · 纯格式化
console.log('\n用例 6 · 纯格式化：符号 / 引用 / 诊断 / 行号');
{
  ok(severityLabel(0) === '错误', 'severityLabel: 0 → 错误');
  ok(severityLabel(1) === '警告', 'severityLabel: 1 → 警告');
  ok(severityLabel(2) === '信息', 'severityLabel: 2 → 信息');
  ok(severityLabel(3) === '提示', 'severityLabel: 3 → 提示');
  ok(severityLabel(99) === '未知', 'severityLabel: 越界 → 未知');

  ok(symbolKindLabel(11) === '函数', 'symbolKindLabel: 11 → 函数');
  ok(symbolKindLabel(4) === '类', 'symbolKindLabel: 4 → 类');
  ok(symbolKindLabel(10) === '接口', 'symbolKindLabel: 10 → 接口');
  ok(symbolKindLabel(99) === '符号', 'symbolKindLabel: 越界 → 符号');

  ok(collapseOneLine('  a\n\tb   c  ', 100) === 'a b c', 'collapseOneLine: 空白折叠与 trim');
  ok(collapseOneLine('abcdefgh', 5) === 'abcde…', 'collapseOneLine: 超长截断加省略号');
  ok(collapseOneLine('', 10) === '', 'collapseOneLine: 空串保持空串');

  ok(
    formatSymbolHit('src/a.ts', 12, 'findUser', '函数') === 'src/a.ts:12: findUser（函数）',
    'formatSymbolHit 精确格式',
    formatSymbolHit('src/a.ts', 12, 'findUser', '函数'),
  );
  ok(
    formatReferenceLine('src/b.ts', 7, 'const u = findUser(id);') === 'src/b.ts:7: const u = findUser(id);',
    'formatReferenceLine 精确格式',
  );
  ok(formatGrepLine('src/c.ts', 3, 'foo bar') === 'src/c.ts:3: foo bar', 'formatGrepLine 精确格式');
  ok(
    formatDiagnosticLine('src/d.ts', 9, 0, '类型\n  "string"  |') === 'src/d.ts:9: 错误: 类型 "string" |',
    'formatDiagnosticLine 折叠换行并映射严重度',
    formatDiagnosticLine('src/d.ts', 9, 0, '类型\n  "string"  |'),
  );

  ok(renderNumberedLines([], 1) === '', 'renderNumberedLines: 空数组 → 空串');
  ok(renderNumberedLines(['a', 'b'], 5) === '5 | a\n6 | b', 'renderNumberedLines: 行号从 firstLineNumber 起', renderNumberedLines(['a', 'b'], 5));
  ok(renderNumberedLines([''], 1) === '1 | ', 'renderNumberedLines: 空文本行保留行号前缀');
}

console.log('\n用例 7 · read_file 结果片段与 list_files / grep / diagnostics 渲染');
{
  const empty = formatFileSlice({ path: 'src/a.ts', totalLines: 0, startLine: 1, lines: [] });
  ok(empty.includes('共 0 行') && empty.includes('空文件'), 'formatFileSlice: 空文件说明', empty);

  const partial = formatFileSlice({ path: 'src/a.ts', totalLines: 10, startLine: 1, lines: ['a', 'b'] });
  ok(
    partial.includes('src/a.ts（共 10 行）') &&
      partial.includes('以下第 1–2 行：') &&
      partial.includes('1 | a') &&
      partial.includes('2 | b'),
    'formatFileSlice: 带总行数说明与行号前缀',
    partial,
  );
  ok(
    partial.includes('还有 8 行未读') && partial.includes('start_line=3'),
    'formatFileSlice: 未读行数提示与续读参数',
    partial,
  );

  const whole = formatFileSlice({ path: 'src/a.ts', totalLines: 2, startLine: 1, lines: ['a', 'b'] });
  ok(!whole.includes('未读'), 'formatFileSlice: 读完整文件时没有「未读」提示', whole);

  const mid = formatFileSlice({ path: 'src/a.ts', totalLines: 7, startLine: 5, lines: ['x'] });
  ok(
    mid.includes('5 | x') && mid.includes('还有 2 行未读') && mid.includes('start_line=6'),
    'formatFileSlice: 从中间行开始的行号与续读提示正确',
    mid,
  );

  const none = formatFileSlice({ path: 'src/a.ts', totalLines: 9, startLine: 20, lines: [] });
  ok(none.includes('共 9 行') && !none.includes('|'), 'formatFileSlice: 片段为空时只给头部说明', none);

  const gEmpty = formatGrepResult({
    pattern: 'foo',
    hits: [],
    scannedFiles: 3,
    truncated: false,
    limit: 200,
  });
  ok(
    gEmpty.includes('没有匹配') && gEmpty.includes('扫描了 3 个文件'),
    'formatGrepResult: 空结果说明与扫描文件数',
    gEmpty,
  );

  const gTrunc = formatGrepResult({
    pattern: 'foo',
    hits: ['src/a.ts:1: foo'],
    scannedFiles: 12,
    truncated: true,
    limit: 200,
    skippedFiles: 2,
  });
  ok(
    gTrunc.includes('已截断') && gTrunc.includes('200') && gTrunc.includes('跳过 2 个'),
    'formatGrepResult: 截断说明含上限与跳过文件数',
    gTrunc,
  );
  const gFull = formatGrepResult({
    pattern: 'foo',
    hits: ['src/a.ts:1: foo'],
    scannedFiles: 1,
    truncated: false,
    limit: 200,
  });
  ok(!gFull.includes('已截断'), 'formatGrepResult: 未截断时不出现截断说明', gFull);

  const lEmpty = formatFileListing([], false, 500);
  ok(lEmpty.includes('目录为空'), 'formatFileListing: 空目录说明', lEmpty);
  const lFull = formatFileListing(['src/', 'src/a.ts'], false, 500);
  ok(lFull === 'src/\nsrc/a.ts', 'formatFileListing: 原样列出条目', lFull);
  const lTrunc = formatFileListing(['src/a.ts'], true, 500);
  ok(lTrunc.includes('已截断') && lTrunc.includes('500'), 'formatFileListing: 截断说明含上限', lTrunc);
  ok(formatListEntry('src/a.ts', false) === 'src/a.ts', 'formatListEntry: 文件不加后缀');
  ok(formatListEntry('src', true) === 'src/', 'formatListEntry: 目录以 / 结尾');

  const refEmpty = formatReferencesResult([], 'empty');
  ok(
    refEmpty.includes('结果可能不完整') && refEmpty.includes('返回空不等于没有引用'),
    'formatReferencesResult: 空数组必须写明结果可能不完整',
    refEmpty,
  );
  const refErr = formatReferencesResult([], 'provider_error', 'boom');
  ok(
    refErr.includes('boom') && refErr.includes('结果可能不完整'),
    'formatReferencesResult: 提供者报错保留原因并写明结果可能不完整',
    refErr,
  );
  ok(
    formatReferencesResult(['src/a.ts:1: x'], 'ok') === 'src/a.ts:1: x',
    'formatReferencesResult: 正常结果原样输出',
  );

  const dEmpty = formatDiagnosticsResult({ lines: [], truncated: false, limit: 300, scopeLabel: '工作区' });
  ok(dEmpty.includes('没有诊断信息') && dEmpty.includes('工作区'), 'formatDiagnosticsResult: 空结果说明含范围', dEmpty);
  const dTrunc = formatDiagnosticsResult({
    lines: ['src/a.ts:1: 错误: x'],
    truncated: true,
    limit: 300,
    scopeLabel: 'src',
  });
  ok(dTrunc.includes('已截断') && dTrunc.includes('300'), 'formatDiagnosticsResult: 截断说明含上限', dTrunc);
}

console.log('\n用例 8 · summarizeToolCall：轨迹摘要');
{
  ok(summarizeToolCall('find_symbol', '{"query":"User"}') === 'find_symbol(User)', '摘要: find_symbol(User)');
  ok(
    summarizeToolCall('read_file', '{"path":"src/a.ts"}') === `read_file(src/a.ts:1-${READ_FILE_MAX_LINES})`,
    '摘要: read_file 未给 end_line → 按默认窗口展示',
    summarizeToolCall('read_file', '{"path":"src/a.ts"}'),
  );
  ok(
    summarizeToolCall('read_file', '{"path":"src/a.ts","start_line":10,"end_line":20}') ===
      'read_file(src/a.ts:10-20)',
    '摘要: read_file 显式区间',
  );
  ok(
    summarizeToolCall('grep', '{"pattern":"foo","glob":"src/**/*.ts"}') === 'grep(foo in src/**/*.ts)',
    '摘要: grep 带 glob',
  );
  ok(summarizeToolCall('grep', '{"pattern":"foo"}') === 'grep(foo)', '摘要: grep 不带 glob');
  ok(summarizeToolCall('list_files', '') === 'list_files(.)', '摘要: list_files 无参数');
  ok(
    summarizeToolCall('list_files', '{"path":"src","depth":2}') === 'list_files(src (depth 2))',
    '摘要: list_files 带 path/depth',
  );
  ok(summarizeToolCall('get_diagnostics', '{}') === 'get_diagnostics((全部))', '摘要: get_diagnostics 全范围');
  ok(
    summarizeToolCall('find_references', '{"path":"src/a.ts","line":12,"character":5}') ===
      'find_references(src/a.ts:12:5)',
    '摘要: find_references 路径:行:列',
  );
  const badJson = summarizeToolCall('read_file', '{bad');
  ok(badJson.includes('read_file') && badJson.includes('{bad'), '摘要: 非法 JSON 退化为原始串', badJson);
  const unknown = summarizeToolCall('weird', '{"a":1}');
  ok(unknown.includes('weird') && unknown.includes('{"a":1}'), '摘要: 未知工具名也给出可读摘要', unknown);
}

// ---------------------------------------------------------------- 收尾
console.log('\n────────────────────────────');
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
