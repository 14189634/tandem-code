/**
 * 多轮检索循环的纯函数层：预算判定、行截断、工具参数解析、预算耗尽提示。
 *
 * **这个文件刻意不 import 任何本地 .ts 文件。**
 *
 * 原因同 src/llm/retry.ts：测试用 `node --no-warnings test/*.mts` 直跑，
 * 测试里的 import 必须带 `.ts` 扩展名；而 tsc 走 `module: Node16`，Node16
 * 解析禁止相对 import 带扩展名。两条约束不可能同时满足，除非被测试的这一层自包含。
 * 这里只依赖 JS 自身，不 import 任何东西。
 */

/** 检索循环的三项上限。 */
export interface Budget {
  /** 最多允许的带工具检索轮数（默认 8） */
  maxRounds: number;
  /** 累计最多读多少行（默认 3000） */
  maxLines: number;
  /** 整个循环最多耗时多少毫秒（默认 60000） */
  maxMs: number;
}

export const DEFAULT_BUDGET: Budget = {
  maxRounds: 8,
  maxLines: 3000,
  maxMs: 60000,
};

export interface BudgetState {
  /** 已进行的轮数 */
  round: number;
  /** 累计读到的行数 */
  linesRead: number;
  /** 已经过的毫秒数 */
  elapsedMs: number;
}

export type BudgetStop = 'rounds' | 'lines' | 'time' | null;

/**
 * 返回最先命中的上限原因；都未命中返回 null。
 *
 * 判定顺序固定为 rounds → lines → time（顺序本身是语义的一部分：多项同时
 * 命中时统一归到顺序靠前的那一项，测试钉死了这个顺序）。任一项**达到或
 * 超过**阈值即算耗尽；round 达到 maxRounds 即停止。
 */
export function checkBudget(s: BudgetState, b: Budget): BudgetStop {
  if (s.round >= b.maxRounds) return 'rounds';
  if (s.linesRead >= b.maxLines) return 'lines';
  if (s.elapsedMs >= b.maxMs) return 'time';
  return null;
}

/**
 * 截断文本到至多 maxLines 行；超了在末尾追加一行标注（含原始行数）。
 *
 * `lines` 是**截断后实际保留的行数**（空串算 0 行），不含标注行。
 * 未超时不改动原文（CRLF 等原样保留）。
 */
export function truncateLines(
  text: string,
  maxLines: number,
): { text: string; lines: number; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxLines));
  if (text.length === 0) return { text: '', lines: 0, truncated: false };

  const parts = text.split(/\r?\n/);
  const total = parts.length;
  if (total <= limit) return { text, lines: total, truncated: false };

  const kept = parts.slice(0, limit);
  const note = `[已截断：原 ${total} 行，已截断到 ${limit} 行]`;
  const body = kept.length > 0 ? kept.join('\n') : '';
  return {
    text: body.length > 0 ? `${body}\n${note}` : note,
    lines: kept.length,
    truncated: true,
  };
}

export type ParsedArgs =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

function describeJsonValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return '数组';
  switch (typeof v) {
    case 'string':
      return '字符串';
    case 'number':
      return '数字';
    case 'boolean':
      return '布尔值';
    default:
      return typeof v;
  }
}

/**
 * 解析模型给的 arguments 字符串。空串 / 纯空白视为 "{}"。
 *
 * 解析结果必须是**普通对象**（不是数组、不是 null、不是字符串/数字）——
 * 模型经常把参数写成 `[]` 或裸字符串，这些一律判失败并给能照着做的中文提示。
 */
export function parseToolArguments(raw: string): ParsedArgs {
  const source = typeof raw === 'string' ? raw.trim() : '';
  if (source.length === 0) return { ok: true, args: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `参数不是合法的 JSON（${detail}）。请提供形如 {"path":"src/index.ts"} 的 JSON 对象。`,
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `参数必须是 JSON 对象，收到的是${describeJsonValue(parsed)}。请提供形如 {"path":"src/index.ts"} 的 JSON 对象。`,
    };
  }

  return { ok: true, args: parsed as Record<string, unknown> };
}

const EXHAUSTED_BASE = '上下文预算已用尽，请基于现有信息回答。';

/**
 * 预算用尽时追加给模型的那句话。统一从这里取，不要在循环里另写一份。
 * rounds / lines / time 三种 stop 给出略不同的提示，但都要求立刻作答、不要再调工具。
 */
export function exhaustedNote(stop: BudgetStop): string {
  switch (stop) {
    case 'rounds':
      return `${EXHAUSTED_BASE}（检索轮数已达上限，请立刻作答，不要再调用工具。）`;
    case 'lines':
      return `${EXHAUSTED_BASE}（可读取的行数已达上限，请立刻作答，不要再调用工具。）`;
    case 'time':
      return `${EXHAUSTED_BASE}（检索耗时已达上限，请立刻作答，不要再调用工具。）`;
    default:
      return `${EXHAUSTED_BASE}请立刻作答，不要再调用工具。`;
  }
}
