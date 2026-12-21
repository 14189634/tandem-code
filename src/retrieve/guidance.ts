/**
 * 检索型回答的 system 指导段与面板 meta 格式化（v0.3）。
 *
 * **这个文件刻意不 import 任何本地 .ts 文件。**
 * 原因同 src/retrieve/format.ts：测试用 `node --no-warnings test/*.mts` 直跑，
 * 测试里的 import 必须带 `.ts` 扩展名；而 tsc 走 `module: Node16`，Node16
 * 解析禁止相对 import 带扩展名。被测试的这一层自包含，两条约束才不打架。
 * 这里只依赖 JS 自身，不 import 任何东西。
 */

/** 检索指导段的使用场景：解释类 / 方案类。 */
export type RetrievalUseKind = 'explain' | 'suggest';

const TOOL_SENTENCE =
  '你可以使用以下只读工具查看用户的工作区：' +
  'find_symbol（按名查找符号）、find_references（查找引用）、read_file（读取文件）、' +
  'grep（正则搜索）、list_files（列出文件）、get_diagnostics（读取语言诊断）。';

const COMMON_RULES = [
  '【检索工具使用说明】',
  TOOL_SENTENCE,
  '选中代码里出现、但本段没有定义的符号 / 类型 / 常量，或需要看调用方 / 实现时，先用工具查证再下结论，不要凭印象猜。',
  '引用代码或结论时给出处：相对路径:行（如 src/app.ts:42）。',
  '全程只读：不要修改任何文件、编辑器缓冲区，也不要执行命令。',
  '不需要查就直接按原格式回答——不要为了用工具而用工具。',
].join('\n');

const SUGGEST_JSON_RULE =
  '最终只输出那个 JSON：不要解释文字，不要 markdown 围栏，不要前后缀；查证完再给 JSON。';

/** 解释类（explainSelection / explainDiagnostic）追加在 system 后的指导段。 */
export const EXPLAIN_RETRIEVAL_GUIDANCE = COMMON_RULES;

/** 方案类（suggestOptions）追加在 system 后的指导段：额外锁死「最终只输出 JSON」。 */
export const SUGGEST_RETRIEVAL_GUIDANCE = `${COMMON_RULES}\n${SUGGEST_JSON_RULE}`;

/**
 * 把检索指导段拼到原 system 后面：原 system 在前，空行后接指导段。
 * 原 system 为空（或纯空白）时只返回指导段，不留一串空行。
 */
export function withRetrievalGuidance(system: string, kind: RetrievalUseKind): string {
  const guidance = kind === 'suggest' ? SUGGEST_RETRIEVAL_GUIDANCE : EXPLAIN_RETRIEVAL_GUIDANCE;
  if (system.trim().length === 0) return guidance;
  return `${system}\n\n${guidance}`;
}

/**
 * 面板 meta 的检索摘要，如 `检索 3 轮 · 12 行 · 5.2 s`。
 * 秒一位小数，取整口径与 runner.ts 的 secondsOf 一致（不足 0 按 0 算）。
 */
export function formatRetrievalMeta(rounds: number, linesRead: number, elapsedMs: number): string {
  const seconds = (Math.max(0, elapsedMs) / 1000).toFixed(1);
  return `检索 ${rounds} 轮 · ${linesRead} 行 · ${seconds} s`;
}
