/**
 * M4 冒烟测试：方案 JSON 解析的容错能力。
 * 不依赖 VS Code、不联网。
 *
 * 跑法：node --no-warnings test/smoke-suggest.mts
 *
 * 这个模块存在的唯一理由就是「模型不听话时也能拿到东西」，
 * 所以测试的重点全在畸形输入上，而不是标准输入。
 */

import { describeOptions, parseOptions, sliceJson, MAX_OPTIONS } from '../src/suggest/options.ts';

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

const good = JSON.stringify({
  options: [
    {
      title: '改类型',
      summary: '把 id 改成 number',
      cost: '两处',
      risk: '低',
      code: 'const id: number = 1;',
      language: 'typescript',
      recommended: true,
    },
    {
      title: '加断言',
      summary: '在用之前断言',
      cost: '一处',
      risk: '运行时才报错',
      code: 'assertNumber(u.id);',
    },
  ],
});

// ---------------------------------------------------------------- 标准
console.log('\n用例 1 · 标准 JSON');
{
  const r = parseOptions(good);
  ok(r.ok, '解析成功');
  if (r.ok) {
    ok(r.options.length === 2, '两个方案', r.options.length);
    ok(r.options[0]?.title === '改类型', '标题正确');
    ok(r.options[0]?.recommended === true, '推荐标记保留');
    ok(r.options[1]?.recommended === undefined, '非推荐不带标记');
    ok(r.options[0]?.language === 'typescript', '语言字段保留');
    ok(r.ignored === 0, '没有丢弃');
  }
}

// ---------------------------------------------------------------- 围栏
console.log('\n用例 2 · 模型套了 markdown 围栏');
{
  const r = parseOptions(`\`\`\`json\n${good}\n\`\`\``);
  ok(r.ok, '剥掉围栏后能解析');
  if (r.ok) ok(r.options.length === 2, '仍是两个方案');
}

console.log('\n用例 3 · 前后有解释文字');
{
  const r = parseOptions(`好的，这是三个方案：\n\n${good}\n\n希望有帮助！`);
  ok(r.ok, '无视前后废话');
  if (r.ok) ok(r.options.length === 2, '仍是两个方案');
}

// ---------------------------------------------------------------- 数组
console.log('\n用例 4 · 外层直接是数组');
{
  const arr = JSON.stringify([JSON.parse(good).options[0]]);
  const r = parseOptions(arr);
  ok(r.ok, '数组也能解析');
  if (r.ok) ok(r.options.length === 1, '一个方案');
}

console.log('\n用例 5 · sliceJson 的数组/对象选择');
{
  ok(sliceJson('废话 {"a":1} 废话') === '{"a":1}', '对象被抠出来', sliceJson('废话 {"a":1} 废话'));
  ok(sliceJson('[{"a":1},{"b":2}]') === '[{"a":1},{"b":2}]', '数组整体抠出，不会被切成非法 JSON', sliceJson('[{"a":1},{"b":2}]'));
  ok(sliceJson('没有 json') === undefined, '没有 JSON 返回 undefined');
  ok(sliceJson('[{"a":1}]')?.startsWith('['), '数组优先');
}

// ---------------------------------------------------------------- 同义词
console.log('\n用例 6 · 字段名换了同义词');
{
  const alt = JSON.stringify({
    plans: [
      { name: '改名', description: '换个名字', effort: '5 分钟', downside: '要同步文档', snippet: 'rename()' },
    ],
  });
  const r = parseOptions(alt);
  ok(r.ok, 'plans 也能认');
  if (r.ok) {
    ok(r.options[0]?.title === '改名', 'name → title');
    ok(r.options[0]?.summary === '换个名字', 'description → summary');
    ok(r.options[0]?.cost === '5 分钟', 'effort → cost');
    ok(r.options[0]?.risk === '要同步文档', 'downside → risk');
    ok(r.options[0]?.code === 'rename()', 'snippet → code');
  }
}

// ---------------------------------------------------------------- 坏项
console.log('\n用例 7 · 结构不完整的项被丢弃但计数');
{
  const mixed = JSON.stringify({
    options: [
      { title: '好的', summary: '这个完整', code: 'x' },
      { title: '只有标题' },
      '这是个字符串不是对象',
      { summary: '只有摘要' },
    ],
  });
  const r = parseOptions(mixed);
  ok(r.ok, '整体仍算成功');
  if (r.ok) {
    ok(r.options.length === 1, '只留下完整的那个', r.options.length);
    ok(r.ignored === 3, '丢弃 3 个', r.ignored);
  }
}

console.log('\n用例 8 · 全部不完整 → 失败并交回原文');
{
  const bad = JSON.stringify({ options: [{ title: 'x' }, { summary: 'y' }] });
  const r = parseOptions(bad);
  ok(!r.ok, '返回失败');
  if (!r.ok) {
    ok(r.reason.includes('0 个可用方案'), '原因说清是 0 个', r.reason);
    ok(r.raw === bad, '原文带回给上层降级显示');
  }
}

// ---------------------------------------------------------------- 推荐
console.log('\n用例 9 · 多个 recommended 只保留一个');
{
  const multi = JSON.stringify({
    options: [
      { title: 'A', summary: 'a', recommended: true },
      { title: 'B', summary: 'b', recommended: true },
      { title: 'C', summary: 'c', recommended: true },
    ],
  });
  const r = parseOptions(multi);
  ok(r.ok, '解析成功');
  if (r.ok) {
    ok(r.options.filter((o) => o.recommended).length === 1, '只剩一个推荐');
    ok(r.options[0]?.recommended === true, '保留第一个');
  }
}

console.log('\n用例 10 · 方案过多时截断');
{
  const many = JSON.stringify({
    options: Array.from({ length: 8 }, (_, i) => ({ title: `方案${i}`, summary: 's', code: 'c' })),
  });
  const r = parseOptions(many);
  ok(r.ok, '解析成功');
  if (r.ok) ok(r.options.length === MAX_OPTIONS, `截断到 ${MAX_OPTIONS} 个`, r.options.length);
}

// ---------------------------------------------------------------- 失败
console.log('\n用例 11 · 空输入与非法 JSON');
{
  const empty = parseOptions('   ');
  ok(!empty.ok, '空输入失败');
  if (!empty.ok) ok(empty.reason.includes('没有返回内容'), '原因明确', empty.reason);

  const broken = parseOptions('{"options": [ 这里少了个引号 ]}');
  ok(!broken.ok, '非法 JSON 失败');
  if (!broken.ok) {
    ok(broken.reason.includes('JSON 解析失败'), '原因说明是解析失败', broken.reason);
    ok(broken.raw.length > 0, '原文保留');
  }

  const noJson = parseOptions('我觉得这段代码挺好的，没什么要改的。');
  ok(!noJson.ok, '纯文字失败');
  if (!noJson.ok) ok(noJson.reason.includes('找不到 JSON'), '原因说找不到 JSON', noJson.reason);
}

// ---------------------------------------------------------------- 展示
console.log('\n用例 12 · 日志摘要');
{
  const r = parseOptions(good);
  if (r.ok) {
    const text = describeOptions(r.options);
    ok(text.includes('改类型'), '含标题', text);
    ok(text.includes('推荐'), '标出推荐', text);
    ok(text.includes('行'), '含代码行数', text);
  } else {
    ok(false, '前置解析应成功');
  }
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
