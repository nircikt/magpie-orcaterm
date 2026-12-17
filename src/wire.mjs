// src/wire.mjs —— 上游 SSE → OpenAI chat.completion(.chunk)
//
// 上游的流比标准 SSE 脏得多，这个文件就是那层「脏活」：
//   · 三套正文来源：`content`（增量）/ `reasoningContent`（思考增量）/ `fullContent`（累计全文）
//     —— `fullContent` 必须换算成增量，否则整段正文会重复发一遍
//   · 行尾三种：`\n`、`\r\n`、只有 `\r`
//   · 一个 SSE 帧会被拆到多个 chunk 里；多字节汉字会被切在字符中间（TextDecoder 的 stream 模式）
//   · 上游常常**不发 `[DONE]` 就直接关流** → 自己补 finish_reason，否则客户端一直等
//   · 上游可能根本不发 SSE（HTTP 200 + HTML 登录页 / JSON 错误信封）→ 必须抛显式错误，
//     否则解析器静默吞掉，客户端收到一个空的 200 回答（SPEC 铁律 4）
//   · `stream_options.include_usage` → 末尾补一个 `choices: []` 的 usage 帧
//
// 另外透出上游的意图头 `X-OrcaTerm-Action`（ask / review / done）：上游经常先反问
// 「是否按这个思路开始执行？」，那是**正常 200 + finish_reason stop**，意图只在头里；
// 不透出的话客户端会把反问当成最终答案。

import { randomUUID } from "node:crypto"

import { DEFAULT_MODEL } from "./context.mjs"
import { classifyUpstream, isAuthFailure, isRateLimit, toOpenAiError } from "./errors.mjs"
import {
  detectAction,
  parseAnswerEnvelope,
  parseIncompleteEnvelope,
  startsAsEnvelope,
  stripAnswerEnvelope,
  trailingEnvelopeStart,
} from "./envelope.mjs"

/** 只在开头读这么多字符用于判断「这是不是 SSE」。够看出 HTML/JSON，又不会拖慢首字节。 */
const HEAD_SNIFF_LIMIT = 4096

/** 收尾标记：OpenAI 客户端认它，缺了它有的 SDK 会一直等。 */
const DONE_FRAME = "data: [DONE]\n\n"

/**
 * `[DONE]` 只认整行 data 字段，容忍行尾空格与 `\r`。
 * `data: [DONE] extra` / `x-data: [DONE]` 不算结束（整行锚定）。
 */
function isDoneLine(line) {
  return /^\s*data\s*:\s*\[DONE\]\s*$/i.test(String(line ?? ""))
}

// ---- 错误 -------------------------------------------------------------------

/** classifyUpstream() 的结果 → 带 status/type/signIn 的 Error（loader 直接读这些字段）。 */
function upstreamFailure(info) {
  const err = new Error(String(info?.message ?? "上游返回了未知错误"))
  err.statusCode = Number(info?.status) || 502
  err.type = String(info?.type ?? "upstream_error")
  if (info?.signIn) err.signIn = info.signIn
  if (info?.code !== undefined) err.code = info.code
  return err
}

/** 任何上游 payload（JSON / 文本 / HTML / [ERROR] 文本）→ 归一错误。 */
function failureFrom(payload) {
  return upstreamFailure(classifyUpstream(payload))
}

function hasFrameBody(d) {
  return (
    typeof d?.content === "string" && d.content !== "" ||
    typeof d?.fullContent === "string" && d.fullContent !== "" ||
    typeof d?.reasoningContent === "string" && d.reasoningContent !== "" ||
    typeof d?.reasoning === "string" && d.reasoning !== ""
  )
}

/**
 * 流中出现的错误信封：先按鉴权/限流判，再按 code/error/success 判。
 *
 * 为什么不能只嗅探开头：上游常见的形态是 `content` 帧之后再来
 * `{"code":429,...}`。旧实现把它当普通帧忽略，最后返回 200 + 半截正文，
 * 宿主完全看不到 429/401。
 */
function errorInfoOf(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null
  const code = d.code ?? d.Code
  if (hasFrameBody(d)) {
    // 正常正文里出现 “token expired” 不能当鉴权失败；只有显式错误字段才拦截。
    if (d.error || d.success === false) return classifyUpstream(d)
    const n = Number(code)
    if (Number.isFinite(n) && n >= 400) return classifyUpstream(d)
    return null
  }
  if (isRateLimit(d) || isAuthFailure(d)) return classifyUpstream(d)
  if (d.error || d.success === false) return classifyUpstream(d)
  if (code !== undefined && code !== null && String(code).trim() !== "") {
    const n = Number(code)
    if (Number.isFinite(n) && n >= 400) return classifyUpstream(d)
  }
  return null
}

function emptyFailure(message, code = "upstream_empty") {
  const err = upstreamFailure({ status: 502, type: "upstream_error", message })
  err.code = code
  return err
}

// ---- 小工具 -----------------------------------------------------------------

/**
 * 从「上游响应」上读一个头。
 * 兼容三种来源：`Response`（有 headers + body）、`{ body, headers }`、以及挂在流对象上的
 * `headers`。头值大小写不敏感。
 */
function headerValue(source, name) {
  const headers = source?.headers
  if (!headers) return ""
  const lower = String(name).toLowerCase()
  if (typeof headers.get === "function") {
    const v = headers.get(name)
    return v == null ? "" : String(v)
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key]
      return v == null ? "" : String(v)
    }
  }
  return ""
}

/** 把意图头交给调用方；回调自己炸了不该拖垮流。 */
function notifyAction(source, onAction) {
  if (typeof onAction !== "function") return
  const value = String(headerValue(source, "x-orcaterm-action") ?? "")
    .trim()
    .toLowerCase()
  if (!value) return
  try {
    onAction(value)
  } catch {
    /* 忽略：诊断回调的问题不是协议问题 */
  }
}

/**
 * 切出完整行。三种行尾（`\n` / `\r\n` / `\r`）都认，剩下的尾巴原样返回。
 *
 * ⚠ 只看到一个 `\r` 就当行尾：`\r\n` 被拆到两个 chunk 时，下一个 chunk 开头的 `\n`
 * 只会多产生一条空行（空行本来就跳过），不会把下一帧的正文粘坏。
 */
function takeLines(buf) {
  const lines = []
  let start = 0
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i]
    if (ch === "\n") {
      lines.push(buf.slice(start, i))
      start = i + 1
    } else if (ch === "\r") {
      lines.push(buf.slice(start, i))
      if (buf[i + 1] === "\n") i += 1
      start = i + 1
    }
  }
  return { lines, rest: buf.slice(start) }
}

const SSE_FIELDS = ["data", "event", "id", "retry"]

/**
 * 头部嗅探：`html` / `json` / `other`（纯文本）说明上游没发 SSE；
 * `sse` 说明认出了 SSE 字段名；`unknown` 说明还不够判断（字段名可能还没写完）。
 *
 * 为什么必须在这里判：上游 200 + HTML 登录页时，SSE 解析器会一行都认不出来、
 * 静默返回空回答 —— 客户端看到的是「模型不说话」，实际是登录过期了。
 */
function sniffHead(text) {
  const t = String(text ?? "").replace(/^\uFEFF/, "").replace(/^[\s]+/, "")
  if (!t) return "unknown"
  const first = t[0]
  if (first === "<") return "html"
  if (first === "{" || first === "[") return "json"
  const lower = t.toLowerCase()
  if (lower.startsWith(":")) return "sse" // SSE 注释/心跳行
  for (const field of SSE_FIELDS) {
    if (field.startsWith(lower)) return "unknown" // "da" 这种还没写完
    if (lower.startsWith(field)) {
      const rest = lower.slice(field.length).replace(/^\s+/, "")
      if (rest.startsWith(":")) return "sse"
      return rest ? "other" : "unknown"
    }
  }
  return "other"
}

function tryJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

// ---- 读取上游 ---------------------------------------------------------------

/** 把各种「响应体」摊成字符串块流：string / bytes / ReadableStream / Response / 迭代器。 */
async function* chunksOf(source) {
  if (source == null) return
  if (typeof source === "string") {
    yield source
    return
  }
  if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
    yield source
    return
  }
  // Response 或 { body, headers }：真正的流在 .body 上（头已经被 notifyAction 读过了）
  if (typeof source.getReader !== "function" && "body" in Object(source)) {
    if (!source.body) throw emptyFailure("上游响应没有 body（空响应）")
    yield* chunksOf(source.body)
    return
  }
  if (typeof source.getReader === "function") {
    const reader = source.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined && value !== null) yield value
      }
    } finally {
      // 客户端断开 / 提前收尾时把上游一起关掉，否则连接泄漏
      try {
        void reader.cancel().catch(() => {})
      } catch {
        /* 已经释放 */
      }
      try {
        reader.releaseLock()
      } catch {
        /* 还有未完成的 read 持有锁，取消完成后自然释放 */
      }
    }
    return
  }
  if (typeof source[Symbol.asyncIterator] === "function") {
    for await (const value of source) yield value
    return
  }
  if (typeof source[Symbol.iterator] === "function") {
    for (const value of source) yield value
    return
  }
  throw emptyFailure("无法读取上游响应体（既不是流也不是文本）")
}

/**
 * 读完整个上游流，逐帧回调；顺手把「这不是 SSE」「这是错误」「这是空流」判掉。
 *
 * @param {any} upstreamBody 上游响应体
 * @param {(frame: object) => void} onFrame 收到一个 `data:` JSON 对象
 * @param {{ cancelled?: boolean }} [control] 客户端取消时会被置位，读到下一块就收手
 * @returns {Promise<{frames: number, cancelled: boolean}>}
 */
async function readUpstream(upstreamBody, onFrame, control) {
  const decoder = new TextDecoder()
  let buf = ""
  let head = ""
  let sawData = false
  let frames = 0

  const absorb = (line) => {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith("data:")) return
    sawData = true
    if (isDoneLine(line)) return
    const payload = trimmed.slice(5).trim()
    if (!payload) return
    // 上游用这两个标记表达「流结束了」，`[ERROR]` 后面跟的是人话
    if (payload.startsWith("[ABORTED]")) return
    if (payload.startsWith("[ERROR]")) {
      throw failureFrom(payload.replace(/^\[ERROR\]:?\s*/, "") || "上游在流里返回了错误")
    }
    const obj = tryJson(payload)
    if (!obj) {
      // 很像 JSON 的半包先放过（多行 data / 分片），纯文本 data 必须当上游错误，
      // 否则会被静默丢掉，最后只剩“空回复”。
      if (!/^[\[{"]/.test(payload)) throw failureFrom(payload)
      return
    }
    const info = errorInfoOf(unwrapFrame(obj))
    if (info) throw upstreamFailure(info)
    frames += 1
    onFrame(obj)
  }

  try {
    for await (const value of chunksOf(upstreamBody)) {
      // 客户端已经断开：立刻收手（chunksOf 的 finally 会把上游 reader 一起取消，
      // 否则调用方放弃之后连接还会一直挂着读下去）
      if (control?.cancelled) return { frames, cancelled: true }
      const text = typeof value === "string" ? value : decoder.decode(value, { stream: true })
      if (!text) continue
      buf += text

      if (head.length < HEAD_SNIFF_LIMIT) {
        head += text
        const verdict = sniffHead(head)
        // html / 纯文本立刻判死：早报错能省掉整条流的等待
        if (verdict === "html" || verdict === "other") throw failureFrom(head)
        if (verdict === "json") {
          // JSON 错误信封（含 `{"code":429}`）可能还没收全，收全了再归一
          const obj = tryJson(head.replace(/^[\s\uFEFF]+/, ""))
          if (obj) throw failureFrom(obj)
        }
      }

      const { lines, rest } = takeLines(buf)
      buf = rest
      for (const line of lines) absorb(line)
    }
    // 冲掉 TextDecoder 里剩余的多字节尾巴
    buf += decoder.decode()
  } finally {
    /* chunksOf 自己负责释放 reader */
  }

  if (buf.trim()) absorb(buf)

  if (!sawData) {
    const text = head.trim()
    if (!text) throw emptyFailure("上游返回了空响应（HTTP 200，没有任何内容）")
    // 流结束时才收全的 JSON / HTML / 纯文本：走同一条归一
    throw failureFrom(text)
  }
  if (frames === 0) throw emptyFailure("上游只发了结束标记，没有正文帧（空回复）")
  return { frames, cancelled: false }
}

// ---- 单帧语义 ---------------------------------------------------------------

/** 帧可能裸着，也可能包一层 `{data: {...}}`（两种都见过）。 */
function unwrapFrame(obj) {
  if (!obj || typeof obj !== "object") return null
  const inner = obj.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner
  return obj
}

/**
 * `fullContent` 是「到目前完整的全文」，换算成这一帧该发出去的增量。
 *
 * 两种情况：
 *   · 接着上一帧往上写（前缀一致）→ 差值就是增量
 *   · 改写了前面的内容（前缀不一致）→ 差值没有意义，整段重发，让客户端看到完整的新文本。
 *     只取 slice(sent.length) 会把 "abc" 之后的 "xyzw" 发成 "w"，两半拼成乱码。
 */
function fullToDelta(full, sent) {
  if (full === sent) return ""
  if (full.startsWith(sent)) return full.slice(sent.length)
  // 流式响应是 append-only：客户端会把每个 delta 拼起来，重发全文必然重复。
  // 上游改写前缀时无法回撤已发内容，这里只能不再发增量；非流式仍用 latestFull
  // 拿到最终全文。宁可在极端改写场景少一段，也不要把两半拼成乱码。
  return ""
}

/**
 * 单帧解析：区分正文 / 思考 / 累计全文。
 *
 * `state` 记录已经发出去的内容（`sentContent` / `sentReasoning`），`fullContent` 的换算
 * 全靠它 —— 同一个 state 必须贯穿整条流，否则重复输出。
 *
 * @param {object} obj 上游帧
 * @param {{ sentContent?: string, sentReasoning?: string }} [state]
 * @returns {{ content?: string, reasoning?: string }}
 */
export function parseDelta(obj, state = {}) {
  const d = unwrapFrame(obj)
  const out = {}
  if (!d) return out

  const sentContent = typeof state.sentContent === "string" ? state.sentContent : ""
  const sentReasoning = typeof state.sentReasoning === "string" ? state.sentReasoning : ""

  let content = ""
  if (typeof d.fullContent === "string") {
    state.latestFull = d.fullContent
    content = fullToDelta(d.fullContent, sentContent)
    if (!content && d.fullContent !== sentContent) state.rewritten = true
  } else if (typeof d.content === "string") {
    content = d.content
  }
  if (content) {
    out.content = content
    state.sentContent = sentContent + content
  }

  // `reasoningContent` 是思考增量；少数实现叫 `reasoning`（字符串）。
  // `reasoning: true` 只是「这一帧是思考」的布尔标记，没有正文，别当文本发出去。
  let reasoning = ""
  if (typeof d.reasoningContent === "string") reasoning = d.reasoningContent
  else if (typeof d.reasoning === "string") reasoning = d.reasoning
  if (reasoning) {
    out.reasoning = reasoning
    state.sentReasoning = sentReasoning + reasoning
  }

  return out
}

// ---- OpenAI 形状 -------------------------------------------------------------

/** 上游不给 token 数，这里按字符估：CJK 约 1 token/字，拉丁约 4 字符/token。 */
export function estimateTokens(text) {
  let tokens = 0
  for (const ch of String(text ?? "")) {
    tokens += ch.codePointAt(0) > 0x2e80 ? 1 : 0.25
  }
  return Math.ceil(tokens)
}

/**
 * 把上游 SSE 翻译成 OpenAI `chat.completion.chunk` 的**文本流**（ReadableStream<string>）。
 *
 * 为什么是字符串而不是字节：调用方拿到就能直接塞进 `Response`/SSE 写回，不需要再编码一次；
 * 解码的责任在这个文件里（多字节汉字切在字符中间只有这里看得见）。
 *
 * @param {any} upstreamBody 上游响应（`Response` / `ReadableStream` / 字符串都收）
 * @param {{ model?: string, includeUsage?: boolean, includeReasoning?: boolean, promptTokens?: number,
 *           onAction?: (name: string) => void }} options
 */
export function translateSse(
  upstreamBody,
  { model, includeUsage = false, includeReasoning = false, promptTokens = 0, onAction } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const state = { sentContent: "", sentReasoning: "" }
  /** 客户端断开时置位：让读循环在下一块就收手 */
  const control = { cancelled: false }

  const frame = (delta, finish = null, extra = {}) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
      ...extra,
    })}\n\n`

  // usage 帧的形状是固定的 `choices: []`：OpenAI 的客户端只在空 choices 的帧里读 usage
  const usageFrame = (usage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [],
      usage,
    })}\n\n`

  return new ReadableStream({
    async start(controller) {
      let closed = false
      const push = (text) => {
        if (closed) return
        try {
          controller.enqueue(text)
        } catch {
          closed = true // 客户端已经走了
        }
      }

      try {
        // 意图头先透出：反问（ask/review）在正文开始前就该让调用方知道
        notifyAction(upstreamBody, onAction)

        // 第一帧带 role，客户端靠它初始化 message
        push(frame({ role: "assistant", content: "" }))

        // 边流边发，但绝不把控制信封推出去：
        //   · 整段从头就像信封（含 ```json 围栏）→ 整轮扣住，收尾统一解包；
        //   · 普通正文 + 尾部候选信封 → 只扣住候选起点之后的部分。
        // 不再用“任意 {"action":” 前缀：那会把用户正常输出里的 JSON 代码块也当信封。
        let emitted = 0

        const flushPrefix = () => {
          const acc = state.sentContent ?? ""
          let safeLen = acc.length
          if (startsAsEnvelope(acc)) safeLen = 0
          else {
            const candidate = trailingEnvelopeStart(acc)
            if (candidate >= 0) safeLen = candidate
          }
          if (safeLen > emitted) {
            push(frame({ content: acc.slice(emitted, safeLen) }))
            emitted = safeLen
          }
        }

        const done = await readUpstream(
          upstreamBody,
          (obj) => {
            const delta = parseDelta(obj, state)
            if (delta.reasoning && includeReasoning) {
              push(frame({ reasoning_content: delta.reasoning }))
            }
            if (delta.content) flushPrefix()
          },
          control,
        )
        // 客户端已经走了：不要再补帧，也别把上游读下去
        if (control.cancelled || done.cancelled) {
          closed = true
          try {
            controller.close()
          } catch {
            /* 已被取消 */
          }
          return
        }

        // 收尾：先解包信封（completion / ask / review 都要），再把手里保留的那段发出去。
        // 关键：信封解析成功但正文为空时不能回退成原始 JSON；只有解析失败（普通文本）
        // 才走 stripAnswerEnvelope 的兜底。
        const fullText =
          state.rewritten && typeof state.latestFull === "string" ? state.latestFull : state.sentContent ?? ""
        const parsed = parseAnswerEnvelope(fullText)
        let finalText
        if (parsed) finalText = parsed.text
        else if (startsAsEnvelope(fullText) && detectAction(fullText)) {
          const salvaged = parseIncompleteEnvelope(fullText)
          if (!salvaged) {
            throw emptyFailure(
              "上游返回了未闭合的控制信封，已拦截，不能把原始 JSON 当答案。请重试。",
              "envelope_incomplete",
            )
          }
          finalText = salvaged.text
        } else {
          finalText = stripAnswerEnvelope(fullText)
        }
        // 信封里的 thinking 当思考补发：上游把思考放在信封字段里，不走 reasoningContent
        const envelopeReasoning = parsed?.reasoning || parseIncompleteEnvelope(fullText)?.reasoning || ""
        if (includeReasoning && envelopeReasoning && envelopeReasoning !== state.sentReasoning) {
          push(frame({ reasoning_content: envelopeReasoning }))
          state.sentReasoning = envelopeReasoning
        }
        if (!finalText.trim()) {
          // reasoning 不是最终答案。只有思考没有正文时明确报错，交给客户端/用户重试。
          if (state.sentReasoning) {
            throw emptyFailure(
              "上游只返回了思考内容，没有最终答复。请重试，或把问题改得更明确。",
              "reasoning_only",
            )
          }
          throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")
        }
        // 上游改写 fullContent 前缀时，append-only 流无法回撤。若已经发过正文，
        // 明确报 content_rewritten，而不是静默截断；若还没发正文，可以直接发最终全文。
        if (state.rewritten && emitted > 0) {
          throw emptyFailure(
            "上游改写了已经发出的正文，流式无法安全替换。请重试这次请求。",
            "content_rewritten",
          )
        }
        if (finalText.length > emitted) {
          push(frame({ content: finalText.slice(emitted) }))
        }
        emitted = Math.max(emitted, finalText.length)
        state.sentContent = finalText

        // 上游不发 [DONE] 就关流是常态：finish_reason 必须由我们补上
        const finalAction = parsed?.action || detectAction(fullText)
        push(frame({}, "stop", finalAction ? { action: finalAction } : {}))
        if (includeUsage) {
          const completion = estimateTokens(state.sentContent)
          push(
            usageFrame({
              prompt_tokens: promptTokens,
              completion_tokens: completion,
              total_tokens: promptTokens + completion,
            }),
          )
        }
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 已经关闭 */
        }
      } catch (err) {
        if (closed) return
        // 200 已经发出去了，不能再改 HTTP 状态；用 OpenAI 风格的 error 帧收口。
        const payload = toOpenAiError(err)
        if (err?.signIn === "expired") {
          payload.error.type = "authentication_error"
          payload.error.code = "sign_in_expired"
        }
        if (err?.code === "reasoning_only" || err?.code === "content_rewritten") {
          payload.error.retryable = true
        }
        push(`data: ${JSON.stringify(payload)}\n\n`)
        push(frame({}, "error"))
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 流已被取消 */
        }
      }
    },
    cancel() {
      // 客户端断开：标记取消，读循环下一块就 return，chunksOf 的 finally 顺手取消上游
      control.cancelled = true
    },
  })
}

/**
 * 非流式：把 SSE 流聚合成一个完整的 `chat.completion` 对象。
 *
 * 与流式共用同一套帧语义（`parseDelta`），两条路径不会各自漂移。
 */
export async function collectCompletion(
  upstreamBody,
  { model, includeUsage = false, includeReasoning = false, promptTokens = 0, onAction } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const state = { sentContent: "", sentReasoning: "" }

  notifyAction(upstreamBody, onAction)
  await readUpstream(upstreamBody, (obj) => {
    parseDelta(obj, state) // 累积发生在 state 上
  })

  // fullContent 改写前缀时，流式无法回撤；非流式用 latestFull 拿最终全文。
  let content = state.latestFull ?? state.sentContent
  let reasoning = state.sentReasoning
  // 上游常把答案包进自己的动作信封：
  //   {"action":"completion","taskCompletion":"…"}       ← 直接答案
  //   {"action":"ask","question":"…","options":[…]}}     ← 任务型请求的反问（无 taskCompletion）
  // 直接透传用户会看到一堆带花括号的 JSON（实测 kimi-k3 / OrcaTerm 任务型都这样）
  const parsed = parseAnswerEnvelope(content)
  if (parsed) {
    content = parsed.text
    // 信封里的 thinking 是上游的思考，放进 reasoning_content（客户端按思考显示）
    if (parsed.reasoning) reasoning = parsed.reasoning
  } else if (startsAsEnvelope(content) && detectAction(content)) {
    const salvaged = parseIncompleteEnvelope(content)
    if (!salvaged) {
      throw emptyFailure(
        "上游返回了未闭合的控制信封，已拦截，不能把原始 JSON 当答案。请重试。",
        "envelope_incomplete",
      )
    }
    content = salvaged.text
    if (salvaged.reasoning) reasoning = salvaged.reasoning
  } else {
    content = stripAnswerEnvelope(content)
  }
  if (!String(content).trim()) {
    if (reasoning) {
      throw emptyFailure(
        "上游只返回了思考内容，没有最终答复。请重试，或把问题改得更明确。",
        "reasoning_only",
      )
    }
    throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")
  }

  const message = { role: "assistant", content }
  if (reasoning && includeReasoning) message.reasoning_content = reasoning

  const completion = {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }],
    // 把上游的 action 一起带给 loader：loader 据此设置 X-OrcaTerm-Action，
    // 客户端才知道这是「反问（ask）」还是「最终答案（completion）」
    ...(parsed?.action ? { action: parsed.action } : {}),
  }
  if (includeUsage) {
    const tokens = estimateTokens(content)
    completion.usage = { prompt_tokens: promptTokens, completion_tokens: tokens, total_tokens: promptTokens + tokens }
  }
  return completion
}

/** 把已经聚合好的 chat.completion 转成 OpenAI SSE 文本流。 */
export function completionToSse(completion, { includeUsage = false } = {}) {
  const id = String(completion?.id ?? `chatcmpl-${randomUUID()}`)
  const created = Number(completion?.created) || Math.floor(Date.now() / 1000)
  const model = String(completion?.model ?? DEFAULT_MODEL)
  const message = completion?.choices?.[0]?.message ?? {}
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  const content = typeof message.content === "string" ? message.content : ""
  const action = typeof completion?.action === "string" ? completion.action : ""

  const frame = (delta, finish = null, extra = {}) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
      ...extra,
    })}\n\n`

  let out = frame({ role: "assistant", content: "" })
  if (reasoning) out += frame({ reasoning_content: reasoning })
  if (content) out += frame({ content })
  out += frame({}, "stop", action ? { action } : {})
  if (includeUsage && completion?.usage && typeof completion.usage === "object") {
    out += `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: completion.usage,
    })}\n\n`
  }
  return out + DONE_FRAME
}

// 兼容旧调用点 / 测试：信封解析的实现只有一个文件。
export {
  detectAction,
  isActionEnvelope,
  parseAnswerEnvelope,
  stripAnswerEnvelope,
  stripTrailingEnvelope,
  unwrapAnswer,
} from "./envelope.mjs"
