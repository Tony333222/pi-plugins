// pi-siyuan-publish：pi Agent 原生扩展（由 Qoder 插件 siyuan-publish 移植）。
// 把本地 Markdown 文件通过思源内核 API 发布为思源笔记文档，
// 并把图片等资源上传到思源资源目录。零第三方依赖，只用 Node 内建模块与 pi 宿主模块。
//
// 走思源内核 API：lsNotebooks 解析笔记本 → getIDsByHPath 查重 → createDocWithMd 创建文档。
// 只创建新文档，绝不调用更新/删除类接口；重名自动追加时间戳，绝不覆盖已有笔记。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_NAME = "pi-siyuan-publish";
const EXT_VERSION = "0.1.0";

const MD_EXT = new Set([".md", ".markdown", ".mdown", ".mdx"]);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1000;

// ---------------------------------------------------------------- 配置 ---
interface TargetConfig {
  name: string;
  endpoint: string;
  token: string;
  tokenSource: "token" | "env" | "missing";
  notebook: string;
  parent: string;
  timeoutMs: number;
  allowSelfSigned: boolean;
}

interface BuildResult {
  configFile: string;
  mode: "targets" | "single";
  targets: TargetConfig[];
}

/** 配置文件路径：参数 > 环境变量 SIYUAN_PUBLISH_CONFIG > ~/.siyuan-publish.json */
function configPath(explicit?: unknown): string {
  const raw = explicit === undefined || explicit === null || explicit === "" ? "" : String(explicit).trim();
  if (raw) return expandHome(raw);
  if (process.env.SIYUAN_PUBLISH_CONFIG) return expandHome(process.env.SIYUAN_PUBLISH_CONFIG);
  return path.join(os.homedir(), ".siyuan-publish.json");
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readConfigFile(file: string): Record<string, any> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : {};
  } catch {
    return {};
  }
}

/**
 * 脱敏：只处理「Token 形态」的长随机串（长度 ≥ 24，且同时含数字与字母）。
 * 避免把 http:// 地址、环境变量名、日期等普通文本误伤成 ***。
 */
function redact(value: unknown): string {
  return String(value ?? "").replace(
    /(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_=-]*\d)(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{24,}(?![A-Za-z0-9+/_=-])/g,
    "***",
  );
}

function trimStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalizeParent(value: unknown): string {
  const trimmed = trimStr(value).replace(/\\/g, "/");
  if (trimmed === "" || trimmed === "/") return "/";
  return `/${trimmed.split("/").filter((p) => p !== "").join("/")}`;
}

function normalizeTimeout(value: unknown, fallback: number): number {
  const n = Number(value);
  if (Number.isSafeInteger(n) && n >= MIN_TIMEOUT_MS && n <= MAX_TIMEOUT_MS) return n;
  return fallback;
}

/** 有些模型会在路径参数前带 @ 前缀，这里一并去掉。 */
function normalizePathArg(p: string): string {
  const s = String(p).trim();
  return s.startsWith("@") ? s.slice(1) : s;
}

interface OverrideOptions {
  endpoint?: unknown;
  notebook?: unknown;
  parent?: unknown;
  timeout?: unknown;
  allowSelfSigned?: unknown;
  target?: unknown;
}

/**
 * 构建本次调用要执行的目标列表。
 * 配置文件含非空 targets 数组 → 多目标模式（不允许 endpoint/notebook/parent 覆盖）；
 * 否则 → 单目标兼容模式，优先级：参数 > 环境变量 > 配置文件顶层字段。
 */
function buildTargets(
  overrides: OverrideOptions,
  explicitConfig?: unknown,
  options: { requireNotebook?: boolean } = {},
): BuildResult {
  const requireNotebook = options.requireNotebook !== false;
  const configFile = configPath(explicitConfig);
  const file = readConfigFile(configFile);
  const rawTargets = Array.isArray(file.targets)
    ? (file.targets as Array<Record<string, any>>).filter((t) => t && typeof t === "object")
    : [];

  const hasOverrides =
    trimStr(overrides.endpoint) !== "" ||
    trimStr(overrides.notebook) !== "" ||
    trimStr(overrides.parent) !== "" ||
    overrides.allowSelfSigned !== undefined ||
    overrides.timeout !== undefined;

  if (rawTargets.length > 0) {
    if (hasOverrides) {
      throw new Error(
        "多目标模式（配置文件含 targets）不支持 endpoint/notebook/parent/timeout/allowSelfSigned 覆盖；请直接修改配置文件里的 targets，或用 target 参数选择目标。",
      );
    }
    let list: TargetConfig[] = rawTargets.map((t, i) => {
      const tokenEnv = trimStr(t.tokenEnv);
      const tokenFromField = trimStr(t.token);
      const tokenFromEnv = tokenEnv ? trimStr(process.env[tokenEnv]) : "";
      return {
        name: trimStr(t.name) || `target-${i + 1}`,
        endpoint: trimStr(t.endpoint).replace(/\/+$/, ""),
        token: tokenFromField || tokenFromEnv,
        tokenSource: tokenFromField ? "token" : tokenFromEnv ? "env" : "missing",
        notebook: trimStr(t.notebook) || trimStr(file.notebook),
        parent: normalizeParent(t.parentPath !== undefined ? t.parentPath : file.parentPath),
        timeoutMs: normalizeTimeout(t.timeoutMs, normalizeTimeout(file.timeoutMs, DEFAULT_TIMEOUT_MS)),
        allowSelfSigned: t.allowSelfSigned === true || file.allowSelfSigned === true,
      };
    });
    const wanted = parseTargetFilter(overrides.target);
    if (wanted.length > 0) {
      const known = list.map((t) => t.name);
      const missing = wanted.filter((w) => !known.includes(w));
      if (missing.length > 0) {
        throw new Error(`target 指定了未知目标: ${missing.join("、")}；可用目标: ${known.join("、") || "(无)"}`);
      }
      list = list.filter((t) => wanted.includes(t.name));
    }
    list.forEach((t) => validateTarget(t, requireNotebook));
    return { configFile, mode: "targets", targets: list };
  }

  // 单目标兼容模式
  const endpoint = (
    trimStr(overrides.endpoint) ||
    trimStr(process.env.SIYUAN_ENDPOINT) ||
    trimStr(file.endpoint)
  ).replace(/\/+$/, "");
  if (!endpoint) {
    throw new Error(
      `缺少思源地址。请设置 endpoint 参数、环境变量 SIYUAN_ENDPOINT，或配置文件 ${configFile} 的 endpoint。`,
    );
  }
  if (!/^https?:\/\/.+/i.test(endpoint)) {
    throw new Error(`思源地址无效: ${redact(endpoint)}（应为形如 http://host:6806 的基础地址，不带 /api）`);
  }
  const fileTokenEnv = trimStr(file.tokenEnv);
  const envToken = trimStr(process.env.SIYUAN_API_TOKEN);
  const fileToken = trimStr(file.token);
  const token = envToken || (fileTokenEnv ? trimStr(process.env[fileTokenEnv]) : "") || fileToken;
  const tokenSource = envToken ? "env" : fileToken ? "token" : "missing";
  if (!token) {
    throw new Error(
      `缺少 API Token。请在思源「设置 → 关于 → API token」获取，设置环境变量 SIYUAN_API_TOKEN，或写入配置文件 ${configFile} 的 token 字段。`,
    );
  }
  const target: TargetConfig = {
    name: "default",
    endpoint,
    token,
    tokenSource,
    notebook: trimStr(overrides.notebook) || trimStr(process.env.SIYUAN_NOTEBOOK) || trimStr(file.notebook),
    parent: normalizeParent(
      trimStr(overrides.parent) || file.parentPath !== undefined ? (overrides.parent ?? file.parentPath ?? "/") : "/",
    ),
    timeoutMs: normalizeTimeout(overrides.timeout, normalizeTimeout(file.timeoutMs, DEFAULT_TIMEOUT_MS)),
    allowSelfSigned: overrides.allowSelfSigned === undefined ? file.allowSelfSigned === true : overrides.allowSelfSigned === true,
  };
  validateTarget(target, requireNotebook);
  return { configFile, mode: "single", targets: [target] };
}

function parseTargetFilter(target: unknown): string[] {
  if (target === undefined || target === null || target === "") return [];
  if (Array.isArray(target)) return target.map((t) => String(t).trim()).filter(Boolean);
  return String(target)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function validateTarget(t: TargetConfig, requireNotebook = true): void {
  if (!t.endpoint) throw new Error(`目标「${t.name}」缺少 endpoint`);
  if (!/^https?:\/\/.+/i.test(t.endpoint)) {
    throw new Error(`目标「${t.name}」的思源地址无效: ${redact(t.endpoint)}（应为形如 http://host:6806 的基础地址，不带 /api）`);
  }
  if (!t.token) {
    throw new Error(`目标「${t.name}」缺少 API Token（在目标里配置 token 字段，或用 tokenEnv 指向环境变量）`);
  }
  if (requireNotebook && !t.notebook) {
    throw new Error(
      `目标「${t.name}」缺少 notebook（在目标里配置 notebook 字段，或在配置文件顶层设置默认 notebook）`,
    );
  }
}

// ------------------------------------------------------- 思源 HTTP 客户端 ---
interface TransportResult {
  status?: number;
  envelope?: any;
  text: string;
  transport?: string;
  message?: string;
}

interface Decoded<T = any> {
  ok: boolean;
  data?: T;
  code?: string;
  message?: string;
}

function requestOptions(t: TargetConfig, extra: Record<string, unknown>): https.RequestOptions {
  return {
    method: "POST",
    headers: extra.headers as Record<string, string>,
    timeout: t.timeoutMs,
    ...(t.endpoint.startsWith("https:") ? { rejectUnauthorized: !t.allowSelfSigned } : {}),
  } as https.RequestOptions;
}

/** 发送 JSON 请求；网络层错误统一收进 transport 字段，不抛异常。 */
function siyuanPost(t: TargetConfig, api: string, payload: unknown, signal?: AbortSignal): Promise<TransportResult> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(api, `${t.endpoint}/`);
    } catch {
      resolve({ text: "", transport: "bad-endpoint" });
      return;
    }
    const body = JSON.stringify(payload ?? {});
    const send = url.protocol === "https:" ? https.request : http.request;
    const opts = requestOptions(t, {
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        authorization: `Token ${t.token}`,
      },
    });
    const req = send(url, opts, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let envelope: any = null;
        try {
          envelope = JSON.parse(text);
        } catch {
          envelope = null;
        }
        resolve({ status: res.statusCode, envelope, text });
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ text: "", transport: "timeout" });
    });
    req.on("error", (error: NodeJS.ErrnoException) =>
      resolve({ text: "", transport: error?.code ?? "network", message: String(error?.message ?? error) }),
    );
    if (signal) {
      if (signal.aborted) {
        req.destroy();
        resolve({ text: "", transport: "aborted" });
        return;
      }
      signal.addEventListener("abort", () => req.destroy(), { once: true });
    }
    req.end(body);
  });
}

function transportText(result: TransportResult): string {
  switch (result.transport) {
    case "timeout":
      return `连接思源超时：请检查地址是否可从本机访问，或把 timeoutMs 调大（最大 ${MAX_TIMEOUT_MS}）。`;
    case "bad-endpoint":
      return "思源地址无效：请填写形如 http://host:6806 的基础地址。";
    case "aborted":
      return "请求已取消。";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "无法解析思源地址对应的域名：请检查地址拼写与网络。";
    case "ECONNREFUSED":
      return "思源拒绝连接：端口是否正确？服务是否已启动？";
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      return "思源的 HTTPS 证书校验失败：如使用自签名证书，请把 allowSelfSigned 设为 true。";
    default:
      return `连接思源失败：${redact(result.message ?? result.transport ?? "未知错误")}`;
  }
}

function decode(result: TransportResult): Decoded {
  if (result.transport !== undefined) {
    return { ok: false, code: `transport/${result.transport}`, message: transportText(result) };
  }
  if (result.envelope === null || typeof result.envelope !== "object") {
    if (result.status === 401 || result.status === 403) {
      return { ok: false, code: "auth", message: "思源拒绝了请求：API Token 无效或未授权。" };
    }
    return {
      ok: false,
      code: "not-siyuan",
      message: `该地址没有返回思源的响应（HTTP ${result.status ?? "—"}）。请确认填写的是思源内核地址，而不是其它 Web 服务。`,
    };
  }
  const { code, msg, data } = result.envelope;
  if (code === 0) return { ok: true, data };
  if (result.status === 401 || result.status === 403 || (code === -1 && /token/i.test(String(msg)))) {
    return {
      ok: false,
      code: "auth",
      message: `思源拒绝了请求：${redact(msg) || "API Token 无效"}。请在思源「设置 → 关于 → API token」复制正确的 Token。`,
    };
  }
  return { ok: false, code: "siyuan", message: `思源返回错误：${redact(msg) || `code ${code}`}` };
}

// ------------------------------------------------------------ 思源业务操作 ---
interface NotebookRow {
  id: string;
  name: string;
}

async function resolveNotebook(t: TargetConfig): Promise<{ ok: boolean; notebook?: NotebookRow; code?: string; message?: string }> {
  const listed = decode<{ notebooks?: NotebookRow[] }>(await siyuanPost(t, "/api/notebook/lsNotebooks", {}));
  if (!listed.ok) return { ok: false, code: listed.code, message: listed.message };
  const notebooks = Array.isArray(listed.data?.notebooks) ? (listed.data.notebooks as NotebookRow[]) : [];
  const byId = notebooks.find((row) => row?.id === t.notebook);
  if (byId !== undefined) return { ok: true, notebook: byId };
  const byName = notebooks.find((row) => typeof row?.name === "string" && row.name === t.notebook);
  if (byName !== undefined) return { ok: true, notebook: byName };
  const names = notebooks.map((row) => row?.name).filter((name): name is string => typeof name === "string");
  return {
    ok: false,
    code: "notebook-missing",
    message:
      names.length === 0
        ? "思源里没有找到任何已打开的笔记本：请先在思源里打开目标笔记本。"
        : `没有找到名为「${t.notebook}」的笔记本；现有笔记本：${names.join("、")}。`,
  };
}

async function pathExists(t: TargetConfig, notebook: string, hpath: string): Promise<boolean> {
  const found = decode(await siyuanPost(t, "/api/filetree/getIDsByHPath", { notebook, path: hpath }));
  if (!found.ok) return false;
  return Array.isArray(found.data) && found.data.length > 0;
}

function stamp(): string {
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function titleFor(fileName: string, markdown: string): string {
  const stem = fileName.replace(/\.(md|markdown|mdown|mdx)$/i, "");
  const heading = /^\s{0,3}#\s+(.+?)\s*$/m.exec(markdown);
  const candidate = heading === null ? "" : heading[1].trim();
  const title = candidate !== "" && candidate.length <= 120 ? candidate : stem;
  return title.replace(/[\r\n\t]+/g, " ").trim() || "思源文档";
}

function safeSegment(value: string): string {
  return value
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** 只创建新文档：重名先加时间戳，再重复则加 (2)、(3)…，绝不覆盖。 */
async function createDocument(
  t: TargetConfig,
  notebook: string,
  markdown: string,
  fileName: string,
): Promise<Decoded & { hpath?: string; title?: string; renamed?: boolean }> {
  const title = safeSegment(titleFor(fileName, markdown));
  const parent = t.parent;
  const join = (name: string) => (parent === "/" ? `/${name}` : `${parent}/${name}`);
  let hpath = join(title);
  let renamed = false;
  if (await pathExists(t, notebook, hpath)) {
    renamed = true;
    hpath = join(`${title} ${stamp()}`);
    let attempt = 2;
    while (await pathExists(t, notebook, hpath)) {
      hpath = join(`${title} ${stamp()} (${attempt})`);
      attempt += 1;
      if (attempt > 20) break;
    }
  }
  const created = decode(await siyuanPost(t, "/api/filetree/createDocWithMd", { notebook, path: hpath, markdown }));
  if (!created.ok) return created;
  return { ok: true, data: created.data, hpath, title, renamed };
}

function mimeFor(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function siyuanUploadAsset(
  t: TargetConfig,
  assetsDirPath: string,
  fileName: string,
  mime: string,
  buf: Buffer,
  signal?: AbortSignal,
): Promise<TransportResult> {
  return new Promise((resolve) => {
    const boundary = `----siyuan${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const parts: Buffer[] = [
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="assetsDirPath"\r\n\r\n${assetsDirPath}\r\n`,
        "utf8",
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file[]"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`,
        "utf8",
      ),
      buf,
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ];
    const body = Buffer.concat(parts);
    let url: URL;
    try {
      url = new URL("/api/asset/upload", `${t.endpoint}/`);
    } catch {
      resolve({ text: "", transport: "bad-endpoint" });
      return;
    }
    const send = url.protocol === "https:" ? https.request : http.request;
    const opts = requestOptions(t, {
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(body.length),
        authorization: `Token ${t.token}`,
      },
    });
    const req = send(url, opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let envelope: any = null;
        try {
          envelope = JSON.parse(text);
        } catch {
          envelope = null;
        }
        resolve({ status: res.statusCode, envelope, text });
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ text: "", transport: "timeout" });
    });
    req.on("error", (e: NodeJS.ErrnoException) =>
      resolve({ text: "", transport: e?.code ?? "network", message: String(e?.message ?? e) }),
    );
    if (signal) {
      if (signal.aborted) {
        req.destroy();
        resolve({ text: "", transport: "aborted" });
        return;
      }
      signal.addEventListener("abort", () => req.destroy(), { once: true });
    }
    req.end(body);
  });
}

// -------------------------------------------------------------- 输出格式 ---
/**
 * 输出工具结果。Token 已在 decode()/transportText() 处就地脱敏，
 * 这里不再对全文做替换，以免把含长数字串的文件名/路径误伤成 ***。
 */
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function describeTarget(t: TargetConfig): string {
  const tokenNote =
    t.tokenSource === "missing"
      ? "token: (未配置)"
      : `token: (已配置，来自${t.tokenSource === "env" ? "环境变量" : "配置文件"})`;
  return `- ${t.name} · ${t.endpoint}\n  notebook: ${t.notebook || "(未设置)"} · parentPath: ${t.parent} · timeout: ${t.timeoutMs}ms · 自签名证书: ${t.allowSelfSigned ? "允许" : "不允许"} · ${tokenNote}`;
}

function sendSummaryLine(r: {
  name: string;
  ok: boolean;
  notebook?: { id: string; name: string };
  sent?: number;
  files?: Array<{ hpath?: string; renamed?: boolean; error?: string }>;
  error?: string;
  code?: string;
}): string {
  if (!r.ok) return `❌ ${r.name}：${r.error ?? r.code ?? "失败"}`;
  const head = `✅ ${r.name}（笔记本「${r.notebook?.name ?? r.notebook?.id ?? "?"}」）发送 ${r.sent ?? 0} 个文档`;
  const files = (r.files ?? []).map((f) => `   - ${f.hpath}${f.renamed ? "（重名，已加时间戳）" : ""}`);
  return [head, ...files].join("\n");
}

// -------------------------------------------------------------- 扩展入口 ---
export default function (pi: ExtensionAPI) {
  // 逐目标顺序请求，避免并发把思源内核打满，也让失败顺序可预期。
  const common = { executionMode: "sequential" as const };

  pi.registerTool({
    name: "siyuan_send",
    label: "Send to SiYuan",
    ...common,
    description:
      "把本地 Markdown 文件（.md/.markdown/.mdown/.mdx）发布到自建思源笔记：标题取正文首个 # 标题（≤120 字符，否则用文件名），重名自动加时间戳，只创建新文档、绝不覆盖已有笔记。配置含多个 targets 时会逐实例发布，一个实例失败不影响其余。",
    promptSnippet: "把本地 Markdown 文件发布到思源笔记（SiYuan）",
    promptGuidelines: [
      "用户要求把笔记/文档/md 文件「发送到思源」「发到思源笔记」「推送到 SiYuan」时，使用 siyuan_send。",
      "siyuan_send 只发送 Markdown 文件；发送前把待发送的文件清单告知用户。",
    ],
    parameters: Type.Object({
      files: Type.Array(Type.String(), {
        description: "要发布的 Markdown 文件路径（绝对路径或相对当前项目目录）。",
      }),
      target: Type.Optional(Type.String({ description: "只发布到这些目标（目标名，逗号分隔）；单目标模式忽略。" })),
      notebook: Type.Optional(Type.String({ description: "笔记本 ID 或名称，仅单目标模式可用。" })),
      parent: Type.Optional(Type.String({ description: "笔记本内父路径，/ 表示根目录，仅单目标模式可用。" })),
      endpoint: Type.Optional(Type.String({ description: "思源内核基础地址（到端口为止，不带 /api），仅单目标模式可用。" })),
      timeout: Type.Optional(Type.Number({ description: "请求超时毫秒（1000-120000），仅单目标模式可用。" })),
      allowSelfSigned: Type.Optional(Type.Boolean({ description: "允许自签名 HTTPS 证书，仅单目标模式可用，需用户同意。" })),
      config: Type.Optional(Type.String({ description: "配置文件路径，默认 ~/.siyuan-publish.json。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const rawFiles = params.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error("files 不能为空");
      const sources: string[] = [];
      for (const raw of rawFiles) {
        const abs = path.resolve(expandHome(normalizePathArg(String(raw))));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`文件不存在: ${abs}`);
        const ext = path.extname(abs).toLowerCase();
        if (!MD_EXT.has(ext)) throw new Error(`只支持 Markdown 文件（${[...MD_EXT].join(" / ")}），收到: ${abs}`);
        sources.push(abs);
      }

      const { mode, targets, configFile } = buildTargets(
        {
          endpoint: params.endpoint,
          notebook: params.notebook,
          parent: params.parent,
          timeout: params.timeout,
          allowSelfSigned: params.allowSelfSigned,
          target: params.target,
        },
        params.config,
      );

      const lines: string[] = [`配置: ${configFile}（模式 ${mode}，目标 ${targets.length} 个）`];
      let succeeded = 0;
      for (const t of targets) {
        const resolved = await resolveNotebook(t);
        if (!resolved.ok || !resolved.notebook) {
          lines.push(sendSummaryLine({ name: t.name, ok: false, error: resolved.message, code: resolved.code }));
          continue;
        }
        const files: Array<{ source: string; docId: unknown; hpath?: string; title?: string; renamed?: boolean; error?: string }> = [];
        let failed = false;
        for (const src of sources) {
          if (signal?.aborted) {
            lines.push(sendSummaryLine({ name: t.name, ok: false, error: "请求已取消" }));
            failed = true;
            break;
          }
          const markdown = fs.readFileSync(src, "utf8");
          const created = await createDocument(t, resolved.notebook.id, markdown, path.basename(src));
          if (!created.ok) {
            files.push({ source: src, docId: null, error: created.message });
            lines.push(sendSummaryLine({ name: t.name, ok: false, error: created.message, code: created.code }));
            failed = true;
            break;
          }
          files.push({ source: src, docId: created.data, hpath: created.hpath, title: created.title, renamed: created.renamed });
        }
        if (failed) continue;
        succeeded += 1;
        lines.push(
          sendSummaryLine({ name: t.name, ok: true, notebook: resolved.notebook, sent: files.length, files }),
        );
      }

      const ok = succeeded === targets.length;
      lines.push(`结果: 成功 ${succeeded} 个实例，失败 ${targets.length - succeeded} 个实例。`);
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "siyuan_upload_asset",
    label: "Upload SiYuan Asset",
    ...common,
    description:
      "把本地图片/附件上传到思源资源目录（走 /api/asset/upload），复用 siyuan_send 的同一份连接配置；配置含多个 targets 时逐目标上传，一个失败不影响其余。只上传用户明确指定的文件。",
    promptSnippet: "把图片等资源上传到思源资源目录",
    promptGuidelines: [
      "用户要求「把图片上传到思源」「资源传到思源」时使用 siyuan_upload_asset；不要未经用户要求批量上传。",
    ],
    parameters: Type.Object({
      files: Type.Array(Type.String(), { description: "要上传的本地文件路径（1 个或多个）。" }),
      assetsDirPath: Type.Optional(Type.String({ description: "思源内资源目录，默认 /assets/。" })),
      target: Type.Optional(Type.String({ description: "只上传到这些目标（目标名，逗号分隔）。" })),
      config: Type.Optional(Type.String({ description: "配置文件路径，默认 ~/.siyuan-publish.json。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const rawFiles = params.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error("files 不能为空");
      const assetsDirPath = normalizeDir(params.assetsDirPath);

      // 上传资源只需要地址与 Token，不要求配置 notebook。
      const { mode, targets, configFile } = buildTargets({ target: params.target }, params.config, {
        requireNotebook: false,
      });
      const lines: string[] = [`配置: ${configFile}（模式 ${mode}，目标 ${targets.length} 个，资源目录 ${assetsDirPath}）`];
      let succeeded = 0;
      for (const t of targets) {
        const done: string[] = [];
        let failed = false;
        for (const raw of rawFiles) {
          const abs = path.resolve(expandHome(normalizePathArg(String(raw))));
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
            lines.push(`❌ ${t.name}：文件不存在 ${abs}`);
            failed = true;
            break;
          }
          const buf = fs.readFileSync(abs);
          const mime = mimeFor(abs);
          const r = decode(await siyuanUploadAsset(t, assetsDirPath, path.basename(abs), mime, buf, signal));
          if (!r.ok) {
            lines.push(sendSummaryLine({ name: t.name, ok: false, error: r.message, code: r.code }));
            failed = true;
            break;
          }
          const first = Array.isArray(r.data) ? r.data[0] : r.data;
          const assetLabel =
            first && typeof first === "object"
              ? String(first.name ?? first.url ?? JSON.stringify(first))
              : first !== undefined && first !== null
                ? String(first)
                : "已上传";
          done.push(`✅ ${t.name}：${path.basename(abs)}（${mime}，${buf.length} 字节）→ ${assetLabel}`);
        }
        if (failed) continue;
        succeeded += 1;
        lines.push(...done);
      }
      lines.push(`结果: 成功 ${succeeded} 个实例，失败 ${targets.length - succeeded} 个实例。`);
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "siyuan_status",
    label: "SiYuan Publish Status",
    ...common,
    description:
      "查看思源发布扩展的配置（地址、笔记本、Token 是否已配置，全程脱敏）与目标列表。list_notebooks=true 时逐目标列出思源笔记本；check=true 时逐目标实测连接（lsNotebooks + version，只读不写入）。",
    promptSnippet: "查看思源发布配置、连通性与笔记本列表",
    promptGuidelines: [
      "首次使用思源发布、或 siyuan_send 报连接/笔记本错误时，先用 siyuan_status 确认配置与连通性。",
      "siyuan_status 是只读诊断，不会向思源写入任何内容。",
    ],
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "逐目标实测连接（只读）。" })),
      list_notebooks: Type.Optional(Type.Boolean({ description: "逐目标列出思源笔记本。" })),
      target: Type.Optional(Type.String({ description: "只看这些目标（逗号分隔）。" })),
      config: Type.Optional(Type.String({ description: "配置文件路径，默认 ~/.siyuan-publish.json。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const configFile = configPath(params.config);
      const fileExists = fs.existsSync(configFile);
      const lines: string[] = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `配置文件: ${configFile}${fileExists ? "" : "（不存在）"}`,
        `环境变量: SIYUAN_ENDPOINT=${process.env.SIYUAN_ENDPOINT ? "已设置" : "(未设置)"} SIYUAN_API_TOKEN=${process.env.SIYUAN_API_TOKEN ? "已设置" : "(未设置)"}`,
      ];

      let built: BuildResult;
      try {
        built = buildTargets({ target: params.target }, params.config, { requireNotebook: false });
      } catch (err) {
        lines.push(`配置检查失败: ${redact(String((err as Error).message || err))}`);
        return textResult(lines.join("\n"));
      }
      lines.push(`模式: ${built.mode}，共 ${built.targets.length} 个目标`);
      lines.push(...built.targets.map(describeTarget));

      for (const t of built.targets) {
        if (!t.notebook) {
          lines.push(`- ${t.name}: 未设置 notebook，发布前需在配置里补上（或用 siyuan_send 的 notebook 参数指定）`);
          continue;
        }
        if (params.list_notebooks) {
          const listed = decode<{ notebooks?: NotebookRow[] }>(await siyuanPost(t, "/api/notebook/lsNotebooks", {}));
          if (!listed.ok) {
            lines.push(`- ${t.name} 笔记本列表失败：${listed.message}`);
            continue;
          }
          const rows = Array.isArray(listed.data?.notebooks) ? (listed.data!.notebooks as NotebookRow[]) : [];
          lines.push(
            `- ${t.name} 笔记本（${rows.length}）: ${rows.map((n) => `${n.name}（${n.id}）`).join("、") || "(空)"}`,
          );
        }
        if (params.check) {
          const resolved = await resolveNotebook(t);
          if (!resolved.ok || !resolved.notebook) {
            lines.push(`- ${t.name} 连接检查失败：${resolved.message}`);
            continue;
          }
          const version = decode(await siyuanPost(t, "/api/system/version", {}));
          lines.push(
            `- ${t.name} 连接正常：思源版本 ${version.ok ? JSON.stringify(version.data) : "(未取到)"}，笔记本「${resolved.notebook.name}」可用`,
          );
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerCommand("siyuan", {
    description: "查看思源发布配置与连通性：/siyuan [check|notebooks|check notebooks]",
    handler: async (args, ctx) => {
      const text = String(args || "").toLowerCase();
      const check = text.includes("check");
      const listNotebooks = text.includes("notebook");
      const configFile = configPath(undefined);
      const lines = [`配置文件: ${configFile}${fs.existsSync(configFile) ? "" : "（不存在）"}`];
      let built: BuildResult;
      try {
        built = buildTargets({}, undefined);
      } catch (err) {
        ctx.ui.notify(redact(String((err as Error).message || err)), "error");
        return;
      }
      lines.push(`模式 ${built.mode}，目标 ${built.targets.length} 个`, ...built.targets.map(describeTarget));
      for (const t of built.targets) {
        if (listNotebooks) {
          const listed = decode<{ notebooks?: NotebookRow[] }>(await siyuanPost(t, "/api/notebook/lsNotebooks", {}));
          const rows = listed.ok && Array.isArray(listed.data?.notebooks) ? (listed.data!.notebooks as NotebookRow[]) : [];
          lines.push(`${t.name} 笔记本: ${rows.map((n) => n.name).join("、") || (listed.ok ? "(空)" : listed.message || "失败")}`);
        }
        if (check) {
          const resolved = await resolveNotebook(t);
          lines.push(
            `${t.name} ${resolved.ok ? `连接正常（笔记本「${resolved.notebook?.name}」）` : `检查失败：${resolved.message}`}`,
          );
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

function normalizeDir(value: unknown): string {
  const raw = value === undefined || value === null || value === "" ? "/assets/" : String(value).trim();
  const withSlashes = raw.replace(/\\/g, "/");
  return withSlashes.startsWith("/") ? withSlashes.replace(/\/+$/, "") || "/" : `/${withSlashes}`;
}