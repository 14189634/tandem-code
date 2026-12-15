/**
 * 多轮检索循环纯逻辑冒烟测试：src/retrieve/format.ts + src/retrieve/loop.ts。
 * 纯 node 直跑，不依赖 VS Code、不联网、不碰文件；模型与工具都用假函数注入。
 *
 * 跑法：node --no-warnings test/smoke-retrieve.mts
 *
 * 为什么带 `.ts` 扩展名：Node 起 .mts 时会真实解析 import，必须带扩展名；
 * 而被测的 format.ts / loop.ts 运行期不 import 本地 .ts（见各自文件头注释），
 * 这样 tsc `module: Node16` 禁止相对 import 带扩展名的问题才不会撞上。
 */

import {
  DEFAULT_BUDGET,
  checkBudget,
  truncateLines,
  parseToolArguments,
  exhaustedNote,
  type Budget,
  type BudgetState,
} from '../src/retrieve/format.ts';
import { runRetrievalLoop, type LoopOptions, type ToolTurn, type TraceEvent } from '../src/retrieve/loop.ts';
import type { ChatMessage } from '../src/llm/client.ts';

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

const J = (v: unknown): string => JSON.stringify(v) ?? 'undefined';

// ---------------------------------------------------------------- 假桩
interface CallRec {
  messages: ChatMessage[];
  allowTools: boolean;
}
interface ExecRec {
  name: string;
  args: Record<string, unknown>;
}

type TurnFn = (
  messages: ChatMessage[],
  allowTools: boolean,
  n: number,
) => ToolTurn | Promise<ToolTurn>;
type ExecImpl = (
  name: string,
  args: Record<string, unknown>,
  n: number,
) => { text: string; lines: number } | Promise<{ text: string; lines: number }>;

function turn(text: string, toolCalls: ToolTurn['toolCalls'] = []): ToolTurn {
  return { text, toolCalls };
}
function tc(id: string, name: string, args: string): ToolTurn['toolCalls'][number] {
  return { id, name, arguments: args };
}

function harness(turns: TurnFn, execImpl: ExecImpl) {
  const callRecs: CallRec[] = [];
  const execRecs: ExecRec[] = [];
  const traceCb: TraceEvent[] = [];
  const opts: LoopOptions = {
    call: async (messages, allowTools) => {
      callRecs.push({ messages, allowTools });
      const n = callRecs.length;
      return turns(messages, allowTools, n);
    },
    exec: async (name, args) => {
      execRecs.push({ name, args });
      return execImpl(name, args, execRecs.length);
    },
    budget: { maxRounds: 8, maxLines: 3000, maxMs: 60000 },
    initial: [
      { role: 'system', content: '你是一个代码解释助手' },
      { role: 'user', content: '这个函数做什么？' },
    ],
    onTrace: (e) => traceCb.push(e),
  };
  return { opts, callRecs, execRecs, traceCb };
}

// ================================================================ format.ts
console.log('\n用例 1 · checkBudget：三种 stop、边界与判定顺序');
{
  const B: Budget = { maxRounds: 8, maxLines: 3000, maxMs: 60000 };
  const mid: BudgetState = { round: 1, linesRead: 10, elapsedMs: 100 };

  ok(
    DEFAULT_BUDGET.maxRounds === 8 && DEFAULT_BUDGET.maxLines === 3000 && DEFAULT_BUDGET.maxMs === 60000,
    'DEFAULT_BUDGET 默认 8 轮 / 3000 行 / 60000 ms',
    DEFAULT_BUDGET,
  );
  ok(checkBudget(mid, B) === null, '都没到上限 → null');

  ok(checkBudget({ round: 8, linesRead: 0, elapsedMs: 0 }, B) === 'rounds', 'round 恰好等于 maxRounds → rounds');
  ok(checkBudget({ round: 9, linesRead: 0, elapsedMs: 0 }, B) === 'rounds', 'round 超过 maxRounds → rounds');
  ok(checkBudget({ round: 7, linesRead: 0, elapsedMs: 0 }, B) === null, 'round = maxRounds-1 → null');

  ok(checkBudget({ round: 0, linesRead: 3000, elapsedMs: 0 }, B) === 'lines', 'lines 恰好等于 maxLines → lines');
  ok(checkBudget({ round: 0, linesRead: 3001, elapsedMs: 0 }, B) === 'lines', 'lines 超过 maxLines → lines');
  ok(checkBudget({ round: 0, linesRead: 2999, elapsedMs: 0 }, B) === null, 'lines = maxLines-1 → null');

  ok(checkBudget({ round: 0, linesRead: 0, elapsedMs: 60000 }, B) === 'time', 'elapsed 恰好等于 maxMs → time');
  ok(checkBudget({ round: 0, linesRead: 0, elapsedMs: 60001 }, B) === 'time', 'elapsed 超过 maxMs → time');
  ok(checkBudget({ round: 0, linesRead: 0, elapsedMs: 59999 }, B) === null, 'elapsed = maxMs-1 → null');

  ok(
    checkBudget({ round: 8, linesRead: 3000, elapsedMs: 60000 }, B) === 'rounds',
    '三项同时命中 → 按 rounds → lines → time 取 rounds',
  );
  ok(
    checkBudget({ round: 1, linesRead: 3000, elapsedMs: 60000 }, B) === 'lines',
    'lines 与 time 同时命中 → 取 lines',
  );
}

console.log('\n用例 2 · truncateLines：未超 / 截断 / 空串 / 标注');
{
  const t1 = truncateLines('a\nb\nc', 5);
  ok(t1.text === 'a\nb\nc' && t1.lines === 3 && t1.truncated === false, '未超：原文不变、lines=3、truncated=false', t1);

  const t2 = truncateLines('a\nb\nc', 3);
  ok(t2.truncated === false && t2.lines === 3 && t2.text === 'a\nb\nc', '恰好等于 maxLines：不算截断');

  const t3 = truncateLines('l1\nl2\nl3\nl4\nl5', 2);
  ok(t3.truncated === true, '超了：truncated=true');
  ok(t3.lines === 2, 'lines 是保留行数=2', t3);
  ok(t3.text.startsWith('l1\nl2\n'), '保留前 2 行', t3.text);
  ok(t3.text.includes('原 5 行') && t3.text.includes('已截断到 2 行'), '标注含「原 5 行，已截断到 2 行」', t3.text);
  ok(!t3.text.includes('l3'), '被截掉的行不在输出里', t3.text);

  const t4 = truncateLines('', 10);
  ok(t4.text === '' && t4.lines === 0 && t4.truncated === false, '空串 → 0 行、不截断', t4);

  const t5 = truncateLines('x\ny', 0);
  ok(
    t5.truncated === true && t5.lines === 0 && t5.text.includes('原 2 行') && t5.text.includes('已截断到 0 行'),
    'maxLines=0：保留 0 行、只留标注',
    t5,
  );

  const t6 = truncateLines('a\r\nb\r\nc\nd', 2);
  ok(t6.truncated === true && t6.lines === 2 && t6.text.includes('原 4 行'), 'CRLF 文本行数按换行计', t6);
}

console.log('\n用例 3 · parseToolArguments：正常 / 空 / 非法 / 非对象');
{
  const p1 = parseToolArguments('{"path":"src/a.ts","limit":10}');
  ok(p1.ok === true && p1.args.path === 'src/a.ts' && p1.args.limit === 10, '正常 JSON 对象 → ok，字段可读');

  const p2 = parseToolArguments('');
  ok(p2.ok === true && J(p2.args) === '{}', '空串 → ok，args={}');

  const p3 = parseToolArguments('  \n\t  ');
  ok(p3.ok === true && J(p3.args) === '{}', '纯空白 → ok，args={}');

  const p4 = parseToolArguments('{"a":');
  ok(p4.ok === false && typeof p4.error === 'string' && p4.error.length > 0, '非法 JSON → ok:false 且 error 非空', p4);
  ok(p4.ok === false && p4.error.includes('JSON') && p4.error.includes('对象'), '非法 JSON 的 error 给出可照做的中文提示', p4);

  const p5 = parseToolArguments('[1,2,3]');
  ok(p5.ok === false && p5.error.length > 0, '数组 → ok:false', p5);
  ok(p5.ok === false && p5.error.includes('对象'), '数组的 error 指明要对象', p5);

  const p6 = parseToolArguments('null');
  ok(p6.ok === false, 'null → ok:false', p6);

  const p7 = parseToolArguments('42');
  ok(p7.ok === false, '纯数字 → ok:false', p7);

  const p8 = parseToolArguments('"hello"');
  ok(p8.ok === false, '纯字符串 → ok:false', p8);

  const p9 = parseToolArguments('true');
  ok(p9.ok === false, '布尔值 → ok:false', p9);

  const p10 = parseToolArguments('{"nested":{"arr":[1,2]},"ok":true}');
  const nestedOk =
    p10.ok === true &&
    typeof p10.args.nested === 'object' &&
    J(p10.args.nested) === '{"arr":[1,2]}' &&
    p10.args.ok === true;
  ok(nestedOk === true, '嵌套对象原样保留');
}

console.log('\n用例 4 · exhaustedNote：三种 stop 都有可用的中文提示');
{
  const nR = exhaustedNote('rounds');
  ok(nR.length > 0 && /[\u4e00-\u9fa5]/.test(nR), 'rounds 提示为非空中文', nR);
  ok(
    nR.includes('上下文预算已用尽，请基于现有信息回答。') && nR.includes('立刻作答') && nR.includes('不要再调用工具'),
    'rounds 提示含统一文案并要求立刻作答、不要再调用工具',
    nR,
  );

  const nL = exhaustedNote('lines');
  ok(
    nL.includes('上下文预算已用尽，请基于现有信息回答。') && nL.includes('立刻作答') && nL.includes('不要再调用工具'),
    'lines 提示含统一文案并要求立刻作答、不要再调用工具',
    nL,
  );

  const nT = exhaustedNote('time');
  ok(
    nT.includes('上下文预算已用尽，请基于现有信息回答。') && nT.includes('立刻作答') && nT.includes('不要再调用工具'),
    'time 提示含统一文案并要求立刻作答、不要再调用工具',
    nT,
  );

  ok(nR !== nL && nL !== nT && nR !== nT, '三种 stop 的提示不完全相同');
}

// ================================================================ loop.ts
console.log('\n用例 5 · loop · 单轮就回答（无 toolCalls）');
{
  const h = harness(
    () => turn('这是最终答案', []),
    () => {
      throw new Error('exec 不该被调用');
    },
  );
  const result = await runRetrievalLoop(h.opts);
  ok(result.rounds === 1, 'rounds === 1');
  ok(result.text === '这是最终答案', 'text 正确');
  ok(result.stop === null, 'stop === null');
  ok(result.linesRead === 0, 'linesRead === 0');
  ok(h.execRecs.length === 0, 'exec 被调用 0 次（不需要任何工具）');
  ok(h.callRecs.length === 1 && h.callRecs[0]!.allowTools === true, 'call 只调 1 次且 allowTools=true');
  ok(
    J(result.trace) === J([{ kind: 'round', round: 1, calls: [] }, { kind: 'answered', round: 1 }]),
    'trace = round + answered',
    result.trace,
  );
  ok(J(h.traceCb) === J(result.trace), 'onTrace 收到的与 result.trace 一致');
  ok(h.opts.initial.length === 2, '外部 initial 数组未被改动');
}

console.log('\n用例 6 · loop · 两轮（工具 → 回答）与 messages 传递');
{
  const h = harness(
    (_m, _a, n) =>
      n === 1
        ? turn('我先看一下这个文件。', [tc('c1', 'read_file', '{"path":"src/a.ts"}')])
        : turn('这个文件导出了 A。', []),
    (name, args) => ({ text: `结果来自 ${name} ${J(args)}`, lines: 12 }),
  );
  const result = await runRetrievalLoop(h.opts);
  ok(result.rounds === 2, 'rounds === 2');
  ok(result.text === '这个文件导出了 A。', 'text 是最后一轮正文');
  ok(result.stop === null, 'stop === null');
  ok(result.linesRead === 12, 'linesRead 累计 12');
  ok(
    h.execRecs.length === 1 && h.execRecs[0]!.name === 'read_file' && h.execRecs[0]!.args.path === 'src/a.ts',
    'exec 收到 name 与解析后的 args',
  );

  const m2 = h.callRecs[1]!.messages;
  ok(m2.length === 4, '第 2 轮 messages = 2 条初始 + assistant + tool');
  ok(J(m2.slice(0, 2)) === J(h.opts.initial), '前两条与 initial 相同（system/user 原位）');

  const asst = m2[2] as ChatMessage;
  ok(asst.role === 'assistant' && asst.content === '我先看一下这个文件。', 'assistant 消息就位、content 保留本轮正文');
  ok(
    asst.tool_calls?.length === 1 &&
      asst.tool_calls[0]!.id === 'c1' &&
      asst.tool_calls[0]!.type === 'function' &&
      asst.tool_calls[0]!.function.name === 'read_file' &&
      asst.tool_calls[0]!.function.arguments === '{"path":"src/a.ts"}',
    'assistant.tool_calls 形状正确（id/type/function）',
  );

  const toolMsg = m2[3] as ChatMessage;
  ok(toolMsg.role === 'tool' && toolMsg.tool_call_id === 'c1', 'tool 消息带 tool_call_id=c1');
  ok(toolMsg.content === '结果来自 read_file {"path":"src/a.ts"}', 'tool 消息 content = output.text');
  ok(h.callRecs[0]!.messages.length === 2, '第 1 轮 messages 只有初始 2 条');
  ok(h.callRecs[1]!.allowTools === true, '第 2 轮 allowTools=true');
  ok(
    J(result.trace.map((e) => e.kind)) === J(['round', 'tool', 'round', 'answered']),
    'trace 种类：round×2 + tool + answered',
    result.trace,
  );
  ok(
    J(result.trace[1]) === J({ kind: 'tool', round: 1, id: 'c1', name: 'read_file', lines: 12 }),
    'tool 事件字段完整',
  );
}

console.log('\n用例 7 · loop · 并行两个 toolCalls');
{
  const h = harness(
    (_m, _a, n) =>
      n === 1
        ? turn('', [
            tc('a1', 'find_symbol', '{"symbol":"buildIndex"}'),
            tc('a2', 'read_file', '{"path":"src/x.ts"}'),
          ])
        : turn('回答完毕', []),
    (name) =>
      name === 'find_symbol'
        ? { text: '符号在 src/x.ts:12', lines: 3 }
        : { text: '文件内容', lines: 20 },
  );
  const result = await runRetrievalLoop(h.opts);
  ok(result.rounds === 2 && result.stop === null, 'rounds=2、stop=null');
  ok(
    h.execRecs.length === 2 && J(h.execRecs.map((r) => r.name)) === J(['find_symbol', 'read_file']),
    '两个调用按顺序各执行一次',
  );
  ok(
    h.execRecs[0]!.args.symbol === 'buildIndex' && h.execRecs[1]!.args.path === 'src/x.ts',
    '各自拿到自己的参数',
  );
  ok(result.linesRead === 23, 'linesRead 累计 3+20=23');

  const m2 = h.callRecs[1]!.messages;
  ok(m2.length === 5, 'messages = 2 初始 + assistant + 2 条 tool');
  const asst = m2[2] as ChatMessage;
  ok(asst.content === null && asst.tool_calls?.length === 2, 'turn.text 为空 → assistant.content 为 null（协议兼容）');
  const t1 = m2[3] as ChatMessage;
  const t2 = m2[4] as ChatMessage;
  ok(t1.role === 'tool' && t1.tool_call_id === 'a1' && t1.content === '符号在 src/x.ts:12', '第 1 条 tool 回到 a1');
  ok(t2.role === 'tool' && t2.tool_call_id === 'a2' && t2.content === '文件内容', '第 2 条 tool 回到 a2');
  ok(
    J(result.trace.map((e) => e.kind)) === J(['round', 'tool', 'tool', 'round', 'answered']),
    'trace 顺序：round → tool → tool → round → answered',
  );
  ok(
    J(result.trace[0]) ===
      J({
        kind: 'round',
        round: 1,
        calls: [
          { id: 'a1', name: 'find_symbol', arguments: '{"symbol":"buildIndex"}' },
          { id: 'a2', name: 'read_file', arguments: '{"path":"src/x.ts"}' },
        ],
      }),
    'round 事件记录两个调用的原始参数串',
  );
}

console.log('\n用例 8 · loop · arguments 非法 JSON（同轮夹带合法调用）');
{
  const h = harness(
    (_m, _a, n) =>
      n === 1
        ? turn('', [tc('bad1', 'read_file', '{oops'), tc('good1', 'read_file', '{"path":"ok.ts"}')])
        : turn('按已有信息回答', []),
    (_name, args) => ({ text: `ok:${J(args)}`, lines: 7 }),
  );
  const result = await runRetrievalLoop(h.opts);
  ok(result.rounds === 2 && result.stop === null, '参数解析失败不中断循环，继续到下一轮回答');
  ok(h.execRecs.length === 1, 'exec 只对解析成功的那个调用执行 1 次');

  const m2 = h.callRecs[1]!.messages;
  const bad = m2[3] as ChatMessage;
  ok(m2.length === 5 && bad.role === 'tool' && bad.tool_call_id === 'bad1', '失败调用也收到一条对应 tool 消息');
  ok(
    typeof bad.content === 'string' && bad.content.includes('参数解析失败') && bad.content.includes('请改正后重试'),
    'bad 的 tool 消息明说参数解析失败并要求改正后重试',
    bad.content,
  );
  ok(typeof bad.content === 'string' && bad.content.includes('JSON'), 'bad 的 tool 消息带上具体 error（含 JSON 字样）');

  const good = m2[4] as ChatMessage;
  ok(good.tool_call_id === 'good1' && good.content === 'ok:{"path":"ok.ts"}', '同一轮里解析成功的调用照常执行并回消息');
  ok(result.linesRead === 7, 'linesRead 只计成功执行的那次');
  ok(
    J(result.trace.map((e) => e.kind)) === J(['round', 'bad_arguments', 'tool', 'round', 'answered']),
    'trace 顺序：round → bad_arguments → tool → round → answered',
  );
  const badEvent = result.trace[1] as Extract<TraceEvent, { kind: 'bad_arguments' }>;
  ok(
    badEvent.kind === 'bad_arguments' &&
      badEvent.id === 'bad1' &&
      badEvent.name === 'read_file' &&
      badEvent.error.length > 0 &&
      badEvent.round === 1,
    'bad_arguments 事件带 id/name/error/round',
  );
}

console.log('\n用例 9 · loop · exec 抛异常（不抛给上层，后续调用继续）');
{
  const h = harness(
    (_m, _a, n) =>
      n === 1
        ? turn('', [tc('e1', 'read_file', '{"path":"missing.ts"}'), tc('e2', 'find_symbol', '{"symbol":"X"}')])
        : turn('工具失败也能回答', []),
    (name) => {
      if (name === 'read_file') throw new Error('读文件失败：ENOENT');
      return { text: '找到 X', lines: 2 };
    },
  );
  let thrown: unknown = null;
  let result: Awaited<ReturnType<typeof runRetrievalLoop>> | null = null;
  try {
    result = await runRetrievalLoop(h.opts);
  } catch (e) {
    thrown = e;
  }
  ok(thrown === null, 'exec 抛异常不向上抛，循环正常返回');
  ok(result?.text === '工具失败也能回答' && result?.rounds === 2, '循环继续并拿到最终回答');
  ok(result?.stop === null && result?.linesRead === 2, 'stop=null，linesRead 只计成功那一次');

  const m2 = h.callRecs[1]!.messages;
  const fail = m2[3] as ChatMessage;
  ok(m2.length === 5 && fail.role === 'tool' && fail.tool_call_id === 'e1', '失败调用收到对应 tool 消息');
  ok(
    typeof fail.content === 'string' && fail.content.includes('工具执行失败：读文件失败：ENOENT'),
    'tool 消息说明「工具执行失败：<错误>」',
    fail.content,
  );
  const okMsg = m2[4] as ChatMessage;
  ok(okMsg.tool_call_id === 'e2' && okMsg.content === '找到 X', '后续调用继续执行并回消息');
  ok(h.execRecs.length === 2, '两个调用都尝试执行了');
  ok(
    J(result?.trace.map((e) => e.kind)) === J(['round', 'tool_failed', 'tool', 'round', 'answered']),
    'trace 含 tool_failed 与后续 tool',
  );
  const failEvent = result!.trace[1] as Extract<TraceEvent, { kind: 'tool_failed' }>;
  ok(
    failEvent.kind === 'tool_failed' &&
      failEvent.id === 'e1' &&
      failEvent.name === 'read_file' &&
      failEvent.error === '读文件失败：ENOENT',
    'tool_failed 事件带原始错误消息',
  );
}

console.log('\n用例 10 · loop · 达到 maxRounds → 追加提示并强制作答');
{
  const h = harness(
    (_m, allowTools) =>
      allowTools
        ? turn('还要查', [tc(`k${h.callRecs.length}`, 'read_file', '{"path":"f.ts"}')])
        : turn('强制作答的答案', [tc('ignored', 'read_file', '{}')]),
    () => ({ text: '一行结果', lines: 1 }),
  );
  h.opts.budget = { maxRounds: 2, maxLines: 1000, maxMs: 60000 };
  const result = await runRetrievalLoop(h.opts);
  ok(result.stop === 'rounds', 'stop === "rounds"');
  ok(result.rounds === 3, '两轮带工具 + 1 轮强制作答 → rounds=3（含强制作答轮）', result.rounds);
  ok(h.callRecs.length === 3, 'call 总调用 3 次 = maxRounds + 1 强制作答');
  ok(
    h.callRecs.map((r) => r.allowTools).join(',') === 'true,true,false',
    '只有最后一轮 allowTools=false',
    h.callRecs.map((r) => r.allowTools),
  );
  ok(result.text === '强制作答的答案', '返回最后一轮正文');
  ok(result.linesRead === 2, 'linesRead 为前两轮工具之和');
  ok(h.execRecs.length === 2, '强制作答轮返回的 toolCalls 被忽略、不执行');

  const forcedMsgs = h.callRecs[2]!.messages;
  const lastMsg = forcedMsgs[forcedMsgs.length - 1] as ChatMessage;
  ok(
    lastMsg.role === 'user' && lastMsg.content === exhaustedNote('rounds'),
    '强制作答前追加 exhaustedNote("rounds") 的 user 消息',
    lastMsg,
  );
  ok(
    forcedMsgs.length === 7,
    '强制作答的 messages = 2 初始 + 2×(assistant+tool) + 1 条 user 提示 = 7',
    forcedMsgs.length,
  );
  ok(
    J(result.trace.map((e) => e.kind)) ===
      J(['round', 'tool', 'round', 'tool', 'budget', 'round', 'answered']),
    'trace 顺序：round/tool ×2 → budget → round → answered',
    result.trace,
  );
  const budgetEvent = result.trace[4] as Extract<TraceEvent, { kind: 'budget' }>;
  ok(
    budgetEvent.kind === 'budget' && budgetEvent.stop === 'rounds' && budgetEvent.round === 2,
    'budget 事件带 stop="rounds"、round=2',
  );
  const finalRound = result.trace[5] as Extract<TraceEvent, { kind: 'round' }>;
  ok(
    finalRound.kind === 'round' && finalRound.round === 3 && finalRound.calls.length === 0,
    '强制作答轮在 trace 里 calls 为空（忽略其 toolCalls）',
  );
  ok(result.trace[6]!.kind === 'answered', '最后一轮也记 answered');
}

console.log('\n用例 11 · loop · 超过 maxLines → 强制作答');
{
  const h = harness(
    (_m, allowTools) =>
      allowTools
        ? turn('读文件', [tc('l1', 'read_file', '{"path":"a.ts"}'), tc('l2', 'read_file', '{"path":"b.ts"}')])
        : turn('按已读内容作答', []),
    () => ({ text: '内容', lines: 4 }),
  );
  h.opts.budget = { maxRounds: 8, maxLines: 8, maxMs: 60000 };
  const result = await runRetrievalLoop(h.opts);
  ok(result.stop === 'lines', 'stop === "lines"（两个调用各 4 行，累计 8 >= 8）');
  ok(result.linesRead === 8, 'linesRead === 8');
  ok(result.rounds === 2, 'rounds === 2（1 轮工具 + 1 轮强制作答）');
  ok(h.execRecs.length === 2, '本轮两个调用都执行了');
  ok(h.callRecs.length === 2 && h.callRecs[1]!.allowTools === false, '强制作答轮 allowTools=false');
  const lastMsg = h.callRecs[1]!.messages[h.callRecs[1]!.messages.length - 1] as ChatMessage;
  ok(
    lastMsg.role === 'user' && lastMsg.content === exhaustedNote('lines'),
    '追加 exhaustedNote("lines") 的 user 消息',
    lastMsg,
  );
  ok(
    J(result.trace.map((e) => e.kind)) === J(['round', 'tool', 'tool', 'budget', 'round', 'answered']),
    'trace 顺序：round → tool → tool → budget → round → answered',
  );
  const be = result.trace[3] as Extract<TraceEvent, { kind: 'budget' }>;
  ok(be.kind === 'budget' && be.stop === 'lines' && be.round === 1, 'budget 事件 stop="lines"、round=1');
}

console.log('\n用例 12 · loop · 并行调用中途撞行数上限：后续调用不执行但补齐 tool 响应');
{
  const h = harness(
    (_m, allowTools) =>
      allowTools
        ? turn('读两个文件', [
            tc('m1', 'read_file', '{"path":"big.ts"}'),
            tc('m2', 'read_file', '{"path":"rest.ts"}'),
          ])
        : turn('停在这里作答', []),
    () => ({ text: '大量内容', lines: 10 }),
  );
  h.opts.budget = { maxRounds: 8, maxLines: 10, maxMs: 60000 };
  const result = await runRetrievalLoop(h.opts);
  ok(result.stop === 'lines' && result.linesRead === 10, '第一个调用就撞线：stop="lines"、linesRead=10');
  ok(h.execRecs.length === 1, '撞线后的第二个调用不再执行（exec 仅 1 次）');
  ok(result.rounds === 2 && h.callRecs[1]!.allowTools === false, '直接进入强制作答轮');

  const msgs = h.callRecs[1]!.messages;
  ok(
    msgs[2]!.role === 'assistant' && (msgs[2] as ChatMessage).tool_calls?.length === 2,
    'assistant 消息仍带着两个 tool_calls',
  );
  const rest = msgs.filter((m) => m.role === 'tool') as ChatMessage[];
  ok(
    rest.length === 2 && rest.map((m) => m.tool_call_id).join(',') === 'm1,m2',
    '两个 tool_call_id 都有对应 tool 消息（协议完整）',
  );
  ok(
    typeof rest[1]!.content === 'string' &&
      rest[1]!.content.includes('未执行') &&
      rest[1]!.content.includes('预算已用尽'),
    '被跳过的调用收到「未执行 / 预算已用尽」占位响应',
    rest[1]!.content,
  );
  const beforeUser = msgs[msgs.length - 2] as ChatMessage;
  ok(beforeUser.role === 'tool' && beforeUser.tool_call_id === 'm2', '占位 tool 消息在 exhaustedNote 的 user 消息之前');
}

console.log('\n用例 13 · loop · 超时（注入时钟）→ stop="time"');
{
  let clock = 0;
  const h = harness(
    (_m, allowTools) => (allowTools ? turn('查一下', [tc('t1', 'read_file', '{"path":"a.ts"}')]) : turn('超时后仍作答', [])),
    () => {
      clock += 250;
      return { text: '内容', lines: 1 };
    },
  );
  h.opts.budget = { maxRounds: 8, maxLines: 3000, maxMs: 100 };
  h.opts.now = () => clock;
  const result = await runRetrievalLoop(h.opts);
  ok(result.stop === 'time', 'stop === "time"（耗时 250ms >= 100ms）');
  ok(result.rounds === 2 && h.callRecs.length === 2, '工具轮 + 强制作答轮');
  ok(h.callRecs[1]!.allowTools === false, '超时后 allowTools=false 强制作答');
  ok(result.text === '超时后仍作答', '返回强制作答正文');
  const lastMsg = h.callRecs[1]!.messages[h.callRecs[1]!.messages.length - 1] as ChatMessage;
  ok(
    lastMsg.role === 'user' && lastMsg.content === exhaustedNote('time'),
    '追加 exhaustedNote("time") 的 user 消息',
    lastMsg,
  );
  ok(
    J(result.trace.map((e) => e.kind)) === J(['round', 'tool', 'budget', 'round', 'answered']),
    'trace 含 budget(time)',
  );
  const be = result.trace[2] as Extract<TraceEvent, { kind: 'budget' }>;
  ok(be.kind === 'budget' && be.stop === 'time', 'budget 事件 stop="time"');
}

console.log('\n用例 14 · loop · signal.aborted → 抛含「已取消」的 Error');
{
  // 14a：调用开始前就已取消
  {
    const ac = new AbortController();
    ac.abort();
    const h = harness(
      () => turn('不该到这', []),
      () => ({ text: '', lines: 0 }),
    );
    h.opts.signal = ac.signal;
    let thrown: unknown = null;
    try {
      await runRetrievalLoop(h.opts);
    } catch (e) {
      thrown = e;
    }
    ok(thrown instanceof Error, '预先取消：抛出 Error');
    ok(
      thrown instanceof Error && thrown.message.includes('已取消'),
      '错误消息含「已取消」',
      thrown instanceof Error ? thrown.message : thrown,
    );
    ok(h.callRecs.length === 0, '取消后不调用模型');
    ok(h.execRecs.length === 0, '取消后不执行任何工具');
  }

  // 14b：模型调用期间用户按了停止 → 工具执行前被拦下
  {
    const ac = new AbortController();
    const h = harness(
      () => {
        ac.abort();
        return turn('我查一下', [tc('x1', 'read_file', '{"path":"a.ts"}')]);
      },
      () => ({ text: '', lines: 1 }),
    );
    h.opts.signal = ac.signal;
    let thrown: unknown = null;
    try {
      await runRetrievalLoop(h.opts);
    } catch (e) {
      thrown = e;
    }
    ok(
      thrown instanceof Error && thrown.message.includes('已取消'),
      '工具执行前发现取消：抛含「已取消」的 Error',
    );
    ok(h.execRecs.length === 0, '取消后工具不执行');
    ok(h.callRecs.length === 1, '取消后不会再多调一次模型');
  }

  // 14c：工具执行中取消 → 下一个工具执行前被拦下
  {
    const ac = new AbortController();
    let execSeen = 0;
    const h = harness(
      (_m, allowTools) =>
        allowTools
          ? turn('', [tc('y1', 'read_file', '{"path":"a.ts"}'), tc('y2', 'read_file', '{"path":"b.ts"}')])
          : turn('不该到这', []),
      () => {
        if (execSeen === 0) {
          execSeen += 1;
          ac.abort();
        }
        return { text: 'x', lines: 1 };
      },
    );
    h.opts.signal = ac.signal;
    let thrown: unknown = null;
    try {
      await runRetrievalLoop(h.opts);
    } catch (e) {
      thrown = e;
    }
    ok(
      thrown instanceof Error && thrown.message.includes('已取消'),
      '工具执行中取消：抛含「已取消」的 Error',
    );
    ok(h.execRecs.length === 1, '取消后剩余工具不再执行');
    ok(h.callRecs.length === 1, '取消后不再调模型');
  }
}

console.log('\n用例 15 · loop · 强制兜底：假 call 永远返回 toolCalls 也必须终止');
{
  let seq = 0;
  const h = harness(
    () => {
      seq += 1;
      return turn('继续查', [tc(`z${seq}`, 'read_file', '{"path":"loop.ts"}')]);
    },
    () => ({ text: '结果', lines: 1 }),
  );
  h.opts.budget = { maxRounds: 3, maxLines: 100000, maxMs: 600000 };
  const result = await runRetrievalLoop(h.opts);
  ok(result.stop === 'rounds', '永远返回 toolCalls 也会终止：stop="rounds"');
  ok(h.callRecs.length === 4, '总调用次数 = maxRounds(3) + 1 次强制作答 = 4，有上限', h.callRecs.length);
  ok(result.rounds === 4, 'result.rounds 与实际调用次数一致');
  ok(h.callRecs[h.callRecs.length - 1]!.allowTools === false, '最后一轮 allowTools=false');
  ok(h.execRecs.length === 3, 'exec 只在前 3 轮被调用（强制轮的 toolCalls 被忽略）');
  ok(result.text === '继续查', '返回强制作答轮正文');
}

console.log('\n用例 16 · loop · 回归：用户真实场景（两轮检索，第 1 轮并行 find_symbol + read_file）');
{
  const h = harness(
    (_m, _a, n) => {
      if (n === 1) {
        return turn('我先定位 buildIndex 的定义，再读实现。', [
          tc('call_find', 'find_symbol', '{"symbol":"buildIndex"}'),
          tc('call_read', 'read_file', '{"path":"src/retrieve/loop.ts","startLine":1,"endLine":40}'),
        ]);
      }
      return turn('buildIndex 定义在 src/retrieve/loop.ts:12，负责给正文建倒排索引。', []);
    },
    (name) => {
      if (name === 'find_symbol') return { text: 'src/retrieve/loop.ts:12: export function buildIndex()', lines: 1 };
      return { text: '[40 行源码]', lines: 40 };
    },
  );
  h.opts.budget = { maxRounds: 8, maxLines: 3000, maxMs: 60000 };
  const result = await runRetrievalLoop(h.opts);

  const expectedTrace = [
    {
      kind: 'round',
      round: 1,
      calls: [
        { id: 'call_find', name: 'find_symbol', arguments: '{"symbol":"buildIndex"}' },
        {
          id: 'call_read',
          name: 'read_file',
          arguments: '{"path":"src/retrieve/loop.ts","startLine":1,"endLine":40}',
        },
      ],
    },
    { kind: 'tool', round: 1, id: 'call_find', name: 'find_symbol', lines: 1 },
    { kind: 'tool', round: 1, id: 'call_read', name: 'read_file', lines: 40 },
    { kind: 'round', round: 2, calls: [] },
    { kind: 'answered', round: 2 },
  ];

  ok(result.rounds === 2, '真实场景：rounds=2');
  ok(result.linesRead === 41, '真实场景：linesRead=41');
  ok(result.stop === null, '真实场景：stop=null');
  ok(
    result.text === 'buildIndex 定义在 src/retrieve/loop.ts:12，负责给正文建倒排索引。',
    '真实场景：最终答案正确',
  );
  ok(J(result.trace) === J(expectedTrace), '真实场景：整条 trace 与预期逐项一致', result.trace);
  ok(J(h.traceCb) === J(expectedTrace), 'onTrace 实时回调与 trace 一致');

  const m2 = h.callRecs[1]!.messages;
  ok(m2.length === 5, '真实场景：第 2 轮 messages = 2 初始 + assistant + 2 tool');
  ok(
    J(m2.map((m) => m.role)) === J(['system', 'user', 'assistant', 'tool', 'tool']),
    '真实场景：消息角色顺序正确',
  );
  ok(
    (m2[2] as ChatMessage).tool_calls?.map((t) => t.id).join(',') === 'call_find,call_read',
    '真实场景：assistant 携带两个调用',
  );
  ok(
    (m2[3] as ChatMessage).tool_call_id === 'call_find' &&
      (m2[3] as ChatMessage).content === 'src/retrieve/loop.ts:12: export function buildIndex()',
    '真实场景：find_symbol 结果回到对应 tool 消息',
  );
  ok(
    (m2[4] as ChatMessage).tool_call_id === 'call_read' &&
      (m2[4] as ChatMessage).content === '[40 行源码]',
    '真实场景：read_file 结果回到对应 tool 消息',
  );
  ok(
    h.execRecs[1]!.args.startLine === 1 && h.execRecs[1]!.args.endLine === 40,
    '真实场景：read_file 的起止行参数解析正确',
  );
  ok(h.execRecs[0]!.args.symbol === 'buildIndex', '真实场景：find_symbol 的 symbol 参数解析正确');
  ok(h.opts.initial.length === 2, '真实场景：外部 initial 未被循环追加污染');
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
