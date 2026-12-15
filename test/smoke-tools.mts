/**
 * 流式 tool calling 冒烟测试：只测 src/llm/client.ts 的 tool_calls 流解析。
 * 起一个本地假服务器模拟 OpenAI 兼容端点的 SSE，不依赖真实 API。
 *
 * 跑法：node --no-warnings test/smoke-tools.mts
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  streamChat,
  streamChatWithTools,
  newTiming,
  ChatError,
} from '../src/llm/client.ts';
import type {
  ChatMessage,
  ChatRequest,
  Timing,
  ToolDefinition,
  ToolEvent,
} from '../src/llm/client.ts';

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

function sse(delta: Record<string, unknown>, finishReason?: string): string {
  const choice: Record<string, unknown> = { delta };
  if (finishReason !== undefined) choice['finish_reason'] = finishReason;
  return `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
}

function toolChunk(part: Record<string, unknown>): string {
  return sse({ tool_calls: [part] });
}

function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
}

function endSse(res: ServerResponse, finishReason?: string): void {
  if (finishReason !== undefined) res.write(sse({}, finishReason));
  res.write('data: [DONE]\n\n');
  res.end();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseThrows(text: string): boolean {
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

interface SeenRequest {
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
  raw: string;
}

const seen: SeenRequest[] = [];

async function route(model: string, res: ServerResponse): Promise<void> {
  if (model === 'auth') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Authentication Fails' } }));
    return;
  }

  if (model === 'slow-connect') {
    // 故意不回响应头，等客户端超时
    return;
  }

  if (model === 'plain') {
    startSse(res);
    res.write(sse({ content: '就' }));
    res.write(': keep-alive comment\n\n');
    res.write('data: not-json-at-all\n\n');
    res.write(sse({}));

    // 把「绪」这一帧从中间切开，验证跨 TCP 分片的行缓冲
    const frame = sse({ content: '绪' });
    const cut = Math.floor(frame.length / 2);
    res.write(frame.slice(0, cut));
    await delay(15);
    res.write(frame.slice(cut));

    res.write(sse({ content: '。' }, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (model === 'tool-one') {
    startSse(res);
    res.write(
      toolChunk({
        index: 0,
        id: 'call_one',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' },
      }),
    );
    endSse(res, 'tool_calls');
    return;
  }

  if (model === 'tool-split') {
    startSse(res);
    res.write(
      toolChunk({
        index: 0,
        id: 'call_split',
        type: 'function',
        function: { name: 'find_symbol', arguments: '' },
      }),
    );
    const pieces = ['{"name":"', 'User', '"', '}'];
    for (const piece of pieces) {
      const frame = toolChunk({ index: 0, function: { arguments: piece } });
      if (piece === 'User') {
        // 再切一次 TCP 分片，确保 arguments 的拼接不依赖整帧到齐
        const cut = Math.max(1, Math.floor(frame.length / 2));
        res.write(frame.slice(0, cut));
        await delay(15);
        res.write(frame.slice(cut));
      } else {
        res.write(frame);
      }
    }
    endSse(res, 'tool_calls');
    return;
  }

  if (model === 'tool-parallel') {
    startSse(res);
    // 故意让 index 1 先到，最后仍须按 index 升序交出
    res.write(
      toolChunk({
        index: 1,
        id: 'call_one',
        type: 'function',
        function: { name: 'search', arguments: '' },
      }),
    );
    res.write(
      toolChunk({
        index: 0,
        id: 'call_zero',
        type: 'function',
        function: { name: 'read_file', arguments: '' },
      }),
    );
    const parts: Array<[number, string]> = [
      [1, '{"query":'],
      [0, '{"path":"'],
      [1, '"foo"'],
      [0, 'src/a'],
      [1, '}'],
      [0, '.ts"}'],
    ];
    for (const [index, text] of parts) {
      res.write(toolChunk({ index, function: { arguments: text } }));
    }
    endSse(res, 'tool_calls');
    return;
  }

  if (model === 'tool-empty') {
    startSse(res);
    res.write(
      toolChunk({
        index: 0,
        id: 'call_empty',
        type: 'function',
        function: { name: 'list_dir', arguments: '' },
      }),
    );
    endSse(res, 'tool_calls');
    return;
  }

  if (model === 'tool-mixed') {
    startSse(res);
    res.write(
      sse(
        {
          content: '先查',
          tool_calls: [
            {
              index: 0,
              id: 'call_mix',
              type: 'function',
              function: { name: 'search', arguments: '{"q":"x"}' },
            },
          ],
        },
        'tool_calls',
      ),
    );
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (model === 'tool-bad-json') {
    startSse(res);
    res.write(
      toolChunk({
        index: 0,
        id: 'call_bad',
        type: 'function',
        function: { name: 'lookup', arguments: '{"oops":' },
      }),
    );
    res.write(toolChunk({ index: 0, function: { arguments: 'undefined}' } }));
    endSse(res, 'tool_calls');
    return;
  }

  if (model === 'reasoning-only') {
    startSse(res);
    for (const text of ['想', '一', '想', '二']) {
      res.write(sse({ reasoning_content: text }));
    }
    endSse(res, 'stop');
    return;
  }

  if (model === 'tool-no-done') {
    startSse(res);
    res.write(
      toolChunk({
        index: 0,
        id: 'call_eof',
        type: 'function',
        function: { name: 'finish_task', arguments: '{"ok":true}' },
      }),
    );
    // 故意不发 [DONE]，验证 reader 读完也能交出累积的调用
    res.end();
    return;
  }

  if (model === 'body-check') {
    startSse(res);
    res.write(sse({ content: 'ok' }, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end(`unknown model: ${model}`);
}

const server = createServer((req, res) => {
  void (async () => {
    const raw = await readBody(req);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      /* 保留空 body，让路由走未知模型 */
    }
    const model = typeof body['model'] === 'string' ? body['model'] : '';
    seen.push({ url: req.url ?? '', headers: req.headers, body, raw });
    try {
      await route(model, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`server error: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`假服务器就绪：${baseUrl}\n`);

async function collect(
  req: ChatRequest,
  timing: Timing = newTiming(),
): Promise<{ events: ToolEvent[]; timing: Timing; err: unknown }> {
  const events: ToolEvent[] = [];
  let err: unknown = null;
  try {
    for await (const event of streamChatWithTools(req, timing)) events.push(event);
  } catch (e) {
    err = e;
  }
  return { events, timing, err };
}

async function collectLegacy(
  req: ChatRequest,
  timing: Timing = newTiming(),
): Promise<{ text: string; timing: Timing; err: unknown }> {
  let text = '';
  let err: unknown = null;
  try {
    for await (const delta of streamChat(req, timing)) text += delta;
  } catch (e) {
    err = e;
  }
  return { text, timing, err };
}

function base(model: string, extra: Partial<ChatRequest> = {}): ChatRequest {
  return {
    baseUrl,
    apiKey: 'test-key',
    model,
    messages: [{ role: 'user', content: `test:${model}` }],
    timeoutMs: 5000,
    ...extra,
  };
}

function contentText(events: ToolEvent[]): string {
  let text = '';
  for (const event of events) {
    if (event.kind === 'content') text += event.text;
  }
  return text;
}

// ── 用例 1：普通正文流 ──────────────────────────────────────────
console.log('用例 1 · 普通正文流（不带 tools，新旧函数可比）');
{
  const timing = newTiming();
  const result = await collect(base('plain'), timing);
  const legacy = await collectLegacy(base('plain'));
  const text = contentText(result.events);

  ok(result.err === null, '新函数无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(legacy.err === null, '旧函数无异常', legacy.err instanceof Error ? legacy.err.message : legacy.err);
  ok(result.events.length === 3, '产出 3 个正文事件', result.events.length);
  ok(result.events.every((e) => e.kind === 'content'), '全部事件都是 content');
  ok(text === '就绪。', '新函数拼接结果正确', text);
  ok(legacy.text === '就绪。', '旧函数拼接结果相同', legacy.text);
  ok(text === legacy.text, '新旧函数正文一致', { next: text, old: legacy.text });
  ok(timing.chars === 3, 'chars 为 3', timing.chars);
  ok(timing.contentChunks === 3, 'contentChunks 为 3', timing.contentChunks);
  ok(timing.chunks === 3, 'chunks 为 3', timing.chunks);
  ok(timing.httpStatus === 200, 'HTTP 200', timing.httpStatus);
  ok(typeof timing.firstByteMs === 'number', '记录了首字节时间', timing.firstByteMs);
  ok(typeof timing.firstContentMs === 'number', '记录了首正文时间', timing.firstContentMs);
  ok(timing.finishReason === 'stop', 'finishReason 为 stop', timing.finishReason);
  ok(timing.reasoningChars === 0, '无推理文本时 reasoningChars 为 0', timing.reasoningChars);
  ok(
    timing.firstContentMs !== null && timing.totalMs >= timing.firstContentMs,
    '总耗时 ≥ 首正文',
    { total: timing.totalMs, first: timing.firstContentMs },
  );
}

// ── 用例 2：单个 tool_call，arguments 整段到达 ───────────────────
console.log('\n用例 2 · 单个 tool_call（arguments 在一个 chunk 内完整给出）');
{
  const timing = newTiming();
  const result = await collect(base('tool-one'), timing);
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, '只产出一个事件', result.events.length);
  ok(event?.kind === 'tool_calls', '事件类型为 tool_calls', event?.kind);
  ok(calls?.length === 1, 'calls 长度为 1', calls?.length);
  ok(calls?.[0]?.id === 'call_one', 'id 正确', calls?.[0]?.id);
  ok(calls?.[0]?.type === 'function', 'type 为 function', calls?.[0]?.type);
  ok(calls?.[0]?.function.name === 'read_file', 'name 正确', calls?.[0]?.function.name);
  ok(
    calls?.[0]?.function.arguments === '{"path":"src/a.ts"}',
    'arguments 原样保留 JSON 字符串',
    calls?.[0]?.function.arguments,
  );
  let parsed: { path?: string } | null = null;
  try {
    parsed = JSON.parse(calls?.[0]?.function.arguments ?? '') as { path?: string };
  } catch {
    parsed = null;
  }
  ok(parsed?.path === 'src/a.ts', '字符串本身可被上层解析', parsed);
  ok(timing.finishReason === 'tool_calls', 'finishReason 为 tool_calls', timing.finishReason);
  ok(timing.chars === 0, 'arguments 不计入 chars', timing.chars);
  ok(timing.contentChunks === 0, 'arguments 不计入 contentChunks', timing.contentChunks);
  ok(timing.chunks === 1, '一个非空 tool delta 计入 chunks', timing.chunks);
  ok(timing.httpStatus === 200, 'HTTP 200', timing.httpStatus);
}

// ── 用例 3：arguments 跨多个 chunk 拼接 ─────────────────────────
console.log('\n用例 3 · arguments 跨多个 chunk 拼接');
{
  const timing = newTiming();
  const result = await collect(base('tool-split'), timing);
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, '同一 index 只算一个调用、一个事件', result.events.length);
  ok(calls?.length === 1, 'calls 长度为 1', calls?.length);
  ok(calls?.[0]?.id === 'call_split', 'id 来自首片', calls?.[0]?.id);
  ok(calls?.[0]?.function.name === 'find_symbol', 'name 来自首片', calls?.[0]?.function.name);
  ok(
    calls?.[0]?.function.arguments === '{"name":"User"}',
    '分片拼接为 {"name":"User"}',
    calls?.[0]?.function.arguments,
  );
  let parsed: { name?: string } | null = null;
  try {
    parsed = JSON.parse(calls?.[0]?.function.arguments ?? '') as { name?: string };
  } catch {
    parsed = null;
  }
  ok(parsed?.name === 'User', '拼接后的内容可解析出 name=User', parsed);
  ok(timing.chunks === 5, '1 个首片 + 4 个 arguments 片计入 chunks', timing.chunks);
  ok(timing.contentChunks === 0, 'contentChunks 仍为 0', timing.contentChunks);
  ok(timing.finishReason === 'tool_calls', 'finishReason 为 tool_calls', timing.finishReason);
}

// ── 用例 4：并行两个调用，index 0/1 的 arguments 交错 ──────────
console.log('\n用例 4 · 并行两个调用（index 1 先到，arguments 交错到达）');
{
  const timing = newTiming();
  const result = await collect(base('tool-parallel'), timing);
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, '并行调用合成一个 tool_calls 事件', result.events.length);
  ok(calls?.length === 2, 'calls 长度为 2', calls?.length);
  ok(calls?.[0]?.id === 'call_zero', '第 1 个是 index 0 的调用', calls?.[0]?.id);
  ok(calls?.[1]?.id === 'call_one', '第 2 个是 index 1 的调用', calls?.[1]?.id);
  ok(calls?.[0]?.function.name === 'read_file', 'index 0 的 name 正确', calls?.[0]?.function.name);
  ok(calls?.[1]?.function.name === 'search', 'index 1 的 name 正确', calls?.[1]?.function.name);
  ok(
    calls?.[0]?.function.arguments === '{"path":"src/a.ts"}',
    'index 0 的 arguments 未串台',
    calls?.[0]?.function.arguments,
  );
  ok(
    calls?.[1]?.function.arguments === '{"query":"foo"}',
    'index 1 的 arguments 未串台',
    calls?.[1]?.function.arguments,
  );
  ok(
    calls?.[0]?.function.arguments.includes('query') === false,
    'index 0 的 arguments 不含 index 1 的字段',
    calls?.[0]?.function.arguments,
  );
  ok(
    calls?.[1]?.function.arguments.includes('path') === false,
    'index 1 的 arguments 不含 index 0 的字段',
    calls?.[1]?.function.arguments,
  );
  let p0: { path?: string } | null = null;
  let p1: { query?: string } | null = null;
  try {
    p0 = JSON.parse(calls?.[0]?.function.arguments ?? '') as { path?: string };
    p1 = JSON.parse(calls?.[1]?.function.arguments ?? '') as { query?: string };
  } catch {
    p0 = null;
    p1 = null;
  }
  ok(p0?.path === 'src/a.ts', 'index 0 可解析 path', p0);
  ok(p1?.query === 'foo', 'index 1 可解析 query', p1);
  ok(timing.chunks === 8, '2 个首片 + 6 个 arguments 片计入 chunks', timing.chunks);
  ok(timing.contentChunks === 0, 'contentChunks 仍为 0', timing.contentChunks);
  ok(timing.chars === 0, 'chars 仍为 0', timing.chars);
  ok(timing.finishReason === 'tool_calls', 'finishReason 为 tool_calls', timing.finishReason);
}

// ── 用例 5：arguments 为空串 ────────────────────────────────────
console.log('\n用例 5 · arguments 为空串');
{
  const result = await collect(base('tool-empty'));
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;
  const args = calls?.[0]?.function.arguments;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, '产出一个 tool_calls 事件', result.events.length);
  ok(calls?.length === 1, '空 arguments 仍是完整调用', calls?.length);
  ok(args === '', 'arguments 为空串', args);
  ok(typeof args === 'string', 'arguments 类型为 string', typeof args);
  ok(calls?.[0]?.id === 'call_empty', 'id 正确', calls?.[0]?.id);
  ok(calls?.[0]?.function.name === 'list_dir', 'name 正确', calls?.[0]?.function.name);
  ok(calls?.[0]?.type === 'function', 'type 为 function', calls?.[0]?.type);
}

// ── 用例 6：content 与 tool_calls 混在同一段 delta ───────────────
console.log('\n用例 6 · content 与 tool_calls 混合');
{
  const timing = newTiming();
  const result = await collect(base('tool-mixed'), timing);
  const e0 = result.events[0];
  const e1 = result.events[1];
  const calls = e1?.kind === 'tool_calls' ? e1.calls : null;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 2, 'content 与 tool_calls 两种事件都出现', result.events.length);
  ok(e0?.kind === 'content', '先收到 content 事件', e0?.kind);
  ok(e0?.kind === 'content' && e0.text === '先查', '正文内容正确', e0?.kind === 'content' ? e0.text : null);
  ok(e1?.kind === 'tool_calls', '最后收到 tool_calls 事件', e1?.kind);
  ok(calls?.length === 1, 'calls 长度为 1', calls?.length);
  ok(calls?.[0]?.function.name === 'search', 'name 正确', calls?.[0]?.function.name);
  ok(
    calls?.[0]?.function.arguments === '{"q":"x"}',
    'arguments 正确',
    calls?.[0]?.function.arguments,
  );
  ok(timing.chars === 2, '正文累计 chars=2', timing.chars);
  ok(timing.contentChunks === 1, '正文累计 contentChunks=1', timing.contentChunks);
  ok(timing.chunks === 1, '同一非空 delta 的正文与工具片段合并计数为 1', timing.chunks);
  ok(timing.finishReason === 'tool_calls', 'finishReason 为 tool_calls', timing.finishReason);
}

// ── 用例 7：arguments 是非法 JSON，client 不解析 ─────────────────
console.log('\n用例 7 · arguments 为非法 JSON（client 层不得解析）');
{
  const timing = newTiming();
  const result = await collect(base('tool-bad-json'), timing);
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;
  const args = calls?.[0]?.function.arguments;

  ok(result.err === null, '不因坏 JSON 抛异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, '仍产出一个 tool_calls 事件', result.events.length);
  ok(calls?.length === 1, '仍得到 1 个 ToolCall', calls?.length);
  ok(args === '{"oops":undefined}', '坏字符串原样交给上层', args);
  ok(args !== undefined && parseThrows(args), '该字符串确实不是合法 JSON', args);
  ok(calls?.[0]?.function.name === 'lookup', 'name 正确', calls?.[0]?.function.name);
  ok(timing.chunks === 2, '两段 arguments 各计入 chunks', timing.chunks);
  ok(timing.finishReason === 'tool_calls', 'finishReason 为 tool_calls', timing.finishReason);
}

// ── 用例 8：reasoning_content 只计数、不产出事件 ─────────────────
console.log('\n用例 8 · reasoning_content 只计数');
{
  const timing = newTiming();
  const result = await collect(base('reasoning-only'), timing);

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 0, '不产出任何事件', result.events.length);
  ok(timing.reasoningChars === 4, 'reasoningChars 为 4', timing.reasoningChars);
  ok(typeof timing.firstReasoningMs === 'number', '记录了首推理时间', timing.firstReasoningMs);
  ok(timing.chunks === 0, '推理不计入 chunks', timing.chunks);
  ok(timing.contentChunks === 0, '推理不计入 contentChunks', timing.contentChunks);
  ok(timing.chars === 0, '推理不计入 chars', timing.chars);
  ok(timing.firstContentMs === null, '无正文时 firstContentMs 为 null', timing.firstContentMs);
  ok(timing.finishReason === 'stop', 'finishReason 仍照记', timing.finishReason);
}

// ── 用例 9：没有 [DONE]，reader 读完也要交出调用 ─────────────────
console.log('\n用例 9 · 无 [DONE]，读到 EOF 仍交出累积的调用');
{
  const timing = newTiming();
  const result = await collect(base('tool-no-done'), timing);
  const event = result.events[0];
  const calls = event?.kind === 'tool_calls' ? event.calls : null;

  ok(result.err === null, '无异常', result.err instanceof Error ? result.err.message : result.err);
  ok(result.events.length === 1, 'EOF 时产出一个 tool_calls 事件', result.events.length);
  ok(calls?.length === 1, 'calls 长度为 1', calls?.length);
  ok(calls?.[0]?.id === 'call_eof', 'id 正确', calls?.[0]?.id);
  ok(calls?.[0]?.function.name === 'finish_task', 'name 正确', calls?.[0]?.function.name);
  ok(
    calls?.[0]?.function.arguments === '{"ok":true}',
    'arguments 正确',
    calls?.[0]?.function.arguments,
  );
  ok(timing.finishReason === null, '服务端未给 finish_reason 时保持 null', timing.finishReason);
}

// ── 用例 10：请求体、请求头与字段省略 ─────────────────────────────
console.log('\n用例 10 · 请求体与请求头');
const toolDefinitions: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description: '查找符号',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
];
{
  const messages: ChatMessage[] = [
    { role: 'system', content: 'marker:body-with-tools' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_prev',
          type: 'function',
          function: { name: 'find_symbol', arguments: '{"name":"User"}' },
        },
      ],
    },
    { role: 'tool', content: '{"hits":["src/user.ts"]}', tool_call_id: 'call_prev' },
    { role: 'user', content: '继续' },
  ];
  const result = await collect(
    base('body-check', {
      messages,
      tools: toolDefinitions,
      toolChoice: 'auto',
      maxTokens: 321,
      temperature: 0.15,
      extraBody: { reasoning_effort: 'low', custom_flag: true },
      sessionId: '  session-xyz  ',
      extraHeaders: { 'x-extra': 'yes' },
    }),
  );
  const req = seen.find((entry) => {
    const msgs = entry.body['messages'];
    return Array.isArray(msgs) && (msgs[0] as { content?: unknown } | undefined)?.content === 'marker:body-with-tools';
  });
  const body = req?.body ?? {};
  const headers = req?.headers ?? {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);

  ok(result.err === null, '带 tools 请求正常完成', result.err instanceof Error ? result.err.message : result.err);
  ok(req !== undefined, '服务端收到带 tools 的请求');
  ok(req?.url === '/chat/completions', '请求路径为 /chat/completions', req?.url);
  ok(has('tools'), 'body 中存在 tools 字段');
  ok(sameJson(body['tools'], toolDefinitions), 'tools 按传入值发送', body['tools']);
  ok(body['tool_choice'] === 'auto', 'tool_choice 按传入值发送', body['tool_choice']);
  ok(sameJson(body['messages'], messages), 'messages 原样发送（含 assistant/tool 轮次）', body['messages']);
  ok(body['max_tokens'] === 321, 'max_tokens 透传', body['max_tokens']);
  ok(body['temperature'] === 0.15, 'temperature 透传', body['temperature']);
  ok(body['reasoning_effort'] === 'low', 'extraBody 的 reasoning_effort 透传', body['reasoning_effort']);
  ok(body['custom_flag'] === true, 'extraBody 的 custom_flag 透传', body['custom_flag']);
  ok(body['stream'] === true, 'stream 为 true', body['stream']);
  ok(body['model'] === 'body-check', 'model 正确', body['model']);
  ok(headers['authorization'] === 'Bearer test-key', 'Authorization 头正确', headers['authorization']);
  ok(headers['x-opencode-session'] === 'session-xyz', 'sessionId 去空白后进路由头', headers['x-opencode-session']);
  ok(headers['x-extra'] === 'yes', 'extraHeaders 透传', headers['x-extra']);
  ok(headers['accept'] === 'text/event-stream', 'Accept 为 SSE', headers['accept']);
  ok(headers['content-type'] === 'application/json', 'Content-Type 为 JSON', headers['content-type']);
}
{
  const messages: ChatMessage[] = [{ role: 'user', content: 'marker:body-no-tools' }];
  const result = await collect(base('body-check', { messages }));
  const req = seen.find((entry) => {
    const msgs = entry.body['messages'];
    return Array.isArray(msgs) && (msgs[0] as { content?: unknown } | undefined)?.content === 'marker:body-no-tools';
  });
  const body = req?.body ?? {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);

  ok(result.err === null, '不带 tools 请求正常完成', result.err instanceof Error ? result.err.message : result.err);
  ok(req !== undefined, '服务端收到不带 tools 的请求');
  ok(has('tools') === false, '不传 tools 时 body 中根本没有该字段', has('tools'));
  ok(has('tool_choice') === false, '不传 toolChoice 时 body 中根本没有该字段', has('tool_choice'));
  ok(has('max_tokens') === false, '不传 maxTokens 时不带该字段', has('max_tokens'));
  ok(has('temperature') === false, '不传 temperature 时不带该字段', has('temperature'));
  ok(body['stream'] === true, 'stream 仍为 true', body['stream']);
  ok(sameJson(body['messages'], messages), 'messages 原样发送', body['messages']);
  ok(req?.headers['x-opencode-session'] === undefined, '未给 sessionId 时不带路由头');
}
{
  const messages: ChatMessage[] = [{ role: 'user', content: 'marker:body-empty-tools' }];
  await collect(base('body-check', { messages, tools: [], toolChoice: 'none' }));
  const req = seen.find((entry) => {
    const msgs = entry.body['messages'];
    return Array.isArray(msgs) && (msgs[0] as { content?: unknown } | undefined)?.content === 'marker:body-empty-tools';
  });
  const body = req?.body ?? {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key);

  ok(req !== undefined, '服务端收到 tools=[] 的请求');
  ok(has('tools') === false, 'tools 为空数组时仍不发送该字段', has('tools'));
  ok(body['tool_choice'] === 'none', 'toolChoice=none 按传入值发送', body['tool_choice']);
  ok(sameJson(body['messages'], messages), '这组 messages 原样发送', body['messages']);
}

// ── 用例 11：非 2xx 响应 ─────────────────────────────────────────
console.log('\n用例 11 · 非 200 响应');
{
  const timing = newTiming();
  const result = await collect(base('auth'), timing);
  const err = result.err;

  ok(err instanceof ChatError, '抛出 ChatError', err instanceof Error ? err.name : err);
  ok(err instanceof ChatError && err.httpStatus === 401, 'httpStatus 为 401', err instanceof ChatError ? err.httpStatus : null);
  ok(err instanceof Error && err.message.includes('HTTP 401'), '消息里带 HTTP 401', err instanceof Error ? err.message : err);
  ok(
    err instanceof Error && err.message.includes('Authentication Fails'),
    '消息里带响应详情',
    err instanceof Error ? err.message : err,
  );
  ok(timing.httpStatus === 401, 'timing.httpStatus 为 401', timing.httpStatus);
  ok(timing.totalMs > 0, '失败时仍写入 totalMs', timing.totalMs);
  ok(result.events.length === 0, '失败时不产出事件', result.events.length);
}

// ── 用例 12：连接超时照旧中断 ───────────────────────────────────
console.log('\n用例 12 · 连接超时（250ms）');
{
  const t0 = Date.now();
  const timing = newTiming();
  const result = await collect(base('slow-connect', { timeoutMs: 250 }), timing);
  const spent = Date.now() - t0;

  ok(result.err !== null, '抛出异常', result.err instanceof Error ? result.err.message : result.err);
  ok(spent < 3000, `在超时附近返回（${spent}ms）`, spent);
  ok(result.err instanceof ChatError, '失败被包成 ChatError', result.err instanceof Error ? result.err.name : result.err);
  ok(
    result.err instanceof Error && /超时|timeout/i.test(result.err.message),
    '消息指明超时',
    result.err instanceof Error ? result.err.message : result.err,
  );
  ok(timing.httpStatus === null, '未收到响应头时 httpStatus 为 null', timing.httpStatus);
  ok(timing.totalMs > 0, '超时时仍写入 totalMs', timing.totalMs);
  ok(result.events.length === 0, '超时时不产出事件', result.events.length);
}

server.close();
server.closeAllConnections();

console.log('\n────────────────────────────');
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项断言`);
  process.exit(0);
} else {
  console.log(`失败 ${failures.length} 项 / 通过 ${pass} 项`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
