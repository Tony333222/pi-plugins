// pi-zhipu-image：pi Agent 原生扩展（智谱 BigModel / z.ai 生图）。
// 按官方新版 zai-sdk 的协议调用 images/generations 接口：
//   - 默认端点国内站 https://open.bigmodel.cn/api/paas/v4（用户实测可用）；国际站可改 https://api.z.ai/api/paas/v4。
//   - 鉴权与 SDK 一致：api_key.id.secret 形式的 Key 生成 HS256 JWT（headers 含 sign_type=SIGN，有效期 3.5 分钟）；
//     纯 Bearer Key 直发。
//   - 默认模型 cogview-3-flash（免费轻量版；实测 cogview-3-flash-ex 已下线，glm-image 需账号余额），
//     也可切 cogview-3 / cogview-3-plus / cogview-4-250304 / glm-image。
// 附带与 pi-image-gen 同款的本地图库（日期目录 + index.json + gallery.html）。
// 零第三方依赖，仅使用 Node 内建模块与 pi 宿主提供的模块。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_NAME = "pi-zhipu-image";
const EXT_VERSION = "0.2.0";

// 智谱/z.ai 生图模型清单（与官方文档一致；flash 为免费轻量版）
const MODELS = {
  "cogview-3-flash": "轻量免费版，默认",
  "glm-image": "文字渲染突出（需账号有余额，免费额度不可用）",
  "cogview-3-flash-ex": "免费版（实测已下线，报“模型不存在”）",
  "cogview-3": "标准质量",
  "cogview-3-plus": "高质量，配合 quality=hd",
  "cogview-4-250304": "CogView-4 固定版本",
} as const;
type ModelKey = keyof typeof MODELS;

// CogView 系列支持的输出尺寸（智谱要求长宽均为 16 的整数倍）
// 免费模型（cogview-3-flash）仅支持 1024x1024 / 1152x864 / 1280x720，更大的尺寸不支持
const SIZES = {
  "1:1": "1024x1024",
  "4:3": "1152x864",
  "16:9": "1280x720",
} as const;
const SIZE_KEYS = Object.keys(SIZES) as [string, ...string[]];
const FREE_MODEL_SIZES = ["1024x1024", "1152x864", "1280x720"] as const;
const isFreeModel = (m: string) => /^cogview-3-flash(-ex)?$/.test(m);

// ---------------------------------------------------------------- 配置 ---
function dataDir(): string {
  if (process.env.PI_ZHIPU_IMAGE_HOME) return process.env.PI_ZHIPU_IMAGE_HOME;
  return path.join(os.homedir(), ".pi", "agent", "zhipu-image");
}

const DEFAULTS = {
  // 默认国内站端点（用户实测可用）；国际站可改为 https://api.z.ai/api/paas/v4
  baseUrl: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "",
  model: "cogview-3-flash" as string,
  quality: "standard" as string,
  timeoutMs: 180000,
  maxImagesPerCall: 4,
  // 图库根目录：为空则用 <数据目录>/library；可指向任意绝对路径（支持 ~ 展开）
  library: "",
};
type Settings = typeof DEFAULTS;

function settingsPath(): string {
  return path.join(dataDir(), "settings.json");
}

function loadSettings(): Settings {
  let file: Partial<Settings> = {};
  try {
    file = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    /* 无配置文件时使用默认值 */
  }
  const s = { ...DEFAULTS, ...file } as Settings;
  if (process.env.ZHIPU_API_KEY) s.apiKey = process.env.ZHIPU_API_KEY;
  if (process.env.ZHIPU_BASE_URL) s.baseUrl = process.env.ZHIPU_BASE_URL;
  if (process.env.ZHIPU_IMAGE_MODEL) s.model = process.env.ZHIPU_IMAGE_MODEL;
  return s;
}

function saveSettings(patch: Partial<Settings>): Settings {
  let file: Record<string, unknown> = {};
  try {
    file = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    /* 忽略 */
  }
  const next = { ...file, ...patch } as Settings;
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  return next;
}

function maskSecret(value: string): string {
  if (!value) return "(unset)";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

// 脱敏只针对后端错误消息里的 token 形态串，避免误伤普通文字
function redact(text: string): string {
  return String(text).replace(
    /[\w.-]*(?:secret|token|pat|key)[\w.-]*\.[\w.-]+/gi,
    "***",
  );
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// 部分模型会在路径参数前带 @ 前缀，这里一并去掉
function normalizePathArg(p: string): string {
  const s = String(p).trim();
  return s.startsWith("@") ? s.slice(1) : s;
}

// ------------------------------------------------------------ 智谱鉴权 ---
// 与 zai-sdk core/_jwt_token.py 等价：api_key.secret 拆成 id.secret，
// payload { api_key, exp, timestamp }，HS256 签名，header 带 sign_type=SIGN。
function zhipuAuthHeader(apiKey: string): string {
  const parts = apiKey.trim().split(".");
  if (parts.length !== 2) return apiKey.trim(); // 纯 Bearer Key 直发
  const [id, secret] = parts;
  const b64 = (buf: Buffer) =>
    buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const header = b64(Buffer.from(JSON.stringify({ alg: "HS256", sign_type: "SIGN" })));
  const now = Date.now();
  const payload = b64(
    Buffer.from(
      JSON.stringify({
        api_key: id,
        exp: now + 210 * 1000, // 3.5 分钟有效（与 SDK 一致）
        timestamp: now,
      }),
    ),
  );
  const sig = b64(crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest());
  return `Bearer ${header}.${payload}.${sig}`;
}

// ------------------------------------------------------------------ HTTP ---
async function timedFetch(url: string, options: RequestInit, outerSignal?: AbortSignal): Promise<Response> {
  const s = loadSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(s.timeoutMs) || 180000));
  const onAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    const e = err as Error;
    if (e && e.name === "AbortError") {
      throw new Error(outerSignal?.aborted ? "调用已被取消" : `请求超时（${s.timeoutMs}ms）: ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onAbort);
  }
}

async function download(url: string, signal?: AbortSignal): Promise<Buffer> {
  const res = await timedFetch(url, { redirect: "follow" }, signal);
  if (!res.ok) throw new Error(`下载生成结果失败 (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 80 * 1024 * 1024) throw new Error("图片超过 80MB 上限");
  return buf;
}

function ensureSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

// 调一次智谱 /images/generations（与 zai-sdk client.images.generations 对应）
async function generateOnce(opts: {
  prompt: string;
  model: string;
  size?: string;
  quality?: string;
  signal?: AbortSignal;
}): Promise<Array<{ buf: Buffer; revised: string }>> {
  const { prompt, model, size, quality, signal } = opts;
  const s = loadSettings();
  if (!s.apiKey) {
    throw new Error(
      "未配置智谱 API Key：请调用 configure_zhipu_image 工具保存，或设置环境变量 ZHIPU_API_KEY。",
    );
  }
  const body: Record<string, unknown> = { model, prompt };
  if (size) body.size = size;
  if (quality) body.quality = quality;
  const url = new URL("images/generations", ensureSlash(s.baseUrl)).toString();
  const res = await timedFetch(
    url,
    {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: zhipuAuthHeader(s.apiKey),
        "content-type": "application/json",
        "x-source-channel": "pi-extension",
      },
      body: JSON.stringify(body),
    },
    signal,
  );
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`智谱生图请求失败 (HTTP ${res.status}): ${redact(text).slice(0, 600)}`);
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`生图接口返回无效 JSON: ${redact(text).slice(0, 300)}`);
  }
  const rows = (Array.isArray(payload.data) ? payload.data : []) as Array<Record<string, unknown>>;
  const out: Array<{ buf: Buffer; revised: string }> = [];
  for (const row of rows) {
    if (typeof row.b64_json === "string" && row.b64_json.length > 0) {
      out.push({ buf: Buffer.from(row.b64_json, "base64"), revised: String(row.revised_prompt || "") });
    } else if (typeof row.url === "string" && row.url.length > 0) {
      out.push({ buf: await download(row.url, signal), revised: String(row.revised_prompt || "") });
    }
  }
  if (out.length === 0) throw new Error(`响应中没有图片: ${redact(JSON.stringify(payload)).slice(0, 300)}`);
  return out;
}

// ---------------------------------------------------------------- 图库 ---
// 图库根目录优先级：环境变量 PI_ZHIPU_IMAGE_LIBRARY > settings.json 的 library > <数据目录>/library
// （与 pi-image-gen 指向同一日录时，两者共享 index.json 和 gallery.html）
function libraryDir(): string {
  const raw = String(process.env.PI_ZHIPU_IMAGE_LIBRARY || loadSettings().library || "").trim();
  if (raw) return path.resolve(expandHome(raw));
  return path.join(dataDir(), "library");
}
function galleryPath(): string {
  return path.join(libraryDir(), "gallery.html");
}
function indexPath(): string {
  return path.join(libraryDir(), "index.json");
}

interface FileRecord {
  file: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  revised: string;
}
interface Entry {
  id: string;
  createdAt: number;
  day: string;
  files: FileRecord[];
  prompt?: string;
  model?: string;
  size?: string;
  quality?: string;
  provider?: string;
  // 合并图库：另一插件（Agnes）写入的记录带 mode 字段，画廊一并展示
  mode?: string;
}

function readIndex(): Entry[] {
  try {
    const v = JSON.parse(fs.readFileSync(indexPath(), "utf8"));
    return Array.isArray(v) ? (v as Entry[]) : [];
  } catch {
    return [];
  }
}

function writeIndex(entries: Entry[]): void {
  fs.mkdirSync(libraryDir(), { recursive: true });
  fs.writeFileSync(indexPath(), JSON.stringify(entries));
}

function dayStr(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// --------------------------------------------------------- 图片格式嗅探 ---
interface ImageInfo {
  mime: string;
  ext: string;
  width: number;
  height: number;
}

function detectImage(buf: Buffer): ImageInfo | null {
  if (buf.length < 24) return null;
  if (buf[0] === 0x89 && buf.toString("ascii", 1, 4) === "PNG") {
    return { mime: "image/png", ext: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: "image/jpeg", ext: "jpg", width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
      }
      off += 2 + buf.readUInt16BE(off + 3);
    }
    return { mime: "image/jpeg", ext: "jpg", width: 0, height: 0 };
  }
  if (buf.toString("ascii", 0, 3) === "GIF") {
    return { mime: "image/gif", ext: "gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const tag = buf.toString("ascii", 12, 16);
    if (tag === "VP8X") {
      return { mime: "image/webp", ext: "webp", width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (tag === "VP8 ") {
      return { mime: "image/webp", ext: "webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (tag === "VP8L") {
      const bits = buf.readUInt32LE(21);
      return {
        mime: "image/webp",
        ext: "webp",
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    return { mime: "image/webp", ext: "webp", width: 0, height: 0 };
  }
  return null;
}

function storeImages(results: Array<{ buf: Buffer; revised: string }>, meta: Partial<Entry>): Entry {
  const createdAt = Date.now();
  const day = dayStr(createdAt);
  const dir = path.join(libraryDir(), day);
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  const files: FileRecord[] = [];
  results.forEach((r, i) => {
    const info = detectImage(r.buf) || { mime: "image/png", ext: "png", width: 0, height: 0 };
    const file = `${id}-${i}.${info.ext}`;
    fs.writeFileSync(path.join(dir, file), r.buf);
    files.push({
      file,
      mime: info.mime,
      width: info.width,
      height: info.height,
      bytes: r.buf.length,
      revised: r.revised || "",
    });
  });
  const entry = { id, createdAt, day, files, ...meta } as Entry;
  const entries = readIndex();
  entries.unshift(entry);
  writeIndex(entries);
  try {
    writeGallery(entries);
  } catch {
    // 画廊写失败不影响主流程
  }
  return entry;
}

function esc(v: unknown): string {
  return String(v === undefined || v === null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 供应商标识 -> 画廊显示名（两个生图插件共用同一份 gallery.html，故需区分来源）
const PROVIDER_LABELS: Record<string, string> = { agnes: "Agnes", zhipu: "智谱" };

function writeGallery(entries: Entry[]): void {
  const cards = entries
    .map((e) => {
      const time = new Date(e.createdAt);
      const hhmm = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
      const imgs = (e.files || [])
        .map(
          (f) =>
            `<figure><img loading="lazy" src="${esc(e.day)}/${esc(f.file)}" alt="${esc(f.file)}"><figcaption>${esc(f.width)}x${esc(f.height)}</figcaption></figure>`,
        )
        .join("");
      const tags = [
        `<span class="tag prov-${esc(e.provider || "other")}">${esc(PROVIDER_LABELS[e.provider || ""] || e.provider || "本地")}</span>`,
        e.model ? `<span class="tag">${esc(e.model)}</span>` : "",
        e.size ? `<span class="tag">${esc(e.size)}</span>` : "",
        e.mode ? `<span class="tag mode-${esc(e.mode)}">${esc(e.mode)}</span>` : "",
        e.quality ? `<span class="tag">${esc(e.quality)}</span>` : "",
      ].join("");
      const blob = `${e.prompt || ""} ${e.model || ""} ${e.mode || ""} ${e.provider || ""} ${e.quality || ""}`.toLowerCase();
      return `<article class="card" data-text="${esc(blob)}">
<time>${esc(e.day)} ${esc(hhmm)}</time>
${tags}<span class="id">${esc(e.id)}</span>
<p class="prompt">${esc(e.prompt || "")}</p>
<div class="imgs">${imgs}</div>
</article>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>AI 生图 图库</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;--bg:#fafafa;--fg:#222;--card:#fff;--line:#e2e2e2;--muted:#777;--tag:#eef1ff}
@media(prefers-color-scheme:dark){:root{--bg:#16171a;--fg:#ddd;--card:#1f2126;--line:#33363c;--muted:#9aa;--tag:#2a2d3a}}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,"Segoe UI",sans-serif}
header{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px}
h1{font-size:18px;margin:0}
#q{flex:1;min-width:200px;max-width:420px;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg)}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.card time,.card .id{color:var(--muted);font-size:12px;margin-right:8px}
.card .id{font-family:monospace}
.tag{display:inline-block;background:var(--tag);border-radius:6px;padding:0 8px;font-size:12px;margin-right:6px}
.prov-agnes{background:#e6f6ec;color:#0a7a3c}
.prov-zhipu{background:#e8f0fe;color:#1a56c4}
@media(prefers-color-scheme:dark){.prov-agnes{background:#16351f;color:#7ee2a8}.prov-zhipu{background:#1a2b4d;color:#9ec1ff}}
.prompt{white-space:pre-wrap;word-break:break-word;font-size:13px;margin:8px 0}
.imgs{display:flex;flex-wrap:wrap;gap:8px}
figure{margin:0;flex:1;min-width:140px}
figure img{width:100%;border-radius:8px;display:block}
figcaption{color:var(--muted);font-size:12px;text-align:center}
.hidden{display:none}
</style></head><body>
<header><h1>AI 生图 图库（${entries.length} 条记录）</h1><input id="q" type="search" placeholder="按提示词 / 模型 / 来源过滤…"></header>
<main>${cards}\n</main>
<script>
const q=document.getElementById('q');
q.addEventListener('input',()=>{const v=q.value.toLowerCase();
document.querySelectorAll('.card').forEach(c=>c.classList.toggle('hidden',v!==''&&!c.dataset.text.includes(v)));});
</script></body></html>`;
  fs.mkdirSync(libraryDir(), { recursive: true });
  fs.writeFileSync(galleryPath(), html);
}

function entryPaths(entry: Entry): string[] {
  return (entry.files || []).map((f) => path.join(libraryDir(), entry.day, f.file));
}

// -------------------------------------------------------------- 工具实现 ---
function formatEntry(entry: Entry): string {
  const lines = [
    `生成 ${entry.files.length} 张图片（模型 ${entry.model}${entry.size ? `，尺寸 ${entry.size}` : ""}${entry.quality ? `，画质 ${entry.quality}` : ""}）:`,
  ];
  entryPaths(entry).forEach((p) => lines.push(`- ${p}`));
  lines.push(`历史记录 id: ${entry.id}`);
  return lines.join("\n");
}

function copyToLibraryCopy(entry: Entry, dest: string): string {
  const dir = path.resolve(expandHome(dest));
  fs.mkdirSync(dir, { recursive: true });
  const copied: string[] = [];
  for (const p of entryPaths(entry)) {
    const target = path.join(dir, path.basename(p));
    fs.copyFileSync(p, target);
    copied.push(target);
  }
  return `\n已另存到:\n${copied.map((c) => `- ${c}`).join("\n")}`;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text: redact(text) }], details: {} };
}

export default function (pi: ExtensionAPI) {
  // 工具共享 index.json 状态，统一顺序执行避免并发写冲突
  const common = { executionMode: "sequential" as const };

  pi.registerTool({
    name: "zhipu_generate_image",
    label: "Zhipu Generate Image",
    ...common,
    description:
      "调用智谱 BigModel 生图模型（默认国内站 + 免费版 cogview-3-flash）生成新图片。图片保存到本地图库并返回绝对路径；可传 save_copy_to 同时复制到项目目录。提示词要完整：主体、构图、风格、光线、画面内准确文字。",
    promptSnippet: "通过智谱 CogView / GLM-Image 生图，保存到本地图库",
    promptGuidelines: [
      "用户要求画一张新图、配图、批量出图且希望用智谱模型时，使用 zhipu_generate_image。",
      "对图中文字渲染要求高的场景（海报、封面）优先选 glm-image；追求画质用 cogview-3-plus + quality=hd。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "图片的完整视觉描述。" }),
      model: Type.Optional(
        Type.String({
          description: `生图模型，可选：${Object.keys(MODELS).join(", ")}。默认 cogview-3-flash（免费版）。`,
        }),
      ),
      aspect_ratio: Type.Optional(
        Type.String({ description: `输出比例：${SIZE_KEYS.join(", ")}（映射到官方尺寸）。传了 size 时忽略。` }),
      ),
      size: Type.Optional(
        Type.String({
          description: `显式尺寸 WIDTHxHEIGHT。免费模型 cogview-3-flash 仅支持 ${FREE_MODEL_SIZES.join(" / ")}，更大的尺寸不支持。`,
        }),
      ),
      quality: Type.Optional(
        Type.String({ description: "画质档位 standard / hd（hd 通常配合 cogview-3-plus 及以上）。" }),
      ),
      n: Type.Optional(Type.Number({ description: "张数（1-4），逐张请求实现。" })),
      save_copy_to: Type.Optional(Type.String({ description: "可选：把生成文件同时复制到该绝对目录。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const s = loadSettings();
      const model = params.model ? String(params.model).trim() : s.model;
      let size: string | undefined;
      if (params.size) {
        const v = String(params.size).trim().toLowerCase();
        if (!/^\d{3,5}x\d{3,5}$/.test(v)) throw new Error(`无法识别的 size "${v}"，应为 WIDTHxHEIGHT`);
        if (isFreeModel(model) && !(FREE_MODEL_SIZES as readonly string[]).includes(v)) {
          throw new Error(
            `免费模型 ${model} 不支持尺寸 ${v}，仅支持：${FREE_MODEL_SIZES.join(" / ")}。如需更大尺寸请换 cogview-3 / cogview-3-plus / cogview-4-250304（需账号余额）。`,
          );
        }
        size = v;
      } else if (params.aspect_ratio) {
        const key = String(params.aspect_ratio).trim().toLowerCase();
        if (!SIZES[key as keyof typeof SIZES]) {
          throw new Error(`无法识别的 aspect_ratio "${key}"。可用: ${SIZE_KEYS.join(", ")}`);
        }
        size = SIZES[key as keyof typeof SIZES];
      } else if (isFreeModel(model)) {
        // 免费模型默认方形 1024x1024，避免服务端自选尺寸不可控
        size = "1024x1024";
      }
      const quality = params.quality ? String(params.quality).trim() : undefined;
      const max = Number(s.maxImagesPerCall) || 4;
      const n = Math.min(Math.max(Math.floor(Number(params.n) || 1), 1), max);
      const results: Array<{ buf: Buffer; revised: string }> = [];
      const failures: string[] = [];
      for (let i = 0; i < n; i += 1) {
        try {
          results.push(...(await generateOnce({ prompt, model, size, quality, signal })));
        } catch (err) {
          failures.push(String((err as Error).message || err));
          if (results.length === 0) throw err;
          break;
        }
      }
      const entry = storeImages(results, {
        mode: "text",
        prompt,
        model,
        size: size || "auto",
        quality: quality || "standard",
        provider: "zhipu",
      });
      let text = formatEntry(entry);
      if (params.save_copy_to) text += copyToLibraryCopy(entry, String(params.save_copy_to));
      if (failures.length) text += `\n注意：批量中有 ${failures.length} 张失败：${failures[0]}`;
      return textResult(`${text}\n图库页面: ${galleryPath()}`);
    },
  });

  pi.registerTool({
    name: "zhipu_list_images",
    label: "Zhipu List Images",
    ...common,
    description:
      "按时间倒序列出智谱生图图库历史（分页 + 关键词过滤）。返回历史 id、日期、模型、尺寸、提示词摘要与文件路径。",
    promptSnippet: "查看智谱生图历史记录（可按提示词/模型过滤）",
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ description: "页大小，默认 20，最大 200。" })),
      offset: Type.Optional(Type.Number({ description: "分页跳过条数。" })),
      query: Type.Optional(Type.String({ description: "按提示词/模型子串过滤。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const limit = Math.min(Math.max(Math.floor(Number(params.limit) || 20), 1), 200);
      const offset = Math.max(Math.floor(Number(params.offset) || 0), 0);
      const query = String(params.query || "").toLowerCase();
      let entries = readIndex();
      if (query) {
        entries = entries.filter(
          (e) =>
            String(e.prompt || "").toLowerCase().includes(query) ||
            String(e.model || "").toLowerCase().includes(query),
        );
      }
      const total = entries.length;
      entries = entries.slice(offset, offset + limit);
      if (entries.length === 0) {
        return textResult(`图库为空${query ? `（过滤词 "${params.query}"）` : ""}。图库目录: ${libraryDir()}`);
      }
      const lines = entries.map((e) => {
        const t = new Date(e.createdAt);
        const dims = (e.files || []).map((f) => `${f.width}x${f.height}`).join(", ");
        return `- ${e.id} · ${dayStr(e.createdAt)} ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")} · ${e.model || ""} · ${(e.files || []).length}张 ${dims}\n  ${(String(e.prompt || "").slice(0, 120)).replace(/\n/g, " ")}\n  ${entryPaths(e).join("\n  ")}`;
      });
      return textResult(
        `共 ${total} 条，显示 ${offset + 1}-${offset + entries.length}:\n${lines.join("\n")}\n图库页面: ${galleryPath()}`,
      );
    },
  });

  pi.registerTool({
    name: "zhipu_delete_image",
    label: "Zhipu Delete Image",
    ...common,
    description:
      "按历史 id（来自 zhipu_list_images）删除智谱生图图库记录及图库目录内的文件；不影响另存到其他位置的副本。",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(Type.String(), { description: "要删除的历史 id 列表。" })),
      id: Type.Optional(Type.String({ description: "单个历史 id（与 ids 二选一）。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const ids = Array.isArray(params.ids) ? params.ids : params.id ? [params.id] : [];
      if (ids.length === 0) throw new Error("需要提供 ids 或 id");
      const removed: string[] = [];
      const missing: string[] = [];
      let entries = readIndex();
      for (const raw of ids) {
        const id = String(raw);
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) {
          missing.push(id);
          continue;
        }
        const [entry] = entries.splice(idx, 1);
        for (const p of entryPaths(entry)) {
          const abs = path.resolve(p);
          const inside = abs.startsWith(path.resolve(libraryDir()) + path.sep);
          if (inside) {
            try {
              fs.unlinkSync(abs);
            } catch {
              /* 忽略 */
            }
          }
        }
        removed.push(id);
      }
      writeIndex(entries);
      try {
        writeGallery(entries);
      } catch {
        /* 忽略 */
      }
      const parts: string[] = [];
      if (removed.length) parts.push(`已删除 ${removed.length} 条记录及其文件: ${removed.join(", ")}`);
      if (missing.length) parts.push(`未找到: ${missing.join(", ")}`);
      return textResult(parts.join("\n"));
    },
  });

  pi.registerTool({
    name: "zhipu_image_status",
    label: "Zhipu Image Status",
    ...common,
    description:
      "查看 pi-zhipu-image 配置（密钥脱敏）、数据/图库路径、历史记录数与可用模型清单。",
    promptSnippet: "查看智谱生图扩展配置与图库状态",
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "保留参数（智谱生图无独立健康检查端点，实测请用生成工具）。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const s = loadSettings();
      const entries = readIndex();
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `数据目录: ${dataDir()}`,
        `配置文件: ${settingsPath()}`,
        `baseUrl: ${s.baseUrl}`,
        `apiKey: ${maskSecret(s.apiKey)}${process.env.ZHIPU_API_KEY ? "（来自环境变量 ZHIPU_API_KEY）" : s.apiKey ? "（来自 settings.json）" : ""}`,
        `默认模型: ${s.model}`,
        `超时: ${s.timeoutMs}ms`,
        `图库: ${libraryDir()}（${entries.length} 条记录）${process.env.PI_ZHIPU_IMAGE_LIBRARY ? "（来自环境变量 PI_ZHIPU_IMAGE_LIBRARY）" : s.library ? "（来自 settings.json 的 library）" : ""}`,
        `画廊页面: ${galleryPath()}`,
        `可用模型:`,
        ...Object.entries(MODELS).map(([k, v]) => `  - ${k}: ${v}`),
      ];
      if (params.check) {
        lines.push(
          s.apiKey
            ? "提示：智谱生图无独立连通性端点，实测请直接调用 zhipu_generate_image 生成一张小图。"
            : "提示：API Key 未配置，先调用 configure_zhipu_image 保存。",
        );
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "configure_zhipu_image",
    label: "Configure Zhipu Image",
    ...common,
    description:
      "把智谱生图设置（apiKey、baseUrl、model、quality、timeoutMs、图库目录 library）持久化到本机 settings.json。首次使用时填入 API Key（open.bigmodel.cn 控制台创建，形如 id.secret 或纯 Bearer Key）。",
    parameters: Type.Object({
      apiKey: Type.Optional(Type.String({ description: "智谱 API Key（保存在本机 settings.json，不回显原文）。" })),
      baseUrl: Type.Optional(
        Type.String({ description: "API 端点：国际 https://api.z.ai/api/paas/v4，国内 https://open.bigmodel.cn/api/paas/v4。" }),
      ),
      model: Type.Optional(Type.String({ description: `默认模型：${Object.keys(MODELS).join(" / ")}。` })),
      quality: Type.Optional(Type.String({ description: "默认画质档位 standard / hd。" })),
      timeoutMs: Type.Optional(Type.Number({ description: "单次请求超时毫秒数（5000-1800000）。" })),
      library: Type.Optional(Type.String({ description: "图库根目录绝对路径（如 C:\\Users\\xxx\\Pictures\\AI生图）；传空字符串恢复默认。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const patch: Partial<Settings> = {};
      if (typeof params.apiKey === "string" && params.apiKey.trim()) {
        const key = params.apiKey.trim();
        // 简单校验：id.secret 两段式，或至少 16 位纯 key
        if (!/^[\w-]+\.[\w-]+$/.test(key) && key.length < 16) {
          throw new Error("API Key 格式看起来不对：应为控制台的 id.secret 形式或较长纯 Key。");
        }
        patch.apiKey = key;
      }
      if (typeof params.baseUrl === "string" && params.baseUrl.trim()) {
        patch.baseUrl = params.baseUrl.trim().replace(/\/$/, "");
      }
      if (typeof params.model === "string" && params.model.trim()) {
        if (!MODELS[params.model.trim() as ModelKey]) {
          throw new Error(`未知模型 "${params.model}"。可用: ${Object.keys(MODELS).join(", ")}`);
        }
        patch.model = params.model.trim();
      }      if (typeof params.quality === "string" && params.quality.trim()) {
        const q = params.quality.trim().toLowerCase();
        if (q !== "standard" && q !== "hd") throw new Error('quality 只能是 "standard" 或 "hd"');
        patch.quality = q;
      }
      if (params.timeoutMs !== undefined) {
        patch.timeoutMs = Math.min(Math.max(Math.floor(Number(params.timeoutMs)) || 180000, 5000), 1800000);
      }
      if (typeof params.library === "string") {
        patch.library = params.library.trim() ? path.resolve(expandHome(params.library.trim())) : "";
        if (patch.library) fs.mkdirSync(patch.library, { recursive: true });
      }
      if (Object.keys(patch).length === 0) throw new Error("没有要修改的配置项");
      const next = saveSettings(patch);
      return textResult(
        `已写入 ${settingsPath()}\nbaseUrl: ${next.baseUrl}\nmodel: ${next.model}\nquality: ${next.quality}\napiKey: ${maskSecret(next.apiKey)}\ntimeoutMs: ${next.timeoutMs}\n图库目录: ${libraryDir()}\n注意：环境变量 ZHIPU_API_KEY / ZHIPU_BASE_URL / ZHIPU_IMAGE_MODEL 存在时优先于该文件。`,
      );
    },
  });
}