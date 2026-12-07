/**
 * 真实端点探针：用**生产路径**（src/llm/client.ts）打一次真请求，量出延迟。
 * Key 只从环境变量读，绝不写进文件。
 *
 * 用法：
 *   $env:TC_API_KEY = 'oc_sk_...'
 *   node --no-warnings test/probe-live.mts
 *
 * 可选：
 *   TC_BASE_URL  默认 https://opencode.ai/zen/go/v1
 *   TC_MODELS    逗号分隔，默认 deepseek-v4.1-flash,deepseek-v4-pro
 */
import { randomUUID } from 'node:crypto';
import { newTiming, streamChat } from '../src/llm/client.ts';

const apiKey = process.env['TC_API_KEY']?.trim();
const baseUrl = (process.env['TC_BASE_URL'] ?? 'https://opencode.ai/zen/go/v1').trim();
const models = (process.env['TC_MODELS'] ?? 'deepseek-v4.1-flash,deepseek-v4-pro')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

if (!apiKey) {
  console.error('缺少 TC_API_KEY');
  process.exit(2);
}

const sessionId = `tandem-${randomUUID()}`;
const repeat = Math.max(1, Number(process.env['TC_REPEAT'] ?? '1') || 1);
console.log(`端点   ${baseUrl}`);
console.log(`会话   ${sessionId}`);
console.log(`模型   ${models.join(', ')}`);
console.log(`轮数   ${repeat}\n`);

const results: Array<{ model: string; ok: boolean; note: string; firstContent: number | null; total: number; text: string }> = [];

for (const model of models) {
  for (let pass = 1; pass <= repeat; pass += 1) {
    const timing = newTiming();
    let text = '';
    let note = '';
    let ok = true;

    try {
      const stream = streamChat(
        {
          baseUrl,
          apiKey,
          sessionId,
          model,
          messages: [
            { role: 'system', content: '你是连通性测试。只回复要求的词，不要解释。' },
            { role: 'user', content: '回复两个字：就绪' },
          ],
          maxTokens: 256,
          temperature: 0,
          timeoutMs: 60000,
        },
        timing,
      );
      for await (const d of stream) text += d;
    } catch (err) {
      ok = false;
      note = err instanceof Error ? err.message : String(err);
    }

    if (ok && text.trim().length === 0) {
      note =
        timing.reasoningChars > 0
          ? `正文为空，但推理文本 ${timing.reasoningChars} 字（max_tokens 被推理吃掉了）`
          : '正文为空，且没有推理文本';
    }

    // 只把最后一轮计入结论，前面的轮次仅用于观察冷/热差异
    if (pass === repeat) {
      results.push({
        model,
        ok,
        note,
        firstContent: timing.firstContentMs,
        total: timing.totalMs,
        text: text.trim(),
      });
    }

    const status = ok ? '✓' : '✗';
    const passTag = repeat > 1 ? ` [第 ${pass}/${repeat} 轮]` : '';
    console.log(`${status} ${model}${passTag}`);
    console.log(`    首字节 ${fmt(timing.firstByteMs)} · 首推理 ${fmt(timing.firstReasoningMs)} · 首正文 ${fmt(timing.firstContentMs)} · 总 ${fmt(timing.totalMs)}`);
    console.log(`    正文 ${JSON.stringify(text.trim().slice(0, 60))}${timing.reasoningChars > 0 ? ` · 推理 ${timing.reasoningChars} 字` : ''}`);
    if (note) console.log(`    ⚠ ${note}`);
    console.log('');
  }
}

console.log('──────────────────────────────');
const usable = results.filter((r) => r.ok && r.text.length > 0);
const fast = usable.slice().sort((a, b) => (a.firstContent ?? 9e9) - (b.firstContent ?? 9e9))[0];

if (usable.length === 0) {
  console.log('没有一个模型给出可用正文。检查模型名是否在套餐目录内。');
  process.exit(1);
}

console.log(`可产出正文的模型：${usable.map((r) => r.model).join(', ')}`);
if (fast) {
  console.log(`最快首正文：${fast.model} · ${fmt(fast.firstContent)} ← 这个数决定后续补全能不能做`);
}
process.exit(0);

function fmt(v: number | null): string {
  return v === null ? '—' : `${v.toFixed(0)}ms`;
}
