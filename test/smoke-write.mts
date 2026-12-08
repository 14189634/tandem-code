/**
 * M5 冒烟测试：写代码前的所有纯函数。
 * 不依赖 VS Code、不联网、不碰文件。
 *
 * 跑法：node --no-warnings test/smoke-write.mts
 *
 * 重点：
 *  - `@tandem` 只认独占一行的行注释，行尾注释不算（否则没法保证不改那行代码）
 *  - 代码必须剥围栏，否则会把 ``` 写进文件
 *  - commentsPreserved 是「绝不动你的注释」这条铁律的机器保证
 *  - applyReplacement 的替换与纯插入两种语义
 */

import {
  applyReplacement,
  commentsPreserved,
  dedent,
  findMarkers,
  indentCode,
  stripCodeFence,
  type Replacement,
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

// ---------------------------------------------------------------- markers
console.log('\n用例 1 · 识别 @tandem 标记');
{
  const text = ['// @tandem 实现 toCamelCase', '# @tandem 实现', '-- @tandem 建表', '普通注释'].join('\n');
  const m = findMarkers(text);
  ok(m.length === 3, '三种注释前缀都认', m.length);
  ok(m[0]?.line === 0, '行号 0-based', m[0]?.line);
  ok(m[0]?.instruction === '实现 toCamelCase', '指令提取正确', m[0]?.instruction);
  ok(m[0]?.raw === '// @tandem 实现 toCamelCase', 'raw 保留整行', m[0]?.raw);
}

console.log('\n用例 2 · 缩进与前缀变体');
{
  const text = ['    // @tandem 实现', '  //   @tandem   实现  ', '// @tandem: 实现', '// @tandem - 实现'].join('\n');
  const m = findMarkers(text);
  ok(m[0]?.indent === '    ', '缩进被记录', m[0]?.indent);
  ok(m[1]?.instruction === '实现', '多余空格被吃掉', m[1]?.instruction);
  ok(m[2]?.instruction === '实现', '冒号被剥掉', m[2]?.instruction);
  ok(m[3]?.instruction === '实现', '短横线被剥掉', m[3]?.instruction);
}

console.log('\n用例 3 · 不该认的形态');
{
  ok(findMarkers('// @tandemImpl 做点什么').length === 0, '@tandemX 不算标记');
  ok(findMarkers('const x = 1; // @tandem 实现').length === 0, '行尾注释不支持（无法保证不改那行）');
  ok(findMarkers('// https://example.com/@tandem').length === 0, 'URL 里的不算');
  ok(findMarkers('/* @tandem 实现 */').length === 0, '块注释不支持');
  ok(findMarkers('没有任何标记').length === 0, '普通文本');
}

console.log('\n用例 4 · 空的 @tandem');
{
  const m = findMarkers('// @tandem');
  ok(m.length === 1, '单独一个 @tandem 也算', m.length);
  ok(m[0]?.instruction === '', '指令是空串', m[0]?.instruction);
}

// ---------------------------------------------------------------- 围栏
console.log('\n用例 5 · 剥 markdown 围栏');
{
  ok(stripCodeFence('```ts\nconst a = 1;\n```') === 'const a = 1;', '标准围栏');
  ok(stripCodeFence('```\nconst a = 1;\n```') === 'const a = 1;', '无语言标识');
  ok(stripCodeFence('const a = 1;') === 'const a = 1;', '没有围栏原样返回');
  ok(stripCodeFence('```py\n    x = 1\n    y = 2\n```') === 'x = 1\ny = 2', '围栏 + 共同缩进去掉', stripCodeFence('```py\n    x = 1\n    y = 2\n```'));
}

console.log('\n用例 6 · dedent');
{
  ok(dedent('    a\n    b') === 'a\nb', '共同 4 空格去掉');
  ok(dedent('  a\n    b') === 'a\n  b', '保留相对缩进');
  ok(dedent('a\nb') === 'a\nb', '无缩进不变');
  ok(dedent('  a\n\n  b') === 'a\n\nb', '空行不参与计算');
}

// ---------------------------------------------------------------- 替换
console.log('\n用例 7 · applyReplacement 的替换语义');
{
  const original = 'a\nb\nc\nd';
  const r: Replacement = { startLine: 1, endLine: 2, newText: 'X' };
  ok(applyReplacement(original, r) === 'a\nX\nd', '替换 1-2 行', applyReplacement(original, r));

  const multi = { startLine: 1, endLine: 2, newText: 'X\nY' };
  ok(applyReplacement(original, multi) === 'a\nX\nY\nd', '多行替换');

  const same = { startLine: 1, endLine: 1, newText: 'b' };
  ok(applyReplacement(original, same) === original, '替换成同样内容 = 不变');
}

console.log('\n用例 8 · applyReplacement 的纯插入语义');
{
  const original = 'a\nb\nc\nd';
  const ins: Replacement = { startLine: 2, endLine: 1, newText: 'Y' };
  ok(applyReplacement(original, ins) === 'a\nb\nY\nc\nd', 'startLine > endLine 表示插入', applyReplacement(original, ins));

  const tail: Replacement = { startLine: 4, endLine: 3, newText: 'Z' };
  ok(applyReplacement(original, tail) === 'a\nb\nc\nd\nZ', '插到文件末尾');
}

console.log('\n用例 9 · 越界保护');
{
  const original = 'a\nb';
  ok(applyReplacement(original, { startLine: 0, endLine: 99, newText: 'X' }) === original, '越界返回原文');
  ok(applyReplacement(original, { startLine: -1, endLine: 0, newText: 'X' }) === original, '负数返回原文');
  ok(applyReplacement(original, { startLine: 99, endLine: 98, newText: 'X' }) === original, '插入位置越界返回原文');
}

// ---------------------------------------------------------------- 注释保护
console.log('\n用例 10 · commentsPreserved（铁律的机器保证）');
{
  ok(commentsPreserved([], '任何文本'), '没有要保护的注释 → 恒真');
  ok(
    commentsPreserved(['// @tandem 实现'], 'x\n// @tandem 实现\ny'),
    '注释还在 → 通过',
  );
  ok(!commentsPreserved(['// @tandem 实现'], 'x\ny'), '注释被吃掉 → 拒绝');
  ok(
    commentsPreserved(['  // @tandem 实现  '], '// @tandem 实现'),
    '首尾空白差异不算改动',
  );
  ok(
    !commentsPreserved(['// @tandem 实现'], '// @tandem 实现改过了'),
    '注释内容被改 → 拒绝',
  );
}

console.log('\n用例 11 · 端到端：生成实现后注释必须还在');
{
  const file = [
    '// @tandem 实现 toCamelCase',
    'export function toCamelCase(s: string): string {',
    '  // TODO',
    '}',
  ].join('\n');

  const markers = findMarkers(file);
  ok(markers.length === 1, '找到一个标记');
  ok(markers[0]?.line === 0, '标记在第 0 行');

  // 替换 1-3 行（注释行 0 不在范围里）
  const generated =
    'export function toCamelCase(s: string): string {\n  return s.replace(/_(\\w)/g, (_, c: string) => c.toUpperCase());\n}';
  const updated = applyReplacement(file, { startLine: 1, endLine: 3, newText: generated });

  ok(commentsPreserved(markers.map((m) => m.raw), updated), '注释仍在 → 允许写入');
  ok(updated.includes('toUpperCase'), '新实现写进去了');
  ok(updated.split('\n')[0] === '// @tandem 实现 toCamelCase', '注释是第一行且一字未动');

  // 反例：模型把注释也吐出来了、覆盖了用户那行
  const bad = 'export function toCamelCase(s: string): string {\n  return s;\n}';
  ok(!commentsPreserved(markers.map((m) => m.raw), bad), '注释没了 → 拒绝写入');
}

console.log('\n用例 12 · indentCode');
{
  ok(indentCode('a\nb', '  ') === '  a\n  b', '每行加缩进');
  ok(indentCode('a\n\nb', '    ') === '    a\n\n    b', '空行不加');
  ok(indentCode('a', '') === 'a', '无缩进不变');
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
