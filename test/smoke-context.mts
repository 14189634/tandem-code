/**
 * @tandem 上下文组装的冒烟测试。
 * 不依赖 VS Code、不联网、不碰文件。
 *
 * 跑法：node --no-warnings test/smoke-context.mts
 *
 * 重点：
 *  - 注释写在文件第一行时，不该硬塞空上下文
 *  - 头部段与邻近段重叠时必须合并，否则同一段代码被送两遍
 *  - 省略标记的行号要能对上原文（差一行就会误导模型）
 *  - 注释行本身永远不送进去
 */

import { buildContext } from '../src/write/context.ts';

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

// ---------------------------------------------------------------- 边界
console.log('\n用例 1 · 注释就在文件第一行');
{
  const r = buildContext({ lines: ['// @tandem 实现'], markerLine: 0 });
  ok(r.segments.length === 0, '前面没代码时不给上下文', r.segments.length);
  ok(r.markdown === '', 'markdown 为空');
  ok(r.lineCount === 0, '行数为 0', r.lineCount);
}

console.log('\n用例 2 · 只有空行');
{
  const r = buildContext({ lines: [''], markerLine: 0 });
  ok(r.lineCount === 0, '不把空行当上下文', r.lineCount);
}

// ---------------------------------------------------------------- 合并
console.log('\n用例 3 · 短文件：头部与邻近重叠，合并成一段');
{
  const r = buildContext({ lines: file(30), markerLine: 20 });
  ok(r.segments.length === 1, '重叠段合并成一段', r.segments.length);
  ok(r.segments[0]?.startLine === 0 && r.segments[0]?.endLine === 19, '范围 0–19', r.segments[0]);
  ok(
    (r.segments[0]?.label ?? '').includes('文件头部') &&
      (r.segments[0]?.label ?? '').includes('注释上方'),
    '两个标签都保留',
    r.segments[0]?.label,
  );
  ok(r.lineCount === 20, '行数 20', r.lineCount);
  ok(!r.markdown.includes('省略'), '没有省略标记', r.markdown);
}

// ---------------------------------------------------------------- 长文件
console.log('\n用例 4 · 长文件：头部 + 邻近，中间省略');
{
  const r = buildContext({ lines: file(200), markerLine: 100 });
  ok(r.segments.length === 2, '两段', r.segments.length);
  ok(r.segments[0]?.endLine === 39, '头部到第 40 行', r.segments[0]);
  ok(r.segments[1]?.startLine === 75, '邻近从第 76 行起', r.segments[1]);
  ok(r.markdown.includes('省略第 41–75 行'), '省略标记行号正确');
  ok(r.lineCount === 65, '行数 40 + 25', r.lineCount);
}

// ---------------------------------------------------------------- 符号
console.log('\n用例 5 · 注释在类内部：多送符号声明');
{
  const r = buildContext({ lines: file(200), markerLine: 100, symbolStart: 50 });
  ok(r.segments.length === 3, '三段', r.segments.length);
  ok(r.segments[1]?.startLine === 50 && r.segments[1]?.endLine === 53, '符号取 4 行', r.segments[1]);
  ok(r.lineCount === 69, '行数 40 + 4 + 25', r.lineCount);
}

console.log('\n用例 6 · 符号段落在邻近段里：合并，不重复送');
{
  const r = buildContext({ lines: file(200), markerLine: 100, symbolStart: 90 });
  ok(r.segments.length === 2, '合并成两段', r.segments.length);
  ok(r.segments[1]?.startLine === 75, '邻近段起点不变', r.segments[1]);
  ok(
    (r.segments[1]?.label ?? '').includes('当前符号') &&
      (r.segments[1]?.label ?? '').includes('注释上方'),
    '标签合并',
    r.segments[1]?.label,
  );
}

console.log('\n用例 7 · 符号在注释之后：不当作上下文');
{
  const r = buildContext({ lines: file(200), markerLine: 100, symbolStart: 150 });
  ok(r.segments.length === 2, 'marker 之后的符号不算', r.segments.length);
}

// ---------------------------------------------------------------- 末尾
console.log('\n用例 8 · 注释在最后一行');
{
  const r = buildContext({ lines: file(60), markerLine: 59 });
  ok(r.segments.length === 1, '头部与邻近合并成一段', r.segments.length);
  ok(r.segments[0]?.endLine === 58, '邻近段到倒数第二行', r.segments[0]);
  ok(!r.markdown.includes('line 60'), '注释行自己不进上下文');
}

// ---------------------------------------------------------------- 渲染
console.log('\n用例 9 · markdown 结构');
{
  const r = buildContext({ lines: file(200), markerLine: 100 });
  ok(r.markdown.includes('### 文件头部'), '有段落标题');
  ok(r.markdown.includes('第 1–40 行'), '标注行号');
  ok(r.markdown.split('```').length % 2 === 1, '围栏成对出现', r.markdown.split('```').length);
}

console.log('\n用例 10 · 行数可配置');
{
  const r = buildContext({ lines: file(200), markerLine: 100, nearLines: 10, headLines: 10 });
  ok(r.lineCount === 20, '自定义 10 + 10', r.lineCount);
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
