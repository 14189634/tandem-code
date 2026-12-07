/**
 * M0 冒烟测试：只测 src/llm/client.ts 的流式解析与错误路径。
 * 不依赖 VS Code、不依赖真实 API —— 起一个本地假服务器模拟 SSE。
 *
 * 跑法：node test/smoke-llm.ts   （Node 24 原生支持 .ts 类型剥离）
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { streamChat, newTiming, ChatError } from '../src/llm/client.ts';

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

function sseFrame(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

function sseReasoning(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  void (async () => {
    const raw = await readBody(req);
    let model = '';
    try {
      model = (JSON.parse(raw) as { model?: string }).model ?? '';
    } catch {
      /* ignore */
    }

    if (model === 'auth') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Authentication Fails' } }));
      return;
    }

    if (model === 'slow-connect') {
      // 故意不回响应头，等客户端超时
      return;
    }

    if (model === 'reasoning') {
      // 推理模型：先吐 reasoning_content，再吐 content。正文只应是后者。
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(sseReasoning('想一想'));
      await new Promise((r) => setTimeout(r, 40));
      res.write(sseReasoning('再想'));
      res.write(sseFrame('好'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 正常流：正常帧 + 一个跨 TCP 分片被切开的帧 + 注释行 + 非 JSON 行 + 空 delta + [DONE]
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    res.write(sseFrame('就'));
    res.write(': keep-alive comment\n\n');
    res.write('data: not-json-at-all\n\n');
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\n`);

    // 把 "就绪" 这一帧从中间切开，分两次写
    const frame = sseFrame('绪');
    const cut = Math.floor(frame.length / 2);
    res.write(frame.slice(0, cut));
    await new Promise((r) => setTimeout(r, 25));
    res.write(frame.slice(cut));

    res.write(sseFrame('。'));
    res.write('data: [DONE]\n\n');
    res.end();
  })();
}

const server = createServer((req, res) => handle(req, res));
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`假服务器就绪：${baseUrl}\n`);

// ── 用例 1：正常流 ───────────────────────────────────────────────
console.log('用例 1 · 正常流（含跨分片帧 / 注释行 / 非 JSON 行 / 空 delta）');
{
  const timing = newTiming();
  let text = '';
  let err: unknown = null;
  try {
    for await (const d of streamChat({
      baseUrl,
      apiKey: 'test',
      model: 'stream-ok',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5000,
    }, timing)) {
      text += d;
    }
  } catch (e) {
    err = e;
  }
  ok(err === null, '无异常', err instanceof Error ? err.message : err);
  ok(text === '就绪。', '拼接结果正确', text);
  ok(timing.chunks === 3, '只计入 3 个非空分片', timing.chunks);
  ok(timing.chars === 3, '字符数为 3', timing.chars);
  ok(timing.httpStatus === 200, 'HTTP 200', timing.httpStatus);
  ok(typeof timing.firstByteMs === 'number', '记录了首字节时间', timing.firstByteMs);
  ok(typeof timing.firstContentMs === 'number', '记录了首正文时间', timing.firstContentMs);
  ok(timing.firstReasoningMs === null, '无推理文本时 firstReasoningMs 为 null', timing.firstReasoningMs);
  ok(timing.reasoningChars === 0, '无推理文本时 reasoningChars 为 0', timing.reasoningChars);
  ok(timing.contentChunks === 3, '正文分片数为 3', timing.contentChunks);
  ok(
    timing.totalMs >= (timing.firstContentMs ?? Number.POSITIVE_INFINITY),
    '总耗时 ≥ 首正文',
    { total: timing.totalMs, first: timing.firstContentMs },
  );
}

// ── 用例 2：401 ────────────────────────────────────────────────
console.log('\n用例 2 · 认证失败（401）');
{
  let err: unknown = null;
  try {
    for await (const _ of streamChat({
      baseUrl,
      apiKey: 'bad',
      model: 'auth',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5000,
    })) { /* 不应产生产出 */ }
  } catch (e) {
    err = e;
  }
  ok(err instanceof ChatError, '抛出 ChatError', err instanceof Error ? err.name : err);
  ok(err instanceof ChatError && err.httpStatus === 401, 'httpStatus 为 401', err instanceof ChatError ? err.httpStatus : null);
  ok(err instanceof Error && err.message.includes('401'), '消息里带 401', err instanceof Error ? err.message : err);
}

// ── 用例 3：连接超时 ────────────────────────────────────────────
console.log('\n用例 3 · 连接超时（300ms）');
{
  const t0 = Date.now();
  let err: unknown = null;
  try {
    for await (const _ of streamChat({
      baseUrl,
      apiKey: 'test',
      model: 'slow-connect',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 300,
    })) { /* 不应产生产出 */ }
  } catch (e) {
    err = e;
  }
  const spent = Date.now() - t0;
  ok(err !== null, '抛出异常', err instanceof Error ? err.message : err);
  ok(spent < 3000, `在超时附近返回（${spent}ms）`, spent);
  ok(err instanceof Error && /超时|timeout/i.test(err.message), '消息指明超时', err instanceof Error ? err.message : err);
}

// ── 用例 4：推理模型（reasoning_content 不得混进正文）─────────────
console.log('\n用例 4 · 推理模型');
{
  const timing = newTiming();
  let text = '';
  let err: unknown = null;
  try {
    for await (const d of streamChat({
      baseUrl,
      apiKey: 'test',
      model: 'reasoning',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5000,
    }, timing)) {
      text += d;
    }
  } catch (e) {
    err = e;
  }
  ok(err === null, '无异常', err instanceof Error ? err.message : err);
  ok(text === '好', '正文不含推理文本', text);
  ok(timing.chars === 1, '正文只计 1 字', timing.chars);
  ok(timing.reasoningChars === 5, '推理字数 5（想一想 + 再想）', timing.reasoningChars);
  ok(typeof timing.firstReasoningMs === 'number', '记录了首推理时间', timing.firstReasoningMs);
  ok(
    timing.firstReasoningMs !== null &&
      timing.firstContentMs !== null &&
      timing.firstContentMs > timing.firstReasoningMs,
    '首正文晚于首推理',
    { reasoning: timing.firstReasoningMs, content: timing.firstContentMs },
  );
}

// ── 用例 5：主动取消 ────────────────────────────────────────────
console.log('\n用例 5 · 主动取消');
{
  const ctrl = new AbortController();
  const timing = newTiming();
  let pieces = 0;
  let err: unknown = null;
  try {
    for await (const _ of streamChat({
      baseUrl,
      apiKey: 'test',
      model: 'stream-ok',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5000,
      signal: ctrl.signal,
    }, timing)) {
      pieces += 1;
      if (pieces === 1) ctrl.abort();
    }
  } catch (e) {
    err = e;
  }
  ok(pieces >= 1, '取消前已收到至少 1 片', pieces);
  ok(timing.totalMs > 0, 'finally 里仍写入了总耗时', timing.totalMs);
  console.log(`    （取消时的异常：${err instanceof Error ? err.name : '无'}，属于预期）`);
}

server.close();

console.log('\n────────────────────────────');
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项断言`);
  process.exit(0);
} else {
  console.log(`失败 ${failures.length} 项 / 通过 ${pass} 项`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
