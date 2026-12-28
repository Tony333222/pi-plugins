// pi-memos-publish：pi Agent 原生扩展（由 DeepSeek Harness 插件 dsh-memos-publish 移植）。
// 把本地 Markdown 文件发布为自托管 Memos（https://usememos.com）上的一条备忘录（memo）。
// 零第三方依赖，只用 Node 内建模块与 pi 宿主模块。
//
// API 版本处理（沿用原插件）：Memos 26.x+ 的 REST API 在 /api 下，0.24 及更早版本在
// /api/v1 下。apiMode: auto 先试 /api 再试 /api/v1，并缓存成功前缀（进程内）；
// 404/410 视为前缀不对继续尝试，401/403 是 Token 被拒（Memos 26.10 起轮换旧 token），
// 不是前缀问题。
//
// 行为约束：只创建新 memo，绝不修改、覆盖或删除已有备忘录；只接受
// .md/.markdown/.mdown/.mdx 文件，空文件拒绝；任何输出不打印 Token 明文。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_NAME = "pi-memos-publish";
const EXT_VERSION = "0.1.0";

const MD_EXT = new Set([".md", ".markdown", ".mdown", ".mdx"]);
const VISIBILITIES = ["PRIVATE", "PROTECTED", "PUBLIC"] as const;
type Visibility = (typeof VISIBILITIES)[number];
const API_MODES: Record<string, string[]> = { new: ["/api"], legacy: ["/api/v1"], auto: ["/api", "/api/v1"] };
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 60000;

// ---------------------------------------------------------------- 配置 ---
interface Settings {
  configFile: string;
  endpoint: string;
  token: string;
  tokenSource: "token" | "env" | "missing";
  apiMode: string;
  visibility: Visibility;
  timeoutMs: number;
}

/** 配置文件路径：参数 > 环境变量 MEMOS_PUBLISH_CONFIG > ~/.memos-publish.json */
function configPath(explicit?: unknown): string {
  const raw = explicit === undefined || explicit === null || explicit === "" ? "" : String(explicit).trim();
  if (raw) return expandHome(raw);
  if (process.env.MEMOS_PUBLISH_CONFIG) return expandHome(process.env.MEMOS_PUBLISH_CONFIG);
  return path.join(os.homedir(), ".memos-publish.json");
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
 * 脱敏：只针对「Token 形态」的串——含 secret/token/pat/key 段且段内同时含数字与字母
 *（如 memos_pat_Txo6...）。不用「长度 >= N 的随机串」宽规则，避免把含数字的
 * 文件名/临时目录路径误伤成 ***。只对来自后端的错误消息调用。
 */
function redact(value: unknown): string {
  return String(value ?? "").replace(
    /\b[A-Za-z0-9_+\/=.-]*(?:secret|token|pat|key)[A-Za-z0-9_+\/=.-]*[A-Za-z0-9]{6,}\b/gi,
    (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? "***" : m),
  );
}

function trimStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 有些模型会在路径参数前带 @ 前缀，这里一并去掉。 */
function normalizePathArg(p: string): string {
  const s = String(p).trim();
  return s.startsWith("@") ? s.slice(1) : s;
}

function normalizeTimeout(value: unknown, fallback: number): number {
  const n = Number(value);
  if (Number.isSafeInteger(n) && n >= MIN_TIMEOUT_MS && n <= MAX_TIMEOUT_MS) return n;
  return fallback;
}

function normalizeVisibility(value: unknown, fallback: Visibility): Visibility {
  const upper = trimStr(value).toUpperCase();
  return (VISIBILITIES as readonly string[]).includes(upper) ? (upper as Visibility) : fallback;
}

function normalizeApiMode(value: unknown, fallback: string): string {
  const v = trimStr(value);
  return Object.prototype.hasOwnProperty.call(API_MODES, v) ? v : fallback;
}

interface OverrideOptions {
  endpoint?: unknown;
  visibility?: unknown;
  apiMode?: unknown;
  timeout?: unknown;
}

/** 构建本次调用生效的配置。优先级：参数 > 环境变量 > 配置文件。 */
function buildSettings(overrides: OverrideOptions, explicitConfig?: unknown): Settings {
  const configFile = configPath(explicitConfig);
  const file = readConfigFile(configFile);

  const endpoint = (
    trimStr(overrides.endpoint) ||
    trimStr(process.env.MEMOS_ENDPOINT) ||
    trimStr(file.endpoint)
  )
    .replace(/\/+$/, "")
    .replace(/\/api(?:\/v1)?$/i, ""); // 误带 /api 后缀时纠正
  if (!endpoint) {
    throw new Error(`缺少 Memos 地址。请设置 endpoint 参数、环境变量 MEMOS_ENDPOINT，或配置文件 ${configFile} 的 endpoint。`);
  }
  if (!/^https?:\/\/.+/i.test(endpoint)) {
    throw new Error(`Memos 地址无效: ${endpoint}（应为形如 https://memo.example.com 的站点根地址，不带 /api）`);
  }

  const fileTokenEnv = trimStr(file.tokenEnv);
  const envToken = trimStr(process.env.MEMOS_API_TOKEN);
  const fileToken = trimStr(file.token);
  const token = envToken || (fileTokenEnv ? trimStr(process.env[fileTokenEnv]) : "") || fileToken;
  const tokenSource = envToken ? "env" : fileToken ? "token" : "missing";
  if (!token) {
    throw new Error(
      `缺少访问令牌。请在 Memos「设置 → 个人资料 → 访问令牌」生成，设置环境变量 MEMOS_API_TOKEN，或写入配置文件 ${configFile} 的 token / tokenEnv 字段。`,
    );
  }

  return {
    configFile,
    endpoint,
    token,
    tokenSource,
    apiMode: normalizeApiMode(overrides.apiMode, normalizeApiMode(file.apiMode, "auto")),
    visibility: normalizeVisibility(overrides.visibility, normalizeVisibility(file.visibility, "PRIVATE")),
    timeoutMs: normalizeTimeout(overrides.timeout, normalizeTimeout(file.timeoutMs, DEFAULT_TIMEOUT_MS)),
  };
}

// ------------------------------------------------------ Memos HTTP 客户端 ---
/** endpoint → 成功前缀，进程内缓存（沿用原插件设计）。 */
const prefixCache = new Map<string, string>();

interface FetchResult {
  ok: boolean;
  response?: Response;
  prefix?: string;
  code?: string;
  message?: string;
}

function transportText(error: unknown): string {
  const code = (error as any)?.cause?.code ?? (error as any)?.code ?? "";
  const message = String((error as any)?.cause?.message ?? (error as any)?.message ?? error);
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `无法解析 Memos 地址对应的域名：请检查地址拼写与网络。`;
    case "ECONNREFUSED":
      return `Memos 拒绝连接：端口是否正确？服务是否已启动？`;
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      return `Memos 的 HTTPS 证书校验失败：私有自签名证书暂不支持，请换受信证书或反向代理。`;
    default:
      return `无法连接 Memos（${redact(message)}）。请检查地址是否可从此机器访问。`;
  }
}

/**
 * 调一次 Memos REST 端点：按 apiMode 依次尝试前缀候选（缓存赢家优先）。
 * 网络错误直接终止——主机本来就不通；404/410 换下一个前缀。
 */
async function memosFetch(s: Settings, suffix: string, init: RequestInit, signal?: AbortSignal): Promise<FetchResult> {
  const candidates = [...(API_MODES[s.apiMode] ?? API_MODES.auto)];
  const cached = prefixCache.get(s.endpoint);
  if (cached !== undefined && candidates.includes(cached)) {
    candidates.splice(candidates.indexOf(cached), 1);
    candidates.unshift(cached);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${s.token}`,
    Accept: "application/json",
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
  };
  for (const prefix of candidates) {
    const timeoutSignal = AbortSignal.timeout(s.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(`${s.endpoint}${prefix}${suffix}`, { ...init, headers, signal: combined });
    } catch (error) {
      if (signal?.aborted) return { ok: false, code: "aborted", message: "请求已取消。" };
      return { ok: false, code: "unreachable", message: transportText(error) };
    }
    if (response.status === 404 || response.status === 410) continue; // 前缀不对，试下一个
    prefixCache.set(s.endpoint, prefix);
    return { ok: true, response, prefix };
  }
  return {
    ok: false,
    code: "no-api",
    message:
      "在 /api 与 /api/v1 下都没有找到 Memos REST API：请确认地址指向 Memos 实例本身（不要带 /api 后缀），或用 apiMode 参数指定对应模式。",
  };
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim().slice(0, 200);
  } catch {
    return "";
  }
}

function tokenRejection(status: number) {
  return {
    ok: false,
    code: "bad-token",
    message: `Memos 拒绝了该访问令牌（HTTP ${status}）。Memos 26.10 起会轮换旧 token：请到「设置 → 个人资料 → 访问令牌」新建一个并更新配置。`,
  };
}

// ------------------------------------------------------------ Memos 业务 ---
function titleFor(fileName: string, markdown: string): string {
  const stem = path.basename(fileName, path.extname(fileName));
  const heading = /^#{1,6}\s+(.+)$/m.exec(markdown);
  const text = (heading?.[1] ?? "").replace(/[*_`#]/g, "").trim();
  return text === "" ? stem : text.slice(0, 120);
}

/** 26.x 的 memo 标识形如 memos/adZcWYaLb4QzGCHmxQQfJU（字母数字混合，非纯数字 uid）。 */
function memoIdFromName(name: unknown): string {
  const m = /^memos\/([A-Za-z0-9_-]+)$/.exec(String(name ?? "").trim());
  return m ? m[1] : "";
}

/** POST /memos 创建一条新备忘录；新旧版本响应形态都兼容。 */
async function createMemo(
  s: Settings,
  markdown: string,
  visibility: Visibility,
  signal?: AbortSignal,
): Promise<FetchResult & { link?: string; prefixUsed?: string }> {
  const sent = await memosFetch(s, "/memos", { method: "POST", body: JSON.stringify({ content: markdown, visibility }) }, signal);
  if (!sent.ok) return sent;
  const { response, prefix } = sent;
  if (response.status === 401 || response.status === 403) return tokenRejection(response.status);
  if (response.status < 200 || response.status >= 300) {
    const snippet = await safeText(response);
    return { ok: false, code: "http", message: `Memos 返回 HTTP ${response.status}${snippet === "" ? "。" : `：${redact(snippet)}`}` };
  }
  const body: any = await response.json().catch(() => ({}));
  // 26.x+ 的 proto JSON 直接返回 memo 资源，标识在 name: "memos/<id>"；
  // 更早版本返回 {memo:{uid,…}} 或 {data:{uid}}
  const uid =
    body?.memo?.uid ??
    body?.data?.uid ??
    body?.uid ??
    memoIdFromName(body?.name ?? body?.memo?.name ?? body?.data?.name);
  return { ok: true, prefix, prefixUsed: prefix, link: uid === "" ? "" : `${s.endpoint}/memos/${uid}` };
}

/** 只读连通性测试：一次廉价的鉴权 GET，探测可用前缀并报告 memo 总数。 */
async function runTest(s: Settings, signal?: AbortSignal): Promise<{ ok: boolean; prefix?: string; total?: number; code?: string; message?: string }> {
  const sent = await memosFetch(s, "/memos?pageSize=1", { method: "GET" }, signal);
  if (!sent.ok) return { ok: false, code: sent.code, message: sent.message };
  const { response, prefix } = sent;
  if (response.status === 401 || response.status === 403) return tokenRejection(response.status);
  if (response.status < 200 || response.status >= 300) {
    const snippet = await safeText(response);
    return { ok: false, code: "http", message: `Memos 对 GET ${prefix}/memos 返回 HTTP ${response.status}${snippet === "" ? "。" : `：${redact(snippet)}`}` };
  }
  const body: any = await response.json().catch(() => ({}));
  const total =
    typeof body?.totalSize === "number"
      ? body.totalSize
      : Array.isArray(body?.memos)
        ? body.memos.length
        : undefined;
  return { ok: true, prefix, total };
}

// -------------------------------------------------------------- 输出格式 ---
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function describeSettings(s: Settings): string {
  const tokenNote =
    s.tokenSource === "missing"
      ? "token: (未配置)"
      : `token: (已配置，来自${s.tokenSource === "env" ? "环境变量" : "配置文件"})`;
  return `- ${s.endpoint}\n  apiMode: ${s.apiMode} · 默认可见性: ${s.visibility} · timeout: ${s.timeoutMs}ms · ${tokenNote}`;
}

// -------------------------------------------------------------- 扩展入口 ---
export default function (pi: ExtensionAPI) {
  // 工具写同一份配置且逐个创建 memo，统一顺序执行。
  const common = { executionMode: "sequential" as const };

  pi.registerTool({
    name: "memos_send",
    label: "Send to Memos",
    ...common,
    description:
      "把本地 Markdown 文件（.md/.markdown/.mdown/.mdx）发布为自托管 Memos 的一条备忘录（memo）。标题取正文首个 # 标题（≤120 字符，否则用文件名）；每次发布都是新建，绝不修改或覆盖已有备忘录。自动探测 Memos 新旧 API 前缀（/api 与 /api/v1），可见性可通过参数临时覆盖。",
    promptSnippet: "把本地 Markdown 文件发布为 Memos 备忘录",
    promptGuidelines: [
      "用户要求把笔记/文档/md 文件「发布到 Memos」「发到 Memos」「存为备忘录」时，使用 memos_send。",
      "memos_send 只发送 Markdown 文件；发布前把待发送的文件清单告知用户。",
      "发布成功后向用户汇报每条 memo 的标题、永久链接与实际可见性。",
    ],
    parameters: Type.Object({
      files: Type.Array(Type.String(), {
        description: "要发布的 Markdown 文件路径（绝对路径或相对当前项目目录）。",
      }),
      visibility: Type.Optional(
        Type.String({ description: "可见性（PRIVATE / PROTECTED / PUBLIC），临时覆盖配置里的默认可见性；省略时用默认值。" }),
      ),
      endpoint: Type.Optional(Type.String({ description: "Memos 站点基础地址（到端口为止，不带 /api）。" })),
      apiMode: Type.Optional(Type.String({ description: "API 模式：auto（默认）/ new（/api）/ legacy（/api/v1）。" })),
      timeout: Type.Optional(Type.Number({ description: `请求超时毫秒（${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}）。` })),
      config: Type.Optional(Type.String({ description: "配置文件路径，默认 ~/.memos-publish.json。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const rawFiles = params.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error("files 不能为空");

      // 先校验所有文件再动网络，避免部分发布后才失败。
      const sources: string[] = [];
      const contents: string[] = [];
      for (const raw of rawFiles) {
        const abs = path.resolve(expandHome(normalizePathArg(String(raw))));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`文件不存在: ${abs}`);
        const ext = path.extname(abs).toLowerCase();
        if (!MD_EXT.has(ext)) throw new Error(`只支持 Markdown 文件（${[...MD_EXT].join(" / ")}），收到: ${abs}`);
        let markdown: string;
        try {
          markdown = fs.readFileSync(abs, "utf8");
        } catch {
          throw new Error(`无法读取该文件：它可能已被移动或删除。${abs}`);
        }
        if (markdown.trim() === "") throw new Error(`这个文档是空的，没有可发布的内容。${abs}`);
        sources.push(abs);
        contents.push(markdown);
      }

      const s = buildSettings(
        { endpoint: params.endpoint, visibility: params.visibility, apiMode: params.apiMode, timeout: params.timeout },
        params.config,
      );

      const lines: string[] = [`配置: ${s.configFile} · 目标 ${s.endpoint} · 可见性 ${s.visibility} · API 模式 ${s.apiMode}`];
      let succeeded = 0;
      for (let i = 0; i < sources.length; i += 1) {
        if (signal?.aborted) {
          lines.push(`⚠️ 请求已取消，剩余文件未发布。`);
          break;
        }
        const title = titleFor(sources[i], contents[i]);
        const created = await createMemo(s, contents[i], s.visibility, signal);
        if (!created.ok) {
          lines.push(`❌ ${path.basename(sources[i])}（${title}）：${created.message ?? created.code ?? "失败"}`);
          continue;
        }
        succeeded += 1;
        lines.push(`✅ 已发布：${title}${created.link ? `（${created.link}）` : ""}，可见性 ${s.visibility}，API 前缀 ${created.prefixUsed}`);
      }
      lines.push(`结果: 成功 ${succeeded} 个，失败 ${sources.length - succeeded} 个。`);
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "memos_status",
    label: "Memos Publish Status",
    ...common,
    description:
      "查看 Memos 发布扩展的配置（地址、Token 是否已配置，全程脱敏）；check=true 时实测连接（GET /memos?pageSize=1，只读不写入）并报告探测到的 API 前缀与 memo 总数。",
    promptSnippet: "查看 Memos 发布配置与连通性",
    promptGuidelines: [
      "首次使用 Memos 发布、或 memos_send 报连接/令牌错误时，先用 memos_status 确认配置与连通性。",
      "memos_status 是只读诊断，不会向 Memos 写入任何内容。",
    ],
    parameters: Type.Object({
      check: Type.Optional(Type.Boolean({ description: "实测连接（只读），报告 API 前缀与 memo 总数。" })),
      endpoint: Type.Optional(Type.String({ description: "临时指定的 Memos 站点地址（不影响配置文件）。" })),
      timeout: Type.Optional(Type.Number({ description: `请求超时毫秒（${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}）。` })),
      config: Type.Optional(Type.String({ description: "配置文件路径，默认 ~/.memos-publish.json。" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const configFile = configPath(params.config);
      const fileExists = fs.existsSync(configFile);
      const lines: string[] = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `配置文件: ${configFile}${fileExists ? "" : "（不存在）"}`,
        `环境变量: MEMOS_ENDPOINT=${process.env.MEMOS_ENDPOINT ? "已设置" : "(未设置)"} MEMOS_API_TOKEN=${process.env.MEMOS_API_TOKEN ? "已设置" : "(未设置)"}`,
      ];

      let s: Settings;
      try {
        s = buildSettings({ endpoint: params.endpoint, timeout: params.timeout }, params.config);
      } catch (err) {
        lines.push(`配置检查失败: ${redact(String((err as Error).message || err))}`);
        return textResult(lines.join("\n"));
      }
      lines.push("当前配置:", describeSettings(s));

      if (params.check) {
        prefixCache.delete(s.endpoint); // 测试时强制重新探测前缀
        const result = await runTest(s, signal);
        lines.push(
          result.ok
            ? `连接正常：API 前缀 ${result.prefix}${result.total !== undefined ? `，memo 总数 ${result.total}` : ""}`
            : `连接检查失败：${result.message ?? result.code ?? "未知错误"}`,
        );
      }
      return textResult(lines.join("\n"));
    },
  });

  pi.registerCommand("memos", {
    description: "查看 Memos 发布配置与连通性：/memos [check]",
    handler: async (args, ctx) => {
      const check = String(args || "").toLowerCase().includes("check");
      const configFile = configPath(undefined);
      const lines = [`配置文件: ${configFile}${fs.existsSync(configFile) ? "" : "（不存在）"}`];
      let s: Settings;
      try {
        s = buildSettings({}, undefined);
      } catch (err) {
        ctx.ui.notify(redact(String((err as Error).message || err)), "error");
        return;
      }
      lines.push(`目标 ${s.endpoint} · 可见性 ${s.visibility} · API 模式 ${s.apiMode}`, ...describeSettings(s).split("\n").slice(1));
      if (check) {
        prefixCache.delete(s.endpoint);
        const result = await runTest(s);
        lines.push(
          result.ok
            ? `连接正常：API 前缀 ${result.prefix}${result.total !== undefined ? `，memo 总数 ${result.total}` : ""}`
            : `连接检查失败：${result.message ?? result.code ?? "未知错误"}`,
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}