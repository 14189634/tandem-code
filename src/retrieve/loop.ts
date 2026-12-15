/**
 * 多轮检索循环：注入式纯逻辑层。
 *
 * 不碰 VS Code API、不碰具体工具实现、不碰网络 —— 调模型（call）与执行工具（exec）
 * 都由调用方注入，这样循环本身可以在 node 里用假函数测透。
 *
 * **不运行期 import 任何本地 .ts 文件**（只做 `import type`，会被擦除）。
 * 原因同 src/retrieve/format.ts：测试用 node 直跑 `.mts` 时必须带 `.ts` 扩展名，
 * 而 tsc Node16 解析禁止相对 import 带扩展名。为此下面自带了 budget / 参数解析 /
 * 耗尽提示的本地副本，语义与 format.ts 保持一致（smoke-retrieve.mts 钉住可见行为）。
 */
import type { ChatMessage } from '../llm/client';
import type { Budget, BudgetState, BudgetStop } from './format';

export interface ToolTurn {
  /** 模型这轮的正文 */
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
}

/** 调一次模型。messages 是**完整**历史（含 system / 追加的 assistant 与 tool 消息）。 */
export type CallFn = (messages: ChatMessage[], allowTools: boolean) => Promise<ToolTurn>;

export interface ToolOutput {
  /** 给模型看的工具结果文本 */
  text: string;
  /** 这次读了多少行（计入 maxLines 预算） */
  lines: number;
}

export type ExecFn = (name: string, args: Record<string, unknown>) => Promise<ToolOutput>;

export type TraceEvent =
  | { kind: 'round'; round: number; calls: Array<{ id: string; name: string; arguments: string }> }
  | { kind: 'tool'; round: number; id: string; name: string; lines: number }
  | { kind: 'bad_arguments'; round: number; id: string; name: string; error: string }
  | { kind: 'tool_failed'; round: number; id: string; name: string; error: string }
  | { kind: 'answered'; round: number }
  | { kind: 'budget'; stop: Exclude<BudgetStop, null>; round: number };

export interface LoopOptions {
  call: CallFn;
  exec: ExecFn;
  budget: Budget;
  /** system + user。循环会在内部追加，不修改传入的数组。 */
  initial: ChatMessage[];
  onTrace?: (e: TraceEvent) => void;
  /** 提前取消（用户按了停止） */
  signal?: AbortSignal;
  /** 可选时钟（毫秒），默认 Date.now。测试可注入以精确控制耗时。 */
  now?: () => number;
}

export interface LoopResult {
  /** 最终答案 */
  text: string;
  /** 实际调用模型的轮数（含预算耗尽后的强制作答那一轮） */
  rounds: number;
  linesRead: number;
  /** 以哪种预算耗尽而终止（正常回答则为 null） */
  stop: BudgetStop;
  trace: TraceEvent[];
}

// ---------------------------------------------------------------- 本地纯函数副本
// 运行期不能 import format.ts（见文件头），所以这三段与 format.ts 同语义地收在这里。
// 改动任何一处时，两边一起改；smoke-retrieve.mts 同时测 format 与 loop 路径。

function checkBudgetLocal(s: BudgetState, b: Budget): BudgetStop {
  if (s.round >= b.maxRounds) return 'rounds';
  if (s.linesRead >= b.maxLines) return 'lines';
  if (s.elapsedMs >= b.maxMs) return 'time';
  return null;
}

type ParsedLocal =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

function parseArgumentsLocal(raw: string): ParsedLocal {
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
      error: '参数必须是 JSON 对象（不是数组、null、字符串或数字）。请提供形如 {"path":"src/index.ts"} 的 JSON 对象。',
    };
  }

  return { ok: true, args: parsed as Record<string, unknown> };
}

const EXHAUSTED_BASE = '上下文预算已用尽，请基于现有信息回答。';

function exhaustedNoteLocal(stop: Exclude<BudgetStop, null>): string {
  switch (stop) {
    case 'rounds':
      return `${EXHAUSTED_BASE}（检索轮数已达上限，请立刻作答，不要再调用工具。）`;
    case 'lines':
      return `${EXHAUSTED_BASE}（可读取的行数已达上限，请立刻作答，不要再调用工具。）`;
    case 'time':
      return `${EXHAUSTED_BASE}（检索耗时已达上限，请立刻作答，不要再调用工具。）`;
  }
}

function cancelledError(): Error {
  const err = new Error('检索已取消：用户中止了本次检索');
  err.name = 'AbortError';
  return err;
}

// ---------------------------------------------------------------- 主循环

export async function runRetrievalLoop(opts: LoopOptions): Promise<LoopResult> {
  const { call, exec, budget } = opts;
  const now = opts.now ?? (() => Date.now());
  const startedAt = now();
  const messages: ChatMessage[] = opts.initial.slice();
  const trace: TraceEvent[] = [];

  const emit = (event: TraceEvent): void => {
    trace.push(event);
    opts.onTrace?.(event);
  };

  const checkCancelled = (): void => {
    if (opts.signal?.aborted) throw cancelledError();
  };

  let round = 0;
  let linesRead = 0;
  let stop: BudgetStop = null;

  const snapshot = (): BudgetState => ({
    round,
    linesRead,
    elapsedMs: Math.max(0, now() - startedAt),
  });

  // ---------- 阶段一：正常检索轮（模型可以要工具） ----------
  while (stop === null) {
    // 正常路径下「round 达到 maxRounds」由每个工具处理后的 checkBudget 捕获；
    // 这里覆盖 maxRounds <= 0 这种开局即超限的情况。
    if (round >= budget.maxRounds) {
      stop = 'rounds';
      emit({ kind: 'budget', stop: 'rounds', round });
      break;
    }

    checkCancelled();
    round += 1;
    // 传副本：每次 call 看到的是当时的完整历史快照，调用方改动它不影响循环内部。
    const turn = await call(messages.slice(), true);
    const calls = turn.toolCalls ?? [];
    emit({
      kind: 'round',
      round,
      calls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    });

    // 模型不再要工具 → 这轮正文就是最终答案。
    if (calls.length === 0) {
      emit({ kind: 'answered', round });
      return { text: turn.text, rounds: round, linesRead, stop: null, trace };
    }

    // 先把 assistant 的 tool_calls 消息放进历史 —— 后面的 tool 消息靠 tool_call_id 对应。
    messages.push({
      role: 'assistant',
      content: turn.text || null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: c.arguments },
      })),
    });

    // 按顺序处理；某个调用失败不中断整轮，继续下一个。
    for (const [index, toolCall] of calls.entries()) {
      checkCancelled();

      const parsed = parseArgumentsLocal(toolCall.arguments);
      if (!parsed.ok) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: `工具参数解析失败：${parsed.error} 请改正后重试。`,
        });
        emit({
          kind: 'bad_arguments',
          round,
          id: toolCall.id,
          name: toolCall.name,
          error: parsed.error,
        });
      } else {
        try {
          const output = await exec(toolCall.name, parsed.args);
          const rawLines = typeof output?.lines === 'number' ? output.lines : 0;
          const lines = Number.isFinite(rawLines) ? Math.max(0, rawLines) : 0;
          linesRead += lines;
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: typeof output?.text === 'string' ? output.text : '',
          });
          emit({ kind: 'tool', round, id: toolCall.id, name: toolCall.name, lines });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: `工具执行失败：${detail}`,
          });
          emit({ kind: 'tool_failed', round, id: toolCall.id, name: toolCall.name, error: detail });
        }
      }

      // 每处理完一个调用后检查预算；耗尽了就不执行本轮剩下的工具调用。
      const hit = checkBudgetLocal(snapshot(), budget);
      if (hit !== null) {
        stop = hit;
        emit({ kind: 'budget', stop: hit, round });
        // 本轮剩余调用不再执行，但仍为它们各补一条 tool 响应消息，保证历史满足
        // 「每个 tool_call_id 都有对应 tool 消息」的协议约束 —— 否则强制作答
        // 那一轮请求会被严格的 OpenAI 兼容实现直接拒掉。
        for (const skipped of calls.slice(index + 1)) {
          messages.push({
            role: 'tool',
            tool_call_id: skipped.id,
            content:
              `未执行：上下文预算已用尽（${hit}），该工具调用被跳过；` +
              '请基于现有信息直接作答。',
          });
        }
        break;
      }
    }
  }

  // ---------- 阶段二：预算耗尽 —— 追加提示，强制不带工具再问一次 ----------
  if (stop === null) {
    // 不可达：正常回答已在循环内 return；这里只为类型收窄。
    return { text: '', rounds: round, linesRead, stop: null, trace };
  }

  messages.push({ role: 'user', content: exhaustedNoteLocal(stop) });

  checkCancelled();
  round += 1;
  const finalTurn = await call(messages.slice(), false);
  // allowTools=false 下模型若仍回 toolCalls，一律忽略：不执行、不入历史。
  emit({ kind: 'round', round, calls: [] });
  emit({ kind: 'answered', round });

  return { text: finalTurn.text, rounds: round, linesRead, stop, trace };
}
