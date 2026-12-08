/**
 * M6 冒烟测试：快照的纯逻辑与真实文件往返。
 * 不依赖 VS Code、不联网，只用临时目录。
 *
 * 跑法：node --no-warnings test/smoke-snapshot.mts
 *
 * 重点：
 *  - 时间戳目录名按字典序 = 时间序
 *  - 路径必须留在工作区内（`..` / 绝对路径 / 盘符全部拒绝）
 *  - 恢复时越界路径绝不能写出去
 *  - 父目录不存在时不能把 ENOENT 误判成「已存在」
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_FILE_BYTES,
  SNAPSHOT_VERSION,
  createSnapshot,
  isSafeRelativePath,
  listSnapshots,
  manifestValid,
  readForSnapshot,
  restoreSnapshot,
  snapshotStamp,
  snapshotsRoot,
  type SnapshotEntry,
} from '../src/write/snapshot.ts';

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

// ---------------------------------------------------------------- 时间戳
console.log('\n用例 1 · 时间戳目录名');
{
  const t = new Date(2026, 11, 8, 19, 25, 3).getTime(); // 2026-12-08 19:25:03
  ok(snapshotStamp(t) === '20261208-192503', '格式 YYYYMMDD-HHmmss', snapshotStamp(t));

  const a = snapshotStamp(new Date(2026, 0, 1, 0, 0, 0).getTime());
  const b = snapshotStamp(new Date(2026, 0, 1, 0, 0, 1).getTime());
  ok(a < b, '字典序等于时间序', { a, b });
}

// ---------------------------------------------------------------- 路径安全
console.log('\n用例 2 · 相对路径必须留在工作区内');
{
  ok(isSafeRelativePath('src/a.ts'), '普通相对路径通过');
  ok(isSafeRelativePath('a.ts'), '单层路径通过');
  ok(isSafeRelativePath('a/b/c/d.ts'), '多层嵌套通过');

  ok(!isSafeRelativePath('../secret.txt'), '拒绝开头的 ..');
  ok(!isSafeRelativePath('src/../../etc/passwd'), '拒绝中间的 ..');
  ok(!isSafeRelativePath('/etc/passwd'), '拒绝 POSIX 绝对路径');
  ok(!isSafeRelativePath('\\windows\\system32'), '拒绝 Windows 绝对路径');
  ok(!isSafeRelativePath('C:\\Windows\\x'), '拒绝盘符');
  ok(!isSafeRelativePath(''), '拒绝空串');
  ok(!isSafeRelativePath('a\\..\\..\\x'), '拒绝反斜杠形式的 ..');
}

// ---------------------------------------------------------------- manifest 校验
console.log('\n用例 3 · manifest 校验');
{
  const good = {
    version: SNAPSHOT_VERSION,
    createdAt: 1,
    label: 'x',
    files: [{ path: 'a.ts', content: 'hi' }],
    skipped: [],
  };
  ok(manifestValid(good), '合法 manifest 通过');
  ok(!manifestValid(null), 'null 拒绝');
  ok(!manifestValid({}), '空对象拒绝');
  ok(!manifestValid({ ...good, version: 99 }), '版本不对拒绝');
  ok(!manifestValid({ ...good, files: 'not-array' }), 'files 不是数组拒绝');
  ok(!manifestValid({ ...good, files: [{ path: 'a.ts' }] }), '缺 content 拒绝');
  ok(!manifestValid({ ...good, skipped: undefined }), '缺 skipped 拒绝');
}

// ---------------------------------------------------------------- 往返
console.log('\n用例 4 · 创建 / 列出 / 恢复（真实文件）');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap-'));
  try {
    await writeFile(join(root, 'a.ts'), '原始内容', 'utf8');

    const dir = await createSnapshot(root, '测试快照', [{ path: 'a.ts', content: '原始内容' }], [], 1000);
    ok(dir.startsWith(snapshotsRoot(root)), '快照落在 .tandem/snapshots 下', dir);

    const list = await listSnapshots(root);
    ok(list.length === 1, '列出一个快照', list.length);
    ok(list[0]?.manifest.label === '测试快照', '标签保留');
    ok(list[0]?.manifest.files[0]?.content === '原始内容', '内容保留');

    // 改掉文件再恢复
    await writeFile(join(root, 'a.ts'), '被改坏了', 'utf8');
    const entry = list[0];
    ok(entry !== undefined, '取到快照项');
    if (entry) {
      const res = await restoreSnapshot(root, entry);
      ok(res.restored.length === 1, '恢复一个文件', res.restored.length);
      ok(res.failed.length === 0, '没有失败');
      const back = await readFile(join(root, 'a.ts'), 'utf8');
      ok(back === '原始内容', '内容恢复成原始值', back);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('\n用例 5 · 同一秒创建两次不互相覆盖');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap2-'));
  try {
    const d1 = await createSnapshot(root, 'A', [{ path: 'x', content: '1' }], [], 5000);
    const d2 = await createSnapshot(root, 'B', [{ path: 'x', content: '2' }], [], 5000);
    ok(d1 !== d2, '两个不同的目录', { d1, d2 });
    const list = await listSnapshots(root);
    ok(list.length === 2, '两个都在', list.length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('\n用例 6 · 父目录不存在时能正常创建');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap3-'));
  try {
    // .tandem 和 .tandem/snapshots 都不存在
    const dir = await createSnapshot(root, '首次', [{ path: 'a', content: 'x' }], [], 7000);
    const raw = await readFile(join(dir, 'manifest.json'), 'utf8');
    ok(raw.includes('首次'), 'manifest 写成功');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('\n用例 7 · 空目录 / 坏目录不抛异常');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap4-'));
  try {
    const empty = await listSnapshots(root);
    ok(empty.length === 0, '没有 snapshots 目录 → 空列表');

    // 造一个没有 manifest 的目录
    await mkdir(join(snapshotsRoot(root), '20260101-000000'), { recursive: true });
    const list = await listSnapshots(root);
    ok(list.length === 0, '缺 manifest 的目录被跳过', list.length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('\n用例 8 · 恢复时越界路径必须被拒');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap5-'));
  try {
    const evil: SnapshotEntry = {
      name: 'evil',
      dir: '',
      manifest: {
        version: SNAPSHOT_VERSION,
        createdAt: 0,
        label: '恶意快照',
        files: [
          { path: '../escaped.txt', content: 'pwned' },
          { path: 'ok.txt', content: 'fine' },
        ],
        skipped: [],
      },
    };
    const res = await restoreSnapshot(root, evil);
    ok(res.restored.length === 1, '只恢复了合法路径', res.restored.length);
    ok(res.failed.length === 1, '越界那条被拒', res.failed.length);
    ok(res.failed[0]?.reason.includes('越界'), '给出拒绝原因', res.failed[0]?.reason);

    const safe = await readFile(join(root, 'ok.txt'), 'utf8');
    ok(safe === 'fine', '合法文件写成功');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('\n用例 9 · readForSnapshot 的大小与缺失过滤');
{
  const root = await mkdtemp(join(tmpdir(), 'tandem-snap6-'));
  try {
    await writeFile(join(root, 'small.ts'), 'const a = 1;', 'utf8');
    const big = 'x'.repeat(MAX_FILE_BYTES + 1024);
    await writeFile(join(root, 'big.ts'), big, 'utf8');

    const { files, skipped } = await readForSnapshot(root, ['small.ts', 'big.ts', 'missing.ts']);
    ok(files.length === 1, '只留下大小合规的', files.length);
    ok(files[0]?.path === 'small.ts', '留下的是小文件');
    ok(skipped.includes('big.ts'), '大文件进 skipped');
    ok(skipped.includes('missing.ts'), '不存在的进 skipped');
    ok(skipped.length === 2, '两条被跳过', skipped.length);
  } finally {
    await rm(root, { recursive: true, force: true });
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
