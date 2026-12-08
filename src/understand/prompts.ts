/**
 * 提示词（M3）
 *
 * 三个解释任务共用一条纪律：**只答不改**。
 * 这一层绝不输出可执行代码，也绝不建议"我帮你改好了"。
 * 用户想知道"它在干什么"，不是"你怎么改"——想改的时候他会去 M4/M5。
 *
 * 每条 system 都明确写了"不做什么"，因为模型最爱的就是越界给优化建议。
 */

export interface PromptSpec {
  system: string;
  user: string;
  maxTokens: number;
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
    maxTokens: 900,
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
    maxTokens: 600,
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
    maxTokens: 600,
  };
}
