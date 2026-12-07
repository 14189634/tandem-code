import { performance } from 'node:perf_hooks';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 一次请求的实测指标。由调用方持有，随流式过程被就地填充。 */
export interface Timing {
  firstByteMs: number | null;
  firstTokenMs: number | null;
  totalMs: number;
  chunks: number;
  chars: number;
  httpStatus: number | null;
}

export function newTiming(): Timing {
  return {
    firstByteMs: null,
    firstTokenMs: null,
    totalMs: 0,
    chunks: 0,
    chars: 0,
    httpStatus: null,
  };
}

export interface ChatRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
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
 * baseUrl 只写到域名（或带 /v1 的兼容前缀），这里统一补 /chat/completions。
 * DeepSeek 同时接受 https://api.deepseek.com/chat/completions 与 .../v1/chat/completions。
 */
function endpointOf(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/chat/completions`;
}

/**
 * 流式对话。产出增量文本；同时把首字节 / 首 token / 总耗时等写入 timing。
 * 取消：通过 req.signal，或超时（req.timeoutMs，默认 20s）。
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

  const url = endpointOf(req.baseUrl);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${req.apiKey}`,
      },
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

        let delta = '';
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          delta = parsed.choices?.[0]?.delta?.content ?? '';
        } catch {
          continue; // 半截行或非 JSON，跳过而不是整条失败
        }
        if (delta.length === 0) continue;

        timing.chunks += 1;
        timing.chars += delta.length;
        if (timing.firstTokenMs === null) timing.firstTokenMs = performance.now() - started;
        yield delta;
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

export async function chat(
  req: ChatRequest,
  timing: Timing = newTiming(),
): Promise<{ text: string; timing: Timing }> {
  let text = '';
  for await (const delta of streamChat(req, timing)) text += delta;
  return { text, timing };
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') return '请求超时';
    if (err.name === 'AbortError') return '已取消';
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message}（${cause.message}）` : err.message;
  }
  return String(err);
}
