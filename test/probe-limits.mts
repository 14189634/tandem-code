/**
 * 探测这个端点对 max_tokens 的真实限制。
 *
 * 只发极短请求（输出几 token），成本可以忽略；
 * 目的是看服务端是「接受」「静默 clamp」还是「400 拒绝」。
 *
 * 用法：
 *   $env:TC_API_KEY = 'oc_sk_...'
 *   node --no-warnings test/probe-limits.mts
 */
import { randomUUID } from 'node:crypto';

const apiKey = process.env['TC_API_KEY']?.trim();
const baseUrl = (process.env['TC_BASE_URL'] ?? 'https://opencode.ai/zen/go/v1').trim().replace(/\/+$/, '');
const model = (process.env['TC_MODEL'] ?? 'deepseek-v4.1-flash').trim();

if (!apiKey) {
  console.error('缺少 TC_API_KEY');
  process.exit(2);
}

const url = `${baseUrl}/chat/completions`;

async function probe(label: string, body: Record<string, unknown>): Promise<number | null> {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'x-opencode-session': `tandem-${randomUUID()}`,
      },
      body: JSON.stringify(body),
    });
    const ms = Date.now() - t0;
    const text = (await res.text()).replace(/\s+/g, ' ').slice(0, 200);
    console.log(`${res.ok ? '✓' : '✗'} ${label}  HTTP ${res.status}  ${ms}ms`);
    console.log(`    ${text}`);
    return res.status;
  } catch (err) {
    console.log(`✗ ${label}  网络异常：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

console.log(`端点 ${url}`);
console.log(`模型 ${model}\n`);

// 1) /models 有没有暴露能力信息
try {
  const r = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, 'x-opencode-session': `tandem-${randomUUID()}` },
  });
  const t = (await r.text()).replace(/\s+/g, ' ');
  console.log(`/models  HTTP ${r.status}`);
  console.log(`    ${t.slice(0, 400)}\n`);
} catch (err) {
  console.log(`/models 异常：${err instanceof Error ? err.message : String(err)}\n`);
}

// 2) 逐个试 max_tokens，看哪一档开始被拒
for (const max of [4096, 8192, 16384, 32000, 65536, 128000]) {
  await probe(`max_tokens=${max}`, {
    model,
    messages: [{ role: 'user', content: '回复一个字：好' }],
    max_tokens: max,
  });
  console.log('');
}

// 3) 不带 max_tokens，看服务端自己会给什么 finish_reason
await probe('不带 max_tokens', {
  model,
  messages: [{ role: 'user', content: '回复一个字：好' }],
});
