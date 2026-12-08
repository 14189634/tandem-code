/**
 * M3 冒烟测试：markdown 渲染、符号大纲扁平化、摘要缓存。
 * 全部是纯函数，不依赖 VS Code、不联网。
 *
 * 跑法：node --no-warnings test/smoke-understand.mts
 *
 * 重点：
 *  - markdown 必须先把模型输出当数据转义，再渲染标记（否则 <script> 会执行）
 *  - 代码块里的 # 和 - 不能被当成标题和列表
 *  - 光标高亮要取**最内层**符号
 *  - 缓存必须靠内容哈希失效，不能靠时间
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { escapeHtml, renderMarkdown } from '../src/ui/markdown.ts';
import {
  activeIndex,
  fitsOneScreen,
  flatten,
  kindLabel,
  summarizeByKind,
  type SymbolNode,
} from '../src/understand/outline.ts';
import {
  contentHash,
  emptyCache,
  hitRate,
  loadCache,
  lookup,
  pruneStale,
  put,
  recordRequest,
  saveCache,
  summaryKey,
} from '../src/understand/cache.ts';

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

// ---------------------------------------------------------------- markdown
console.log('\n用例 1 · 模型输出里的 HTML 必须被转义（XSS 防线）');
{
  const html = renderMarkdown('<script>alert(1)</script>');
  ok(!html.includes('<script>'), '不产生可执行的 script 标签');
  ok(html.includes('&lt;script&gt;'), '显示为文本');
  ok(escapeHtml('<img onerror=x>').includes('&lt;img'), 'escapeHtml 生效');
}

console.log('\n用例 2 · 代码块里的 # 和 - 不被当成标题和列表');
{
  const html = renderMarkdown('```\n# 这是注释\n- 这是参数\n```');
  ok(html.includes('<pre'), '生成 pre');
  ok(!html.includes('<h1>'), '没有生成标题');
  ok(!html.includes('<ul>'), '没有生成列表');
  ok(html.includes('# 这是注释'), '注释原样保留');
  ok(html.includes('- 这是参数'), '参数原样保留');
}

console.log('\n用例 3 · 标题 / 列表 / 行内代码 / 粗体');
{
  const html = renderMarkdown('## 小节\n- 一\n- 二\n\n用 `foo()` 和 **重要**');
  ok(html.includes('<h2>小节</h2>'), 'h2');
  ok(html.includes('<ul>') && html.includes('<li>一</li>'), '列表');
  ok(html.includes('<code>foo()</code>'), '行内代码');
  ok(html.includes('<strong>重要</strong>'), '粗体');
}

console.log('\n用例 4 · 空输入与边界');
{
  ok(renderMarkdown('').includes('（空）'), '空串给占位');
  ok(renderMarkdown('   \n  ').includes('（空）'), '纯空白也算空');
  const many = renderMarkdown('```\na\n```\n```\nb\n```');
  ok((many.match(/<pre/g) ?? []).length === 2, '两个代码块都渲染', (many.match(/<pre/g) ?? []).length);
}

// ---------------------------------------------------------------- outline
console.log('\n用例 5 · 符号树扁平化');
const tree: SymbolNode[] = [
  {
    name: 'A',
    kind: 11,
    line: 0,
    endLine: 10,
    children: [{ name: 'A.m', kind: 5, line: 2, endLine: 4, children: [] }],
  },
  { name: 'B', kind: 4, line: 12, endLine: 30, children: [] },
];
const flat = flatten(tree);
{
  ok(flat.length === 3, '三项', flat.length);
  ok(flat[0]?.name === 'A' && flat[0]?.depth === 0, 'A 在顶层');
  ok(flat[1]?.name === 'A.m' && flat[1]?.depth === 1, 'A.m 缩进一级');
  ok(flat[1]?.line === 3, '行号转成 1-based', flat[1]?.line);
  ok(flat[0]?.span === 11, 'A 占 11 行', flat[0]?.span);
  ok(flat[1]?.id === '0-0', 'id 是路径式编号', flat[1]?.id);
  ok(flat[2]?.id === '1', '第二个顶层 id 为 1', flat[2]?.id);
}

console.log('\n用例 6 · 光标高亮取最内层符号');
{
  ok(activeIndex(flat, 3) === 1, '光标在 A.m 内 → 取 A.m', activeIndex(flat, 3));
  ok(activeIndex(flat, 0) === 0, '光标在 A 开头 → A', activeIndex(flat, 0));
  ok(activeIndex(flat, 10) === 0, '光标在 A 末尾 → A', activeIndex(flat, 10));
  ok(activeIndex(flat, 20) === 2, '光标在 B 内 → B', activeIndex(flat, 20));
  ok(activeIndex(flat, 11) === -1, '光标落在符号之间 → -1', activeIndex(flat, 11));
  ok(activeIndex(flat, 999) === -1, '超出文件 → -1', activeIndex(flat, 999));
}

console.log('\n用例 7 · 统计与标签');
{
  ok(summarizeByKind(flat).includes('函数'), '统计到函数', summarizeByKind(flat));
  ok(!summarizeByKind(flat).includes('方法'), '方法不重复计入顶层');
  ok(kindLabel(11) === '函数', 'kind 11 = 函数');
  ok(kindLabel(4) === '类', 'kind 4 = 类');
  ok(kindLabel(999) === '符号', '未知 kind 兜底');
  ok(fitsOneScreen(40), '40 项能一屏看完');
  ok(!fitsOneScreen(200), '200 项一屏放不下');
}

// ---------------------------------------------------------------- cache
console.log('\n用例 8 · 缓存键与哈希');
{
  ok(contentHash('hello') === contentHash('hello'), '同内容同哈希');
  ok(contentHash('hello') !== contentHash('hello2'), '不同内容不同哈希');
  ok(contentHash('hello').length === 16, '16 位');
  ok(summaryKey('src/a.ts') === 'file:src/a.ts', '摘要键格式', summaryKey('src/a.ts'));
}

console.log('\n用例 9 · 缓存查/写/统计');
{
  const key = summaryKey('src/a.ts');
  const h = contentHash('hello');
  let c = emptyCache();
  ok(hitRate(c) === 0, '空缓存命中率 0');

  const miss = lookup(c, key, h);
  ok(!miss.hit && !miss.stale, '空缓存查不到，也不算过期');

  c = recordRequest(c, false);
  ok(c.stats.requests === 1 && c.stats.hits === 0, '记一次未命中');

  c = put(c, key, h, '摘要正文', 'model-x', 1000);
  const hit = lookup(c, key, h);
  ok(hit.hit && hit.text === '摘要正文', '写完能命中');
  ok(!hit.stale, '内容没变不算过期');

  c = recordRequest(c, true);
  ok(hitRate(c) === 0.5, '1 中 / 2 次 = 50%', hitRate(c));

  const stale = lookup(c, key, contentHash('changed'));
  ok(!stale.hit && stale.stale, '内容变了 → 过期');
  ok(c.entries[key]?.hits === 1, 'hits 计数保留', c.entries[key]?.hits);
}

console.log('\n用例 10 · 清理过期条目');
{
  let c = put(emptyCache(), 'file:a', contentHash('a'), 'A', 'm');
  c = put(c, 'file:b', contentHash('b'), 'B', 'm');
  const pruned = pruneStale(
    c,
    new Map([
      ['file:a', contentHash('a')],
      ['file:b', contentHash('CHANGED')],
    ]),
  );
  ok(Object.keys(pruned.entries).length === 1, '只剩一条', Object.keys(pruned.entries).length);
  ok(pruned.entries['file:a'] !== undefined, '没变的那条留下');
  ok(pruned.entries['file:b'] === undefined, '变了的被清掉');
}

console.log('\n用例 11 · 落盘与读取（真实文件系统）');
{
  const dir = await mkdtemp(join(tmpdir(), 'tandem-m3-'));
  try {
    const c = put(emptyCache(), 'file:x', contentHash('x'), '内容正文', 'model-y');
    await saveCache(dir, c);
    const loaded = await loadCache(dir);
    ok(loaded.version === 1, '版本号保留');
    ok(loaded.entries['file:x']?.text === '内容正文', '往返一致');
    ok(loaded.entries['file:x']?.model === 'model-y', '模型名保留');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

console.log('\n用例 12 · 缓存文件损坏时降级为空，不抛异常');
{
  const dir = await mkdtemp(join(tmpdir(), 'tandem-m3-bad-'));
  try {
    await writeFile(join(dir, 'summaries.json'), 'this is not json', 'utf8');
    const loaded = await loadCache(dir);
    ok(loaded.stats.requests === 0 && Object.keys(loaded.entries).length === 0, '坏文件 → 空缓存');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const missing = await loadCache(join(tmpdir(), 'tandem-does-not-exist-xyz'));
  ok(missing.stats.requests === 0, '目录不存在 → 空缓存');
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
