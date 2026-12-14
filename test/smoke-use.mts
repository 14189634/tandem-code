/**
 * `@use` 跨文件上下文的冒烟测试。
 * 不依赖 VS Code、不联网、不碰文件 —— 只测纯函数层。
 *
 * 跑法：node --no-warnings test/smoke-use.mts
 *
 * 重点：
 *  - 六种写法都要解析对（整文件 / `!` / 行范围 / `#符号` / 目录 / `.`）
 *  - `@use` 行占几行必须算对：算少了，生成的代码会把用户的 `@use` 行覆盖掉
 *  - `@tandem` 与 `@use` 之间有空行时，块要连着空行一起跳过
 *  - 写错的语法必须带 error 出来，不能静默丢掉
 *  - 没有 `@use` 时，标记与上下文的行为与改造前完全一致
 */

import { buildContext } from '../src/write/context.ts';
import {
  applyReplacement,
  collectUseBlock,
  commentsPreserved,
  findMarkers,
  parseUseLine,
  USE_BLOCK_MAX_LINES,
  USE_KEYWORD,
  USE_TRUNCATE_LINES,
} from '../src/write/edit.ts';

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

const file = (n: number): string[] => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
const spec = (line: string) => parseUseLine(line)?.spec;

// ---------------------------------------------------------------- ① 整文件
console.log('\n用例 1 · `@use 路径`');
{
  const s = spec('// @use src/types.ts');
  ok(s?.path === 'src/types.ts', '路径解析', s);
  ok(s?.bang === false, '没有 ! 就不算强制全读', s?.bang);
  ok(s?.directory === false, '文件不是目录', s?.directory);
  ok(s?.range === undefined && s?.symbol === undefined, '没有范围和符号', s);
  ok(s?.raw === '// @use src/types.ts', 'raw 保留整行', s?.raw);
  ok(USE_KEYWORD === '@use', '关键字常量', USE_KEYWORD);
}

console.log('\n用例 2 · 三种注释前缀都认');
{
  ok(spec('# @use app/models.py')?.path === 'app/models.py', '# 前缀（Python）');
  ok(spec('-- @use schema.sql')?.path === 'schema.sql', '-- 前缀（SQL）');
  ok(spec('    // @use src/a.ts')?.path === 'src/a.ts', '缩进不影响解析');
}

console.log('\n用例 3 · 不是 @use 行就不认');
{
  ok(parseUseLine('// 普通注释') === undefined, '普通注释不算');
  ok(parseUseLine('// @useful 写点什么') === undefined, '@useful 不算');
  ok(parseUseLine('// @tandem 实现') === undefined, '@tandem 行不算 @use');
  ok(parseUseLine('/* @use src/a.ts */') === undefined, '块注释不支持');
  ok(parseUseLine('const x = 1; // @use src/a.ts') === undefined, '行尾注释不支持');
}

// ---------------------------------------------------------------- ② 强制全读
console.log('\n用例 4 · `@use! 路径`');
{
  const s = spec('// @use! src/user-model.ts');
  ok(s?.bang === true, '带 ! 标记为不截断', s?.bang);
  ok(s?.path === 'src/user-model.ts', '路径去掉 ! 后解析', s?.path);
}

// ---------------------------------------------------------------- ③ 行范围
console.log('\n用例 5 · `@use 路径:起-止`');
{
  const s = spec('// @use src/api/client.ts:10-40');
  ok(s?.path === 'src/api/client.ts', '路径不含范围', s?.path);
  ok(s?.range?.start === 10 && s?.range?.end === 40, '范围 10–40（1-based，两端含）', s?.range);
  const single = spec('// @use src/a.ts:7-7');
  ok(single?.range?.start === 7 && single?.range?.end === 7, '起止相同也合法', single?.range);
}

console.log('\n用例 6 · 行范围写错的三种情形');
{
  const reversed = parseUseLine('// @use src/a.ts:40-10');
  ok(reversed?.error !== undefined, '起 > 止 → 报错', reversed?.error);
  const open = parseUseLine('// @use src/a.ts:5-');
  ok(open?.error !== undefined, '只写起不写止 → 报错', open?.error);
  const noPath = parseUseLine('// @use :10-');
  ok(noPath?.error !== undefined, '没有路径 → 报错（不静默跳过）', noPath?.error);
  ok(noPath?.spec === undefined, '报错时不给 spec');
}

console.log('\n用例 7 · Windows 盘符不会被当成行范围');
{
  const s = spec('// @use C:\\proj\\src\\a.ts');
  ok(s?.path === 'C:/proj/src/a.ts', '反斜杠归一化成 /', s?.path);
  ok(s?.range === undefined, '盘符冒号不触发范围解析', s?.range);
}

// ---------------------------------------------------------------- ④ 符号
console.log('\n用例 8 · `@use 路径#符号`');
{
  const s = spec('// @use src/store.ts#Store');
  ok(s?.path === 'src/store.ts', '路径不含符号', s?.path);
  ok(s?.symbol === 'Store', '符号名解析', s?.symbol);

  const empty = parseUseLine('// @use src/store.ts#');
  ok(empty?.error !== undefined, '# 后为空 → 报错', empty?.error);

  const both = parseUseLine('// @use src/store.ts#Store:10-40');
  ok(both?.error !== undefined, '范围与符号不能同时给 → 报错', both?.error);
}

// ---------------------------------------------------------------- ⑤ 目录 / .
console.log('\n用例 9 · 目录与工作区根');
{
  const dir = spec('// @use! src/core/');
  ok(dir?.directory === true, '尾斜杠 = 目录', dir?.directory);
  ok(dir?.path === 'src/core', '目录路径去掉尾斜杠', dir?.path);

  const plainDir = spec('// @use src/core/');
  ok(plainDir?.directory === true && plainDir?.bang === false, '不带 ! 的目录也认');

  const dot = spec('// @use! .');
  ok(dot?.directory === true, '`.` 是工作区根', dot?.directory);
  ok(dot?.path === '.', '`.` 路径归一化', dot?.path);
  ok(spec('// @use! ./')?.path === '.', '`./` 等价于 `.`');
}

// ---------------------------------------------------------------- ⑥ 收集与行数
console.log('\n用例 10 · @tandem 下方多个 @use 行的收集');
{
  const text = [
    '// @tandem 给 Store 加一个按 id 查找的方法',
    '// @use src/types.ts',
    '// @use! src/user-model.ts',
    '// @use src/api/client.ts:10-40',
    '',
    'export class Store {}',
  ].join('\n');
  const m = findMarkers(text);
  ok(m.length === 1, '找到一个标记', m.length);
  ok(m[0]?.uses.length === 3, '收集到 3 条 @use', m[0]?.uses.length);
  ok(m[0]?.useLineCount === 3, '@use 块占 3 行', m[0]?.useLineCount);
  // 替换起点必须跳过这三行：marker 在第 1 行（0-based 0），起点 = 0 + 1 + 3 = 4
  ok(m[0] !== undefined && m[0].line + 1 + m[0].useLineCount === 4, '替换起点 = 注释下一行 + @use 行数', {
    line: m[0]?.line,
    useLineCount: m[0]?.useLineCount,
  });
  ok(m[0]?.useRaws.length === 3, '三行原文都进 preserve', m[0]?.useRaws);
  ok(m[0]?.useRaws[1] === '// @use! src/user-model.ts', 'preserve 里是原样文本', m[0]?.useRaws[1]);
  ok(m[0]?.instruction === '给 Store 加一个按 id 查找的方法', '指令仍只取 @tandem 那一行');
}

console.log('\n用例 11 · @tandem 与 @use 之间有空行');
{
  const text = [
    '// @tandem 实现 toCamelCase',
    '',
    '// @use src/types.ts',
    '',
    'function toCamelCase() {}',
  ].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.uses.length === 1, '跨过空行仍能收集', m[0]?.uses.length);
  ok(m[0]?.useLineCount === 2, '空行也算进块的行数（否则生成的代码会覆盖空行位置）', m[0]?.useLineCount);
  ok(m[0] !== undefined && m[0].line + 1 + m[0].useLineCount === 3, '替换起点推到 @use 之后', {
    useLineCount: m[0]?.useLineCount,
  });
}

console.log('\n用例 12 · @use 后面是代码就停');
{
  const text = ['// @tandem 实现', '// @use src/a.ts', 'const x = 1;', '// @use src/b.ts'].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.uses.length === 1, '只收紧跟的那一条', m[0]?.uses.length);
  ok(m[0]?.useLineCount === 1, '行数只算 1', m[0]?.useLineCount);
}

console.log('\n用例 13 · @use 写在 @tandem 上方不算');
{
  const text = ['// @use src/a.ts', '// @tandem 实现'].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.uses.length === 0, '标记上方的 @use 不收', m[0]?.uses.length);
  ok(m[0]?.useLineCount === 0, '行数为 0', m[0]?.useLineCount);
}

console.log('\n用例 14 · 写错的 @use 也要收进来（好报错）');
{
  const text = ['// @tandem 实现', '// @use', '// @use src/a.ts:9-2'].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.uses.length === 2, '两条错误指令都收', m[0]?.uses.length);
  ok(m[0]?.uses[0]?.error !== undefined, '第一条带 error', m[0]?.uses[0]?.error);
  ok(m[0]?.uses[1]?.error !== undefined, '第二条带 error', m[0]?.uses[1]?.error);
  ok(m[0]?.useLineCount === 2, '错误指令同样占行数', m[0]?.useLineCount);
}

console.log('\n用例 15 · 块的行数有上限');
{
  const many = Array.from({ length: USE_BLOCK_MAX_LINES + 5 }, () => '// @use src/a.ts');
  const block = collectUseBlock(['// @tandem 实现', ...many], 0);
  ok(block.directives.length === USE_BLOCK_MAX_LINES, `最多收 ${USE_BLOCK_MAX_LINES} 条`, block.directives.length);
  ok(block.lineCount === USE_BLOCK_MAX_LINES, '行数跟着封顶', block.lineCount);
  ok(block.truncated === true, '超出部分被标成截断（要报出去，不能静默少读）', block.truncated);
  const exact = collectUseBlock(['// @tandem 实现', ...many.slice(0, USE_BLOCK_MAX_LINES)], 0);
  ok(exact.truncated === false, '刚好装满不算截断', exact.truncated);
}

// ---------------------------------------------------------------- ⑦ 无 @use 不变
console.log('\n用例 16 · 没有 @use 时与改造前一致');
{
  const text = ['// @tandem 实现 toCamelCase', 'function f() {}'].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.uses.length === 0, 'uses 为空数组', m[0]?.uses.length);
  ok(m[0]?.useLineCount === 0, '行数 0（替换起点仍是 marker.line + 1）', m[0]?.useLineCount);
  ok(m[0]?.useRaws.length === 0, 'preserve 不多加东西', m[0]?.useRaws);
  ok(m[0]?.raw === '// @tandem 实现 toCamelCase', 'raw 不变', m[0]?.raw);
  ok(m[0]?.indent === '', 'indent 不变', m[0]?.indent);
  const m2 = findMarkers('    // @tandem 实现')[0];
  ok(m2?.indent === '    ', '缩进仍被记录', m2?.indent);
}

// ---------------------------------------------------------------- ⑧ 上下文
console.log('\n用例 17 · buildContext 不带外部段时与改造前一致');
{
  const r = buildContext({ lines: file(200), markerLine: 100 });
  ok(r.segments.length === 2, '两段', r.segments.length);
  ok(r.lineCount === 65, '行数 40 + 25', r.lineCount);
  ok(r.externalLineCount === 0, '外部行数 0', r.externalLineCount);
  ok(r.external.length === 0, '外部段为空', r.external.length);
  ok(!r.markdown.endsWith('\n'), 'markdown 末尾没有多余空行', JSON.stringify(r.markdown.slice(-8)));
}

console.log('\n用例 18 · buildContext 接收外部文件后的 markdown 结构');
{
  const external = [
    {
      label: 'src/types.ts',
      lines: ['export interface User {', '  id: string;', '}'],
      startLine: 1,
      endLine: 3,
      totalLines: 3,
      truncated: false,
    },
    {
      label: 'src/store.ts#Store',
      lines: ['export class Store {', '  find(id: string) {}', '}'],
      startLine: 20,
      endLine: 22,
      totalLines: 300,
      truncated: false,
    },
  ];
  const r = buildContext({ lines: file(200), markerLine: 100, external });
  ok(r.markdown.includes('### src/types.ts（第 1–3 行）'), '外部段标题带行号', r.markdown.includes('src/types.ts'));
  ok(r.markdown.includes('### src/store.ts#Store（第 20–22 行）'), '符号段标题带源文件行号');
  ok(r.markdown.includes('export interface User {'), '正文进来了');
  ok(r.externalLineCount === 6, '外部行数 3 + 3', r.externalLineCount);
  ok(r.lineCount === 65, '本文件行数不受外部影响', r.lineCount);
  ok(
    r.markdown.indexOf('### 文件头部') < r.markdown.indexOf('### src/types.ts'),
    '本文件段在前，外部段在后',
  );
  ok(r.markdown.split('```').length % 2 === 1, '围栏成对', r.markdown.split('```').length);
  ok(r.external.length === 2, 'external 回显给面板用', r.external.length);
}

console.log('\n用例 19 · 截断的外部段要标注原行数');
{
  const external = [
    {
      label: 'src/big.ts',
      lines: file(USE_TRUNCATE_LINES),
      startLine: 1,
      endLine: USE_TRUNCATE_LINES,
      totalLines: 1112,
      truncated: true,
    },
  ];
  const r = buildContext({ lines: file(10), markerLine: 5, external });
  ok(r.markdown.includes(`已截断（原 1112 行）`), '标注原行数', r.markdown.slice(0, 200));
  ok(r.markdown.includes(`第 1–${USE_TRUNCATE_LINES} 行`), '标注实际送出的范围');
  ok(r.externalLineCount === USE_TRUNCATE_LINES, '外部行数按实际送出算', r.externalLineCount);
  ok(!r.markdown.includes('```\n// …'), '截断说明不写进代码围栏（否则会被模型当代码抄出去）');
}

console.log('\n用例 20 · 空的外部数组等于没给');
{
  const a = buildContext({ lines: file(50), markerLine: 30, external: [] });
  const b = buildContext({ lines: file(50), markerLine: 30 });
  ok(a.markdown === b.markdown, 'markdown 完全一致');
  ok(a.externalLineCount === 0 && b.externalLineCount === 0, '外部行数都是 0');
}

// ---------------------------------------------------------------- ⑨ 端到端
console.log('\n用例 21 · 端到端：生成的代码落在 @use 块之后，不覆盖也不插队');
{
  const text = [
    'export class Store {',
    '  // @tandem 加一个按 id 查找的方法',
    '  // @use src/types.ts',
    '  // @use! src/store.ts#Store',
    '}',
  ].join('\n');
  const m = findMarkers(text)[0];
  ok(m !== undefined, '找到标记');

  if (m) {
    // 这就是 implementMarker 算替换范围的那一行：注释下一行 + @use 块占的行数
    const startLine = m.line + 1 + m.useLineCount;
    const updated = applyReplacement(text, {
      startLine,
      endLine: startLine - 1, // 纯插入
      newText: '  find(id: string): User | undefined {}',
    });
    const lines = updated.split('\n');

    ok(lines[2] === '  // @use src/types.ts', '@use 第一行原样还在', lines[2]);
    ok(lines[3] === '  // @use! src/store.ts#Store', '@use 第二行原样还在', lines[3]);
    ok(lines[4] === '  find(id: string): User | undefined {}', '生成的代码插在 @use 之后', lines[4]);
    ok(lines[5] === '}', '类结尾没被顶掉', lines[5]);
    ok(
      lines.indexOf('  // @use! src/store.ts#Store') <
        lines.indexOf('  find(id: string): User | undefined {}'),
      '所有 @use 行都在生成代码上方',
    );
    ok(commentsPreserved([m.raw, ...m.useRaws], updated), '三道闸门的注释校验通过');

    // 对照：不跳过 @use 行（改造前的算法）会把用户的上下文声明顶到代码下面
    const naive = applyReplacement(text, {
      startLine: m.line + 1,
      endLine: m.line,
      newText: '  find(id: string): User | undefined {}',
    });
    ok(
      naive.split('\n').indexOf('  find(id: string): User | undefined {}') <
        naive.split('\n').indexOf('  // @use src/types.ts'),
      '不跳过的写法会让代码插到 @use 上方（这就是要修的坑）',
    );
  }
}

// ---------------------------------------------------------------- 汇总
console.log('\n────────────────────────────');
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项断言`);
  process.exit(0);
}
console.log(`${pass} 项通过，${failures.length} 项失败：`);
for (const f of failures) console.log(`  · ${f}`);
process.exit(1);
