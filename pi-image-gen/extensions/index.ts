// pi-image-gen：pi Agent 原生扩展（由 qoder-image-gen MCP 插件移植）。
// 通过 OpenAI 兼容接口（默认 Agnes）生成/编辑图片，
// 并维护本地图库文件夹（日期目录 + index.json 历史索引 + gallery.html 画廊）。
// 零第三方依赖，仅使用 Node 内建模块与 pi 宿主提供的模块。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const EXT_NAME = "pi-image-gen";
const EXT_VERSION = "0.2.0";

// ---------------------------------------------------------------- 配置 ---
function dataDir(): string {
  if (process.env.PI_IMAGEGEN_HOME) return process.env.PI_IMAGEGEN_HOME;
  return path.join(os.homedir(), ".pi", "agent", "image-gen");
}

const DEFAULTS = {
  baseUrl: "https://api.agnes-ai.cn/v1",
  apiKey: "",
  model: "agnes-image-2.1-flash",
  timeoutMs: 180000,
  maxImagesPerCall: 4,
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
  if (process.env.AGNES_API_KEY) s.apiKey = process.env.AGNES_API_KEY;
  if (process.env.AGNES_BASE_URL) s.baseUrl = process.env.AGNES_BASE_URL;
  if (process.env.AGNES_IMAGE_MODEL) s.model = process.env.AGNES_IMAGE_MODEL;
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
// Agnes 接受 "1K".."4K" 档位或显式 WIDTHxHEIGHT。比例映射到 1K 档（约一百万像素，32 对齐）。
const RATIOS_1K: Record<string, string> = {
  "1:1": "1024x1024",
  "4:3": "1152x864",
  "3:4": "864x1152",
  "3:2": "1248x832",
  "2:3": "832x1248",
  "5:4": "1120x896",
  "4:5": "896x1120",
  "16:9": "1424x800",
  "9:16": "800x1424",
  "21:9": "1568x672",
};
const RATIO_KEYS = Object.keys(RATIOS_1K) as [string, ...string[]];

function resolveSize(size: unknown, aspectRatio: unknown): string | undefined {
  const raw = size !== undefined && size !== null && size !== "" ? size : aspectRatio;
  if (raw === undefined || raw === null || raw === "" || raw === "auto") return undefined;
  const value = String(raw).trim().toLowerCase();
  if (/^\d{3,5}x\d{3,5}$/.test(value)) return value;
  if (/^[0-9.]+k$/.test(value)) return value;
  if (RATIOS_1K[value]) return RATIOS_1K[value];
  throw new Error(
    `无法识别的 size/aspect_ratio "${value}"。可用: ${RATIO_KEYS.join(", ")}, WIDTHxHEIGHT, 1K/2K/3K/4K`,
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
      return {
        mime: "image/webp",
        ext: "webp",
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3),
      };
    }
    if (tag === "VP8 ") {
      return {
        mime: "image/webp",
        ext: "webp",
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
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

// 调一次 OpenAI 兼容 images/generations 端点。imageUrls 为 dataURL 列表时变为图生图。
async function generateOnce(opts: {
  prompt: string;
  size?: string;
  model?: string;
  imageUrls?: string[];
  signal?: AbortSignal;
}): Promise<Array<{ buf: Buffer; revised: string }>> {
  const { prompt, size, model, imageUrls, signal } = opts;
  const s = loadSettings();
  if (!s.apiKey) {
    throw new Error(
      "未配置 API Key：请设置环境变量 AGNES_API_KEY，或调用 configure_image_gen 工具保存到 settings.json。",
    );
  }
  const body: Record<string, unknown> = { model: model || s.model, prompt };
  if (size) body.size = size;
  if (Array.isArray(imageUrls) && imageUrls.length > 0) body.image = imageUrls;
  const res = await timedFetch(
    endpoint(s.baseUrl, "generations"),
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
  const rows = (
    Array.isArray(payload.data) ? payload.data : Array.isArray(payload.images) ? payload.images : []
  ) as Array<Record<string, unknown>>;
  const out: Array<{ buf: Buffer; revised: string }> = [];
  for (const row of rows) {
    if (typeof row.b64_json === "string" && row.b64_json.length > 0) {
      out.push({ buf: Buffer.from(row.b64_json, "base64"), revised: String(row.revised_prompt || "") });
    } else if (typeof row.url === "string" && row.url.length > 0) {
      out.push({ buf: await download(row.url as string, signal), revised: String(row.revised_prompt || "") });
    }
  }
  if (out.length === 0) throw new Error(`响应中没有图片: ${redact(JSON.stringify(payload)).slice(0, 300)}`);
  return out;
}

// ---------------------------------------------------------------- 图库 ---
function libraryDir(): string {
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

function storeImages(
  results: Array<{ buf: Buffer; revised: string }>,
  meta: Partial<Entry>,
): Entry {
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
      return `<article class="card" data-text="${esc(((e.prompt || "") + " " + (e.model || "") + " " + (e.mode || "")).toLowerCase())}">
<time>${esc(e.day)} ${esc(hhmm)}</time>
<span class="tag">${esc(e.model || "")}</span><span class="tag">${esc(e.size || "")}</span><span class="tag mode-${esc(e.mode || "text")}">${esc(e.mode || "text")}</span><span class="id">${esc(e.id)}</span>
<p class="prompt">${esc(e.prompt || "")}</p>
<div class="imgs">${imgs}</div>
</article>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>Image Gen 图库</title>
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
.prompt{white-space:pre-wrap;word-break:break-word;font-size:13px;margin:8px 0}
.imgs{display:flex;flex-wrap:wrap;gap:8px}
figure{margin:0;flex:1;min-width:140px}
figure img{width:100%;border-radius:8px;display:block}
figcaption{color:var(--muted);font-size:12px;text-align:center}
.hidden{display:none}
</style></head><body>
<header><h1>Image Gen 图库（${entries.length} 条记录）</h1><input id="q" type="search" placeholder="按提示词 / 模型过滤…"></header>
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
  // 六个工具共享 index.json 状态，统一顺序执行避免并发写冲突。
  const common = { executionMode: "sequential" as const };

  pi.registerTool({
    name: "generate_image",
    label: "Generate Image",
    ...common,
    description:
      "用配置的 OpenAI 兼容接口（默认 Agnes）生成新图片。图片保存到本地图库文件夹并返回绝对路径；可传 save_copy_to 同时复制到项目目录。提示词要完整：主体、构图、风格、光线、画面内准确文字。除非用户明确指定模型，否则省略 model。",
    promptSnippet: "通过 Agnes 等 OpenAI 兼容接口生成新图片，保存到本地图库",
    promptGuidelines: [
      "用户要求画一张新图、配图、批量出图时，使用 generate_image 而不是其他工具。",
      "generate_image 的提示词要完整描述主体、构图、风格、光线和画面内文字；除非用户点名模型，否则不要传 model。",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "图片的完整视觉描述。" }),
      aspect_ratio: Type.Optional(StringEnum(RATIO_KEYS, { description: "输出比例，默认 1:1；传了 size 时忽略。" })),
      size: Type.Optional(Type.String({ description: "显式覆盖：WIDTHxHEIGHT（如 1424x800）或档位（1K/2K/3K/4K）。" })),
      n: Type.Optional(Type.Number({ description: "张数（1-4），服务端逐张请求实现。" })),
      model: Type.Optional(Type.String({ description: "供应商模型 id，仅在用户明确要求时传。" })),
      save_copy_to: Type.Optional(Type.String({ description: "可选：把生成文件同时复制到该绝对目录（如项目资源目录）。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const size = resolveSize(params.size, params.aspect_ratio);
      const max = Number(loadSettings().maxImagesPerCall) || 4;
      const n = Math.min(Math.max(Math.floor(Number(params.n) || 1), 1), max);
      const model = params.model ? String(params.model) : undefined;
      const results: Array<{ buf: Buffer; revised: string }> = [];
      const failures: string[] = [];
      for (let i = 0; i < n; i += 1) {
        try {
          results.push(...(await generateOnce({ prompt, size, model, signal })));
        } catch (err) {
          failures.push(String((err as Error).message || err));
          if (results.length === 0) throw err;
          break;
        }
      }
      const entry = storeImages(results, {
        mode: "text",
        prompt,
        model: model || loadSettings().model,
        size: size || "auto",
        provider: "agnes",
      });
      let text = formatEntry(entry);
      if (params.save_copy_to) text += copyToLibraryCopy(entry, String(params.save_copy_to));
      if (failures.length) text += `\n注意：批量中有 ${failures.length} 张失败：${failures[0]}`;
      return textResult(`${text}\n图库页面: ${galleryPath()}`);
    },
  });

  pi.registerTool({
    name: "edit_image",
    label: "Edit Image",
    ...common,
    description:
      "用配置的接口对本地已有图片做图生图/参考图编辑（风格迁移、换场景、参考生成，非像素级局部重绘）。传目标效果提示词与 1-4 张本地参考图路径（可用 list_images 里的历史 id）。",
    promptSnippet: "以 1-4 张本地图片为参考做图生图/风格迁移/改场景",
    parameters: Type.Object({
      prompt: Type.String({ description: "目标图片描述。" }),
      image_paths: Type.Array(Type.String(), {
        description: "1-4 张参考图的绝对路径（或 list_images 返回的历史 id）。",
      }),
      aspect_ratio: Type.Optional(StringEnum(RATIO_KEYS, { description: "输出比例。" })),
      size: Type.Optional(Type.String({ description: "显式覆盖：WIDTHxHEIGHT 或档位。" })),
      model: Type.Optional(Type.String({ description: "供应商模型 id，仅在用户明确要求时传。" })),
      save_copy_to: Type.Optional(Type.String({ description: "可选：把结果同时复制到该绝对目录。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      let refs = params.image_paths;
      if (!Array.isArray(refs) || refs.length === 0 || refs.length > 4) {
        throw new Error("image_paths 需要 1-4 个本地图片路径");
      }
      // 支持传历史 id：从图库索引解析为实际文件路径
      const index = readIndex();
      const resolved = refs.map((raw) => {
        const id = normalizePathArg(String(raw));
        const entry = index.find((e) => e.id === id);
        if (entry) return entryPaths(entry)[0];
        return path.resolve(expandHome(id));
      });
      const imageUrls: string[] = [];
      for (const p of resolved) {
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
      const size = resolveSize(params.size, params.aspect_ratio);
      const model = params.model ? String(params.model) : undefined;
      const results = await generateOnce({ prompt, size, model, imageUrls, signal });
      const entry = storeImages(results, {
        mode: "edit",
        prompt,
        model: model || loadSettings().model,
        size: size || "auto",
        refs: resolved,
        provider: "agnes",
      });
      let text = formatEntry(entry);
      if (params.save_copy_to) text += copyToLibraryCopy(entry, String(params.save_copy_to));
      return textResult(`${text}\n图库页面: ${galleryPath()}`);
    },
  });

  pi.registerTool({
    name: "list_images",
    label: "List Images",
    ...common,
    description:
      "按时间倒序列出本地图库历史（分页 + 关键词过滤）。返回历史 id、日期、模式、模型、尺寸、提示词摘要与文件路径。",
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
          (e) =>
            String(e.prompt || "").toLowerCase().includes(query) ||
            String(e.model || "").toLowerCase().includes(query),
        );
      }
      const total = entries.length;
      entries = entries.slice(offset, offset + limit);
      if (entries.length === 0) {
        return textResult(
          `图库为空${query ? `（过滤词 "${params.query}"）` : ""}。图库目录: ${libraryDir()}`,
        );
      }
      const lines = entries.map((e) => {
        const t = new Date(e.createdAt);
        const dims = (e.files || []).map((f) => `${f.width}x${f.height}`).join(", ");
        return `- ${e.id} · ${dayStr(e.createdAt)} ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")} · ${e.mode || "text"} · ${e.model || ""} · ${(e.files || []).length}张 ${dims}\n  ${(String(e.prompt || "").slice(0, 120)).replace(/\n/g, " ")}\n  ${entryPaths(e).join("\n  ")}`;
      });
      return textResult(
        `共 ${total} 条，显示 ${offset + 1}-${offset + entries.length}:\n${lines.join("\n")}\n图库页面: ${galleryPath()}`,
      );
    },
  });

  pi.registerTool({
    name: "delete_image",
    label: "Delete Image",
    ...common,
    description:
      "按历史 id（来自 list_images）删除图库记录及图库目录内的文件；不影响另存到其他位置的副本。",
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
    name: "image_gen_status",
    label: "Image Gen Status",
    ...common,
    description:
      "查看 pi-image-gen 配置（密钥脱敏）、数据/图库路径与历史记录数。check=true 时同时实测供应商 /models 端点连通性。",
    promptSnippet: "查看生图扩展配置、连通性与图库状态",
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "同时测试供应商连通性。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const s = loadSettings();
      const entries = readIndex();
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `数据目录: ${dataDir()}`,
        `配置文件: ${settingsPath()}`,
        `baseUrl: ${s.baseUrl}`,
        `apiKey: ${maskSecret(s.apiKey)}${process.env.AGNES_API_KEY ? "（来自环境变量 AGNES_API_KEY）" : s.apiKey ? "（来自 settings.json）" : ""}`,
        `默认模型: ${s.model}`,
        `超时: ${s.timeoutMs}ms`,
        `图库: ${libraryDir()}（${entries.length} 条记录）`,
        `画廊页面: ${galleryPath()}`,
      ];
      if (params.check) {
        try {
          const res = await timedFetch(
            new URL("models", ensureSlash(s.baseUrl)).toString(),
            { headers: s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {} },
            signal,
          );
          const j = JSON.parse(await res.text()) as { data?: Array<{ id?: string }> };
          const models = (j.data || [])
            .map((m) => m.id || "")
            .filter((id) => /image/i.test(id));
          lines.push(`连通性检查: HTTP ${res.status}${models.length ? `，可用图像模型: ${models.join(", ")}` : ""}`);
        } catch (err) {
          lines.push(`连通性检查失败: ${redact(String((err as Error).message || err)).slice(0, 200)}`);
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "configure_image_gen",
    label: "Configure Image Gen",
    ...common,
    description:
      "把供应商设置（baseUrl、apiKey、model、timeoutMs）持久化到本机 settings.json。用户要求切换端点/模型或把 API Key 存到本地（而非环境变量）时使用。",
    parameters: Type.Object({
      baseUrl: Type.Optional(Type.String({ description: "OpenAI 兼容 baseUrl，以 /v1 结尾。" })),
      apiKey: Type.Optional(Type.String({ description: "供应商 API Key（保存在本机 settings.json）。" })),
      model: Type.Optional(Type.String({ description: "默认模型 id。" })),
      timeoutMs: Type.Optional(Type.Number({ description: "单次请求超时毫秒数（5000-1800000）。" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const patch: Partial<Settings> = {};
      if (typeof params.baseUrl === "string" && params.baseUrl) patch.baseUrl = params.baseUrl;
      if (typeof params.apiKey === "string" && params.apiKey) patch.apiKey = params.apiKey;
      if (typeof params.model === "string" && params.model) patch.model = params.model;
      if (params.timeoutMs !== undefined) {
        patch.timeoutMs = Math.min(Math.max(Math.floor(Number(params.timeoutMs)) || 180000, 5000), 1800000);
      }
      if (Object.keys(patch).length === 0) throw new Error("没有要修改的配置项");
      const next = saveSettings(patch);
      return textResult(
        `已写入 ${settingsPath()}\nbaseUrl: ${next.baseUrl}\nmodel: ${next.model}\napiKey: ${maskSecret(next.apiKey)}\ntimeoutMs: ${next.timeoutMs}\n注意：环境变量 AGNES_API_KEY / AGNES_BASE_URL / AGNES_IMAGE_MODEL 存在时优先于该文件。`,
      );
    },
  });
}