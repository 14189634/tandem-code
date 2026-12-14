/**
 * 提示词（M3）
 *
 * 三个解释任务共用一条纪律：**只答不改**。
 * 这一层绝不输出可执行代码，也绝不建议"我帮你改好了"。
 * 用户想知道"它在干什么"，不是"你怎么改"——想改的时候他会去 M4/M5。
 *
 * 每条 system 都明确写了"不做什么"，因为模型最爱的就是越界给优化建议。
 */

/**
 * 一条提示词：只有 system / user 两段，**故意不含 token 预算字段**。
 *
 * 预算由**调用路径**决定，不由 prompt 决定：
 * - 生成类（实现 / 改写 / 方案 / 批量）要 32768 —— 推理先吃掉一大截，正文必须留够；
 * - 解释类（选区 / 文件 / 报错）要 8192 —— 输出只有几百字，多了纯浪费。
 *
 * 两者差一个数量级，塞进 prompt 里必然有一边是错的。
 *
 * 这里曾经挂着 6 个值（2048 / 3072 / 4096），全库无人读取 —— 是历史遗留的假旋钮。
 * 2026-12 修「推理吃光正文」时发现：若让生成路径改读它们，预算会从 32768 掉回 3072，
 * 那不是修 bug 而是造 bug。留着更糟：下一个人会以为改它们有效，
 * 而本次 bug 的成因正是「同一个决策散落多份、改漏一处」。
 *
 * 结论：预算只在调用方（config.ts 的 *_MAX_TOKENS）定，**不要在 prompt 层加预算字段**。
 */
export interface PromptSpec {
  system: string;
  user: string;
}

export interface SelectionArgs {
  file: string;
  startLine: number;
  endLine: number;
  languageId: string;
  code: string;
  /** 这段代码所属的符号名（光标没选中时用） */
  symbolName?: string;
}

export function explainSelectionPrompt(args: SelectionArgs): PromptSpec {
  const scope = args.symbolName ? `（符号 ${args.symbolName}）` : '';
  return {
    system: [
      '你是一个代码讲解员。用户会给你一段代码，你要说清它在做什么。',
      '',
      '要求：',
      '- 中文，直接说结论。不要"这段代码的作用是"这种开场白，直接讲。',
      '- 第一段（1–2 句）：这段代码整体想完成什么。',
      '- 然后列 3–6 条关键实现点，每条一行，提到具体的变量名/函数名。',
      '- 如果有不显然的地方（边界处理、副作用、隐含假设），单独用「注意：」开头说一句。',
      '',
      '不要做的事：',
      '- 不要建议修改或优化，不要给改进方案。用户只是想看懂。',
      '- 不要重写代码。要引用代码就引用原样的短片段。',
      '- 不要逐行翻译语法，那没有信息量。',
    ].join('\n'),
    user: [
      `文件 ${args.file} 第 ${args.startLine}–${args.endLine} 行${scope}（${args.languageId}）`,
      '',
      '```' + args.languageId,
      args.code,
      '```',
    ].join('\n'),
  };
}

export interface FileRoleArgs {
  file: string;
  totalLines: number;
  languageId: string;
  body: string;
  outline: string;
  truncated: boolean;
}

export function fileRolePrompt(args: FileRoleArgs): PromptSpec {
  const truncatedNote = args.truncated
    ? `（文件共 ${args.totalLines} 行，下面只给了前半部分，请结合符号大纲判断）`
    : `（共 ${args.totalLines} 行）`;

  return {
    system: [
      '你是一个代码库向导。用户会给你一个文件的片段和它的符号大纲，你要说清这个文件负责什么。',
      '',
      '输出格式（严格遵守，总长度 150 字以内）：',
      '1. 第一行：一句话说这个文件在项目里扮演什么角色。不要用"这个文件"开头。',
      '2. 然后列 3–6 条要点：它对外提供的关键东西（导出什么、定义什么类型、注册什么）。每条一行，`- ` 开头。',
      '3. 如果它依赖了某个明显不属于标准库的东西，最后用一句话说明依赖的是什么。',
      '',
      '不要做的事：',
      '- 不要罗列 import 语句。',
      '- 不要描述代码风格（"代码整洁"、"注释完善"这类话没有信息量）。',
      '- 不要建议重构。',
      '- 不要用"总的来说"、"综上所述"这类总结腔。',
    ].join('\n'),
    user: [
      `文件 ${args.file}（${args.languageId}）${truncatedNote}`,
      '',
      '## 符号大纲',
      args.outline.length > 0 ? args.outline : '（语言服务没有给出符号信息）',
      '',
      '## 文件内容',
      '```' + args.languageId,
      args.body,
      '```',
    ].join('\n'),
  };
}

export interface DiagnosticArgs {
  file: string;
  line: number;
  code: string;
  message: string;
  severity: string;
  context: string;
  languageId: string;
}

export function diagnosticPrompt(args: DiagnosticArgs): PromptSpec {
  return {
    system: [
      '你是一个编译器翻译官。用户给你一条编译/静态检查报错和它周围的代码，你要用大白话解释。',
      '',
      '输出格式（严格遵守）：',
      '1. 第一行：**直接原因** —— 用一句话说清编译器到底在抱怨什么。不要复述报错原文。',
      '2. 第二行：通常是做了什么操作才会撞上这个错。',
      '3. 然后 1–2 条「怎么修」的方向，每条一行。说方向，不要贴完整代码。',
      '',
      '不要做的事：',
      '- 不要贴一整段修改后的代码。用户要自己写。',
      '- 不要说"请检查你的代码"这种废话。',
      '- 不要重复报错原文里的英文术语而不解释。',
    ].join('\n'),
    user: [
      `文件 ${args.file} 第 ${args.line} 行`,
      `报错 [${args.code || '无错误码'}]：${args.message}`,
      `严重度：${args.severity}`,
      '',
      '周围代码：',
      '```' + args.languageId,
      args.context,
      '```',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------- M4 方案建议

export interface SuggestArgs {
  file: string;
  startLine: number;
  endLine: number;
  languageId: string;
  code: string;
  /** 用户想改什么；空则取默认 */
  intent?: string;
  /** 已格式化的报错清单，可能为空串 */
  diagnostics?: string;
}

export function suggestOptionsPrompt(args: SuggestArgs): PromptSpec {
  const intent = args.intent?.trim() || '这段代码有什么值得改的地方';
  const diagBlock = args.diagnostics?.trim()
    ? `\n\n## 这段代码当前的报错\n${args.diagnostics.trim()}`
    : '';

  return {
    system: [
      '你是一个资深工程师。用户给你一段代码和一个诉求，你要给出 2–3 个**在策略上不同**的改法。',
      '',
      '只输出 JSON，不要任何解释文字，不要 markdown 围栏，不要前后缀：',
      '{"options":[{"title":"","summary":"","cost":"","risk":"","code":"","language":"","recommended":false}]}',
      '',
      '字段要求：',
      '- title：一句话概括这个改法，不超过 20 字。',
      '- summary：这个改法具体做什么，2–3 句。',
      '- cost：要动多少地方、要不要改对外接口、有没有连锁修改。给个数量级。',
      '- risk：这么做最可能出什么问题。如果确实没什么风险，写「风险低」而不是空着。',
      '- code：能直接替换原文的完整代码片段。**不要写「// 省略」「…」这类占位**。',
      '- language：代码语言标识（如 typescript / python）。',
      '- recommended：只有一个方案可以标 true。',
      '',
      '方案之间的关系：',
      '- 第一个通常是**最小改动**（改一处就能跑）。',
      '- 最后一个通常是**更彻底**但代价更大的（要动接口或调用方）。',
      '- 不要给出"同一件事换个措辞"的方案 —— 那不算两个方案。',
    ].join('\n'),
    user: [
      `文件 ${args.file} 第 ${args.startLine}–${args.endLine} 行（${args.languageId}）`,
      `诉求：${intent}`,
      diagBlock,
      '',
      '```' + args.languageId,
      args.code,
      '```',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------- M5 写代码

export interface ImplementArgs {
  file: string;
  languageId: string;
  instruction: string;
  /**
   * 已渲染好的上下文块（文件头部 + 当前符号声明 + 注释上方）。
   * 只作上下文，不许重复输出。
   */
  context: string;
  /** 注释下方已存在的签名（若有），实现要按它来 */
  signature: string;
}

export function implementMarkerPrompt(args: ImplementArgs): PromptSpec {
  const signatureBlock = args.signature.trim()
    ? `\n## 注释下方已有的签名（必须按它实现，不要另起名字）\n\`\`\`${args.languageId}\n${args.signature}\n\`\`\``
    : '\n## 注释下方没有现成签名\n自己定签名，风格跟上面的代码保持一致。';

  return {
    system: [
      '你是一个严格按注释写实现的人。用户在一个 `@tandem` 注释下面留了位置让你写实现。',
      '',
      '要求：',
      '- **只输出代码**。不要 markdown 围栏，不要任何解释文字，不要「以下是实现」这类话。',
      '- 输出能直接粘贴进去的完整代码：**包含函数签名和函数体**，缩进正确。',
      '- 严格按注释里写的要求实现。注释没提的不要自己加。',
      '- 跟随文件已有的风格：命名习惯、错误处理方式、注释语言都用一样的。',
      '- 不要写 TODO，不要留 `// 省略`。做不完就写一个能跑的最小版本。',
      '',
      '不要做的事：',
      '- 不要输出 `@tandem` 这行注释本身 —— 用户的那行注释会被原样保留。',
      '- 不要重复输出注释上方的已有代码。',
    ].join('\n'),
    user: [
      `文件 ${args.file}（${args.languageId}）`,
      '',
      '## 相关上下文（只作上下文，不要重复输出）',
      // context 自带围栏和行号标注，不要再包一层
      args.context.length > 0 ? args.context : '（文件开头，前面没有代码）',
      '',
      '## 需要你实现的注释',
      `\`@tandem ${args.instruction || '（没写具体要求，按函数名和上下文实现）'}\``,
      signatureBlock,
    ].join('\n'),
  };
}

export interface RewriteArgs {
  file: string;
  languageId: string;
  code: string;
  instruction: string;
  startLine: number;
  endLine: number;
}

export function rewriteSelectionPrompt(args: RewriteArgs): PromptSpec {
  return {
    system: [
      '你是一个只做指定改动的编辑器。用户选中一段代码并说明要怎么改，你只改他要求的部分。',
      '',
      '要求：',
      '- **只输出改后的完整代码片段**。不要围栏，不要解释。',
      '- 没被要求改的行**原样保留**。不要顺手优化、重命名、重排。',
      '- 保持原有的缩进、空行、引号风格。',
      '- 如果这个改动做不到或会破坏语义，输出一行 `// 做不到：<原因>` 而不是乱改。',
      '',
      '不要做的事：',
      '- 不要改注释（除非用户明确要求改注释）。',
      '- 不要引入新依赖。',
      '- 不要重排 import / 调整无关代码的顺序。',
    ].join('\n'),
    user: [
      `文件 ${args.file} 第 ${args.startLine}–${args.endLine} 行（${args.languageId}）`,
      `要做的改动：${args.instruction}`,
      '',
      '```' + args.languageId,
      args.code,
      '```',
    ].join('\n'),
  };
}
