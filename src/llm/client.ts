import { performance } from 'node:perf_hooks';

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    /** JSON Schema 对象 */
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    /** **原始 JSON 字符串**，不是解析后的对象 —— 解析交给上层 */
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /**
   * 消息正文。OpenAI 兼容协议里，带 tool_calls 的 assistant 消息 content 常为 null；
   * 某些实现不接受空串，所以这里允许缺省与 null。现有调用方照旧传 string，不受影响。
   */
  content?: string | null;
  /** assistant 消息用：模型要调的工具 */
  tool_calls?: ToolCall[];
  /** tool 消息用：这是对哪一次调用的回答 */
  tool_call_id?: string;
}

/** 一次请求的实测指标。由调用方持有，随流式过程被就地填充。 */
export interface Timing {
  /** 收到第一个字节（响应体开始）的时间 */
  firstByteMs: number | null;
  /** 收到第一段推理文本的时间（推理模型才有） */
  firstReasoningMs: number | null;
  /** 收到第一段正文的时间 —— 补全/解释类功能真正关心的数字 */
  firstContentMs: number | null;
  totalMs: number;
  chunks: number;
  /** 正文增量条数 */
  contentChunks: number;
  /** 正文累计字符数 */
  chars: number;
  /** 推理文本累计字符数（不计入 chars） */
  reasoningChars: number;
  httpStatus: number | null;
  /**
   * 服务端给的结束原因。
   * `stop` = 正常说完；`length` = token 用尽被截断（正文可能是空的，全被推理吃了）。
   */
  finishReason: string | null;
}

export function newTiming(): Timing {
  return {
    firstByteMs: null,
    firstReasoningMs: null,
    firstContentMs: null,
    totalMs: 0,
    chunks: 0,
    contentChunks: 0,
    chars: 0,
    reasoningChars: 0,
    httpStatus: null,
    finishReason: null,
  };
}

export interface ChatRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  /** 可用工具清单；不给就不带 tools 字段，行为与原来完全一致 */
  tools?: ToolDefinition[];
  /** 'auto' 或 'none'；不给就不带 tool_choice 字段 */
  toolChoice?: 'auto' | 'none';
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * OpenCode Go/Zen 要求的路由头 x-opencode-session，缺失会直接 400。
   * 其它 provider 会忽略这个头，所以非空就发。
   */
  sessionId?: string;
  /** 额外请求头，用于个别 provider 的特殊要求 */
  extraHeaders?: Record<string, string>;
  /**
   * 额外请求体字段。
   *
   * 推理链长度这类参数各家中台叫法不统一（reasoning_effort / thinking_budget /
   * enable_thinking …），写死一个名字等于赌它存在。所以这里只负责透传，
   * 由调用方决定发什么 —— 猜错时服务端回 400，调用方能自己看见并换名字。
   */
  extraBody?: Record<string, unknown>;
}

export class ChatError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'ChatError';
    this.httpStatus = httpStatus;
  }
}

/**
 * baseUrl 只写到 API 前缀（如 https://opencode.ai/zen/go/v1），这里统一补 /chat/completions。
 */
function endpointOf(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/chat/completions`;
}

interface DeltaShape {
  content?: string | null;
  reasoning_content?: string | null;
}

/**
 * 流式对话。产出**正文**增量；推理文本只计数不产出（对解释/方案是噪声）。
 * 取消：req.signal，或超时（req.timeoutMs，默认 20s）。
 */
export async function* streamChat(
  req: ChatRequest,
  timing: Timing = newTiming(),
): AsyncGenerator<string, void, unknown> {
  const started = performance.now();
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? 20000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages,
    stream: true,
  };
  if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
  if (req.temperature !== undefined) body['temperature'] = req.temperature;
  if (req.extraBody) Object.assign(body, req.extraBody);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Authorization: `Bearer ${req.apiKey}`,
    ...(req.extraHeaders ?? {}),
  };
  if (req.sessionId && req.sessionId.trim().length > 0) {
    headers['x-opencode-session'] = req.sessionId.trim();
  }

  const url = endpointOf(req.baseUrl);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    timing.totalMs = performance.now() - started;
    throw new ChatError(`无法连接 ${url} · ${describe(err)}`);
  }

  timing.httpStatus = res.status;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    timing.totalMs = performance.now() - started;
    throw new ChatError(
      `HTTP ${res.status}${detail ? ` · ${detail.slice(0, 400)}` : ''}`,
      res.status,
    );
  }
  if (!res.body) {
    timing.totalMs = performance.now() - started;
    throw new ChatError('响应没有可读 body');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (timing.firstByteMs === null) timing.firstByteMs = performance.now() - started;

      buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);

        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;

        const payload = line.slice('data:'.length).trim();
        if (payload === '[DONE]') return;

        let delta: DeltaShape = {};
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: DeltaShape; finish_reason?: string | null }>;
          };
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) timing.finishReason = choice.finish_reason;
          delta = choice?.delta ?? {};
        } catch {
          continue; // 半截行或非 JSON，跳过而不是整条失败
        }

        const reasoning = delta.reasoning_content ?? '';
        if (reasoning.length > 0) {
          timing.reasoningChars += reasoning.length;
          if (timing.firstReasoningMs === null) {
            timing.firstReasoningMs = performance.now() - started;
          }
        }

        const content = delta.content ?? '';
        if (content.length === 0) continue;

        timing.chunks += 1;
        timing.contentChunks += 1;
        timing.chars += content.length;
        if (timing.firstContentMs === null) {
          timing.firstContentMs = performance.now() - started;
        }
        yield content;
      }
    }
  } finally {
    timing.totalMs = performance.now() - started;
    try {
      reader.releaseLock();
    } catch {
      /* 已释放时忽略 */
    }
  }
}

export type ToolEvent =
  | { kind: 'content'; text: string }
  | { kind: 'tool_calls'; calls: ToolCall[] };

interface ToolCallDeltaShape {
  index?: number | null;
  id?: string | null;
  type?: string | null;
  function?: {
    name?: string | null;
    arguments?: string | null;
  } | null;
}

interface ToolDeltaShape {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCallDeltaShape[] | null;
}

interface AccumulatedToolCall {
  id: string;
  name: string;
  args: string;
}

/**
 * 流式对话（原生 tool calling 版）。正文增量立即产出；tool_calls 的 arguments
 * 分片按 index 累积，等流结束后一次性交出**原始 JSON 字符串**，这里不做解析。
 * 取消与超时语义同 streamChat。
 */
export async function* streamChatWithTools(
  req: ChatRequest,
  timing: Timing = newTiming(),
): AsyncGenerator<ToolEvent, void, unknown> {
  const started = performance.now();
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? 20000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages,
    stream: true,
  };
  if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
  if (req.temperature !== undefined) body['temperature'] = req.temperature;
  if (req.extraBody) Object.assign(body, req.extraBody);
  if (req.tools?.length) body['tools'] = req.tools;
  if (req.toolChoice) body['tool_choice'] = req.toolChoice;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Authorization: `Bearer ${req.apiKey}`,
    ...(req.extraHeaders ?? {}),
  };
  if (req.sessionId && req.sessionId.trim().length > 0) {
    headers['x-opencode-session'] = req.sessionId.trim();
  }

  const url = endpointOf(req.baseUrl);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    timing.totalMs = performance.now() - started;
    throw new ChatError(`无法连接 ${url} · ${describe(err)}`);
  }

  timing.httpStatus = res.status;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    timing.totalMs = performance.now() - started;
    throw new ChatError(
      `HTTP ${res.status}${detail ? ` · ${detail.slice(0, 400)}` : ''}`,
      res.status,
    );
  }
  if (!res.body) {
    timing.totalMs = performance.now() - started;
    throw new ChatError('响应没有可读 body');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const callsByIndex = new Map<number, AccumulatedToolCall>();

  try {
    readLoop: for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (timing.firstByteMs === null) timing.firstByteMs = performance.now() - started;

      buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);

        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;

        const payload = line.slice('data:'.length).trim();
        if (payload === '[DONE]') break readLoop;

        let delta: ToolDeltaShape = {};
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: ToolDeltaShape; finish_reason?: string | null }>;
          };
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) timing.finishReason = choice.finish_reason;
          delta = choice?.delta ?? {};
        } catch {
          continue; // 半截行或非 JSON，跳过而不是整条失败
        }

        const reasoning = delta.reasoning_content ?? '';
        if (reasoning.length > 0) {
          timing.reasoningChars += reasoning.length;
          if (timing.firstReasoningMs === null) {
            timing.firstReasoningMs = performance.now() - started;
          }
        }

        let hasToolFragment = false;
        const rawToolCalls = delta.tool_calls;
        if (Array.isArray(rawToolCalls)) {
          for (const part of rawToolCalls) {
            if (!part || typeof part.index !== 'number') continue;

            let call = callsByIndex.get(part.index);
            if (!call) {
              call = { id: '', name: '', args: '' };
              callsByIndex.set(part.index, call);
            }
            if (typeof part.id === 'string' && part.id.length > 0) call.id = part.id;

            const fn = part.function;
            if (fn) {
              if (typeof fn.name === 'string' && fn.name.length > 0) call.name = fn.name;
              if (typeof fn.arguments === 'string') call.args += fn.arguments;
            }
            hasToolFragment = true;
          }
        }

        const content = delta.content ?? '';
        if (content.length > 0) {
          timing.contentChunks += 1;
          timing.chars += content.length;
          if (timing.firstContentMs === null) {
            timing.firstContentMs = performance.now() - started;
          }
        }
        if (content.length > 0 || hasToolFragment) timing.chunks += 1;
        if (content.length > 0) yield { kind: 'content', text: content };
      }
    }

    if (callsByIndex.size > 0) {
      const calls: ToolCall[] = [...callsByIndex.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.args },
        }));
      yield { kind: 'tool_calls', calls };
    }
  } finally {
    timing.totalMs = performance.now() - started;
    try {
      reader.releaseLock();
    } catch {
      /* 已释放时忽略 */
    }
  }
}

export async function chat(
  req: ChatRequest,
  timing: Timing = newTiming(),
): Promise<{ text: string; timing: Timing }> {
  let text = '';
  for await (const delta of streamChat(req, timing)) text += delta;

  // 200 + 零内容：跨境链路上常见的「连接建好了、流却是空的」。
  // 不在这里拦住的话，上层只会看到「模型没有返回代码」，
  // 让人误以为是模型不肯写 —— 而真正的原因是一个字节都没传过来。
  if (text.length === 0 && timing.reasoningChars === 0) {
    throw new ChatError(
      `服务端返回 HTTP ${timing.httpStatus ?? '?'} 但没有任何内容` +
        `（${Math.round(timing.totalMs)} ms，finish=${timing.finishReason ?? '未给'}）`,
      timing.httpStatus ?? undefined,
    );
  }
  return { text, timing };
}

function describe(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  const message = err instanceof Error ? err.message : String(err);
  // DOMException 不是 Error 的子类，靠 instanceof 判断 name 会漏
  if (name === 'TimeoutError') return '请求超时';
  if (name === 'AbortError') return '已取消';
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error ? `${message}（${cause.message}）` : message;
}

/**
 * 把底层异常翻成**能照着做**的中文，供各命令的 catch 统一调用。
 *
 * 原生 `AbortSignal.timeout` 抛 DOMException（name=TimeoutError），消息是英文的
 * "The operation was aborted due to timeout" —— 用户看到这句既不知道等了多久，
 * 也不知道下一步该改哪个设置。
 */
export function describeFailure(err: unknown, timeoutMs: number): string {
  const name = (err as { name?: unknown } | null)?.name;
  const raw = err instanceof Error ? err.message : String(err);

  if (name === 'AbortError') return '已取消，文件没有改动';
  if (name === 'TimeoutError' || /aborted due to timeout|请求超时/i.test(raw)) {
    return (
      `请求超时（上限 ${Math.round(timeoutMs / 1000)} 秒）。模型没在时限内交稿 —— ` +
      '调大设置 tandem.provider.timeoutMs，或把 tandem.provider.fastModel 换成更快的模型再试'
    );
  }
  return raw;
}

