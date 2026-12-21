/**
 * 检索循环的模型接入层：把 retrieve/loop.ts 的注入式循环接上真模型
 * （config.ts 的 provider 配置 + streamChatWithTools）与真工具（tools.ts）。
 *
 * 只读：这里没有改文件、改 buffer、执行命令的调用。
 *
 * 轨迹打印（「读可见」的落地）：每一轮调了哪些工具、参数摘要、每个工具的
 * 返回行数、本轮耗时都写进 OutputChannel；结束时给一行总结。异常也有总结行。
 */

import * as vscode from 'vscode';
import { effortOf, MIN_TIMEOUT_MS, resolveProvider } from '../config';
import { ChatError, newTiming, streamChatWithTools } from '../llm/client';
import type { ChatMessage, ChatRequest, Timing } from '../llm/client';
import { nextEffort, retryBudget, shouldRetryLower } from '../llm/retry';
import type { Effort } from '../llm/retry';
import { DEFAULT_BUDGET } from './format';
import type { Budget, BudgetStop } from './format';
import { runRetrievalLoop } from './loop';
import type { CallFn, ExecFn, TraceEvent, ToolTurn } from './loop';
import { summarizeToolCall, TOOL_DEFINITIONS } from './toolspec';
import { executeTool } from './tools';

/** 默认 system 提示词：明确只读边界、要求查证后再答、引用给文件:行。 */
export const DEFAULT_SYSTEM_PROMPT = [
  '你是一个只读的代码检索助手，可以使用工具查看用户的工作区：查找符号、查找引用、读取文件、正则搜索、列出文件、读取语言诊断。',
  '规则：',
  '1. 你只能读，不能修改任何文件、不能改编辑器缓冲区、不能执行命令。',
  '2. 先用工具查证，再回答；不要凭印象编造文件内容或行号。',
  '3. 引用代码或结论时给出处：相对路径:行（如 src/app.ts:42）。',
  '4. 不确定就明确说不确定，并说明还缺什么信息；工具报错或结果标了“不完整”时如实转告。',
  '5. 用中文回答，结论先行，简洁。',
].join('\n');

export interface RetrieveRunOptions {
  question: string;
  /** system 提示词（调用方给，或使用 DEFAULT_SYSTEM_PROMPT） */
  system?: string;
  /** 预算；默认 DEFAULT_BUDGET（8 轮 / 3000 行 / 60 秒） */
  budget?: Budget;
  /** 首轮 max_tokens；省略时 8192（降档重试仍按 retryBudget 翻倍） */
  maxTokens?: number;
  output: vscode.OutputChannel;
  signal?: AbortSignal;
}

export interface RetrieveRunResult {
  text: string;
  stop: BudgetStop;
  rounds: number;
  linesRead: number;
  trace: TraceEvent[];
  elapsedMs: number;
}

interface PendingRound {
  round: number;
  calls: Array<{ name: string; arguments: string }>;
  /** 本轮模型调用耗时（毫秒） */
  callMs: number;
  /** 收到 round 事件（模型已返回）的时刻，用于量工具阶段耗时 */
  afterCallAt: number;
  /** 已收到的工具结果事件数（tool / bad_arguments / tool_failed） */
  toolEvents: number;
}

function budgetLabel(stop: Exclude<BudgetStop, null>): string {
  switch (stop) {
    case 'rounds':
      return '轮数';
    case 'lines':
      return '行数';
    case 'time':
      return '耗时';
  }
}

function secondsOf(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(1);
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || /已取消|aborted/i.test(err.message);
}

/** 从工具参数 JSON 里摘 path，用于统计「涉及几个文件」 */
function collectFilePath(name: string, rawArguments: string, into: Set<string>): void {
  if (name !== 'read_file' && name !== 'find_references' && name !== 'get_diagnostics') return;
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const p = (parsed as Record<string, unknown>)['path'];
      if (typeof p === 'string' && p.trim().length > 0) into.add(p.trim().replace(/\\/g, '/'));
    }
  } catch {
    // 参数不是合法 JSON 时不计入文件数；循环那层会把它转成 bad_arguments
  }
}

export async function runRetrieve(
  ctx: vscode.ExtensionContext,
  opts: RetrieveRunOptions,
): Promise<RetrieveRunResult> {
  const output = opts.output;
  const question = opts.question.trim();
  if (question.length === 0) {
    throw new Error('问题为空：请提供要检索的问题');
  }

  const resolved = await resolveProvider(ctx);
  if (!resolved.ok) {
    throw new Error(`未配置可用的模型：${resolved.reason}`);
  }
  const config = resolved.config;
  const budget = opts.budget ?? DEFAULT_BUDGET;
  const startedAt = Date.now();

  // ---- call：streamChatWithTools → ToolTurn
  // 端点 reasoning 与正文 content 共享同一个 max_tokens：预算被推理吃光时，
  // 响应是 finish_reason='length' + 正文 0 字 + 没有 tool_calls，模型这一轮
  // 等于什么都没产出。这里与 understand/explain 的 callModel 同款：
  // 降一档 effort、翻倍预算，最多两次尝试（由 shouldRetryLower 硬上限保证）。
  let lastCallMs = 0;
  let timing: Timing = newTiming();
  const call: CallFn = async (messages, allowTools) => {
    // t0 放在整个 call 的开头：lastCallMs 是这一轮调模型的墙钟，两次尝试合计。
    const t0 = Date.now();
    let effort: Effort | undefined = effortOf(config.thinkingBudget);
    let maxTokens = opts.maxTokens ?? 8192;
    let attempt = 1;

    const requestOnce = async (
      effortForRequest: Effort | undefined,
      budgetTokens: number,
    ): Promise<ToolTurn> => {
      const req: ChatRequest = {
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        sessionId: config.sessionId,
        model: config.fastModel,
        messages,
        maxTokens: budgetTokens,
        temperature: 0.2,
        timeoutMs: Math.max(config.timeoutMs, MIN_TIMEOUT_MS),
        extraBody: effortForRequest ? { reasoning_effort: effortForRequest } : undefined,
        tools: allowTools ? TOOL_DEFINITIONS : undefined,
        toolChoice: allowTools ? 'auto' : undefined,
        signal: opts.signal,
      };

      // 每次尝试换一份 timing：重试期间 timing 始终是最后一次尝试的。
      timing = newTiming();
      let text = '';
      let toolCalls: ToolTurn['toolCalls'] = [];
      for await (const ev of streamChatWithTools(req, timing)) {
        if (ev.kind === 'content') {
          text += ev.text;
          continue;
        }
        toolCalls = ev.calls.map((c) => ({
          id: c.id,
          name: c.function.name,
          arguments: c.function.arguments,
        }));
      }
      return { text, toolCalls };
    };

    let turn = await requestOnce(effort, maxTokens);
    // 最多两次请求，由 shouldRetryLower 的 attempt >= 2 硬上限保证环路必然终止。
    for (;;) {
      const textLen = turn.text.trim().length;
      // 每次尝试都留痕：用户能看出是推理吃光了预算，还是链路什么都没给。
      output.appendLine(
        `[retrieve] 第 ${attempt} 次尝试 · effort=${effort ?? '未发'} · max_tokens=${maxTokens} · ` +
          `正文 ${textLen} 字 · 工具 ${turn.toolCalls.length} 个 · 推理 ${timing.reasoningChars} 字 · ` +
          `finish=${timing.finishReason ?? '未给'} · HTTP ${timing.httpStatus ?? '?'} · ` +
          `${Math.round(timing.totalMs)} ms`,
      );

      // 触发条件：这一轮「什么产出都没有」——正文空 && 无 tool_calls。
      // 有 tool_calls 就是正常的一轮（模型明确说了要调什么工具），一定不重试。
      const emptyTurn = textLen === 0 && turn.toolCalls.length === 0;
      if (!emptyTurn) break;

      // textLen 传「正文 + 工具调用数」：shouldRetryLower 的「有产出就收手」
      // 分支因此同时覆盖正文非空与 tool_calls 非空，「零产出」用一个量表达。
      // 上面的 emptyTurn 已显式判过两件事，这里再兜一道（判定只信 retry.ts 一份）。
      const retryable = shouldRetryLower({
        textLen: textLen + turn.toolCalls.length,
        reasoningChars: timing.reasoningChars,
        finishReason: timing.finishReason,
        attempt,
      });
      if (!retryable) break;

      const lowered = nextEffort(effort);
      const widened = retryBudget(maxTokens);
      output.appendLine(
        `[retrieve] 预算被推理吃光 —— 降档重试：effort ${effort ?? '未发'} → ${lowered ?? '未发'}，` +
          `max_tokens ${maxTokens} → ${widened}`,
      );
      effort = lowered;
      maxTokens = widened;
      attempt += 1;
      turn = await requestOnce(effort, maxTokens);
    }

    // 尝试结束仍无正文、无工具调用：先按实际尝试次数留一行日志。
    // 若连推理文本都是 0 字，说明服务端 200 但整条流是空的 —— 与 chat()
    // 同一口径抛 ChatError，别再让上层误诊为「推理吃光预算」。
    if (turn.text.trim().length === 0 && turn.toolCalls.length === 0) {
      output.appendLine(
        `[retrieve] ${attempt} 次尝试都没拿到正文，推理 ${timing.reasoningChars} 字，finish=${timing.finishReason ?? '未给'}`,
      );
      if (timing.reasoningChars === 0) {
        throw new ChatError(
          `服务端返回 HTTP ${timing.httpStatus ?? '?'} 但没有任何内容` +
            `（${Math.round(timing.totalMs)} ms，finish=${timing.finishReason ?? '未给'}）`,
          timing.httpStatus ?? undefined,
        );
      }
    }

    lastCallMs = Date.now() - t0;
    return turn;
  };

  // ---- exec：直接调用 executeTool，异常让它冒出去（循环会 catch 并转成 tool 消息）
  const exec: ExecFn = (name, args) => executeTool(name, args, { output, signal: opts.signal });

  // ---- 轨迹打印状态
  let pending: PendingRound | null = null;
  let roundsSeen = 0;
  let linesTotal = 0;
  const touchedFiles = new Set<string>();

  const flushRound = (): void => {
    if (!pending) return;
    const p = pending;
    pending = null;
    const totalMs = p.callMs + Math.max(0, Date.now() - p.afterCallAt);
    const callsText =
      p.calls.length > 0
        ? p.calls.map((c) => summarizeToolCall(c.name, c.arguments)).join(', ')
        : '直接作答';
    output.appendLine(`[retrieve] 第 ${p.round} 轮 → ${callsText} · ${secondsOf(totalMs)} s`);
  };

  const advanceToolEvents = (): void => {
    if (!pending) return;
    pending.toolEvents += 1;
    if (pending.toolEvents >= pending.calls.length) flushRound();
  };

  const onTrace = (e: TraceEvent): void => {
    switch (e.kind) {
      case 'round':
        flushRound();
        roundsSeen = Math.max(roundsSeen, e.round);
        pending = {
          round: e.round,
          calls: e.calls.map((c) => ({ name: c.name, arguments: c.arguments })),
          callMs: lastCallMs,
          afterCallAt: Date.now(),
          toolEvents: 0,
        };
        for (const c of e.calls) collectFilePath(c.name, c.arguments, touchedFiles);
        break;
      case 'tool':
        linesTotal += e.lines;
        output.appendLine(`[retrieve]    · ${e.name} → ${e.lines} 行`);
        advanceToolEvents();
        break;
      case 'bad_arguments':
        output.appendLine(`[retrieve]    ! ${e.name} 参数解析失败：${e.error}`);
        advanceToolEvents();
        break;
      case 'tool_failed':
        output.appendLine(`[retrieve]    ! ${e.name} 失败：${e.error}`);
        advanceToolEvents();
        break;
      case 'answered':
        flushRound();
        break;
      case 'budget':
        flushRound();
        output.appendLine(
          `[retrieve] 预算耗尽（${budgetLabel(e.stop)}）· 第 ${e.round} 轮 · 接下来强制收尾作答`,
        );
        break;
    }
  };

  const system = opts.system ?? DEFAULT_SYSTEM_PROMPT;
  const initial: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: question },
  ];

  try {
    const result = await runRetrievalLoop({
      call,
      exec,
      budget,
      initial,
      onTrace,
      signal: opts.signal,
    });
    flushRound();
    const elapsedMs = Date.now() - startedAt;
    const stopText = result.stop ? ` · 预算耗尽（${budgetLabel(result.stop)}）` : '';
    output.appendLine(
      `[retrieve] 完成 · ${result.rounds} 轮 · ${touchedFiles.size} 个文件 · ${result.linesRead} 行 · ${secondsOf(elapsedMs)} s${stopText}`,
    );
    return {
      text: result.text,
      stop: result.stop,
      rounds: result.rounds,
      linesRead: result.linesRead,
      trace: result.trace,
      elapsedMs,
    };
  } catch (err) {
    flushRound();
    const elapsedMs = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    const cancelled = isAbortError(err) || opts.signal?.aborted === true;
    output.appendLine(
      `[retrieve] ${cancelled ? '已取消' : '失败'} · ${roundsSeen} 轮 · ${linesTotal} 行 · ${secondsOf(elapsedMs)} s · ${msg}`,
    );
    throw err;
  }
}
