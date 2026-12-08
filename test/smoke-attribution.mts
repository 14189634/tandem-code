/**
 * M2 冒烟测试：只测 src/verify/attribution.ts 的纯函数。
 * 不依赖 VS Code、不联网 —— 手工构造 DiagnosticAnchor，验证聚类与排序。
 *
 * 跑法：node --no-warnings test/smoke-attribution.mts
 *
 * 核心验收（对应《具体实施.md》§9 的 M2）：
 *   「构造一个改类型引发 11 处报错的案例，能归成 1 个根因 + 明确列出 11 处」
 */
import {
  applyReferenceCounts,
  attributionOf,
  clusterByRootCause,
  clusterKeyOf,
  describeAttribution,
  describeSymbol,
  resortCauses,
  symbolKey,
  type DiagnosticAnchor,
  type SymbolKindLabel,
  type SymbolRef,
} from '../src/verify/attribution.ts';
import type { Severity } from '../src/verify/diagnostics.ts';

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

let seq = 0;

function mk(opts: {
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  message?: string;
  severity?: Severity;
  defined?: SymbolRef;
  enclosing?: SymbolRef;
}): DiagnosticAnchor {
  seq += 1;
  const file = opts.file ?? 'src/a.ts';
  const line = opts.line ?? seq;
  return {
    id: `${file}#${opts.code ?? 'E1'}@${line}`,
    file,
    line,
    column: opts.column ?? 1,
    code: opts.code ?? 'E1',
    message: opts.message ?? '出错了',
    severity: opts.severity ?? 'error',
    ...(opts.defined ? { definedSymbol: opts.defined } : {}),
    ...(opts.enclosing ? { enclosingSymbol: opts.enclosing } : {}),
  };
}

function sym(file: string, name: string, kind: SymbolKindLabel = 'property', container?: string): SymbolRef {
  return { file, name, kind, ...(container ? { container } : {}) };
}

// ---------------------------------------------------------------- 用例 1
console.log('\n用例 1 · 11 处报错归成 1 个根因（M2 的核心验收）');
const userId = sym('src/model.ts', 'id', 'property', 'User');
let r1: ReturnType<typeof clusterByRootCause>;
{
  const anchors = Array.from({ length: 11 }, (_, i) =>
    mk({
      file: `src/api${i % 4}.ts`,
      line: 10 + i,
      code: 'TS2322',
      message: 'Type "string" is not assignable to type "number"',
      defined: userId,
    }),
  );
  r1 = clusterByRootCause(anchors);
  ok(r1.causes.length === 1, '11 条报错 → 1 个根因', r1.causes.length);
  ok(r1.causes[0]?.diagnostics.length === 11, '根因带 11 条明细', r1.causes[0]?.diagnostics.length);
  ok(r1.causes[0]?.files.length === 4, '横跨 4 个文件', r1.causes[0]?.files.length);
  ok(r1.causes[0]?.attribution === 'definition', '归因方式是定义跳转（强）', r1.causes[0]?.attribution);
  ok(r1.causes[0]?.symbol?.name === 'id', '根因符号是 id', r1.causes[0]?.symbol?.name);
  ok(r1.causes[0]?.symbol?.container === 'User', '带容器名 User', r1.causes[0]?.symbol?.container);
  ok(r1.attributedCount === 11 && r1.coarseCount === 0, '全部强/中归因，无弱归因');
}

// ---------------------------------------------------------------- 用例 2
console.log('\n用例 2 · 不同符号不能合并');
{
  const nameSym = sym('src/model.ts', 'name', 'property', 'User');
  const r = clusterByRootCause([
    mk({ file: 'a.ts', defined: userId }),
    mk({ file: 'b.ts', defined: userId }),
    mk({ file: 'a.ts', defined: nameSym }),
  ]);
  ok(r.causes.length === 2, 'User.id 与 User.name 是两个根因', r.causes.length);
  ok(r.causes[0]?.diagnostics.length === 2, '多的那个排第一', r.causes[0]?.diagnostics.length);
}

// ---------------------------------------------------------------- 用例 3
console.log('\n用例 3 · 同名不同容器必须分开');
{
  const fooBar = sym('a.ts', 'bar', 'property', 'Foo');
  const bazBar = sym('a.ts', 'bar', 'property', 'Baz');
  ok(symbolKey(fooBar) !== symbolKey(bazBar), 'symbolKey 含容器名');
  const r = clusterByRootCause([mk({ defined: fooBar }), mk({ defined: bazBar })]);
  ok(r.causes.length === 2, 'Foo.bar 与 Baz.bar 是两个根因', r.causes.length);
}

// ---------------------------------------------------------------- 用例 4
console.log('\n用例 4 · 归因强度优先级 definition > enclosing > coarse');
{
  const defined = sym('m.ts', 'Thing', 'interface');
  const enclosing = sym('a.ts', 'doWork', 'function');

  ok(attributionOf(mk({ defined, enclosing })) === 'definition', '两者都有时用 definition');
  ok(attributionOf(mk({ enclosing })) === 'enclosing', '只有 enclosing 时用 enclosing');
  ok(attributionOf(mk({})) === 'coarse', '都没有时粗归因');

  const r = clusterByRootCause([mk({ defined, enclosing }), mk({ defined }), mk({ enclosing })]);
  ok(r.causes.length === 2, '定义级聚一起，enclosing 级单独成簇', r.causes.length);
  ok(r.attributedCount === 3 && r.coarseCount === 0, 'attributedCount = 强+中归因（2 条定义 + 1 条所属符号）', {
    a: r.attributedCount,
    c: r.coarseCount,
  });
}

// ---------------------------------------------------------------- 用例 5
console.log('\n用例 5 · enclosing 兜底能聚住同一函数里的多条错');
{
  const fn = sym('a.ts', 'handleRequest', 'function');
  const r = clusterByRootCause([mk({ enclosing: fn }), mk({ enclosing: fn }), mk({ enclosing: fn })]);
  ok(r.causes.length === 1, '同一函数里 3 条错聚成 1 个根因', r.causes.length);
  ok(r.causes[0]?.attribution === 'enclosing', '标为 enclosing 强度', r.causes[0]?.attribution);
}

// ---------------------------------------------------------------- 用例 6
console.log('\n用例 6 · 完全查不到符号时按 (文件, 错误码) 粗聚');
{
  const r = clusterByRootCause([
    mk({ file: 'a.ts', code: 'TS1005' }),
    mk({ file: 'a.ts', code: 'TS1005' }),
    mk({ file: 'a.ts', code: 'TS2304' }),
    mk({ file: 'b.ts', code: 'TS1005' }),
  ]);
  ok(r.causes.length === 3, '同文件同码聚一起，跨文件或换码就分开', r.causes.length);
  ok(r.coarseCount === 4, '全部计入弱归因', r.coarseCount);
  ok(r.causes.every((c) => c.attribution === 'coarse'), '全部标为 coarse');
  ok(r.causes[0]?.diagnostics.length === 2, 'TS1005 的两条在一起', r.causes[0]?.diagnostics.length);
}

// ---------------------------------------------------------------- 用例 7
console.log('\n用例 7 · 排序：能消掉最多红的排第一');
{
  const big = sym('a.ts', 'Big', 'interface');
  const small = sym('b.ts', 'Small', 'interface');
  const r = clusterByRootCause([
    ...Array.from({ length: 11 }, () => mk({ defined: big })),
    mk({ defined: small }),
    mk({ defined: small }),
  ]);
  ok(r.causes[0]?.symbol?.name === 'Big', '11 条的排第一', r.causes[0]?.symbol?.name);
  ok(r.causes[0]?.order === 1, 'order 从 1 开始', r.causes[0]?.order);
  ok(r.causes[1]?.order === 2, '第二名 order 为 2', r.causes[1]?.order);
}

// ---------------------------------------------------------------- 用例 8
console.log('\n用例 8 · 条数相同时按扇入排序（填完引用数要重排）');
{
  const a = sym('a.ts', 'A', 'interface');
  const b = sym('b.ts', 'B', 'interface');
  const base = clusterByRootCause([
    mk({ defined: a }),
    mk({ defined: a }),
    mk({ defined: b }),
    mk({ defined: b }),
  ]);
  ok(base.causes.length === 2, '两组各 2 条');

  const bKey = `definition:${symbolKey(b)}`;
  const after = applyReferenceCounts(base.causes, new Map([[bKey, { refs: 42, files: 3 }]]));
  ok(after[0]?.symbol?.name === 'B', '扇入大的（B: 42）排到了前面', after[0]?.symbol?.name);
  ok(after[0]?.inboundRefs === 42, '引用数已回填', after[0]?.inboundRefs);
  ok(after[0]?.inboundFiles === 3, '涉及文件数已回填', after[0]?.inboundFiles);
  ok(after[1]?.inboundRefs === null, '没查到的保持 null', after[1]?.inboundRefs);
  ok(after[0]?.order === 1, 'order 跟着重排', after[0]?.order);
}

// ---------------------------------------------------------------- 用例 9
console.log('\n用例 9 · resortCauses 可独立调用');
{
  const a = sym('a.ts', 'A', 'interface');
  const one = clusterByRootCause([mk({ defined: a })]);
  const reshuffled = resortCauses([
    { ...one.causes[0]!, order: 5 },
    { ...one.causes[0]!, id: 'zzz', symbol: sym('z.ts', 'Z', 'interface'), order: 9 },
  ]);
  ok(reshuffled[0]?.order === 1 && reshuffled[1]?.order === 2, '重排后 order 连续', reshuffled.map((c) => c.order));
}

// ---------------------------------------------------------------- 用例 10
console.log('\n用例 10 · 行号绝不参与聚类');
{
  const r = clusterByRootCause([mk({ defined: userId, line: 1 }), mk({ defined: userId, line: 9999 })]);
  ok(r.causes.length === 1, '行号差 9998 行仍是同一个根因', r.causes.length);
  ok(clusterKeyOf(mk({ defined: userId, line: 1 })) === clusterKeyOf(mk({ defined: userId, line: 2 })), '聚类键与行号无关');
}

// ---------------------------------------------------------------- 用例 11
console.log('\n用例 11 · id 稳定（M6 批量修复要靠它）');
{
  const again = clusterByRootCause(
    Array.from({ length: 11 }, (_, i) =>
      mk({ file: `src/api${i % 4}.ts`, line: 10 + i, code: 'TS2322', defined: userId }),
    ),
  );
  ok(again.causes[0]?.id === r1.causes[0]?.id, '同一批输入两次得到同一个 id', {
    a: r1.causes[0]?.id,
    b: again.causes[0]?.id,
  });
  ok(r1.causes[0]?.id.startsWith('definition:'), 'id 带归因前缀', r1.causes[0]?.id);
}

// ---------------------------------------------------------------- 用例 12
console.log('\n用例 12 · 空输入');
{
  const empty = clusterByRootCause([]);
  ok(empty.causes.length === 0, '没有根因');
  ok(empty.totalDiagnostics === 0 && empty.totalFiles === 0, '计数为 0');
  ok(describeAttribution(empty).length === 0, '报告为空数组（调用方自己决定说什么）');
}

// ---------------------------------------------------------------- 用例 13
console.log('\n用例 13 · 报告文本');
{
  const lines = describeAttribution(r1);
  ok(lines.some((l) => l.includes('11 条报错')), '含总数');
  ok(lines.some((l) => l.includes('1 个根因')), '含根因数');
  ok(lines.some((l) => l.includes('User.id')), '含根因符号名');
  ok(lines.some((l) => l.includes('定义跳转')), '含归因强度');
  ok(lines.some((l) => l.includes('先修')), '含「先修哪个」结论');
  ok(lines.some((l) => l.includes('没有调用任何模型')), '声明零 token');

  // 单个根因 + 扇入大 → 应该有警示
  const hot = applyReferenceCounts(r1.causes, new Map([[r1.causes[0]!.id, { refs: 25, files: 6 }]]));
  const hotLines = describeAttribution({
    causes: hot,
    totalDiagnostics: 11,
    totalFiles: 4,
    attributedCount: 11,
    coarseCount: 0,
  });
  ok(hotLines.some((l) => l.includes('波及面大')), '扇入 >= 20 时提醒危险性');
  ok(hotLines.some((l) => l.includes('25 处引用')), '显示引用数');
}

// ---------------------------------------------------------------- 用例 14
console.log('\n用例 14 · describeSymbol 输出');
{
  ok(describeSymbol(userId).includes('User.id'), '含限定名', describeSymbol(userId));
  ok(describeSymbol(userId).includes('属性'), '含中文类型', describeSymbol(userId));
  ok(describeSymbol(userId).includes('src/model.ts'), '含文件路径', describeSymbol(userId));
  ok(describeSymbol(sym('a.ts', 'bare')).includes('bare'), '无容器时只显示名字');
}

// ---------------------------------------------------------------- 用例 15
console.log('\n用例 15 · 混合场景：强弱归因并存');
{
  const strong = sym('m.ts', 'Config', 'interface');
  const fn = sym('a.ts', 'boot', 'function');
  const r = clusterByRootCause([
    ...Array.from({ length: 5 }, () => mk({ defined: strong })),
    mk({ enclosing: fn }),
    mk({ enclosing: fn }),
    mk({ file: 'x.ts', code: 'TS1005' }),
  ]);
  ok(r.causes.length === 3, '三个根因', r.causes.length);
  ok(r.causes[0]?.attribution === 'definition', '强归因且条数最多的排第一', r.causes[0]?.attribution);
  ok(r.attributedCount === 7, '强/中归因 7 条', r.attributedCount);
  ok(r.coarseCount === 1, '弱归因 1 条', r.coarseCount);
  // 注意：totalFiles 统计的是**诊断所在文件**，不是根因符号所在文件。
  // 这里 7 条 anchor 都默认落在 src/a.ts，另 1 条在 x.ts。
  ok(r.totalFiles === 2, '诊断分布在 2 个文件（src/a.ts + x.ts）', r.totalFiles);
}

// ---------------------------------------------------------------- 用例 16
console.log('\n用例 16 · 错误压过警告（真实回归：markdownlint 噪声不许挤掉类型错误）');
{
  const docHeading = sym('具体实施.md', '## 8. 第二阶段', 'variable');
  const userId = sym('sandbox/user-model.ts', 'id', 'property', 'User');

  const r = clusterByRootCause([
    // 6 条 Markdown 格式警告，全落在一个文档标题上
    ...Array.from({ length: 6 }, () =>
      mk({
        file: '具体实施.md',
        code: 'MD060',
        message: 'Table column style',
        severity: 'warning',
        enclosing: docHeading,
      }),
    ),
    // 3 条真实类型错误，定义跳转到 User.id
    ...Array.from({ length: 3 }, (_, i) =>
      mk({
        file: `u${i}.ts`,
        code: 'TS2322',
        message: 'Type string is not assignable',
        severity: 'error',
        defined: userId,
      }),
    ),
  ]);

  ok(r.causes.length === 2, '仍是两个根因', r.causes.length);
  ok(
    r.causes[0]?.symbol?.name === 'id',
    '错误数多的排第一 —— 即使它总条数更少（3 < 6）',
    r.causes[0]?.symbol?.name,
  );
  ok(r.causes[0]?.diagnostics.length === 3, '第一名扛 3 条错误', r.causes[0]?.diagnostics.length);
  ok(r.causes[1]?.diagnostics.length === 6, '6 条格式警告退居第二', r.causes[1]?.diagnostics.length);
  ok(r.causes[0]?.order === 1 && r.causes[1]?.order === 2, 'order 重排后仍然连续');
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
