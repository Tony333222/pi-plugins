// pi-obsidian-publish：pi Agent 原生扩展（由 Qoder 插件 obsidian-publish 移植）。
// 把本地 Markdown 文件复制到用户的本地 Obsidian 笔记库（默认 Inbox 目录）。
// 纯本地文件操作：零第三方依赖、零网络请求，只用 Node 内建模块与 pi 宿主模块。
//
// 笔记库探测：读取 %APPDATA%\obsidian\obsidian.json 的 vaults 配置，
// 按最近打开时间排序；参数 vault > 环境变量 OBSIDIAN_VAULT > 自动探测。
// 只复制，不移动、不删除、不修改源文件和库中已有文件；同名目标自动加时间戳，绝不覆盖。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const EXT_NAME = "pi-obsidian-publish";
const EXT_VERSION = "0.1.0";

const MD_EXT = new Set([".md", ".markdown"]);
const DEFAULT_DEST = "Inbox";

// ---------------------------------------------------------------- 配置 ---
interface VaultInfo {
  path: string;
  ts: number;
  open: boolean;
}

/** Obsidian 全局配置文件：读取本机注册过的全部笔记库。 */
function obsidianConfigPath(): string {
  const appdata = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appdata, "obsidian", "obsidian.json");
}

/** 探测本机 Obsidian 配置中登记的全部笔记库，按最近打开时间倒序。 */
function detectVaults(): VaultInfo[] {
  const configPath = obsidianConfigPath();
  if (!fs.existsSync(configPath)) return [];
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const vaults: VaultInfo[] = Object.values((cfg.vaults ?? {}) as Record<string, any>)
      .filter((v) => v && typeof v.path === "string" && v.path && fs.existsSync(v.path))
      .map((v) => ({ path: v.path as string, ts: Number(v.ts) || 0, open: !!v.open }));
    vaults.sort((a, b) => b.ts - a.ts);
    return vaults;
  } catch {
    return [];
  }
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

function trimStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 库内目标子目录归一化：去掉首尾斜杠、禁止绝对路径与 .. 逃逸出笔记库。 */
function normalizeDest(value: unknown): string {
  const raw = trimStr(value) || DEFAULT_DEST;
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "" && s !== ".");
  if (parts.length === 0) return DEFAULT_DEST;
  if (parts.includes("..")) {
    throw new Error(`dest 不能包含 ".."（会逃逸出笔记库）: ${raw}`);
  }
  return parts.join(path.sep);
}

/**
 * 解析本次发布要使用的笔记库。
 * 优先级：参数 vault > 环境变量 OBSIDIAN_VAULT > Obsidian 配置自动探测。
 */
function resolveVault(explicit?: unknown): VaultInfo {
  const wanted = trimStr(explicit);
  if (wanted) {
    const p = path.resolve(expandHome(normalizePathArg(wanted)));
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      throw new Error(`vault 指定的路径不存在或不是目录: ${p}`);
    }
    return { path: p, ts: 0, open: false };
  }
  if (trimStr(process.env.OBSIDIAN_VAULT)) {
    const p = path.resolve(expandHome(normalizePathArg(process.env.OBSIDIAN_VAULT)));
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      throw new Error(`环境变量 OBSIDIAN_VAULT 指向的路径不存在或不是目录: ${p}`);
    }
    return { path: p, ts: 0, open: false };
  }
  const vaults = detectVaults();
  if (vaults.length === 0) {
    throw new Error(
      `未找到任何 Obsidian 笔记库（配置文件 ${obsidianConfigPath()} 不存在或为空）。请安装并至少打开过一次 Obsidian，或用 vault 参数指定笔记库绝对路径。`,
    );
  }
  return vaults.find((v) => v.open) ?? vaults[0];
}

/** 时间戳：YYYYMMDD-HHMMSS，用于同名文件重命名。 */
function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 目标已存在同名文件时自动追加时间戳重命名，绝不覆盖。 */
function uniqueDest(dir: string, base: string, ext: string): { target: string; renamed: boolean } {
  const plain = path.join(dir, base + ext);
  if (!fs.existsSync(plain)) return { target: plain, renamed: false };
  const ts = stamp();
  let candidate = path.join(dir, `${base}-${ts}${ext}`);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${ts}-${i}${ext}`);
    i += 1;
  }
  return { target: candidate, renamed: true };
}

// -------------------------------------------------------------- 输出格式 ---
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function describeVaults(): string {
  const vaults = detectVaults();
  if (vaults.length === 0) {
    return `未检测到笔记库（配置文件 ${obsidianConfigPath()} 不存在或为空）。可用 vault 参数或环境变量 OBSIDIAN_VAULT 指定。`;
  }
  const lines = [`检测到 ${vaults.length} 个笔记库（按最近打开时间排序）:`];
  for (const v of vaults) {
    lines.push(`- ${v.path}${v.open ? "（当前打开）" : ""}`);
  }
  return lines.join("\n");
}

// -------------------------------------------------------------- 扩展入口 ---
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "obsidian_publish",
    label: "Publish to Obsidian",
    description:
      "把本地 Markdown 文件（.md/.markdown）复制到用户的本地 Obsidian 笔记库（默认 Inbox 目录）。同名目标文件自动追加时间戳重命名，绝不覆盖库中已有文件；纯复制，不移动、不删除、不修改源文件。笔记库默认从 Obsidian 配置自动探测（可用 vault 参数或环境变量 OBSIDIAN_VAULT 指定）。",
    promptSnippet: "把本地 Markdown 文件发布到本地 Obsidian 笔记库",
    promptGuidelines: [
      "用户要求把笔记/文档/md 文件「发布到 Obsidian」「存到 Obsidian」「同步到笔记库」时，使用 obsidian_publish。",
      "obsidian_publish 只发布 Markdown 文件；发布前把待发布的文件清单告知用户。",
      "obsidian_publish 报「未找到笔记库」时，先用 obsidian_list_vaults 查看，再让用户确认 vault 路径。",
    ],
    parameters: Type.Object({
      files: Type.Array(Type.String(), {
        description: "要发布的 Markdown 文件路径（绝对路径或相对当前项目目录）。",
      }),
      vault: Type.Optional(Type.String({ description: "笔记库绝对路径；不传则从 Obsidian 配置自动探测。" })),
      dest: Type.Optional(Type.String({ description: `库内目标子目录，默认 ${DEFAULT_DEST}；不存在时自动创建。` })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      const rawFiles = params.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error("files 不能为空");

      const dest = normalizeDest(params.dest);
      const vault = resolveVault(params.vault);
      const destDir = path.join(vault.path, dest);

      // 校验全部源文件后再复制，避免部分发布
      const sources: string[] = [];
      for (const raw of rawFiles) {
        const abs = path.resolve(expandHome(normalizePathArg(String(raw))));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`文件不存在: ${abs}`);
        const ext = path.extname(abs).toLowerCase();
        if (!MD_EXT.has(ext)) throw new Error(`只支持 Markdown 文件（.md / .markdown），收到: ${abs}`);
        sources.push(abs);
      }

      try {
        fs.mkdirSync(destDir, { recursive: true });
      } catch (e) {
        throw new Error(`无法创建目标目录 ${destDir}: ${(e as Error).message}`);
      }

      const lines: string[] = [`笔记库: ${vault.path}`, `目标目录: ${destDir}`];
      const uris: string[] = [];
      for (const src of sources) {
        if (signal?.aborted) {
          lines.push("已取消，未发布的文件不再处理。");
          return textResult(lines.join("\n"));
        }
        const { target, renamed } = uniqueDest(
          destDir,
          path.basename(src, path.extname(src)),
          path.extname(src),
        );
        // COPYFILE_EXCL：目标存在时直接报错，双保险绝不覆盖
        fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL);
        lines.push(`✅ ${src} → ${target}${renamed ? "（同名，已加时间戳）" : ""}`);
        const rel = path.relative(vault.path, target).split(path.sep).join("/");
        uris.push(`obsidian://open?vault=${encodeURIComponent(path.basename(vault.path))}&file=${encodeURIComponent(rel)}`);
      }
      lines.push(`结果: 发布 ${sources.length} 个文件到「${dest}」。`);
      // 打开链接仅在用户想在 Obsidian 中立即查看时提供
      lines.push(`（如需在 Obsidian 中查看: ${uris.join(" 或 ")}）`);
      return textResult(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "obsidian_list_vaults",
    label: "List Obsidian Vaults",
    description:
      "列出本机 Obsidian 配置中登记的全部笔记库（按最近打开时间排序），并显示 Obsidian 配置文件路径与 OBSIDIAN_VAULT 环境变量状态。只读诊断，不写入任何文件。",
    promptSnippet: "列出本机 Obsidian 笔记库",
    promptGuidelines: [
      "obsidian_publish 报「未找到笔记库」或用户有多个笔记库时，先用 obsidian_list_vaults 确认，再让用户指定 vault。",
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `Obsidian 配置文件: ${obsidianConfigPath()}${fs.existsSync(obsidianConfigPath()) ? "" : "（不存在）"}`,
        `环境变量 OBSIDIAN_VAULT: ${trimStr(process.env.OBSIDIAN_VAULT) || "(未设置)"}`,
        describeVaults(),
      ];
      return textResult(lines.join("\n"));
    },
  });

  pi.registerCommand("obsidian", {
    description: "查看 Obsidian 发布状态：/obsidian [check]，列出本机笔记库与当前生效的 vault",
    handler: async (args, ctx) => {
      const check = String(args || "").toLowerCase().includes("check");
      const lines = [
        `扩展: ${EXT_NAME} ${EXT_VERSION}`,
        `Obsidian 配置文件: ${obsidianConfigPath()}${fs.existsSync(obsidianConfigPath()) ? "" : "（不存在）"}`,
        `环境变量 OBSIDIAN_VAULT: ${trimStr(process.env.OBSIDIAN_VAULT) || "(未设置)"}`,
      ];
      try {
        const vault = resolveVault(undefined);
        lines.push(`当前生效的笔记库: ${vault.path}`);
        if (check) {
          lines.push(describeVaults());
        }
      } catch (err) {
        lines.push(`检查失败: ${(err as Error).message || err}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}