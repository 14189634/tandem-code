/**
 * 打印 /models 的完整响应，看端点和模型自己声明的能力上限
 * （context window、max output 之类）。
 *
 * 用法：node --no-warnings test/probe-models.mts
 */
const apiKey = process.env['TC_API_KEY']?.trim();
const baseUrl = (process.env['TC_BASE_URL'] ?? 'https://opencode.ai/zen/go/v1').trim().replace(/\/+$/, '');

if (!apiKey) {
  console.error('缺少 TC_API_KEY');
  process.exit(2);
}

const r = await fetch(`${baseUrl}/models`, {
  headers: { Authorization: `Bearer ${apiKey}` },
});
const text = await r.text();

console.log(`HTTP ${r.status}\n`);

try {
  const j = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
  const list = j.data ?? [];
  console.log(`模型数：${list.length}\n`);
  for (const m of list) {
    console.log(`=== ${String(m['id'])} ===`);
    for (const [k, v] of Object.entries(m)) {
      if (k === 'id') continue;
      const val = typeof v === 'object' ? JSON.stringify(v) : String(v);
      console.log(`  ${k}: ${val}`);
    }
    console.log('');
  }
} catch {
  console.log(text);
}
