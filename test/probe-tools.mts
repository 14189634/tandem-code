/**
 * 探针：这个端点/模型支不支持原生 tool calling？
 *
 * 为什么要测：多轮自动检索（方案/解释场景）有两种实现路径 ——
 *   ① 原生 tool_calls（可靠，但要改 client.ts 的 SSE 解析）
 *   ② 文本协议（模型输出 <read path="x"/>，工具自己解析，改动小但怕模型不守格式）
 * 选哪条取决于模型到底支不支持 ①，所以先测，不猜。
 *
 * 跑法：pwsh -File %TEMP%\run-probe.ps1 -Script test/probe-tools.mts
 * 可选：TC_MODEL=xxx 换模型
 */

const key = process.env['TC_API_KEY'];
if (!key) {
  console.error('缺 TC_API_KEY');
  process.exit(2);
}

const BASE = 'https://opencode.ai/zen/go/v1';
const MODEL = process.env['TC_MODEL'] ?? 'deepseek-v4.1-flash';

const HEADERS = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${key}`,
  'x-opencode-session': 'probe-tools',
};

// ---------------------------------------------------------------- ① 元数据
async function probeMetadata(): Promise<void> {
  console.log('=== ① /models 声明的能力 ===');
  const res = await fetch(`${BASE}/models`, { headers: HEADERS });
  if (!res.ok) {
    console.log(`  失败 HTTP ${res.status}`);
    return;
  }
  const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
  const m = json.data?.find((x) => x['id'] === MODEL);
  if (!m) {
    console.log(`  没找到模型 ${MODEL}`);
    return;
  }
  console.log(`  id: ${String(m['id'])}`);
  console.log(`  limit: ${JSON.stringify(m['limit'])}`);
  console.log(`  capabilities: ${JSON.stringify(m['capabilities'], null, 2)}`);
  const caps = m['capabilities'] as Record<string, unknown> | undefined;
  console.log(`  → 声明了 tools: ${caps?.['tools'] !== undefined ? JSON.stringify(caps['tools']) : '未声明'}`);
}

// ---------------------------------------------------------------- ② 非流式 tool call
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取项目里的一个文件，返回它的内容',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于工作区根目录的路径' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description: '按名字查找符号（类/函数/接口）的定义位置',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '符号名' } },
        required: ['name'],
      },
    },
  },
];

async function probeToolCall(): Promise<void> {
  console.log('\n=== ② 非流式请求带 tools ===');
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: 'user',
          content:
            '我要在 store.ts 里给 Store 类加一个按 id 查找的方法，' +
            '但我不知道 User 类型长什么样。先查一下。',
        },
      ],
      tools: TOOLS,
      stream: false,
      max_tokens: 2000,
    }),
  });
  const ms = Date.now() - t0;
  console.log(`  HTTP ${res.status} · ${ms} ms`);
  const text = await res.text();
  if (!res.ok) {
    console.log(`  body: ${text.slice(0, 500)}`);
    return;
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text);
  } catch {
    console.log(`  非 JSON: ${text.slice(0, 300)}`);
    return;
  }
  const choice = (json['choices'] as Array<Record<string, unknown>> | undefined)?.[0];
  const msg = choice?.['message'] as Record<string, unknown> | undefined;
  console.log(`  finish_reason: ${String(choice?.['finish_reason'])}`);
  console.log(`  content: ${JSON.stringify(msg?.['content'])?.slice(0, 200)}`);
  const tc = msg?.['tool_calls'];
  if (tc) {
    console.log(`  ★ 返回了 tool_calls: ${JSON.stringify(tc, null, 2)}`);
  } else {
    console.log('  ✗ 没有 tool_calls —— 模型走了纯文本回复');
  }
}

// ---------------------------------------------------------------- ③ 流式 tool call 分片
async function probeStreamingToolCall(): Promise<void> {
  console.log('\n=== ③ 流式请求带 tools（看增量结构） ===');
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'user', content: '查一下 User 这个符号定义在哪，然后读一下那个文件。' },
      ],
      tools: TOOLS,
      stream: true,
      max_tokens: 2000,
    }),
  });
  console.log(`  HTTP ${res.status} · 首字节 ${Date.now() - t0} ms`);
  if (!res.ok || !res.body) {
    console.log(`  body: ${await res.text().catch(() => '')}`);
    return;
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buf = '';
  let sawToolDelta = false;
  let sawContent = false;
  const sampleDeltas: string[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const p = JSON.parse(payload) as {
          choices?: Array<{ delta?: Record<string, unknown> }>;
        };
        const d = p.choices?.[0]?.delta;
        if (!d) continue;
        if (d['content']) sawContent = true;
        if (d['tool_calls']) {
          sawToolDelta = true;
          if (sampleDeltas.length < 6) sampleDeltas.push(JSON.stringify(d['tool_calls']));
        }
      } catch {
        /* 半截行 */
      }
    }
  }
  reader.releaseLock();

  console.log(`  总耗时 ${Date.now() - t0} ms`);
  console.log(`  收到 content 增量: ${sawContent}`);
  console.log(`  收到 tool_calls 增量: ${sawToolDelta}`);
  if (sampleDeltas.length > 0) {
    console.log('  前几片 tool_calls 增量：');
    for (const s of sampleDeltas) console.log(`    ${s}`);
  }
}

// ---------------------------------------------------------------- ④ 文本协议守不守
async function probeTextProtocol(): Promise<void> {
  console.log('\n=== ④ 文本协议：模型守不守 <read/> 格式 ===');
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: 'system',
          content:
            '你可以读取项目文件。需要读文件时，只输出一行：<read path="相对路径"/>。' +
            '不要解释，不要用代码块包裹。信息够了就直接回答。',
        },
        {
          role: 'user',
          content: '我要给 Store 类加一个按 id 查找的方法，但不知道 User 类型。先读需要的文件。',
        },
      ],
      stream: false,
      max_tokens: 1000,
    }),
  });
  const ms = Date.now() - t0;
  const text = await res.text();
  console.log(`  HTTP ${res.status} · ${ms} ms`);
  if (!res.ok) {
    console.log(`  body: ${text.slice(0, 300)}`);
    return;
  }
  try {
    const json = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content ?? '';
    console.log(`  回复原文：\n${content.slice(0, 600)}`);
    const hits = [...content.matchAll(/<read\s+path="([^"]+)"\s*\/>/g)];
    console.log(`  ★ 匹配到 ${hits.length} 条 <read/> 指令: ${hits.map((h) => h[1]).join(', ')}`);
  } catch {
    console.log(`  非 JSON: ${text.slice(0, 300)}`);
  }
}

// ---------------------------------------------------------------- main
await probeMetadata();
await probeToolCall();
await probeStreamingToolCall();
await probeTextProtocol();
console.log('\nPROBE_TOOLS_DONE');
