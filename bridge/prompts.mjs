function trimBlock(text, maxLen) {
  if (!text) return "";
  const clean = String(text).trim();
  if (!maxLen || clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + "\n...(truncated)";
}

export function sanitizeTagContent(text) {
  if (!text) return "";
  return String(text).replace(
    /<(\/?)(PREFIX|SUFFIX|SELECTION|STYLE_GUIDE|LINKED_NOTES|HEADING_PATH|INSTRUCTION|USER_FOCUS|TEXT_TO_REVIEW|CURSOR)>/gi,
    "[$1$2]"
  );
}

export function buildCompletePrompt({
  prefix = "",
  suffix = "",
  headingPath = [],
  linkedContext = "",
  styleGuide = "",
  maxChars = 220,
}) {
  const safePrefix = sanitizeTagContent(prefix);
  const safeSuffix = sanitizeTagContent(suffix);
  const safeStyle = sanitizeTagContent(styleGuide);
  const safeLinked = sanitizeTagContent(linkedContext);

  const parts = [
    "你是一个嵌入在笔记/小说编辑器中的“行内幽灵字续写引擎（Inline FIM Writing Copilot）”。",
    "任务：根据上下文，在 <CURSOR> 位置直接续写后续文字，帮助作者顺滑补齐当前句子或下一段。",
    "严格规则：",
    "1. 只输出应该插入到 <CURSOR> 位置的续写正文，禁止输出任何解释、开场白、Markdown 代码块（```）、引号包裹或 <CURSOR> 标记。",
    "2. 严禁重复 <PREFIX> 末尾已经写过的字词，也不要提前重复 <SUFFIX> 开头已经存在的内容。",
    "3. 严格保持原文的语言、人称视角、叙事节奏、文风与标点习惯。",
    `4. 长度控制在 1～3 句话（不超过约 ${maxChars} 字），如果当前句子未完先自然补全当前句，再视语境补一小段。`,
    "5. 不要调用任何工具或读写文件，仅根据下方给定文本直接作答。",
  ];

  if (safeStyle && safeStyle.trim()) {
    parts.push(`\n<STYLE_GUIDE>\n${trimBlock(safeStyle, 1800)}\n</STYLE_GUIDE>`);
  }
  if (safeLinked && safeLinked.trim()) {
    parts.push(`\n<LINKED_NOTES>\n${trimBlock(safeLinked, 2400)}\n</LINKED_NOTES>`);
  }
  if (Array.isArray(headingPath) && headingPath.length > 0) {
    const safeHeadings = headingPath.map((h) => sanitizeTagContent(String(h)));
    parts.push(`\n<HEADING_PATH>\n${safeHeadings.join(" > ")}\n</HEADING_PATH>`);
  }

  parts.push(`\n<PREFIX>\n${safePrefix}\n</PREFIX>`);
  parts.push(`<CURSOR>`);
  if (safeSuffix && safeSuffix.trim()) {
    parts.push(`<SUFFIX>\n${safeSuffix}\n</SUFFIX>`);
  }
  parts.push("\n请直接输出 <CURSOR> 处的续写正文：");

  return parts.join("\n");
}

export function buildRewritePrompt({
  instruction = "润色得更自然流畅",
  selection = "",
  prefix = "",
  suffix = "",
  linkedContext = "",
  styleGuide = "",
}) {
  const safeSelection = sanitizeTagContent(selection);
  const safePrefix = sanitizeTagContent(prefix);
  const safeSuffix = sanitizeTagContent(suffix);
  const safeStyle = sanitizeTagContent(styleGuide);
  const safeLinked = sanitizeTagContent(linkedContext);
  const safeInstruction = sanitizeTagContent(instruction);

  const parts = [
    "你是一个专业的文字编辑与改写助手。",
    "任务：根据用户指令改写 <SELECTION> 中的选中文本。",
    "严格规则：",
    "1. 只输出改写后的完整替换文本，禁止输出任何解释、说明、引号或 Markdown 代码块标记。",
    "2. 保持与前后文（<PREFIX> / <SUFFIX>）的自然衔接以及人称、设定的统一。",
    "3. 不要调用任何工具或读写文件，仅根据下方给定文本作答。",
  ];

  if (safeStyle && safeStyle.trim()) {
    parts.push(`\n<STYLE_GUIDE>\n${trimBlock(safeStyle, 1800)}\n</STYLE_GUIDE>`);
  }
  if (safeLinked && safeLinked.trim()) {
    parts.push(`\n<LINKED_NOTES>\n${trimBlock(safeLinked, 2400)}\n</LINKED_NOTES>`);
  }
  if (safePrefix) {
    parts.push(`\n<PREFIX>\n${safePrefix.slice(-600)}\n</PREFIX>`);
  }
  parts.push(`\n<SELECTION>\n${safeSelection}\n</SELECTION>`);
  if (safeSuffix) {
    parts.push(`\n<SUFFIX>\n${safeSuffix.slice(0, 400)}\n</SUFFIX>`);
  }
  parts.push(`\n<INSTRUCTION>\n${safeInstruction}\n</INSTRUCTION>`);
  parts.push("\n请直接输出改写后的正文：");

  return parts.join("\n");
}

const ROLE_INSTRUCTIONS = {
  dsh: [
    "你的审校侧重点是【中文文笔与叙事节奏】：",
    "- 检查句式是否啰嗦、用词是否重复、语感是否生硬；",
    "- 检查画面感、情绪张力与段落衔接流畅度；",
    "- 给出 3～6 条具体可落地的修改建议，必要时直接给出“原句 -> 建议改写句”示例。",
  ].join("\n"),
  codex: [
    "你的审校侧重点是【逻辑一致性与结构漏洞】：",
    "- 排查情节因果漏洞、时间线矛盾、空间/视角跳跃、人物动机不合理之处；",
    "- 检查前后细节、数据或设定是否自相矛盾；",
    "- 用清晰分条列出发现的问题及修正建议（若逻辑无硬伤也请明确说明）。",
  ].join("\n"),
  antigravity: [
    "你的审校侧重点是【设定一致性与全篇统筹】：",
    "- 对照 <LINKED_NOTES>（双链设定卡）与 <STYLE_GUIDE>，核对人物性格、能力设定、称呼、文风是否走样；",
    "- 评估本段在整体结构中的作用与推进效率；",
    "- 给出 3～5 条综合改进建议。",
  ].join("\n"),
};

export function buildReviewPrompt({
  role = "dsh",
  text = "",
  focus = "",
  linkedContext = "",
  styleGuide = "",
}) {
  const roleBlock = ROLE_INSTRUCTIONS[role] || ROLE_INSTRUCTIONS.dsh;
  const safeText = sanitizeTagContent(text);
  const safeFocus = sanitizeTagContent(focus);
  const safeStyle = sanitizeTagContent(styleGuide);
  const safeLinked = sanitizeTagContent(linkedContext);

  const parts = [
    "你正在参与多智能体文字交叉审校。",
    roleBlock,
    "不要调用工具或读写磁盘文件，直接基于下方文本输出简洁、结构化的 Markdown 审校意见（控制在 400 字以内）。",
  ];

  if (safeFocus && safeFocus.trim()) {
    parts.push(`\n<USER_FOCUS>\n${safeFocus.trim()}\n</USER_FOCUS>`);
  }
  if (safeStyle && safeStyle.trim()) {
    parts.push(`\n<STYLE_GUIDE>\n${trimBlock(safeStyle, 1500)}\n</STYLE_GUIDE>`);
  }
  if (safeLinked && safeLinked.trim()) {
    parts.push(`\n<LINKED_NOTES>\n${trimBlock(safeLinked, 2400)}\n</LINKED_NOTES>`);
  }
  parts.push(`\n<TEXT_TO_REVIEW>\n${safeText}\n</TEXT_TO_REVIEW>`);

  return parts.join("\n");
}

export function sanitizeCompletion(rawText, prefix = "", suffix = "") {
  if (!rawText) return "";
  let text = String(rawText).replace(/\r\n/g, "\n");

  // Strip surrounding markdown code fences if model accidentally added them
  const fenceMatch = text.match(/^\s*```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```\s*$/);
  if (fenceMatch) {
    text = fenceMatch[1];
  }

  text = text.replace(/<\/?CURSOR>/gi, "");
  text = text.replace(/^\n+|\n+$/g, "");

  // Remove duplicated overlap with tail of prefix
  const maxPreOverlap = Math.min(30, prefix.length, text.length);
  for (let k = maxPreOverlap; k >= 3; k--) {
    const tail = prefix.slice(prefix.length - k);
    if (text.startsWith(tail)) {
      text = text.slice(k);
      break;
    }
  }

  // Remove duplicated overlap with head of suffix
  const cleanSuffix = suffix.trimStart();
  const maxSufOverlap = Math.min(30, cleanSuffix.length, text.length);
  for (let k = maxSufOverlap; k >= 3; k--) {
    const head = cleanSuffix.slice(0, k);
    if (text.endsWith(head)) {
      text = text.slice(0, text.length - k);
      break;
    }
  }

  return text;
}

export function sanitizeRewrite(rawText) {
  if (!rawText) return "";
  let text = String(rawText).replace(/\r\n/g, "\n").trim();
  const fenceMatch = text.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  return text;
}
