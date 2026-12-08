/**
 * 方案解析（M4）
 *
 * 为什么这是个独立模块、还写一堆单测：
 * 「让模型返回 JSON」是所有 LLM 应用里最脆的一环。它会包 markdown 围栏、
 * 会在前面写"好的，这是方案："、会把字段名换成 synonyms、会给 5 个方案。
 * 这一层要做的不是"严格要求模型"，而是**在模型不听话时也能拿到东西**。
 *
 * 策略：
 *  - 剥围栏 → 抠出最外层 JSON → 解析 → 逐项容错归一化
 *  - 认几个常见同义字段（summary/description、cost/tradeoff、code/snippet）
 *  - 结构不完整的项直接丢弃并计数，不因为一个坏项废掉整批
 *  - 全坏才返回 ok:false，并把原文交回去，让上层降级成"直接显示原文"
 */

export interface SuggestOption {
  title: string;
  summary: string;
  cost: string;
  risk: string;
  code: string;
  language?: string;
  recommended?: boolean;
}

export type ParseResult =
  | { ok: true; options: SuggestOption[]; ignored: number }
  | { ok: false; reason: string; raw: string };

/** 面板别太长 */
export const MAX_OPTIONS = 4;

export function parseOptions(raw: string): ParseResult {
  const text = raw.trim();
  if (text.length === 0) return { ok: false, reason: '模型没有返回内容', raw };

  const jsonText = sliceJson(stripFence(text));
  if (!jsonText) return { ok: false, reason: '回复里找不到 JSON', raw };

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      reason: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      raw,
    };
  }

  const list = toList(parsed);
  const options: SuggestOption[] = [];
  let ignored = 0;

  for (const item of list) {
    const opt = coerce(item);
    if (opt) options.push(opt);
    else ignored += 1;
  }

  if (options.length === 0) {
    return { ok: false, reason: `解析出 0 个可用方案（丢弃 ${ignored} 个结构不完整的）`, raw };
  }

  // 只允许一个推荐：多个标了推荐时只认第一个
  let seenRecommended = false;
  const normalized = options.map((o) => {
    if (!o.recommended) return o;
    if (seenRecommended) return { ...o, recommended: false };
    seenRecommended = true;
    return o;
  });

  return { ok: true, options: normalized.slice(0, MAX_OPTIONS), ignored };
}

// ---------------------------------------------------------------- 内部

function stripFence(s: string): string {
  const m = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/.exec(s);
  if (m && m[1]) return m[1];
  return s;
}

/**
 * 抠出最外层 JSON。
 * 先看 `[` 和 `{` 谁在前面 —— 直接 indexOf('{') 会在「外层是数组」时切错，
 * 截出 `{...}, {...}` 这种非法 JSON。
 */
export function sliceJson(s: string): string | undefined {
  const arrStart = s.indexOf('[');
  const objStart = s.indexOf('{');

  if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
    const end = s.lastIndexOf(']');
    if (end > arrStart) return s.slice(arrStart, end + 1);
  }
  if (objStart >= 0) {
    const end = s.lastIndexOf('}');
    if (end > objStart) return s.slice(objStart, end + 1);
  }
  return undefined;
}

function toList(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object' && parsed !== null) {
    const o = parsed as Record<string, unknown>;
    for (const key of ['options', 'plans', 'solutions', 'variants']) {
      const v = o[key];
      if (Array.isArray(v)) return v;
    }
    // 单个方案对象直接返回
    if ('title' in o || 'summary' in o) return [o];
  }
  return [];
}

function coerce(v: unknown): SuggestOption | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;

  const title = str(o.title) || str(o.name);
  const summary = str(o.summary) || str(o.description) || str(o.desc) || str(o.detail);
  if (!title || !summary) return undefined;

  const code = str(o.code) || str(o.snippet) || str(o.example) || str(o.patch);
  const language = str(o.language) || str(o.lang);

  return {
    title,
    summary,
    cost: str(o.cost) || str(o.tradeoff) || str(o.effort),
    risk: str(o.risk) || str(o.downside) || str(o.warning),
    code,
    ...(language ? { language } : {}),
    ...(o.recommended === true ? { recommended: true } : {}),
  };
}

function str(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** 给日志用：一行摘要 */
export function describeOptions(options: readonly SuggestOption[]): string {
  return options
    .map((o, i) => `${i + 1}. ${o.title}${o.recommended ? '（推荐）' : ''}${o.code ? ` · ${o.code.split('\n').length} 行` : ' · 无代码'}`)
    .join(' / ');
}
