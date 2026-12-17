// src/envelope.mjs —— 上游 ACP 动作信封的唯一解析层
//
// 上游会把答案包成自己的动作信封：
//   {"action":"completion","taskCompletion":"…"}
//   {"action":"ask","question":"…","options":[…]}
//   {"action":"review","tool":{…}}
//
// 这一层只做三件事，其他模块不许再各写一套正则：
//   1. 严格识别控制信封（只认 completion / ask / review / done 且必须有控制字段）
//   2. 把信封归一成 { action, text, reasoning }
//   3. 流式安全窗口用的“尾部候选”检测
//
// 关键纪律：
//   · 普通 JSON 代码块（例如 {"action":"open","path":"/tmp"}）不是控制信封；
//   · 未闭合信封不能把原文漏给用户；
//   · 识别失败时由调用方决定回灌/报错，parser 不伪造答案。

const ACTIONS = new Set(["completion", "ask", "review", "done"])

function asText(value) {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text
          if (typeof part.content === "string") return part.content
        }
        return ""
      })
      .join("")
  }
  if (value && typeof value === "object" && typeof value.text === "string") return value.text
  return ""
}

function optionText(option) {
  if (typeof option === "string") return option.trim()
  if (!option || typeof option !== "object") return ""
  return String(option.label ?? option.text ?? option.title ?? option.value ?? option.name ?? "").trim()
}

function actionOfObject(obj) {
  return String(obj?.action ?? obj?.Action ?? "").trim().toLowerCase()
}

function controlFields(obj) {
  const completion = obj?.taskCompletion ?? obj?.TaskCompletion
  const question = obj?.question ?? obj?.Question
  const options = obj?.options ?? obj?.Options
  const thinking = obj?.thinking ?? obj?.Thinking
  const tool = obj?.tool ?? obj?.Tool
  const content = obj?.content ?? obj?.answer ?? obj?.text
  return {
    completion,
    question,
    options,
    thinking,
    tool,
    content,
  }
}

/**
 * 严格判定：只有“已知 action + 至少一个控制字段”才算信封。
 * 这样普通 JSON 示例（action:"open"）不会在收尾时被误删。
 */
export function isActionEnvelope(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const action = actionOfObject(obj)
  if (!ACTIONS.has(action)) return false
  const { completion, question, options, thinking, tool, content } = controlFields(obj)
  if (asText(completion).trim()) return true
  if (completion && typeof completion === "object") return true
  if (asText(question).trim()) return true
  if (Array.isArray(options) && options.length > 0) return true
  if (tool && typeof tool === "object") return true
  if (asText(thinking).trim()) return true
  if (asText(content).trim()) return true
  return false
}

/** 头部/诊断用：只认已知 action 字面量，不要求控制字段。 */
export function detectAction(text) {
  const m = /["']?action["']?\s*:\s*["']?(completion|ask|review|done)\b/i.exec(String(text ?? ""))
  return m ? m[1].toLowerCase() : ""
}

/** 剥掉可能包着信封的 ```json 围栏。 */
function defenced(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim()
}

/**
 * ask/review 信封 → 可读正文。
 * options 既可能是字符串，也可能是 {label,value} / {text,value}。
 */
function askText(obj) {
  const { question, options } = controlFields(obj)
  const q = asText(question).trim()
  const list = (Array.isArray(options) ? options : [])
    .map(optionText)
    .filter(Boolean)
    .map((text, index) => `${index + 1}. ${text}`)
  if (!q && list.length === 0) return ""
  const parts = []
  if (q) parts.push(q)
  if (list.length) parts.push(["可选：", ...list].join("\n"))
  return parts.join("\n\n")
}

/**
 * review 信封：模型想调用 OrcaTerm 客户端里的工具。
 * 纯 API 反代执行不了，所以换成一句可读说明，而不是把 JSON 或 tool 对象丢给用户。
 */
function reviewText(obj) {
  const { tool, question, options } = controlFields(obj)
  if (!tool || typeof tool !== "object") return askText(obj)
  const name = String(tool.name ?? "").trim()
  const desc = String(tool.description ?? "").trim()
  const server = String(tool.mcpServer ?? "").trim()
  const args = tool.arguments ?? tool.input ?? tool.params
  let argText = ""
  if (args && typeof args === "object") {
    try {
      argText = JSON.stringify(args)
    } catch {
      argText = ""
    }
  } else if (typeof args === "string") {
    argText = args
  }
  if (!name && !desc) return askText({ question, options })
  const where = server ? `（服务 ${server}）` : ""
  return (
    `〔需要 OrcaTerm 客户端工具${name ? ` ${name}` : ""}${where}` +
    `${desc ? `：${desc}` : ""}${argText ? `\n参数：${argText.slice(0, 500)}` : ""}〕\n` +
    "这个工具只在 OrcaTerm 官方客户端里可用，纯 API 接入执行不了。" +
    "请直接在消息里说明目标服务器（IP 或名称）和你想要的结果，我用文本方式继续帮你。"
  )
}

/**
 * 解析完整信封。半包/普通 JSON 返回 null。
 * 返回 text 可能为空（例如只有 thinking 的 ask），调用方必须显式处理，不能回退成原始 JSON。
 */
export function parseAnswerEnvelope(text) {
  const s = defenced(text)
  if (!s.startsWith("{")) return null
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    return null
  }
  if (!isActionEnvelope(obj)) return null
  const action = actionOfObject(obj)
  const { completion, thinking, content } = controlFields(obj)
  const reasoning = asText(thinking)
  let body = ""
  if (asText(completion).trim()) body = asText(completion)
  else if (completion && typeof completion === "object") body = asText(completion)
  else if (action === "review") body = reviewText(obj)
  else if (action === "ask") body = askText(obj)
  else if (asText(content).trim()) body = asText(content)
  return { action, text: body, reasoning, raw: s }
}

function decodeJsonString(raw) {
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return String(raw ?? "")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
  }
}

function stringField(text, key) {
  const closed = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "s").exec(text)
  if (closed) return decodeJsonString(closed[1])
  const open = new RegExp(`"${key}"\\s*:\\s*"([\\s\\S]*)$`, "s").exec(text)
  return open ? decodeJsonString(open[1].replace(/\\+$/, "")) : ""
}

/**
 * 未闭合信封的容错：上游偶尔会在 `taskCompletion` 写完后直接断流，没有 `}`。
 * 只从字符串字段里取已经写全/写到一半的正文；取不到就返回 null，由调用方显式报错。
 */
export function parseIncompleteEnvelope(text) {
  const raw = String(text ?? "")
  if (!startsAsEnvelope(raw)) return null
  const action = detectAction(raw) || "completion"
  const completion = stringField(raw, "taskCompletion") || stringField(raw, "TaskCompletion")
  const question = stringField(raw, "question") || stringField(raw, "Question")
  const thinking = stringField(raw, "thinking") || stringField(raw, "Thinking")
  const body =
    completion.trim() ||
    (action === "ask" || action === "review" ? question.trim() : "") ||
    ""
  if (!body.trim() && !thinking.trim()) return null
  return { action, text: body, reasoning: thinking, raw }
}

/** 整段回答就是信封 → 取可读正文；不是信封就原样返回。 */
export function unwrapAnswer(text) {
  const raw = String(text ?? "")
  const parsed = parseAnswerEnvelope(raw)
  return parsed ? parsed.text : raw
}

/**
 * 尾部信封：正文 + 尾部 {"action":...}。
 *
 * 从后往前逐个试 `{`，只有严格信封才处理；普通 JSON 代码块不动。
 * completion/ask/review 会把信封内容替换成可读文本，done 直接砍掉。
 */
export function stripTrailingEnvelope(text) {
  const raw = String(text ?? "")
  let idx = raw.lastIndexOf("{")
  let tries = 0
  while (idx >= 0 && tries++ < 32) {
    const tail = raw.slice(idx).trim().replace(/\s*```$/, "").trim()
    try {
      const obj = JSON.parse(tail)
      if (isActionEnvelope(obj)) {
        const action = actionOfObject(obj)
        let head = raw.slice(0, idx)
        const fence = head.match(/```(?:json)?\s*$/i)
        if (fence) head = head.slice(0, head.length - fence[0].length)
        head = head.replace(/\s+$/, "")
        // completion 的 taskCompletion 通常和前面正文重复；尾部信封直接砍掉。
        // ask/review 才需要把“问题/需要客户端工具”换成可读说明。
        const note = action === "review" ? reviewText(obj) : action === "ask" ? askText(obj) : ""
        if (!head.trim()) return raw
        return note ? `${head}\n\n${note}` : head
      }
    } catch {
      /* 这个开口不是完整 JSON，继续往前试 */
    }
    idx = raw.lastIndexOf("{", idx - 1)
  }
  return raw
}

/** 统一入口：整段信封 → 正文；尾部信封 → 替换/砍掉；都不是 → 原样。 */
export function stripAnswerEnvelope(text) {
  const raw = String(text ?? "")
  const whole = unwrapAnswer(raw)
  if (whole !== raw) return whole
  const stripped = stripTrailingEnvelope(raw)
  if (stripped !== raw) return stripped
  // 尾部未闭合信封：尽量从已写完/写到一半的 taskCompletion/question 里救出正文，
  // 绝不把 `{"action":...` 原文当最终答案。
  const start = trailingEnvelopeStart(raw)
  if (start >= 0) {
    const salvaged = parseIncompleteEnvelope(raw.slice(start))
    if (salvaged) {
      let head = raw.slice(0, start)
      const fence = head.match(/```(?:json)?\s*$/i)
      if (fence) head = head.slice(0, head.length - fence[0].length)
      head = head.replace(/\s+$/, "")
      if (!head.trim()) return salvaged.text
      return salvaged.text ? `${head}\n\n${salvaged.text}` : head
    }
  }
  return raw
}

/**
 * 流式安全窗口：判断累积文本尾部是否像“还没写完的控制信封”。
 *
 * 只认已知 action 前缀，且要求候选从行首/空白后开始。
 * 返回候选起点；-1 表示可以安全外发到末尾。
 */
export function trailingEnvelopeStart(text) {
  const raw = String(text ?? "")
  const marker = '{"action":'
  // 还没写到冒号/键名时，正则匹配不到；从后往前找 `{`，只要尾部是 marker 的前缀就扣住。
  let brace = raw.lastIndexOf("{")
  let guard = 0
  while (brace >= 0 && guard++ < 32) {
    const tail = raw.slice(brace).replace(/\s+/g, "").toLowerCase()
    if (marker.startsWith(tail) || tail.startsWith(marker)) return brace
    brace = raw.lastIndexOf("{", brace - 1)
  }
  const pattern = /\{\s*"action"\s*:\s*"([a-z]*)"?/gi
  let match
  let last = -1
  while ((match = pattern.exec(raw))) {
    const value = String(match[1] ?? "").toLowerCase()
    if (!value) {
      last = match.index
      continue
    }
    if ([...ACTIONS].some((action) => action.startsWith(value))) {
      last = match.index
    }
  }
  return last
}

/**
 * 整段文本是否从头就像控制信封（含 ```json 围栏）。
 * 用于流式时决定是否整轮扣住。
 */
export function startsAsEnvelope(text) {
  const s = String(text ?? "").replace(/^\uFEFF/, "").trimStart()
  // 围栏刚写出来、JSON 还没开始时也要先扣住，否则 ```json 会先流出去。
  if (/^```(?:json)?\s*$/i.test(s)) return true
  const body = s.replace(/^```(?:json)?\s*/i, "").replace(/\s+/g, "").toLowerCase()
  const marker = '{"action":'
  return marker.startsWith(body) || body.startsWith(marker)
}

