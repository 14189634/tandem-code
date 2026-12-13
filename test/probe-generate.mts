/**
 * 生成链路探针：用**生产参数**打一次真请求，量出「按注释生成代码」到底要多久、
 * 会不会撞 180 秒超时。
 *
 * 参数与 src/write/generate.ts 的 generate() 逐项对齐：
 *   model      fastModel（deepseek-v4.1-flash）
 *   maxTokens  提示词给的 maxTokens + thinkingBudget
 *   extraBody  { thinking_budget }
 *   timeoutMs  180000（MIN_TIMEOUT_MS）
 *
 * 用法：
 *   $env:TC_API_KEY = 'oc_sk_...'
 *   node --no-warnings test/probe-generate.mts
 *
 * 可选：
 *   TC_MODEL     默认 deepseek-v4.1-flash
 *   TC_BUDGET    默认 2048
 *   TC_BASELINE  =1 时额外用**旧参数**（强模型、无推理预算）跑一次做对照
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { newTiming, streamChat } from '../src/llm/client.ts';
import { implementMarkerPrompt } from '../src/understand/prompts.ts';
import { buildContext } from '../src/write/context.ts';

const apiKey = process.env['TC_API_KEY']?.trim();
const baseUrl = (process.env['TC_BASE_URL'] ?? 'https://opencode.ai/zen/go/v1').trim();
const model = (process.env['TC_MODEL'] ?? 'deepseek-v4.1-flash').trim();
const budget = Math.max(0, Number(process.env['TC_BUDGET'] ?? '2048') || 0);
const withBaseline = process.env['TC_BASELINE'] === '1';
/** 'low' | 'high' | 'max'；留空则不发 */
const effort = (process.env['TC_EFFORT'] ?? '').trim();

if (!apiKey) {
  console.error('缺少 TC_API_KEY（只从环境变量读，不写文件）');
  process.exit(2);
}

const sessionId = `tandem-${randomUUID()}`;

/**
 * 真实场景：一个 100 行的文件，import 和类型在最上面，`@tandem` 注释埋在第 90 行之后。
 * 这正是旧版「只取上方 25 行」会瞎掉的情形 —— 模型看不到 User 长什么样。
 */
const fileLines: string[] = [
  "import { readFile } from 'node:fs/promises';",
  '',
  'export interface User {',
  '  id: number;',
  '  name: string;',
  '  email: string;',
  '}',
  '',
  'export interface StoreOptions {',
  '  useCache: boolean;',
  '  timeoutMs: number;',
  '}',
  '',
  'const cache = new Map<number, User>();',
  'const STORE = new URL("./users.json", import.meta.url);',
  '',
  ...Array.from({ length: 70 }, (_, i) => `// 填充行 ${i + 1}`),
  'export class UserStore {',
  '  constructor(private readonly opts: StoreOptions) {}',
  '',
  '  // @tandem 按 id 查用户，缓存命中先返回，找不到返回 undefined',
  '  async findUserById(id: number): Promise<User | undefined> {',
];

const markerLine = fileLines.findIndex((l) => l.includes('@tandem'));
const symbolStart = fileLines.findIndex((l) => l.includes('export class UserStore'));
const bundle = buildContext({ lines: fileLines, markerLine, symbolStart });

console.log(`上下文     ${bundle.lineCount} 行 / ${bundle.segments.length} 段`);
for (const s of bundle.segments) {
  console.log(`           ${s.label}（第 ${s.startLine + 1}–${s.endLine + 1} 行）`);
}
console.log('');

const spec = implementMarkerPrompt({
  file: 'sandbox/user-store.ts',
  languageId: 'typescript',
  instruction: '按 id 查用户，缓存命中先返回，找不到返回 undefined',
  context: bundle.markdown,
  signature: 'async findUserById(id: number): Promise<User | undefined> {',
});

const TIMEOUT_MS = 180_000;

console.log(`端点     ${baseUrl}`);
console.log(`模型     ${model}`);
console.log(`推理预算 ${budget}`);
console.log(`maxTokens ${spec.maxTokens} + ${budget} = ${spec.maxTokens + budget}`);
console.log(`超时     ${TIMEOUT_MS} ms\n`);

interface Run {
  label: string;
  ok: boolean;
  note: string;
  firstContent: number | null;
  total: number;
  reasoningChars: number;
  chars: number;
  lines: number;
}

const runs: Run[] = [];

async function run(label: string, opts: { model: string; useBudget: boolean }): Promise<void> {
  const timing = newTiming();
  let text = '';
  let ok = true;
  let note = '';
  const t0 = performance.now();

  try {
    for await (const delta of streamChat(
      {
        baseUrl,
        apiKey: apiKey as string,
        sessionId,
        model: opts.model,
        messages: [
          { role: 'system', content: spec.system },
          { role: 'user', content: spec.user },
        ],
        maxTokens: opts.useBudget ? 32_768 : spec.maxTokens,
        temperature: 0.2,
        timeoutMs: TIMEOUT_MS,
        extraBody: opts.useBudget
          ? {
              ...(budget > 0 && !effort ? { thinking_budget: budget } : {}),
              ...(effort ? { reasoning_effort: effort } : {}),
            }
          : undefined,
      },
      timing,
    )) {
      text += delta;
    }
  } catch (err) {
    ok = false;
    note = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }

  const wall = performance.now() - t0;
  const body = text.trim();

  if (ok && body.length === 0) {
    note =
      timing.reasoningChars > 0
        ? `正文为空，推理 ${timing.reasoningChars} 字把 max_tokens 吃光了`
        : '正文为空，也没有推理';
    ok = false;
  }

  runs.push({
    label,
    ok,
    note,
    firstContent: timing.firstContentMs,
    total: ok ? timing.totalMs : wall,
    reasoningChars: timing.reasoningChars,
    chars: body.length,
    lines: body.length > 0 ? body.split('\n').length : 0,
  });

  console.log(`${ok ? '✓' : '✗'} ${label}`);
  console.log(
    `    首推理 ${fmt(timing.firstReasoningMs)} · 首正文 ${fmt(timing.firstContentMs)} · 总 ${fmt(ok ? timing.totalMs : wall)} · finish=${timing.finishReason ?? '未给'}`,
  );
  if (ok) {
    console.log(`    推理 ${timing.reasoningChars} 字 · 正文 ${body.length} 字 / ${body.split('\n').length} 行`);
    console.log('    ── 前 12 行 ──');
    for (const line of body.split('\n').slice(0, 12)) console.log(`    ${line}`);
  }
  if (note) console.log(`    ⚠ ${note}`);
  console.log('');
}

await run(`修复后：${model} + budget ${budget}`, { model, useBudget: true });

if (withBaseline) {
  await run('旧参数：deepseek-v4-pro，无推理预算', { model: 'deepseek-v4-pro', useBudget: false });
}

console.log('──────────────────────────────');
const fixed = runs[0];
if (!fixed || !fixed.ok) {
  console.log('修复后的参数组合仍然失败 —— 看上面的 ⚠。');
  process.exit(1);
}
console.log(`修复后单次生成：${fmt(fixed.total)}，距 180 秒超时线还有 ${((TIMEOUT_MS - fixed.total) / 1000).toFixed(0)} 秒余量。`);
if (runs[1]) {
  const base = runs[1];
  console.log(`旧参数对照：${base.ok ? fmt(base.total) : '失败（' + base.note + '）'}`);
}
process.exit(0);

function fmt(v: number | null): string {
  return v === null ? '—' : `${v.toFixed(0)}ms`;
}
