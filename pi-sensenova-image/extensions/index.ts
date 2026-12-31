// pi-sensenova-image：pi Agent 原生扩展，专门调用日日新 SenseNova U1.6 Lite 文生图 / 图片编辑。
// 接口文档（platform.sensenova.cn）：
//   - 文生图 POST {baseUrl}/images/generations（纯文本 prompt）
//   - 图片编辑 POST {baseUrl}/images/edits（images: [{image_url}]，第 1 张为主编辑图，最多 5 张参考图）
//   - model 固定 sensenova-u1.6-lite；n 仅支持 1；size 支持 auto / 2K / 4K / WIDTHxHEIGHT（32 的倍数，512~4096，比例 ≤3:1）
//   - 返回 data[].url（24 小时有效）或 data[].b64_json；output_format: png/jpeg/webp
// 全部用户配置集中在单个 config.json（~/.pi/agent/sensenova-image/config.json）。
// 附带与 pi-image-gen 同款的本地图库（日期目录 + index.json + gallery.html）。
// 零第三方依赖，仅使用 Node 内建模块与 pi 宿主提供的模块。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const EXT_NAME = "pi-sensenova-image";
const EXT_VERSION = "0.1.0";

// ---------------------------------------------------------------- 配置 ---
// 所有用户可调参数都在这一个文件里：
//   { 数据目录 }/config.json     （可用环境变量 PI_SENSENOVA_IMAGE_HOME 覆盖数据目录）
function dataDir(): string {
  if (process.env.PI_SENSENOVA_IMAGE_HOME) return process.env.PI_SENSENOVA_IMAGE_HOME;
  return path.join(os.homedir(), ".pi", "agent", "sensenova-image");
}

const DEFAULTS = {
  // 官方接口基础地址（与文档一致）
  baseUrl: "https://token.sensenova.cn/v1",
  // API Key：优先环境变量 SENSENOVA_API_KEY，其次本文件 apiKey
  apiKey: "",
  // 专用模型：固定为 SenseNova U1.6 Lite
  model: "sensenova-u1.6-lite",
  // 默认输出尺寸：auto / 2K / 4K / WIDTHxHEIGHT；调用时可被 size / aspect_ratio 覆盖
  size: "auto",
  // 输出图片格式：png / jpeg / webp
  outputFormat: "png",
  // 结果返回方式：b64_json（直接返回内容，推荐）/ url（24 小时临时链接）
  responseFormat: "b64_json",
  // 是否添加官方 Logo 水印（false = 无水印纯图，当前免费公测）
  watermark: false,
  // 提示词自动润色扩写
  promptExtend: true,
  // 自修正：提升图中文字准确性与整体画质
  selfCorrection: true,
  // 单次请求超时（毫秒）
  timeoutMs: 180000,
  // 一次批量生成的最大张数（接口 n 仅支持 1，插件逐张请求实现）
  maxImagesPerCall: 4,
  // 图库根目录：为空则用 <数据目录>/library；可指向任意绝对路径（支持 ~ 展开）
  library: "",
};
type Settings = typeof DEFAULTS;

function configPath(): string {
  return path.join(dataDir(), "config.json");
}

function loadSettings(): Settings {
  let file: Partial<Settings> = {};
  try {
    file = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch {
    /* 无配置文件时使用默认值 */
  }
  const s = { ...DEFAULTS, ...file } as Settings;
  if (process.env.SENSENOVA_API_KEY) s.apiKey = process.env.SENSENOVA_API_KEY;
  if (process.env.SENSENOVA_IMAGE_BASE_URL) s.baseUrl = process.env.SENSENOVA_IMAGE_BASE_URL;
  return s;
}

function saveSettings(patch: Partial<Settings>): Settings {
  let file: Record<string, unknown> = {};
  try {
    file = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch {
    /* 忽略 */
  }
  const next = { ...file, ...patch } as Settings;
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
  return next;
}

function maskSecret(value: string): string {
  if (!value) return "(unset)";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function redact(text: string): string {
  return String(text).replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-***");
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// 有些模型会在路径参数前带 @ 前缀，这里一并去掉。
function normalizePathArg(p: string): string {
  const s = String(p).trim();
  return s.startsWith("@") ? s.slice(1) : s;
}

// ------------------------------------------------------------ 尺寸映射 ---
// SenseNova U1.6 Lite：size 支持 auto / 2K / 4K / WIDTHxHEIGHT；
// WIDTH、HEIGHT 需为 32 的倍数，范围 512~4096，最大比例 3:1 或 1:3。
// 比例按文档推荐分辨率映射（均为 32 的倍数）。
const RATIOS: Record<string, string> = {
  "1:1": "2048x2048",
  "16:9": "2720x1536",
  "9:16": "1536x2720",
  "2:3": "1664x2496",
  "3:2": "2496x1664",
  "4:3": "2048x1536",
  "3:4": "1536x2048",
  "4:5": "1664x2080",
  "5:4": "2080x1664",
  "3:1": "3072x1024",
  "1:3": "1024x3072",
  "21:9": "3136x1344",
};
const RATIO_KEYS = Object.keys(RATIOS) as [string, ...string[]];

function validateDim(w: number, h: number): string {
  if (!Number.isInteger(w) || !Number.isInteger(h)) throw new Error("尺寸宽高必须是整数");
  if (w % 32 !== 0 || h % 32 !== 0) throw new Error(`尺寸 ${w}x${h} 宽高必须是 32 的倍数`);
  if (w < 512 || h < 512 || w > 4096 || h > 4096) throw new Error(`尺寸 ${w}x${h} 超出范围（512~4096）`);
  if (w / h > 3 || h / w > 3) throw new Error(`尺寸 ${w}x${h} 比例超过 3:1 / 1:3 上限`);
  return `${w}x${h}`;
}

// size 优先，其次 aspect_ratio，最后取配置默认值（auto 时返回 undefined，由服务端自适应）。
function resolveSize(size: unknown, aspectRatio: unknown, fallback: string): string | undefined {
  const raw =
    size !== undefined && size !== null && size !== "" ? size : aspectRatio !== undefined && aspectRatio !== null && aspectRatio !== "" ? aspectRatio : fallback;
  if (raw === undefined || raw === null || raw === "" || raw === "auto") return undefined;
  const value = String(raw).trim().toLowerCase();
  const m = value.match(/^(\d{3,4})x(\d{3,4})$/);
  if (m) return validateDim(Number(m[1]), Number(m[2]));
  if (value === "2k" || value === "4k") return value.toUpperCase();
  if (RATIOS[value]) return RATIOS[value];
  throw new Error(
    `无法识别的 size/aspect_ratio "${value}"。可用: ${RATIO_KEYS.join(", ")}, WIDTHxHEIGHT（32 的倍数）, 2K, 4K, auto`,
  );
}

function ensureSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}
function endpoint(base: string, kind: string): string {
  return new URL(`images/${kind}`, ensureSlash(base)).toString();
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
    throw e;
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

// 调一次 SenseNova 接口。kind = "generations"（文生图）或 "edits"（图片编辑）。
// imageUrls 为 dataURL / 公网 URL 列表，仅编辑接口使用。
async function callOnce(opts: {
  kind: "generations" | "edits";
  prompt: string;
  size?: string;
  imageUrls?: string[];
  signal?: AbortSignal;
}): Promise<Array<{ buf: Buffer; revised: string }>> {
  const { kind, prompt, size, imageUrls, signal } = opts;
  const s = loadSettings();
  if (!s.apiKey) {
    throw new Error(
      "未配置 API Key：请设置环境变量 SENSENOVA_API_KEY，或在 config.json 中填入 apiKey（可用 configure_sensenova_image 工具保存）。",
    );
  }
  const body: Record<string, unknown> = {
    model: s.model || DEFAULTS.model,
    prompt,
    n: 1,
    output_format: s.outputFormat,
    response_format: s.responseFormat,
    watermark: Boolean(s.watermark),
    prompt_extend: Boolean(s.promptExtend),
    self_correction: Boolean(s.selfCorrection),
  };
  if (size) body.size = size;
  if (kind === "edits") {
    body.images = (imageUrls || []).map((u) => ({ image_url: u }));
  }
  const res = await timedFetch(
    endpoint(s.baseUrl, kind),
    {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${s.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    signal,
  );
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`生图请求失败 (HTTP ${res.status}): ${redact(text).slice(0, 600)}`);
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
// 图库根目录优先级：环境变量 PI_SENSENOVA_IMAGE_LIBRARY > config.json 的 library > <数据目录>/library
function libraryDir(): string {
  const raw = String(process.env.PI_SENSENOVA_IMAGE_LIBRARY || loadSettings().library || "").trim();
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
  mode?: string;
  prompt?: string;
  model?: string;
  size?: string;
  refs?: string[];
  provider?: string;
  quality?: string;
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
    files.push({ file, mime: info.mime, width: info.width, height: info.height, bytes: r.buf.length, revised: r.revised || "" });
  });
  const entry = { id, createdAt, day, files, ...meta } as Entry;
  const entries = readIndex();
  entries.unshift(entry);
  writeIndex(entries);
  try {
    writeGallery(entries);
  } catch (err) {
    // 画廊写失败不影响主流程
    void err;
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

// 供应商标识 -> 画廊显示名（多个生图插件共用同一份 gallery.html，故需区分来源）
const PROVIDER_LABELS: Record<string, string> = { agnes: "Agnes", zhipu: "智谱", sensenova: "SenseNova" };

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
.prov-sensenova{background:#fdeee8;color:#c2410c}
@media(prefers-color-scheme:dark){.prov-agnes{background:#16351f;color:#7ee2a8}.prov-zhipu{background:#1a2b4d;color:#9ec1ff}.prov-sensenova{background:#3d2416;color:#ffb08a}}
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
  const lines = [`生成 ${entry.files.length} 张图片（模型 ${entry.model}${entry.size ? `，尺寸 ${entry.size}` : ""}）:`];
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
  // 所有工具共享 index.json 状态，统一顺序执行避免并发写冲突。
  const common = { executionMode: "sequential" as const };

  pi.registerTool({
    name: "sensenova_generate_image",
    label: "SenseNova Generate Image",
    ...common,
    description:
      "专门使用日日新 SenseNova U1.6 Lite（sensenova-u1.6-lite）文生图。图片保存到本地图库文件夹并返回绝对路径；可传 save_copy_to 同时复制到项目目录。提示词要完整：主体、构图、风格、光线、画面内准确文字。",
    promptSnippet: "用 SenseNova U1.6 Lite 生成新图片，保存到本地图库",
    promptGuidelines: [
      "用户要求用 SenseNova / 日日新 / U1.6 Lite 画新图时，使用 sensenova_generate_image。",
      "sensenova_generate_image 的提示词要完整描述主体、构图、风格、光线和画面内文字。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "图片的完整视觉描述。" }),
      aspect_ratio: Type.Optional(StringEnum(RATIO_KEYS, { description: "输出比例（映射到推荐分辨率），默认用配置 size。" })),
      size: Type.Optional(Type.String({ description: "显式覆盖：WIDTHxHEIGHT（32 的倍数，512~4096）、2K、4K 或 auto。" })),
      n: Type.Optional(Type.Number({ description: "张数（1-4，接口 n 仅支持 1，逐张请求实现）。" })),
      save_copy_to: Type.Optional(Type.String({ description: "可选：把生成文件同时复制到该绝对目录（如项目资源目录）。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const s = loadSettings();
      const size = resolveSize(params.size, params.aspect_ratio, s.size);
      const max = Number(s.maxImagesPerCall) || 4;
      const n = Math.min(Math.max(Math.floor(Number(params.n) || 1), 1), max);
      const results: Array<{ buf: Buffer; revised: string }> = [];
      const failures: string[] = [];
      for (let i = 0; i < n; i += 1) {
        try {
          results.push(...(await callOnce({ kind: "generations", prompt, size, signal })));
        } catch (err) {
          failures.push(String((err as Error).message || err));
          if (results.length === 0) throw err;
          break;
        }
      }
      const entry = storeImages(results, {
        mode: "text",
        prompt,
        model: s.model,
        size: size || "auto",
        provider: "sensenova",
      });
      let text = formatEntry(entry);
      if (params.save_copy_to) text += copyToLibraryCopy(entry, String(params.save_copy_to));
      if (failures.length) text += `\n注意：批量中有 ${failures.length} 张失败：${failures[0]}`;
      return textResult(`${text}\n图库页面: ${galleryPath()}`);
    },
  });

  pi.registerTool({
    name: "sensenova_edit_image",
    label: "SenseNova Edit Image",
    ...common,
    description:
      "用日日新 SenseNova U1.6 Lite 的图片编辑接口对已有图片做图生图/参考图编辑（风格迁移、换背景、改场景、文字修正，非像素级局部重绘）。传编辑指令与 1-5 张参考图（本地路径、历史 id 或公网 URL）；第 1 张为主编辑图。",
    promptSnippet: "用 SenseNova U1.6 Lite 以 1-5 张图片为参考做图生图/改场景",
    promptGuidelines: [
      "用户要求用 SenseNova / 日日新改图、换背景、参考生图时，使用 sensenova_edit_image。",
      "sensenova_edit_image 的 prompt 描述期望的最终画面；第 1 张参考图为主编辑图，最多 5 张。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "编辑指令，描述图片期望的最终画面。" }),
      image_paths: Type.Array(Type.String(), {
        description: "1-5 张参考图：本地绝对路径、历史 id（list_images 返回）或 http(s) 公网 URL；第 1 张为主编辑图。",
      }),
      aspect_ratio: Type.Optional(StringEnum(RATIO_KEYS, { description: "输出比例（映射到推荐分辨率），默认用配置 size。" })),
      size: Type.Optional(Type.String({ description: "显式覆盖：WIDTHxHEIGHT（32 的倍数，512~4096）、2K、4K 或 auto（自动适配主图）。" })),
      save_copy_to: Type.Optional(Type.String({ description: "可选：把结果同时复制到该绝对目录。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const refs = params.image_paths;
      if (!Array.isArray(refs) || refs.length === 0 || refs.length > 5) {
        throw new Error("image_paths 需要 1-5 张参考图（第 1 张为主编辑图）");
      }
      // 支持传历史 id：从图库索引解析为实际文件路径；http(s) URL 直接透传。
      const index = readIndex();
      const resolved = refs.map((raw) => {
        const id = normalizePathArg(String(raw));
        if (/^https?:\/\//i.test(id)) return id;
        const entry = index.find((e) => e.id === id);
        if (entry) return entryPaths(entry)[0];
        return path.resolve(expandHome(id));
      });
      const imageUrls: string[] = [];
      for (const p of resolved) {
        if (/^https?:\/\//i.test(p)) {
          imageUrls.push(p);
          continue;
        }
        let buf: Buffer;
        try {
          buf = fs.readFileSync(p);
        } catch {
          throw new Error(`读取参考图失败: ${p}`);
        }
        const info = detectImage(buf);
        if (!info) throw new Error(`无法识别的图片格式（支持 PNG/JPEG/GIF/WEBP）: ${p}`);
        imageUrls.push(`data:${info.mime};base64,${buf.toString("base64")}`);
      }
      const s = loadSettings();
      const size = resolveSize(params.size, params.aspect_ratio, s.size);
      const results = await callOnce({ kind: "edits", prompt, size, imageUrls, signal });
      const entry = storeImages(results, {
        mode: "edit",
        prompt,
        model: s.model,
        size: size || "auto",
        refs: resolved,
        provider: "sensenova",
      });
      let text = formatEntry(entry);
      if (params.save_copy_to) text += copyToLibraryCopy(entry, String(params.save_copy_to));
      return textResult(`${text}\n图库页面: ${galleryPath()}`);
    },
  });

  pi.registerTool({
    name: "sensenova_list_images",
    label: "SenseNova List Images",
    ...common,
    description: "按时间倒序列出本地图库历史（分页 + 关键词过滤）。返回历史 id、日期、模式、模型、尺寸、提示词摘要与文件路径。",
    promptSnippet: "查看本机生图历史记录（可按提示词/模型过滤）",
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
          (e) => String(e.prompt || "").toLowerCase().includes(query) || String(e.model || "").toLowerCase().includes(query),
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
        return `- ${e.id} · ${dayStr(e.createdAt)} ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")} · ${e.mode || "text"} · ${e.model || ""} · ${(e.files || []).length}张 ${dims}\n  ${String(e.prompt || "").slice(0, 120).replace(/\n/g, " ")}\n  ${entryPaths(e).join("\n  ")}`;
      });
      return textResult(
        `共 ${total} 条，显示 ${offset + 1}-${offset + entries.length}:\n${lines.join("\n")}\n图库页面: ${galleryPath()}`,
      );
    },
  });

  pi.registerTool({
    name: "sensenova_delete_image",
    label: "SenseNova Delete Image",
    ...common,
    description: "按历史 id（来自 list_images）删除图库记录及图库目录内的文件；不影响另存到其他位置的副本。",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(Type.String(), { description: "要删除的历史 id 列表。" })),
      id: Type.Optional(Type.String({ description: "单个历史 id（与 ids 二选一）。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const ids = Array.isArray(params.ids) ? params.ids : params.id ? [params.id] : [];
      if (ids.length === 0) throw new Error("需要提供 ids 或 id");
      const removed: string[] = [];
      const missing: string[] = [];
      const entries = readIndex();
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
    name: "sensenova_image_status",
    label: "SenseNova Image Status",
    ...common,
    description: "查看 pi-sensenova-image 配置（密钥脱敏）、数据/图库路径与历史记录数。check=true 时实测 SenseNova 端点连通性。",
    promptSnippet: "查看 SenseNova 生图扩展配置、连通性与图库状态",
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "同时测试 SenseNova 端点连通性。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const s = loadSettings();
      const entries = readIndex();
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `配置文件: ${configPath()}`,
        `数据目录: ${dataDir()}`,
        `baseUrl: ${s.baseUrl}`,
        `apiKey: ${maskSecret(s.apiKey)}${process.env.SENSENOVA_API_KEY ? "（来自环境变量 SENSENOVA_API_KEY）" : s.apiKey ? "（来自 config.json）" : ""}`,
        `模型: ${s.model}（专用 SenseNova U1.6 Lite）`,
        `默认尺寸: ${s.size} · 输出格式: ${s.outputFormat} · 返回方式: ${s.responseFormat}`,
        `水印: ${s.watermark ? "开启" : "关闭"} · 提示词扩写: ${s.promptExtend ? "开启" : "关闭"} · 自修正: ${s.selfCorrection ? "开启" : "关闭"}`,
        `超时: ${s.timeoutMs}ms · 单次最多张数: ${s.maxImagesPerCall}`,
        `图库: ${libraryDir()}（${entries.length} 条记录）${process.env.PI_SENSENOVA_IMAGE_LIBRARY ? "（来自环境变量 PI_SENSENOVA_IMAGE_LIBRARY）" : s.library ? "（来自 config.json 的 library）" : ""}`,
        `画廊页面: ${galleryPath()}`,
      ];
      if (params.check) {
        try {
          const res = await timedFetch(
            new URL("models", ensureSlash(s.baseUrl)).toString(),
            { headers: s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {} },
            signal,
          );
          const text = await res.text().catch(() => "");
          lines.push(`连通性检查: HTTP ${res.status}${res.ok ? "" : `，${redact(text).slice(0, 200)}`}`);
        } catch (err) {
          lines.push(`连通性检查失败: ${redact(String((err as Error).message || err)).slice(0, 200)}`);
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "configure_sensenova_image",
    label: "Configure SenseNova Image",
    ...common,
    description:
      "把 SenseNova 生图配置持久化到单个 config.json（baseUrl、apiKey、size、outputFormat、responseFormat、watermark、promptExtend、selfCorrection、timeoutMs、maxImagesPerCall、library）。用户要求改配置或保存 Key 时使用。",
    parameters: Type.Object({
      apiKey: Type.Optional(Type.String({ description: "SenseNova API Key（保存在本机 config.json）。" })),
      baseUrl: Type.Optional(Type.String({ description: "接口基础地址，默认 https://token.sensenova.cn/v1。" })),
      size: Type.Optional(Type.String({ description: "默认输出尺寸：auto / 2K / 4K / WIDTHxHEIGHT。" })),
      outputFormat: Type.Optional(StringEnum(["png", "jpeg", "webp"], { description: "输出图片格式。" })),
      responseFormat: Type.Optional(StringEnum(["b64_json", "url"], { description: "结果返回方式。" })),
      watermark: Type.Optional(Type.Boolean({ description: "是否添加官方 Logo 水印。" })),
      promptExtend: Type.Optional(Type.Boolean({ description: "提示词自动润色扩写。" })),
      selfCorrection: Type.Optional(Type.Boolean({ description: "自修正，提升图中文字准确性与整体画质。" })),
      timeoutMs: Type.Optional(Type.Number({ description: "单次请求超时毫秒数（5000-1800000）。" })),
      maxImagesPerCall: Type.Optional(Type.Number({ description: "批量生成的最大张数（1-10）。" })),
      library: Type.Optional(Type.String({ description: "图库根目录绝对路径；传空字符串恢复默认。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const patch: Partial<Settings> = {};
      if (typeof params.apiKey === "string" && params.apiKey) patch.apiKey = params.apiKey;
      if (typeof params.baseUrl === "string" && params.baseUrl) patch.baseUrl = params.baseUrl;
      if (typeof params.size === "string" && params.size) {
        // 校验尺寸合法性
        resolveSize(params.size, undefined, "auto");
        patch.size = params.size;
      }
      if (params.outputFormat) patch.outputFormat = params.outputFormat;
      if (params.responseFormat) patch.responseFormat = params.responseFormat;
      if (params.watermark !== undefined) patch.watermark = Boolean(params.watermark);
      if (params.promptExtend !== undefined) patch.promptExtend = Boolean(params.promptExtend);
      if (params.selfCorrection !== undefined) patch.selfCorrection = Boolean(params.selfCorrection);
      if (params.timeoutMs !== undefined) {
        patch.timeoutMs = Math.min(Math.max(Math.floor(Number(params.timeoutMs)) || 180000, 5000), 1800000);
      }
      if (params.maxImagesPerCall !== undefined) {
        patch.maxImagesPerCall = Math.min(Math.max(Math.floor(Number(params.maxImagesPerCall)) || 4, 1), 10);
      }
      if (typeof params.library === "string") {
        patch.library = params.library.trim() ? path.resolve(expandHome(params.library.trim())) : "";
        if (patch.library) fs.mkdirSync(patch.library, { recursive: true });
      }
      if (Object.keys(patch).length === 0) throw new Error("没有要修改的配置项");
      const next = saveSettings(patch);
      return textResult(
        `已写入 ${configPath()}\nbaseUrl: ${next.baseUrl}\nmodel: ${next.model}\napiKey: ${maskSecret(next.apiKey)}\nsize: ${next.size}\noutputFormat: ${next.outputFormat}\nresponseFormat: ${next.responseFormat}\nwatermark: ${next.watermark}\npromptExtend: ${next.promptExtend}\nselfCorrection: ${next.selfCorrection}\ntimeoutMs: ${next.timeoutMs}\nmaxImagesPerCall: ${next.maxImagesPerCall}\n图库目录: ${libraryDir()}\n注意：环境变量 SENSENOVA_API_KEY / SENSENOVA_IMAGE_BASE_URL / PI_SENSENOVA_IMAGE_LIBRARY 存在时优先于 config.json。`,
      );
    },
  });
}
