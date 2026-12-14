/**
 * 降档重试的纯函数层。
 *
 * **这个文件刻意不 import 任何本地 .ts 文件。**
 *
 * 原因在两条互相打架的约束之间：
 *   - 测试用 `node --no-warnings test/*.mts` 直接跑（Node 起 .mts 要真实解析 import），
 *     所以测试里的 import 必须带 `.ts` 扩展名；
 *   - 而 tsc 走 `module: Node16`，Node16 解析**禁止**相对 import 带扩展名。
 *
 * 两者不可能同时满足，除非被测试的那一层自包含。所以判定逻辑全部收在这里：
 * 只依赖 JS 自身，不 import 任何东西。上层（explain / generate / batch / suggest）
 * 各自把 chat() 的结果喂给 shouldRetryLower，再按 nextEffort 往下走。
 *
 * 背景（这是它存在的理由）：deepseek-v4.1-flash 的 `reasoning` 与正文 `content`
 * **共享同一个 max_tokens 预算**。预算被推理吃光时，响应是
 * `finish_reason: "length"` + 正文 0 字 + 推理一大堆 —— 用户看到的是
 * 「模型没有返回内容」。降一档 effort 再翻倍预算，通常一次就够。
 */

/** 端点认的推理档位。`undefined` = 请求里根本不发 reasoning_effort 字段。 */
export type Effort = 'low' | 'high' | 'max';

/**
 * 降一档：max → high → low → undefined（undefined = 不发 effort 字段）。
 *
 * `undefined` 的下一档还是 `undefined` —— 到这就没得降了，
 * 调用方应当停止重试（配合 shouldRetryLower 的 attempt 硬上限）。
 */
export function nextEffort(effort: Effort | undefined): Effort | undefined {
  switch (effort) {
    case 'max':
      return 'high';
    case 'high':
      return 'low';
    case 'low':
      return undefined;
    default:
      return undefined;
  }
}

export interface RetrySignals {
  /** 正文长度（trim 后）。注意是**正文**，不含推理文本。 */
  textLen: number;
  /** 推理字符数。 */
  reasoningChars: number;
  /** 服务端给的 finish_reason；可能是 null（没给）。 */
  finishReason: string | null;
  /** 已尝试次数，1 = 首次。 */
  attempt: number;
}

/**
 * 是否值得降档重试一次。
 *
 * 判定按下面的顺序**首命中即返回**（顺序本身是语义的一部分：
 * `finishReason === 'length'` 在「连推理都没有」之前判，见下面注释）。
 */
export function shouldRetryLower(s: RetrySignals): boolean {
  // ① 硬上限：最多两次请求。第二次还空，问题多半不在预算上，
  //    再降档只是让用户多等一轮。
  if (s.attempt >= 2) return false;

  // ② 有正文就收手。
  //    截断（finish=length）但正文非空属于「内容拿到了、尾巴丢了」，
  //    降档重试会更慢而且大概率更短 —— 交给上层的截断处理。
  if (s.textLen > 0) return false;

  // ③ 预算被吃光的强信号：服务端明说 length 却一个字正文都没有。
  //    注意这条排在 ④ 之前是刻意的 —— 推理可能被 provider 计费但不透传
  //    （reasoningChars 统计到 0），此时 finish=length 仍是「预算没了」的铁证，
  //    降档 + 翻倍预算正是对症的。
  if (s.finishReason === 'length') return true;

  // ④ 只推理没正文：推理确实吃掉了预算。
  if (s.reasoningChars > 0) return true;

  // ⑤ 正文空、推理也空、finish 也不是 length —— 一个字节都没传过来。
  //    这不是预算问题（多半是链路/鉴权/空流），重试解决不了。
  return false;
}

/**
 * 降档重试时的 max_tokens 预算。
 *
 * 为什么是翻倍而不是写死一个数：各路径的基准预算不同（解释类 2048–8192，
 * 生成类 32768），而定值会把小请求放大太多、又把大请求压小。
 * 翻倍在任何基准下都表达同一件事：给正文留出跟推理等量的空间。
 */
export function retryBudget(current: number): number {
  return current * 2;
}
