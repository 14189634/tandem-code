/**
 * 降档重试纯函数冒烟测试。
 * 不依赖 VS Code、不联网、不碰文件。
 *
 * 跑法：node --no-warnings test/smoke-retry.mts
 *
 * 为什么必须带 `.ts` 扩展名：Node 起 .mts 时会真实解析 import。
 * 而被测文件 src/llm/retry.ts 刻意不 import 任何本地 .ts —— 因为 tsc 走
 * module:Node16，Node16 解析禁止相对 import 带扩展名，两边不可能同时满足。
 * 纯函数层自包含是这个矛盾的唯一出口。
 *
 * 重点：shouldRetryLower 的真值表。它是「什么时候值得再花 180 秒」的唯一判定，
 * 判错的方向有两个，都很贵：
 *   - 该重试却不重试 → 用户拿到「模型没有返回内容」，而其实降一档就好
 *   - 不该重试却重试 → 用户多等一整轮，问题（链路/鉴权）一点没解决
 */

import { nextEffort, retryBudget, shouldRetryLower, type RetrySignals } from '../src/llm/retry.ts';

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

/** 造信号，省得每条断言都写全字段 */
function sig(over: Partial<RetrySignals>): RetrySignals {
  return {
    textLen: 0,
    reasoningChars: 0,
    finishReason: null,
    attempt: 1,
    ...over,
  };
}

// ---------------------------------------------------------------- nextEffort
console.log('\n用例 1 · nextEffort 四档全链');
{
  ok(nextEffort('max') === 'high', "max → high");
  ok(nextEffort('high') === 'low', "high → low");
  ok(nextEffort('low') === undefined, "low → undefined（没得降了）");
  ok(nextEffort(undefined) === undefined, "undefined → undefined（不发就是不发）");

  // 整条链走一遍：max→high→low→undefined→undefined
  const chain: Array<string | undefined> = [];
  let cur: 'low' | 'high' | 'max' | undefined = 'max';
  for (let i = 0; i < 4; i += 1) {
    cur = nextEffort(cur);
    chain.push(cur);
  }
  ok(
    JSON.stringify(chain) === JSON.stringify(['high', 'low', undefined, undefined]),
    '全链 max→high→low→undefined→undefined',
    chain,
  );
}

// ---------------------------------------------------------------- 真值表逐条
console.log('\n用例 2 · shouldRetryLower 真值表');
{
  // ① attempt >= 2 → false（永不无限重试）
  ok(
    shouldRetryLower(sig({ attempt: 2, finishReason: 'length', reasoningChars: 5000 })) === false,
    '① attempt=2 → false（哪怕预算确实被吃光）',
  );

  // ② finishReason === 'length' 且 textLen === 0 → true（预算被吃光，正文全无）
  ok(
    shouldRetryLower(sig({ attempt: 1, finishReason: 'length', textLen: 0, reasoningChars: 3000 })) === true,
    "② finish='length' 且正文 0 字 → true",
  );

  // ③ textLen === 0 且 reasoningChars > 0 → true（只推理没正文）
  ok(
    shouldRetryLower(sig({ attempt: 1, finishReason: 'stop', textLen: 0, reasoningChars: 120 })) === true,
    '③ 正文 0 字但推理 120 字 → true',
  );

  // ④ textLen === 0 且 reasoningChars === 0 → false（连推理都没有，不是预算问题）
  ok(
    shouldRetryLower(sig({ attempt: 1, finishReason: 'stop', textLen: 0, reasoningChars: 0 })) === false,
    '④ 正文 0 字、推理 0 字、finish=stop → false（重试无用）',
  );

  // ⑤ textLen > 0 且 finishReason === 'length' → false（有正文只是截断，重试更慢）
  ok(
    shouldRetryLower(sig({ attempt: 1, finishReason: 'length', textLen: 480, reasoningChars: 900 })) === false,
    "⑤ 正文 480 字但 finish='length' → false（截断交给上层）",
  );

  // ⑥ textLen > 0 其他情况 → false
  ok(
    shouldRetryLower(sig({ attempt: 1, finishReason: 'stop', textLen: 1, reasoningChars: 4000 })) === false,
    '⑥ 正文 1 字、finish=stop → false',
  );
}

// ---------------------------------------------------------------- 硬上限
console.log('\n用例 3 · attempt 硬上限（最多两次尝试）');
{
  // 把所有「单独看都该重试」的信号堆满，attempt=2 仍然必须 false
  ok(
    shouldRetryLower({ attempt: 2, textLen: 0, reasoningChars: 6750, finishReason: 'length' }) === false,
    'attempt=2 + 全套该重试信号 → 仍 false',
  );
  ok(
    shouldRetryLower({ attempt: 3, textLen: 0, reasoningChars: 6750, finishReason: 'length' }) === false,
    'attempt=3 → false',
  );
  ok(
    shouldRetryLower({ attempt: 99, textLen: 0, reasoningChars: 1, finishReason: 'length' }) === false,
    'attempt=99 → false（不随次数变大）',
  );

  // 模拟一条完整的两次尝试生命周期：第 1 次该重试，第 2 次必须停
  let attempt = 1;
  let requestCount = 0;
  for (;;) {
    requestCount += 1;
    const again = shouldRetryLower({ attempt, textLen: 0, reasoningChars: 5000, finishReason: 'length' });
    if (!again) break;
    attempt += 1;
    if (requestCount > 10) break; // 防死循环的护栏，走到这里说明判定坏了
  }
  ok(requestCount === 2, '最坏情况下正好发 2 次请求，不多不少', requestCount);
}

// ---------------------------------------------------------------- finishReason 边界
console.log('\n用例 4 · finishReason 三种取值的边界');
{
  // null：服务端没给 finish_reason，只能靠推理字数判
  ok(
    shouldRetryLower(sig({ finishReason: null, textLen: 0, reasoningChars: 800 })) === true,
    'finish=null + 有推理 → true（靠推理字数兜底）',
  );
  ok(
    shouldRetryLower(sig({ finishReason: null, textLen: 0, reasoningChars: 0 })) === false,
    'finish=null + 无推理 → false',
  );

  // 'stop'：模型自己说完了，但正文空 —— 只可能是推理吃了预算
  ok(
    shouldRetryLower(sig({ finishReason: 'stop', textLen: 0, reasoningChars: 2000 })) === true,
    "finish='stop' + 有推理 + 正文空 → true",
  );
  ok(
    shouldRetryLower(sig({ finishReason: 'stop', textLen: 0, reasoningChars: 0 })) === false,
    "finish='stop' + 无推理 + 正文空 → false",
  );

  // 'length'：最硬的预算耗尽信号。注意「无推理」时仍判 true ——
  // provider 可能计费了推理却不透传 reasoning_content，此时 finish=length
  // 仍是「预算没了」的铁证，降档 + 翻倍正是对症的。
  ok(
    shouldRetryLower(sig({ finishReason: 'length', textLen: 0, reasoningChars: 0 })) === true,
    "finish='length' + 正文空 + 推理统计为 0 → true（推理可能不透传）",
  );
  ok(
    shouldRetryLower(sig({ finishReason: 'length', textLen: 2400, reasoningChars: 100 })) === false,
    "finish='length' 但有正文 → false",
  );
}

// ---------------------------------------------------------------- 回归：真实故障
console.log('\n用例 5 · 回归 —— 用户真实遇到的那一次');
{
  // 现场：推理 6750 字把 max_tokens 吃光，finish=length，正文一个字节没有。
  // 改之前：explain 只弹「试试提高 max_tokens」然后放弃 —— 而那是代码常量。
  // 改之后：这条判定必须为 true，让 explain 降档 + 翻倍预算自己救回来。
  const actual = { attempt: 1, textLen: 0, reasoningChars: 6750, finishReason: 'length' };
  ok(shouldRetryLower(actual) === true, '推理 6750 字吃光预算、正文为空 → 必须重试');
  ok(shouldRetryLower({ ...actual, attempt: 2 }) === false, '同一现场但已是第 2 次 → 停止');

  // 相邻的反例：正文只出来一点点也是「有正文」，不重试
  ok(
    shouldRetryLower({ ...actual, textLen: 12 }) === false,
    '同现场但挤出 12 字正文 → 不重试（有正文属于截断，交上层）',
  );
}

// ---------------------------------------------------------------- retryBudget
console.log('\n用例 6 · retryBudget 翻倍');
{
  ok(retryBudget(8192) === 16384, '解释类 8192 → 16384');
  ok(retryBudget(32768) === 65536, '生成类 32768 → 65536');
  ok(retryBudget(2048) === 4096, '提示词默认 2048 → 4096');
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
