/**
 * v0.3 检索接入纯函数冒烟测试：src/retrieve/guidance.ts + format.ts 常量回归。
 * 不依赖 VS Code、不联网、不碰文件。
 *
 * 跑法：node --no-warnings test/smoke-v03.mts
 *
 * 为什么必须带 `.ts` 扩展名：Node 起 .mts 时会真实解析 import；而被测的
 * guidance.ts 刻意不 import 任何本地 .ts（原因同 format.ts 顶部注释）。
 */

import { DEFAULT_BUDGET } from '../src/retrieve/format.ts';
import {
  EXPLAIN_RETRIEVAL_GUIDANCE,
  SUGGEST_RETRIEVAL_GUIDANCE,
  formatRetrievalMeta,
  withRetrievalGuidance,
  type RetrievalUseKind,
} from '../src/retrieve/guidance.ts';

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

const TOOLS = ['find_symbol', 'find_references', 'read_file', 'grep', 'list_files', 'get_diagnostics'];

// ---------------------------------------------------------------- withRetrievalGuidance
console.log('\n用例 1 · withRetrievalGuidance：原 system 在前且完整保留');
{
  const original = '你是一个代码讲解员。\n\n要求：\n- 中文，直接说结论。';
  const merged = withRetrievalGuidance(original, 'explain');
  ok(merged.startsWith(`${original}\n\n`), '原 system 完整位于最前，空行后接指导段', merged.slice(0, 80));
  ok(merged.includes(original), '原 system 文本逐字保留');
  ok(merged.endsWith(EXPLAIN_RETRIEVAL_GUIDANCE), 'explain 版以 EXPLAIN 指导段结尾');

  const mergedSuggest = withRetrievalGuidance(original, 'suggest');
  ok(mergedSuggest.includes(original) && mergedSuggest.endsWith(SUGGEST_RETRIEVAL_GUIDANCE), 'suggest 版同样保留原 system 并接 SUGGEST 指导段');

  const kinds: RetrievalUseKind[] = ['explain', 'suggest'];
  ok(merged === withRetrievalGuidance(original, kinds[0]!), '同一输入重复调用结果稳定（纯函数）');
}

console.log('\n用例 2 · 指导段内容：6 个工具名、只读、出处');
{
  for (const tool of TOOLS) {
    ok(EXPLAIN_RETRIEVAL_GUIDANCE.includes(tool), `explain 版含工具名 ${tool}`);
  }
  ok(EXPLAIN_RETRIEVAL_GUIDANCE.includes('只读'), 'explain 版含「只读」');
  ok(EXPLAIN_RETRIEVAL_GUIDANCE.includes('相对路径:行'), 'explain 版要求出处为「相对路径:行」');
  ok(/先.{0,8}查证再下结论/.test(EXPLAIN_RETRIEVAL_GUIDANCE), 'explain 版要求先查证再下结论');

  for (const tool of TOOLS) {
    ok(SUGGEST_RETRIEVAL_GUIDANCE.includes(tool), `suggest 版含工具名 ${tool}`);
  }
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('只读'), 'suggest 版含「只读」');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('相对路径:行'), 'suggest 版要求出处为「相对路径:行」');
}

console.log('\n用例 3 · suggest 版额外锁死「最终只输出 JSON」');
{
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('JSON'), 'suggest 版含「JSON」');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('最终只输出那个 JSON'), 'suggest 版明确「最终只输出那个 JSON」');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('不要解释文字'), 'suggest 版禁止解释文字');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.includes('不要 markdown 围栏'), 'suggest 版禁止 markdown 围栏');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.length > EXPLAIN_RETRIEVAL_GUIDANCE.length, 'suggest 版比 explain 版更长（多出 JSON 约束）');
  ok(SUGGEST_RETRIEVAL_GUIDANCE.startsWith(EXPLAIN_RETRIEVAL_GUIDANCE), '两版共用同一段通用规则');
  ok(!EXPLAIN_RETRIEVAL_GUIDANCE.includes('最终只输出那个 JSON'), 'explain 版不带 JSON 约束');
}

console.log('\n用例 4 · 空 / 纯空白 system');
{
  ok(withRetrievalGuidance('', 'explain') === EXPLAIN_RETRIEVAL_GUIDANCE, '空串 → 只返回 explain 指导段（无前导空行）');
  ok(withRetrievalGuidance('   \n\t ', 'suggest') === SUGGEST_RETRIEVAL_GUIDANCE, '纯空白 → 只返回 suggest 指导段');
  ok(!withRetrievalGuidance('', 'explain').startsWith('\n'), '空 system 结果不以换行开头');
}

console.log('\n用例 5 · formatRetrievalMeta：固定值、秒一位小数、取整边界');
{
  ok(formatRetrievalMeta(3, 12, 5200) === '检索 3 轮 · 12 行 · 5.2 s', '3 轮 / 12 行 / 5200 ms → 5.2 s', formatRetrievalMeta(3, 12, 5200));
  ok(formatRetrievalMeta(1, 0, 0) === '检索 1 轮 · 0 行 · 0.0 s', '零值 → 0.0 s');
  ok(formatRetrievalMeta(8, 3000, 60000) === '检索 8 轮 · 3000 行 · 60.0 s', '上限值 8 轮 / 3000 行 / 60000 ms → 60.0 s');
  ok(formatRetrievalMeta(2, 5, 5249) === '检索 2 轮 · 5 行 · 5.2 s', '5249 ms 向下取到 5.2 s', formatRetrievalMeta(2, 5, 5249));
  ok(formatRetrievalMeta(2, 5, 5251) === '检索 2 轮 · 5 行 · 5.3 s', '5251 ms 进位到 5.3 s', formatRetrievalMeta(2, 5, 5251));
  ok(formatRetrievalMeta(4, 100, -500) === '检索 4 轮 · 100 行 · 0.0 s', '负耗时按 0 算');
  ok(formatRetrievalMeta(0, 0, 999) === '检索 0 轮 · 0 行 · 1.0 s', '999 ms 进位到 1.0 s');
}

console.log('\n用例 6 · 回归：DEFAULT_BUDGET 不变');
{
  ok(
    DEFAULT_BUDGET.maxRounds === 8 && DEFAULT_BUDGET.maxLines === 3000 && DEFAULT_BUDGET.maxMs === 60000,
    'DEFAULT_BUDGET 仍为 8 轮 / 3000 行 / 60000 ms',
    DEFAULT_BUDGET,
  );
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
