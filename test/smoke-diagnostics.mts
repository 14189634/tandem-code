/**
 * M1 冒烟测试：只测 src/verify/diagnostics.ts 的纯函数。
 * 不依赖 VS Code、不联网、不起服务器 —— 全内存。
 *
 * 跑法：node --no-warnings test/smoke-diagnostics.mts
 *
 * 重点不是覆盖率，是把那几条「写错了会毁掉整个功能」的规则钉死：
 * 行号漂移、多重集、code 归一化、severity 变化、路径分隔符。
 */
import {
  buildSnapshot,
  describeDiff,
  diffSnapshots,
  formatSummary,
  normalizeCode,
  normalizeMessage,
  normalizePath,
} from '../src/verify/diagnostics.ts';
import type { RawDiagnostic, Severity } from '../src/verify/diagnostics.ts';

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

function d(file: string, code: unknown, message: string, severity: Severity = 'error'): RawDiagnostic {
  return { file, code, message, severity };
}

const T0 = 1_700_000_000_000;
const snap = (items: RawDiagnostic[]) => buildSnapshot(items, T0);

// ---------------------------------------------------------------- 用例 1
console.log('\n用例 1 · 行号漂移不误报（这是整个功能的命门）');
{
  const base = snap([
    d('src/a.ts', 'TS2322', 'Type "string" is not assignable to type "number" (12,5)'),
    d('src/a.ts', 'TS2304', 'Cannot find name "foo" (33,10)'),
  ]);
  // 在文件顶部插了一个空行：所有报错行号 +1，但一条错误都没变
  const cur = snap([
    d('src/a.ts', 'TS2322', 'Type "string" is not assignable to type "number" (13,5)'),
    d('src/a.ts', 'TS2304', 'Cannot find name "foo" (34,10)'),
  ]);
  const diff = diffSnapshots(base, cur);
  ok(diff.unchanged, '行号变化不算变化');
  ok(diff.fixedCount === 0, '没有误报「修掉」', diff.fixedCount);
  ok(diff.addedCount === 0, '没有误报「新增」', diff.addedCount);
  ok(diff.persistedCount === 2, '两条都算遗留', diff.persistedCount);
}

// ---------------------------------------------------------------- 用例 2
console.log('\n用例 2 · 真修掉一条');
let diffFixed: ReturnType<typeof diffSnapshots>;
{
  const base = snap([d('a.ts', 'E1', 'm1'), d('a.ts', 'E2', 'm2'), d('a.ts', 'E3', 'm3')]);
  const cur = snap([d('a.ts', 'E1', 'm1'), d('a.ts', 'E3', 'm3')]);
  diffFixed = diffSnapshots(base, cur);
  ok(diffFixed.fixedCount === 1, '修掉 1 条', diffFixed.fixedCount);
  ok(diffFixed.addedCount === 0, '新增 0', diffFixed.addedCount);
  ok(diffFixed.fixed[0]?.code === 'E2', '修掉的是 E2', diffFixed.fixed[0]?.code);
  ok(formatSummary(diffFixed) === '3 → 2 · 修掉 1', '摘要 = 3 → 2 · 修掉 1', formatSummary(diffFixed));
}

// ---------------------------------------------------------------- 用例 3
console.log('\n用例 3 · 真新增一条（回归）');
let diffAdded: ReturnType<typeof diffSnapshots>;
{
  const base = snap([d('a.ts', 'E1', 'm1'), d('a.ts', 'E2', 'm2')]);
  const cur = snap([d('a.ts', 'E1', 'm1'), d('a.ts', 'E2', 'm2'), d('a.ts', 'E9', '炸了')]);
  diffAdded = diffSnapshots(base, cur);
  ok(diffAdded.addedCount === 1, '新增 1 条', diffAdded.addedCount);
  ok(diffAdded.fixedCount === 0, '修掉 0', diffAdded.fixedCount);
  ok(diffAdded.added[0]?.code === 'E9', '新增的是 E9', diffAdded.added[0]?.code);
  ok(formatSummary(diffAdded) === '2 → 3 · 新增 1', '摘要 = 2 → 3 · 新增 1', formatSummary(diffAdded));
}

// ---------------------------------------------------------------- 用例 4
console.log('\n用例 4 · 同一个错出现两次（必须用多重集，不能用集合）');
{
  const base = snap([d('a.ts', 'E1', 'boom'), d('a.ts', 'E1', 'boom')]);
  const cur = snap([d('a.ts', 'E1', 'boom')]);
  const diff = diffSnapshots(base, cur);
  ok(diff.fixedCount === 1, '2 条变 1 条 = 修掉 1 条（不是 0）', diff.fixedCount);
  ok(diff.persistedCount === 1, '遗留 1 条', diff.persistedCount);
  ok(base.entries.length === 1, '两条相同诊断压成 1 个 key', base.entries.length);
  ok(base.entries[0]?.count === 2, '该 key 的计数是 2', base.entries[0]?.count);
}

// ---------------------------------------------------------------- 用例 5
console.log('\n用例 5 · code 归一化');
{
  ok(normalizeCode(2322) === '2322', '数字 2322 → "2322"');
  ok(normalizeCode(' 2322 ') === '2322', '字符串去空白');
  ok(normalizeCode(undefined) === '', 'undefined → 空串');
  ok(normalizeCode({ value: 'TS1234', target: 'x' }) === 'TS1234', '对象取 value');
  const diff = diffSnapshots(snap([d('a.ts', 2322, 'x')]), snap([d('a.ts', '2322', 'x')]));
  ok(diff.unchanged, 'number 与 string 视作同一个 code');
}

// ---------------------------------------------------------------- 用例 6
console.log('\n用例 6 · 严重度从警告升级成错误');
{
  const base = snap([d('a.ts', 'E1', 'x', 'warning')]);
  const cur = snap([d('a.ts', 'E1', 'x', 'error')]);
  const diff = diffSnapshots(base, cur);
  ok(diff.unchanged, '严重度变化不算修掉也不算新增');
  ok(cur.errorCount === 1 && cur.warningCount === 0, '当前按错误计数', {
    e: cur.errorCount,
    w: cur.warningCount,
  });
  ok(base.entries[0]?.severity === 'warning', '基线保留原严重度');
  ok(cur.entries[0]?.severity === 'error', '当前取新严重度');
}

// ---------------------------------------------------------------- 用例 7
console.log('\n用例 7 · 路径分隔符与 ./ 前缀');
{
  const diff = diffSnapshots(snap([d('src\\a.ts', 'E1', 'x')]), snap([d('src/a.ts', 'E1', 'x')]));
  ok(diff.unchanged, '反斜杠与正斜杠视作同一文件');
  ok(normalizePath('.\\src\\a.ts') === 'src/a.ts', './ 前缀与反斜杠都归一化', normalizePath('.\\src\\a.ts'));
}

// ---------------------------------------------------------------- 用例 8
console.log('\n用例 8 · 位置串归一化的各种形态');
{
  ok(normalizeMessage('foo (12,5)') === 'foo', '(12,5) 去掉', normalizeMessage('foo (12,5)'));
  ok(normalizeMessage('foo [3,10]') === 'foo', '[3,10] 去掉', normalizeMessage('foo [3,10]'));
  ok(normalizeMessage('at line 42') === 'at', 'line 42 去掉', normalizeMessage('at line 42'));
  ok(normalizeMessage('Ln 7, Col 3') === '', 'Ln 7, Col 3 整段去掉', normalizeMessage('Ln 7, Col 3'));
  ok(normalizeMessage('line 42, column 7 bad') === 'bad', 'line/column 组合', normalizeMessage('line 42, column 7 bad'));
  ok(normalizeMessage('  多个   空格  ') === '多个 空格', '压缩空白', normalizeMessage('  多个   空格  '));
}

// ---------------------------------------------------------------- 用例 9
console.log('\n用例 9 · 语义里的数字必须保留（归一化不能过头）');
{
  const msg = 'Expected 3 arguments, but got 2';
  ok(normalizeMessage(msg) === msg, '参数个数不被抹掉', normalizeMessage(msg));
  const other = 'Expected 4 arguments, but got 2';
  const diff = diffSnapshots(snap([d('a.ts', 'E1', msg)]), snap([d('a.ts', 'E1', other)]));
  ok(diff.addedCount === 1 && diff.fixedCount === 1, '3→4 应该算一修一增，而不是同一件事', {
    f: diff.fixedCount,
    a: diff.addedCount,
  });
}

// ---------------------------------------------------------------- 用例 10
console.log('\n用例 10 · 基线与当前都是空');
{
  const empty = snap([]);
  ok(empty.total === 0 && empty.entries.length === 0, '空快照可构造');
  const diff = diffSnapshots(empty, empty);
  ok(diff.unchanged, '空对空 = 无变化');
  ok(formatSummary(diff).endsWith('无变化'), '摘要含「无变化」', formatSummary(diff));
}

// ---------------------------------------------------------------- 用例 11
console.log('\n用例 11 · 从 0 开始（自动建的空基线）');
{
  const diff = diffSnapshots(snap([]), snap([d('a.ts', 'E1', 'x')]));
  ok(diff.addedCount === 1, '新增 1', diff.addedCount);
  ok(formatSummary(diff) === '0 → 1 · 新增 1', '摘要 = 0 → 1 · 新增 1', formatSummary(diff));
}

// ---------------------------------------------------------------- 用例 12
console.log('\n用例 12 · 排序：错误在警告之前');
{
  const s = snap([d('a.ts', 'W1', 'w', 'warning'), d('b.ts', 'E1', 'e', 'error'), d('c.ts', 'I1', 'i', 'info')]);
  ok(s.entries[0]?.severity === 'error', '第一条是错误', s.entries[0]?.severity);
  ok(s.entries[2]?.severity === 'info', '最后一条是提示', s.entries[2]?.severity);
}

// ---------------------------------------------------------------- 用例 13
console.log('\n用例 13 · 报告文本');
{
  const lines = describeDiff(diffFixed);
  ok(lines.some((l) => l.includes('修掉 1')), '含差分汇总');
  ok(lines.some((l) => l.includes('— 修掉')), '含「修掉」段');
  ok(lines.some((l) => l.includes('只减不增')), '只减不增时结论正确');
  ok(lines.some((l) => l.includes('a.ts')), '含文件名');

  const addedLines = describeDiff(diffAdded);
  ok(addedLines.some((l) => l.includes('Ctrl+Z')), '有新增时提示 Ctrl+Z');
  ok(addedLines.some((l) => l.includes('— 新增')), '含「新增」段');
}

// ---------------------------------------------------------------- 用例 14
console.log('\n用例 14 · 截断保护不改变差分语义');
{
  // 不真的造 3000 条，只验证正常量级下 truncated 为 false
  const many = Array.from({ length: 50 }, (_, i) => d(`f${i}.ts`, `E${i}`, `msg ${i}`));
  const s = snap(many);
  ok(s.truncated === false, '50 条不触发截断');
  ok(s.entries.length === 50, '50 个不同的 key', s.entries.length);
  ok(diffSnapshots(s, s).unchanged, '自己跟自己比无变化');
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
