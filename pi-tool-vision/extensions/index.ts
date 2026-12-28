// pi-tool-vision：pi Agent 原生扩展（由 Qoder/MCP 插件 qoder-tool-vision 移植）。
// 把图片理解路由到任意 OpenAI 兼容视觉模型，让纯文本对话模型也能"看图"。
// 零第三方依赖，只用 Node 内建模块与 pi 宿主模块。
//
// 六个工具：describe_image / ocr_image / locate_in_image /
// probe_vision_model / vision_status / configure_vision。
//
// 配置默认值与 dsh-tool-vision 的 Config 一一对应，DSH 里配好的可以直接搬。
// 配置文件默认 ~/.pi-tool-vision/settings.json；若不存在则回退只读加载
// 旧版 ~/.qoder-tool-vision/settings.json（Qoder 版共用）。
//
// 失败语义（沿用上游契约）：
// - VISION_BACKEND_UNAVAILABLE：鉴权/配额/端点/网络问题，换措辞重试没有用
// - VISION_CONTENT_FILTERED：图片被端点内容策略拒绝，不是故障，请换图
// - 探针 unknown：只能说明"这次没测成"，不能报告"模型不支持图片"
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_NAME = "pi-tool-vision";
const EXT_VERSION = "0.1.0";

// ---------------------------------------------------------------- 配置 ---
const DEFAULTS = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  apiKeyEnv: "VISION_API_KEY",
  model: "gpt-4o-mini",
  maxTokens: 4096,
  timeoutMs: 60000,
  maxImageBytes: 10 * 1024 * 1024,
  maxImagesPerCall: 4,
  detail: "auto",
};
type VisionSettings = typeof DEFAULTS;

/** 数据目录：PI_TOOL_VISION_HOME > QODER_VISION_HOME（兼容旧版）> ~/.pi-tool-vision */
function dataDir(): string {
  if (process.env.PI_TOOL_VISION_HOME) return process.env.PI_TOOL_VISION_HOME;
  if (process.env.QODER_VISION_HOME) return process.env.QODER_VISION_HOME;
  return path.join(os.homedir(), ".pi-tool-vision");
}

function settingsPath(): string {
  return path.join(dataDir(), "settings.json");
}

/** 旧版 Qoder 插件的配置文件，仅在新配置不存在时只读回退。 */
const LEGACY_SETTINGS = path.join(os.homedir(), ".qoder-tool-vision", "settings.json");

function loadSettingsFile(file: string): Record<string, any> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : {};
  } catch {
    return {};
  }
}

function loadSettings(): VisionSettings {
  let file = loadSettingsFile(settingsPath());
  if (Object.keys(file).length === 0 && fs.existsSync(LEGACY_SETTINGS)) {
    file = loadSettingsFile(LEGACY_SETTINGS); // 兼容 Qoder 版已有配置
  }
  const s: VisionSettings = Object.assign({}, DEFAULTS, file);
  if (process.env.VISION_BASE_URL) s.baseUrl = process.env.VISION_BASE_URL;
  if (process.env.VISION_MODEL) s.model = process.env.VISION_MODEL;
  return s;
}

function saveSettings(patch: Record<string, any>): VisionSettings {
  const file = loadSettingsFile(settingsPath());
  const next = Object.assign({}, file, patch);
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(settingsPath(), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function resolveApiKey(cfg: VisionSettings): string {
  if (cfg.apiKey) return cfg.apiKey;
  if (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]) return process.env[cfg.apiKeyEnv];
  return process.env.OPENAI_API_KEY || "";
}

function maskSecret(value: string): string {
  if (typeof value !== "string" || value.length === 0) return "(unset)";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/** 脱敏后端消息里的密钥形态串；只对来自端点的文本调用，不误伤路径。 */
function redact(text: unknown): string {
  return String(text ?? "")
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***");
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** 有些模型会在路径参数前带 @ 前缀，这里一并去掉。 */
function normalizePathArg(p: string): string {
  const s = String(p).trim();
  return s.startsWith("@") ? s.slice(1) : s;
}

// 端点内容安全拒绝不是宕机：是图片被拒。
const CONTENT_FILTER_RE =
  /敏感|不安全|内容审核|内容安全|政策|content.?filter|safety|inappropriate|flagged|拒绝.?内容|违反.*(规范|政策|安全)|violat/i;

const IMAGE_EXTENSIONS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

function mediaTypeOfPath(p: string): string | undefined {
  const m = String(p).toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? IMAGE_EXTENSIONS[m[1]] : undefined;
}

/** 从魔数字节识别格式；粘贴的附件常常没有扩展名。 */
function sniffMediaType(bytes: Buffer): string | undefined {
  if (!bytes || bytes.length < 12) return undefined;
  const head = (off: number, n: number) => {
    const parts: string[] = [];
    for (let i = off; i < off + n; i++) parts.push(bytes[i].toString(16).padStart(2, "0"));
    return parts.join("");
  };
  if (head(0, 8) === "89504e470d0a1a0a") return "image/png";
  if (head(0, 3) === "ffd8ff") return "image/jpeg";
  const riff = head(0, 4);
  if (riff === "52494646" && head(8, 4) === "57454250") return "image/webp";
  if (riff === "47494638") return "image/gif";
  if (head(0, 2) === "424d") return "image/bmp";
  return undefined;
}

// ------------------------------------------------------------ 像素尺寸 ---
// 定位需要真实像素范围才能让返回的框可用。只从容器头解码（全程无重采样）。
function pngDims(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 24) return undefined;
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  return w > 0 && h > 0 ? { width: w, height: h } : undefined;
}

function jpegDims(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const h = b.readUInt16BE(i + 5);
      const w = b.readUInt16BE(i + 7);
      return w > 0 && h > 0 ? { width: w, height: h } : undefined;
    }
    i += 2 + len;
  }
  return undefined;
}

function webpDims(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 30) return undefined;
  const tag = b.toString("ascii", 12, 16);
  if (tag === "VP8X") {
    const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
    const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    return { width: w, height: h };
  }
  if (tag === "VP8L") {
    const w = 1 + (b[21] | ((b[22] & 0x3f) << 8));
    const h = 1 + (((b[22] & 0xc0) >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10));
    return { width: w, height: h };
  }
  if (tag === "VP8 ") {
    const w = (b[26] | (b[27] << 8)) & 0x3fff;
    const h = (b[28] | (b[29] << 8)) & 0x3fff;
    return w > 0 && h > 0 ? { width: w, height: h } : undefined;
  }
  return undefined;
}

function imageDimensions(bytes: Buffer, mediaType?: string): { width: number; height: number } | undefined {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (mediaType === "image/png") return pngDims(b);
  if (mediaType === "image/jpeg") return jpegDims(b);
  if (mediaType === "image/webp") return webpDims(b);
  if (mediaType === "image/gif") {
    if (b.length < 10) return undefined;
    const w = b[6] | (b[7] << 8);
    const h = b[8] | (b[9] << 8);
    return w > 0 && h > 0 ? { width: w, height: h } : undefined;
  }
  if (mediaType === "image/bmp") {
    if (b.length < 26) return undefined;
    const w = b.readInt32LE(18);
    const h = Math.abs(b.readInt32LE(22));
    return w > 0 && h > 0 ? { width: w, height: h } : undefined;
  }
  return undefined;
}

// ----------------------------------------------------------------- 输入 ---
const MAX_REMOTE_BYTES = 20 * 1024 * 1024;

async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
    return buf;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

async function fetchWithTimeout(url: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    return await fetch(url, { signal: combined, redirect: "follow" });
  } catch (err) {
    const cause = (err as any)?.cause?.message ? ` (${(err as any).cause.message})` : "";
    throw new Error(`fetching image URL failed: ${url}${cause}`);
  }
}

interface LoadedImages {
  bytes: Buffer;
  mediaType: string;
  source: string;
}

/**
 * 把一个工具参数解析为图片字节。接受绝对/`~` 本地路径或 http(s) 图片 URL。
 * SVG 有意拒绝：聊天端点很少栅格化它，静默的错误答案比明确报错更糟。
 */
async function loadImage(input: string, cfg: VisionSettings, signal?: AbortSignal): Promise<LoadedImages> {
  const raw = normalizePathArg(String(input || "").trim());
  if (!raw) throw new Error("empty image argument");
  if (/^https?:\/\//i.test(raw)) {
    const res = await fetchWithTimeout(raw, cfg.timeoutMs, signal);
    if (!res.ok) throw new Error(`image URL returned ${res.status}: ${raw}`);
    const bytes = await readBounded(res, MAX_REMOTE_BYTES);
    const ctype = String(res.headers.get("content-type") || "").split(";")[0].trim();
    const mediaType = sniffMediaType(bytes) || (ctype.startsWith("image/") ? ctype : undefined);
    if (!mediaType) throw new Error(`URL is not a supported image: ${raw}`);
    if (bytes.length > cfg.maxImageBytes) {
      throw new Error(
        `image is ${(bytes.length / 1048576).toFixed(1)}MB, over maxImageBytes (${(cfg.maxImageBytes / 1048576).toFixed(1)}MB); raise the limit or use a smaller image`,
      );
    }
    return { bytes, mediaType, source: raw };
  }
  const abs = path.resolve(expandHome(raw));
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`image not found: ${abs}`);
  }
  if (!st.isFile()) throw new Error(`not a file: ${abs}`);
  if (st.size > cfg.maxImageBytes) {
    throw new Error(
      `image is ${(st.size / 1048576).toFixed(1)}MB, over maxImageBytes (${(cfg.maxImageBytes / 1048576).toFixed(1)}MB); raise the limit or use a smaller image`,
    );
  }
  const bytes = fs.readFileSync(abs);
  const mediaType = sniffMediaType(bytes) || mediaTypeOfPath(abs);
  if (!mediaType) throw new Error(`unsupported image format (need png/jpeg/webp/gif/bmp): ${abs}`);
  if (mediaType === "image/svg+xml") throw new Error(`SVG is not sent to vision endpoints: ${abs}`);
  return { bytes, mediaType, source: abs };
}

function bytesToDataUrl(bytes: Buffer, mediaType?: string): string {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return `data:${mediaType || "image/png"};base64,${buf.toString("base64")}`;
}

// -------------------------------------------------------- 视觉请求 ---
/** 一次带图片块的 chat/completions 调用；文本指令在前，截断的模型也能看到。 */
async function callVision(
  cfg: VisionSettings,
  instruction: string,
  dataUrls: string[],
  detail: string | undefined,
  opts: { allowEmpty?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const key = resolveApiKey(cfg);
  if (!key) {
    throw new Error("vision API key missing: run configure_vision (apiKey), set the VISION_API_KEY environment variable, or set OPENAI_API_KEY");
  }
  const base = cfg.baseUrl.endsWith("/") ? cfg.baseUrl : `${cfg.baseUrl}/`;
  // 必须基于带尾斜杠的 base 解析，否则 URL 会用 "chat/completions" 替换掉 "/v1" 段
  const endpoint = new URL("chat/completions", base);
  const content: any[] = [{ type: "text", text: instruction }];
  for (const url of dataUrls) {
    content.push({ type: "image_url", image_url: detail && detail !== "auto" ? { url, detail } : { url } });
  }
  const timeoutSignal = AbortSignal.timeout(cfg.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: "user", content }], max_tokens: cfg.maxTokens }),
    signal,
  });
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const detailText = body?.error?.message || res.statusText;
    if (CONTENT_FILTER_RE.test(String(detailText))) {
      const err = new Error("图片被视觉端点的内容安全策略拒绝。这不是网络或配置问题，请换一张图片再试。") as Error & { code?: string };
      err.code = "VISION_CONTENT_FILTERED";
      throw err;
    }
    throw new Error(`vision endpoint returned ${res.status}: ${detailText} (endpoint ${endpoint})`);
  }
  const message = body?.choices?.[0]?.message;
  let answer = message && typeof message.content === "string" ? message.content : "";
  // 推理模型可能在 reasoning_content 里耗尽 max_tokens 而让 content 为空；
  // 推理文本仍然是我们要的答案。
  if (!answer.trim()) answer = message && typeof message.reasoning_content === "string" ? message.reasoning_content : "";
  if (!answer.trim()) {
    // 空回答对问答是失败，对"报告没有发现"是正确结果；期望为空的调用方显式声明。
    if (opts.allowEmpty) return "";
    throw new Error("vision endpoint returned an empty response");
  }
  return answer.trim();
}

interface VisionAnswer {
  ok: boolean;
  text?: string;
  code?: string;
  contentFiltered?: boolean;
  message?: string;
}

/** 统一的失败契约，Agent 不会对宕掉的端点反复重试。 */
async function answerVision(
  cfg: VisionSettings,
  instruction: string,
  images: LoadedImages[],
  options: { detail?: string; allowEmpty?: boolean; signal?: AbortSignal } = {},
): Promise<VisionAnswer> {
  try {
    const dataUrls = images.map((im) => bytesToDataUrl(im.bytes, im.mediaType));
    const text = await callVision(cfg, instruction, dataUrls, options.detail || cfg.detail, options);
    return { ok: true, text };
  } catch (err) {
    // Node 把传输失败包在裸 TypeError 里；有用的那一半在 cause 上。
    const baseMsg = String((err as any)?.message || err);
    const cause = (err as any)?.cause?.message ? ` (${(err as any).cause.message})` : "";
    const filtered = (err as any)?.code === "VISION_CONTENT_FILTERED";
    return {
      ok: false,
      code: filtered ? "VISION_CONTENT_FILTERED" : "VISION_BACKEND_UNAVAILABLE",
      contentFiltered: filtered,
      message: redact(baseMsg + cause),
    };
  }
}

// ------------------------------------------------------------ JSON 框 ---
/** 从话痨模型的回答里取出第一个完整 JSON 对象/数组。 */
function extractJson(text: unknown): any {
  const source = String(text == null ? "" : text);
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : source;
  const start = candidate.search(/[[{]/);
  if (start === -1) return undefined;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.length === 0 || stack.pop() !== ch) return undefined;
      if (stack.length === 0) {
        try {
          const value = JSON.parse(candidate.slice(start, i + 1));
          return value && typeof value === "object" ? value : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function normalizeElements(parsed: any, width: number, height: number) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.elements)) return undefined;
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));
  const elements: Array<{ number: number; label: string; box: { x1: number; y1: number; x2: number; y2: number } }> = [];
  for (const item of parsed.elements) {
    if (!item || typeof item !== "object" || !item.box || typeof item.box !== "object") continue;
    const x1 = Math.round(Number(item.box.x1));
    const y1 = Math.round(Number(item.box.y1));
    const x2 = Math.round(Number(item.box.x2));
    const y2 = Math.round(Number(item.box.y2));
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
    const box = {
      x1: clamp(x1, 0, width - 1),
      y1: clamp(y1, 0, height - 1),
      x2: clamp(x2, 1, width),
      y2: clamp(y2, 1, height),
    };
    if (box.x2 <= box.x1 || box.y2 <= box.y1) continue;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : `element ${elements.length + 1}`;
    elements.push({ number: elements.length + 1, label, box });
  }
  return { width, height, elements };
}

function normalizeDescribe(parsed: any) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const layout = Array.isArray(parsed.layout)
    ? parsed.layout.filter((r: any) => r && typeof r === "object" && typeof r.region === "string" && typeof r.content === "string")
    : [];
  const entities = Array.isArray(parsed.entities)
    ? parsed.entities
        .filter((e: any) => e && typeof e === "object" && typeof e.type === "string" && typeof e.label === "string")
        .map((e: any) => ({ type: e.type, label: e.label }))
    : [];
  return {
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    layout,
    entities,
    text: typeof parsed.text === "string" ? parsed.text : "",
  };
}

function structuredDescribeInstruction(question: string): string {
  return (
    `Look at the image and answer the question: 「${String(question).slice(0, 1500)}」. ` +
    "Return ONE JSON object and nothing else, shaped EXACTLY as:\n" +
    '{"summary":"<1-2 sentence answer to the question>",' +
    '"layout":[{"region":"<e.g. top-left / header / center>","content":"<what is there>"}],' +
    '"entities":[{"type":"<button|input|text|image|link|icon|other>","label":"<name or text>"}],' +
    '"text":"<the full text visible in the image, transcribed in reading order>"}\n' +
    '- "layout" lists the main regions in reading order (top-to-bottom, left-to-right);\n' +
    '- "entities" lists notable elements; use only the listed type values;\n' +
    '- "text" is the verbatim transcription; write "" when the image contains no text.'
  );
}

function detectInstruction(target: string, width: number, height: number): string {
  return (
    `The image is ${width}x${height} pixels. Find every "${String(target).slice(0, 300)}" in it. ` +
    "Return ONE JSON object and nothing else, shaped EXACTLY as:\n" +
    '{"elements":[{"label":"<short element name>","box":{"x1":0,"y1":0,"x2":0,"y2":0}},...]}\n' +
    '- "elements" is every match, from top-left to bottom-right in reading order;\n' +
    "- every box is the tight bounding box in ORIGINAL image pixels, integers, 0 <= x1 < x2 <= " +
    `${width}, 0 <= y1 < y2 <= ${height}` +
    ';\n- if nothing matches, return {"elements":[]}.'
  );
}

// --------------------------------------------------- 实测能力探针 ---
// 一条路由可以「宣称」支持图片输入却实际拒绝。唯一非声明的信号是真实请求：
// 先做控制请求（路由到底能不能用？），再发两张纯色图，两张都必须读对，
// 猜出来的模型会失败。基础设施失败记 unknown，绝不当作能力结论。
const PROBE_IMAGE_SIZE = 32;
const PROBE_MAX_TOKENS = 2048;
const PROBE_TIMEOUT_MS = 60000;
const PROBE_MAX_BODY_BYTES = 1024 * 1024;
const PROBE_COLORS: Record<string, { rgb: [number, number, number]; accept: RegExp }> = {
  orange: { rgb: [230, 120, 30], accept: /\borange\b/i },
  blue: { rgb: [30, 90, 230], accept: /\bblue\b/i },
};
const PROBE_QUESTION = "What color is this image? Answer with one word.";
const PROBE_CONTROL_QUESTION = "Reply with the single word: ok";
const PROBE_CONTROL_ACCEPT = /\bok\b/i;
const UNSUPPORTED_IMAGE_RE =
  /does not support image|image input|unsupported content|unsupported_content|invalid content type|image_url|not a vision|vision.{0,12}not support|multimodal.{0,12}not/i;

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])));
  return Buffer.concat([length, tag, data, crc]);
}

/** 手工编码纯色 RGB PNG，保持扩展零依赖。 */
function makeSolidPng(rgb: [number, number, number], size = PROBE_IMAGE_SIZE): Buffer {
  const [red, green, blue] = rgb;
  const stride = size * 3 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const off = y * stride + 1 + x * 3;
      raw[off] = red;
      raw[off + 1] = green;
      raw[off + 2] = blue;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function solidColorDataUrl(rgb: [number, number, number]): string {
  return `data:image/png;base64,${makeSolidPng(rgb).toString("base64")}`;
}

function readAnswer(body: any): string {
  const message = body?.choices?.[0]?.message;
  const content = message && typeof message.content === "string" ? message.content.trim() : "";
  if (content) return content;
  return message && typeof message.reasoning_content === "string" ? message.reasoning_content.trim() : "";
}

interface ProbeTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxTokens: number;
}

async function probeRequest(target: ProbeTarget, content: any[]): Promise<{ ok: boolean; answer?: string; status?: number; message?: string }> {
  const base = target.baseUrl.endsWith("/") ? target.baseUrl : `${target.baseUrl}/`;
  const endpoint = new URL("chat/completions", base);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("probe request timed out")), target.timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: target.model, messages: [{ role: "user", content }], max_tokens: target.maxTokens }),
      signal: controller.signal,
    });
    const text = await readBounded(res, PROBE_MAX_BODY_BYTES);
    let body: any = null;
    try { body = JSON.parse(text.toString("utf8")); } catch { /* 非 JSON 响应 */ }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        message: String(body?.error?.message || body?.message || res.statusText || text.toString("utf8").slice(0, 200)),
      };
    }
    return { ok: true, answer: readAnswer(body) };
  } catch (err) {
    const baseMsg = String((err as any)?.message || err);
    const cause = (err as any)?.cause?.message ? ` (${(err as any).cause.message})` : "";
    return { ok: false, status: 0, message: baseMsg + cause };
  } finally {
    clearTimeout(timer);
  }
}

interface ProbeResult {
  support: "yes" | "no" | "unknown";
  detail: string;
  evidence: Record<string, any>;
}

async function probeModelCapability(target: ProbeTarget): Promise<ProbeResult> {
  const t: ProbeTarget = {
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    model: target.model,
    timeoutMs: Number.isFinite(target.timeoutMs) && target.timeoutMs > 0 ? target.timeoutMs : PROBE_TIMEOUT_MS,
    maxTokens: Number.isFinite(target.maxTokens) && target.maxTokens > 0 ? target.maxTokens : PROBE_MAX_TOKENS,
  };
  if (typeof t.baseUrl !== "string" || t.baseUrl.length === 0) return { support: "unknown", detail: "no baseUrl configured", evidence: {} };
  try {
    const u = new URL(t.baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("unsupported protocol");
  } catch {
    return { support: "unknown", detail: "baseUrl is not a valid HTTP(S) URL", evidence: {} };
  }

  const control = await probeRequest(t, [{ type: "text", text: PROBE_CONTROL_QUESTION }]);
  const controlAnswer = control.ok ? control.answer || "" : "";
  if (!(control.ok && PROBE_CONTROL_ACCEPT.test(controlAnswer))) {
    return {
      support: "unknown",
      detail: control.ok
        ? `control request returned an unusable answer (${controlAnswer.slice(0, 60) || "empty"})`
        : `control request failed with ${control.status || "a transport error"}: ${redact(control.message)}`,
      evidence: { control: control.ok ? controlAnswer.slice(0, 120) : redact(control.message) },
    };
  }

  const answers: Record<string, string> = {};
  for (const [name, spec] of Object.entries(PROBE_COLORS)) {
    const result = await probeRequest(t, [
      { type: "text", text: PROBE_QUESTION },
      { type: "image_url", image_url: { url: solidColorDataUrl(spec.rgb) } },
    ]);
    if (!result.ok) {
      if ([400, 415, 422].includes(result.status || 0) && UNSUPPORTED_IMAGE_RE.test(result.message || "")) {
        return { support: "no", detail: `the endpoint rejected the image part (${result.status}): ${redact(result.message)}`, evidence: { control: controlAnswer.slice(0, 120), answers } };
      }
      return { support: "unknown", detail: `image request failed with ${result.status || "a transport error"}: ${redact(result.message)}`, evidence: { control: controlAnswer.slice(0, 120), answers } };
    }
    answers[name] = (result.answer || "").slice(0, 120);
  }

  const correct = Object.entries(PROBE_COLORS).filter(([name, spec]) => spec.accept.test(answers[name] || ""));
  if (correct.length === Object.keys(PROBE_COLORS).length) {
    return { support: "yes", detail: `read both probe colors correctly (${Object.keys(PROBE_COLORS).join(", ")})`, evidence: { control: controlAnswer.slice(0, 120), answers } };
  }
  return {
    support: "no",
    detail:
      correct.length === 0
        ? "the endpoint answered both image requests without identifying either color"
        : `the endpoint identified only ${correct.length}/${Object.keys(PROBE_COLORS).length} probe colors`,
    evidence: { control: controlAnswer.slice(0, 120), answers },
  };
}

// ----------------------------------------------------------------- 工具 ---
const DEFAULT_DESCRIBE_QUESTION = "Describe the image accurately and answer based only on visible content.";
const OCR_INSTRUCTION =
  "请原样转述图中的所有文字，保持阅读顺序（从上到下、从左到右）与段落结构，不要翻译、不要添加解释。只输出文字本身。若图中完全没有可识别的文字，只输出 NO_TEXT。";

async function gatherImages(
  args: { image?: string; image_paths?: string[]; image_urls?: string[] },
  cfg: VisionSettings,
  signal?: AbortSignal,
): Promise<LoadedImages[]> {
  const single = typeof args.image === "string" ? [args.image] : [];
  const inputs = []
    .concat(single, Array.isArray(args.image_paths) ? args.image_paths : [], Array.isArray(args.image_urls) ? args.image_urls : [])
    .map((v) => String(v || "").trim())
    .filter(Boolean);
  const unique = [...new Set(inputs)];
  if (unique.length === 0) throw new Error("no image given: pass image / image_paths (local absolute paths) or image_urls");
  if (unique.length > cfg.maxImagesPerCall) throw new Error(`at most ${cfg.maxImagesPerCall} images per call, got ${unique.length}`);
  return Promise.all(unique.map((input) => loadImage(input, cfg, signal)));
}

function failureBlock(vision: VisionAnswer): string {
  return JSON.stringify({ ok: false, code: vision.code, contentFiltered: !!vision.contentFiltered, message: vision.message }, null, 2);
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

// -------------------------------------------------------------- 扩展入口 ---
export default function (pi: ExtensionAPI) {
  // configure_vision 会写同一份 settings.json，统一顺序执行。
  const common = { executionMode: "sequential" as const };

  const DETAIL_SCHEMA = Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("low"), Type.Literal("high")], {
    description: "端点图片细节级别；默认取配置。",
  }));
  const IMAGE_PATHS_SCHEMA = Type.Optional(
    Type.Array(Type.String(), { description: "本地图片绝对路径（png/jpeg/webp/gif/bmp）或 ~ 开头的路径。" }),
  );

  pi.registerTool({
    name: "describe_image",
    label: "Describe Image",
    ...common,
    description:
      "用配置的外部视觉模型看 1-4 张图片并回答一个聚焦的问题。这是纯文本对话模型的桥梁：当你自己看不到附件、粘贴或工作区里的图片时，把它的本地绝对路径（或 http(s) URL）传进来并阅读返回的文字。也可用于把设计稿与实现截图对比。json=true 时返回结构化 {summary,layout,entities,text}。失败语义：结果含 ok:false 且 code 为 VISION_BACKEND_UNAVAILABLE 时，换措辞重试没有用（鉴权/配额/宕机问题不是措辞能修的）；VISION_CONTENT_FILTERED 表示图片本身被拒，请换图。",
    promptSnippet: "用外部视觉模型看图片并回答问题",
    promptGuidelines: [
      "当前模型自己看不到图片（纯文本模型、图片只以路径/URL 形式出现）时，用 describe_image 把图片换成文字事实。",
      "对比多张图时一次传多图（1-4 张），不要分多次调用后自行拼接结论。",
      "describe_image 返回 VISION_BACKEND_UNAVAILABLE 时不要换措辞重试，告知用户视觉不可用并继续用已有信息完成任务。",
      "当前模型能直接看图时优先用原生视觉，外置模型反而多一次转述损失。",
    ],
    parameters: Type.Object({
      image_paths: IMAGE_PATHS_SCHEMA,
      image_urls: Type.Optional(Type.Array(Type.String(), { description: "http(s) 图片 URL，与 image_paths 合并后最多 4 张。" })),
      image: Type.Optional(Type.String({ description: "单张图片路径或 URL（数组的简写）。" })),
      question: Type.Optional(Type.String({ description: "要问什么。越具体越好，含糊的问题只得到含糊的答案。" })),
      json: Type.Optional(Type.Boolean({ description: "返回结构化 JSON 而不是散文。" })),
      detail: DETAIL_SCHEMA,
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const cfg = loadSettings();
      const images = await gatherImages(params as any, cfg, signal);
      const raw = typeof params.question === "string" ? params.question.trim() : "";
      const wantJson = params.json === true;
      const question = raw || DEFAULT_DESCRIBE_QUESTION;
      const instruction = wantJson ? `${question}\n\n${structuredDescribeInstruction(question)}` : question;
      const vision = await answerVision(cfg, instruction, images, { detail: params.detail as string | undefined, signal });
      if (vision.ok === false) return textResult(failureBlock(vision));
      const names = images.map((im) => im.source).join("\n  - ");
      if (!wantJson) return textResult(`视觉模型（${cfg.model}）回答：\n\n${vision.text}\n\n图片：\n  - ${names}`);
      const parsed = normalizeDescribe(extractJson(vision.text));
      if (!parsed) return textResult(`视觉模型未按 JSON 契约回答，以下是原文：\n\n${vision.text}`);
      return textResult(`视觉模型（${cfg.model}）结构化结果：\n\n${JSON.stringify(parsed, null, 2)}`);
    },
  });

  pi.registerTool({
    name: "ocr_image",
    label: "OCR Image",
    ...common,
    description:
      "用配置的视觉模型从图片里逐字转写文字。只在需要精确字符时使用（代码、引用、表单字段、表格数字、报错截图）。它不识别的人、物体或场景；语义问题请用 describe_image。输出是要核对的证据：易混字形（1/l、0/O）、空格与换行系统性不可靠。图里没有文字是成功结果（返回「未检测到可转写的文字」），不是后端故障。",
    promptSnippet: "从图片逐字转写文字（OCR）",
    promptGuidelines: [
      "需要逐字原文（代码、报错、表格数字、合同表单）时用 ocr_image；语义描述用 describe_image。",
      "ocr_image 回答「未检测到可转写的文字」是成功结果，不是故障，不要重试。",
      "OCR 输出可能含识别错误，涉及关键字符时提醒用户核对。",
    ],
    parameters: Type.Object({
      image: Type.Optional(Type.String({ description: "本地图片路径或 http(s) 图片 URL。" })),
      image_paths: IMAGE_PATHS_SCHEMA,
      detail: DETAIL_SCHEMA,
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const cfg = loadSettings();
      const images = await gatherImages(params as any, cfg, signal);
      const vision = await answerVision(cfg, OCR_INSTRUCTION, images, { detail: params.detail as string | undefined, allowEmpty: true, signal });
      if (vision.ok === false) return textResult(failureBlock(vision));
      const text = String(vision.text || "").trim();
      if (text === "" || /^NO_TEXT\b/i.test(text)) {
        return textResult(`图中未检测到可转写的文字（${cfg.model} 返回空结果）。若你其实想知道图里是什么，改用 describe_image。`);
      }
      return textResult(`逐字转述（${cfg.model}，原样输出、可能含识别错误）：\n\n${text}`);
    },
  });

  pi.registerTool({
    name: "locate_in_image",
    label: "Locate In Image",
    ...common,
    description:
      "在一张图里找到目标并返回原图像素坐标的紧凑边界框，同时给出图片尺寸。任何裁剪/点击坐标决策之前先用它。要求图片格式的头部能读出尺寸（png/jpeg/webp/gif/bmp）。边界框是模型估计，不是真值。",
    promptSnippet: "在图片中定位目标，返回原图像素坐标",
    promptGuidelines: [
      "需要按钮/目标的位置坐标（裁剪、点击、布局测量）时用 locate_in_image。",
      "返回的是原图像素坐标与图片尺寸，直接用于裁剪框/点击点，不要按缩放图坐标换算。",
    ],
    parameters: Type.Object({
      image: Type.Optional(Type.String({ description: "本地图片路径或 http(s) 图片 URL。" })),
      target: Type.String({ description: "要找什么，例如「the primary submit button」。" }),
      detail: DETAIL_SCHEMA,
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const cfg = loadSettings();
      const images = await gatherImages(params as any, cfg, signal);
      if (images.length !== 1) throw new Error("locate_in_image takes exactly one image");
      const target = String(params.target || "").trim();
      if (!target) throw new Error('target is required, e.g. "the submit button"');
      const dims = imageDimensions(images[0].bytes, images[0].mediaType);
      if (!dims) {
        return textResult(`无法从 ${images[0].mediaType || "未知格式"} 的文件头读出像素尺寸，无法把坐标还原到原图。请改用 png/jpeg/webp/gif/bmp。`);
      }
      const vision = await answerVision(cfg, detectInstruction(target, dims.width, dims.height), images, { detail: params.detail as string | undefined, signal });
      if (vision.ok === false) return textResult(failureBlock(vision));
      const normalized = normalizeElements(extractJson(vision.text), dims.width, dims.height);
      if (!normalized) return textResult(`视觉模型未按 JSON 契约返回边界框，原文如下：\n\n${vision.text}`);
      const lines =
        normalized.elements.length === 0
          ? `未找到「${target}」`
          : normalized.elements
              .map((e) => `#${e.number} ${e.label}: x1=${e.box.x1} y1=${e.box.y1} x2=${e.box.x2} y2=${e.box.y2} (w=${e.box.x2 - e.box.x1}, h=${e.box.y2 - e.box.y1})`)
              .join("\n");
      return textResult(`图片 ${dims.width}x${dims.height}，原图像素坐标：\n${lines}\n\n${JSON.stringify(normalized, null, 2)}`);
    },
  });

  pi.registerTool({
    name: "probe_vision_model",
    label: "Probe Vision Model",
    ...common,
    description:
      "实测一个模型端点是否真的能读图：先发纯文本控制请求，再发两张纯色探针 PNG，两张都必须读对。用于用户问某模型是否多模态、供应商宣称支持图片需要证据、或切换默认视觉模型之前。返回 yes / no / unknown 并附证据。unknown 时绝不能报告「该模型不支持图片」。",
    promptSnippet: "实测模型端点是否真能读图",
    promptGuidelines: [
      "判断某个候选模型到底能不能看图时，用 probe_vision_model 实测，别只信模型名或路由声明。",
      "探针返回 unknown 只说明这次没测成（网络/鉴权/协议问题），不能据此报告模型不支持图片。",
    ],
    parameters: Type.Object({
      base_url: Type.Optional(Type.String({ description: "OpenAI 兼容 baseUrl（以 /v1 结尾）。默认：配置的 baseUrl。" })),
      api_key: Type.Optional(Type.String({ description: "仅本次探针使用的 Key，不保存。默认：解析出的配置 Key。" })),
      model: Type.Optional(Type.String({ description: "要测试的模型 id。默认：配置的模型。" })),
    }),
    async execute(_toolCallId, params) {
      const cfg = loadSettings();
      const target: ProbeTarget = {
        baseUrl: String(params.base_url || cfg.baseUrl || ""),
        apiKey: String(params.api_key || resolveApiKey(cfg) || ""),
        model: String(params.model || cfg.model || ""),
        timeoutMs: PROBE_TIMEOUT_MS,
        maxTokens: PROBE_MAX_TOKENS,
      };
      const result = await probeModelCapability(target);
      const verdict = { yes: "支持图片输入", no: "不支持图片输入", unknown: "无法判定" }[result.support];
      return textResult(
        [
          `端点 ${target.baseUrl}`,
          `模型 ${target.model}`,
          `结论：${verdict}（${result.support}）`,
          `依据：${result.detail}`,
          `证据：${JSON.stringify(result.evidence)}`,
          result.support === "unknown" ? "提示：网络、鉴权或协议问题不等于模型没有视觉能力，请修好之后重测。" : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "vision_status",
    label: "Vision Status",
    ...common,
    description:
      "显示 pi-tool-vision 配置（Key 脱敏）、配置文件路径与限额。check=true 时对配置的端点跑一次实测图片能力探针。视觉工具报 VISION_BACKEND_UNAVAILABLE 时先用它。",
    promptSnippet: "查看视觉扩展配置与连通性",
    promptGuidelines: [
      "首次使用视觉工具、或任何视觉工具返回 VISION_BACKEND_UNAVAILABLE 时，先用 vision_status（check=true 实测端点）。",
      "vision_status 除 check=true 外只读配置，不会发请求。",
    ],
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "同时对配置的模型跑真实图片探针。" })),
    }),
    async execute(_toolCallId, params) {
      const cfg = loadSettings();
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `配置文件：${settingsPath()}${fs.existsSync(settingsPath()) ? "" : " (尚未创建，使用默认值)"}`,
        fs.existsSync(LEGACY_SETTINGS) && !fs.existsSync(settingsPath()) ? `（已回退只读加载旧版配置 ${LEGACY_SETTINGS}）` : "",
        `baseUrl: ${cfg.baseUrl}`,
        `model: ${cfg.model}`,
        `apiKey: ${maskSecret(resolveApiKey(cfg))} (来源：${cfg.apiKey ? "settings.json" : process.env[cfg.apiKeyEnv] ? cfg.apiKeyEnv : process.env.OPENAI_API_KEY ? "OPENAI_API_KEY" : "无"})`,
        `maxTokens: ${cfg.maxTokens} / timeoutMs: ${cfg.timeoutMs} / maxImageBytes: ${(cfg.maxImageBytes / 1048576).toFixed(1)}MB / maxImagesPerCall: ${cfg.maxImagesPerCall}`,
        `数据目录：${dataDir()}`,
      ].filter(Boolean);
      if (params.check === true) {
        const probed = await probeModelCapability({
          baseUrl: cfg.baseUrl,
          apiKey: resolveApiKey(cfg),
          model: cfg.model,
          timeoutMs: cfg.timeoutMs,
          maxTokens: PROBE_MAX_TOKENS,
        });
        lines.push(`实测：${probed.support} — ${probed.detail}`);
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "configure_vision",
    label: "Configure Vision",
    ...common,
    description:
      "把视觉端点配置（baseUrl、apiKey、model、限额）写入 settings.json。用户给出视觉 API Key、要换供应商/模型、或撞到大小/超时限额时用。只写入你传的字段；省略 apiKey 时保留已有 Key。绝不回显 Key 原文。",
    promptSnippet: "配置视觉端点（baseUrl/model/密钥/限额）",
    promptGuidelines: [
      "用户提供视觉 API Key 或要换端点/模型时，用 configure_vision 写入；不要在回复里回显 Key 原文。",
      "推理模型 max_tokens 需要 >= 1024，否则答案可能为空。",
    ],
    parameters: Type.Object({
      baseUrl: Type.Optional(Type.String({ description: "OpenAI 兼容 baseUrl（以 /v1 结尾）。" })),
      apiKey: Type.Optional(Type.String({ description: "存入本机 settings.json 的 API Key。" })),
      apiKeyEnv: Type.Optional(Type.String({ description: "读取 Key 的环境变量名（默认 VISION_API_KEY）。" })),
      model: Type.Optional(Type.String({ description: "视觉模型 id，如 qwen-vl-max、glm-4v-plus、gpt-4o、llama3.2-vision。" })),
      maxTokens: Type.Optional(Type.Number({ description: "输出 token 预算（1-200000）。推理模型需要 >= 1024。" })),
      timeoutMs: Type.Optional(Type.Number({ description: "单请求超时毫秒（5000-1800000）。" })),
      maxImageBytes: Type.Optional(Type.Number({ description: "接受的本地图片上限（10KB-50MB）。" })),
      maxImagesPerCall: Type.Optional(Type.Number({ description: "单次调用图片数，1-4（默认 4）。" })),
      detail: DETAIL_SCHEMA,
    }),
    async execute(_toolCallId, params) {
      const patch: Record<string, any> = {};
      if (typeof params.baseUrl === "string" && params.baseUrl.trim()) patch.baseUrl = params.baseUrl.trim();
      if (typeof params.apiKey === "string" && params.apiKey.trim()) patch.apiKey = params.apiKey.trim();
      if (typeof params.apiKeyEnv === "string" && params.apiKeyEnv.trim()) patch.apiKeyEnv = params.apiKeyEnv.trim();
      if (typeof params.model === "string" && params.model.trim()) patch.model = params.model.trim();
      for (const [key, min, max] of [
        ["maxTokens", 1, 200000],
        ["timeoutMs", 5000, 1800000],
        ["maxImageBytes", 10240, 52428800],
      ] as Array<[string, number, number]>) {
        const value = (params as any)[key];
        if (Number.isFinite(value)) {
          const rounded = Math.round(value as number);
          if (rounded < min || rounded > max) throw new Error(`${key} must be between ${min} and ${max}`);
          patch[key] = rounded;
        }
      }
      if (Number.isFinite(params.maxImagesPerCall)) patch.maxImagesPerCall = Math.min(4, Math.max(1, Math.round(params.maxImagesPerCall as number)));
      if (["auto", "low", "high"].includes(String(params.detail))) patch.detail = String(params.detail);
      if (Object.keys(patch).length === 0) throw new Error("没有要修改的配置项");
      saveSettings(patch);
      const next = loadSettings();
      return textResult(
        [
          `已写入 ${settingsPath()}`,
          `baseUrl: ${next.baseUrl}`,
          `model: ${next.model}`,
          `apiKey: ${maskSecret(resolveApiKey(next))}`,
          `maxTokens: ${next.maxTokens} / timeoutMs: ${next.timeoutMs} / maxImageBytes: ${(next.maxImageBytes / 1048576).toFixed(1)}MB / maxImagesPerCall: ${next.maxImagesPerCall}`,
          "注意：VISION_BASE_URL / VISION_MODEL 环境变量存在时优先于该文件；apiKeyEnv 指向的环境变量在 settings.json 未写 apiKey 时生效。",
        ].join("\n"),
      );
    },
  });
}

// 内部工具导出：仅供离线单测复用（pi 宿主只用默认导出）。
export const __internals = {
  DEFAULTS,
  loadSettings,
  resolveApiKey,
  sniffMediaType,
  imageDimensions,
  makeSolidPng,
  extractJson,
  normalizeElements,
  normalizeDescribe,
  redact,
  maskSecret,
};