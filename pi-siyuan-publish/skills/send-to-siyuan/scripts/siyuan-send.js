#!/usr/bin/env node
/**
 * siyuan-send.js — 把 Markdown 文件发送到自建思源笔记（SiYuan）。
 *
 * 用法:
 *   node siyuan-send.js <file.md> [file2.md ...] [选项]
 *   node siyuan-send.js --list-notebooks
 *   node siyuan-send.js --test
 *
 * 选项:
 *   --config <path>     配置文件路径（默认 %USERPROFILE%\.siyuan-publish.json）
 *   --target <名1,名2>  多目标模式下只发送到指定目标（按 name 选择）
 *   --endpoint <url>    思源内核基础地址（到端口为止，不带 /api），仅单目标模式
 *   --notebook <id|名>  目标笔记本 ID 或名称，仅单目标模式
 *   --parent <path>     笔记本内父路径，/ 表示根目录，仅单目标模式
 *   --timeout <ms>      请求超时（1000–120000，默认 15000）
 *   --allow-self-signed 允许自签名 HTTPS 证书，仅单目标模式
 *   --list-notebooks    列出各目标的笔记本后退出
 *   --test              验证各目标的地址 + Token + 笔记本后退出（不写入任何内容）
 *
 * 配置来源:
 *   A. 多目标模式：配置文件含非空 targets 数组时启用，每个目标独立配置：
 *      "targets": [
 *        { "name": "nas", "endpoint": "http://host:6806", "token": "...",
 *          "notebook": "DSH笔记", "parentPath": "/", "timeoutMs": 15000,
 *          "allowSelfSigned": false },
 *        { "name": "work", "endpoint": "https://...", "tokenEnv": "SIYUAN_WORK_TOKEN",
 *          "notebook": "工作笔记" }
 *      ]
 *      顶层 notebook / parentPath / timeoutMs / allowSelfSigned 作为各目标的缺省值；
 *      目标自身字段优先。token 只认目标自己的 token 或 tokenEnv 指向的环境变量。
 *      此模式下 --endpoint/--notebook/--parent/--allow-self-signed 不可用。
 *   B. 单目标兼容模式（配置文件无 targets 时），优先级从高到低：
 *      1. 命令行选项  2. 环境变量 SIYUAN_ENDPOINT / SIYUAN_API_TOKEN / SIYUAN_NOTEBOOK
 *      3. 配置文件字段: endpoint, notebook, parentPath, timeoutMs, allowSelfSigned,
 *         token（或 tokenEnv）
 *
 * 多目标输出: { ok, mode, succeeded, failed, targets: [每目标结果] }；
 * 任一目标失败时 ok=false、退出码 1，但其余目标照常执行并在结果中列出。
 *
 * 行为:
 *   - 只接受 .md / .markdown / .mdown / .mdx 文件
 *   - 标题取正文第一个 # 标题（不超过 120 字符），否则用文件名
 *   - 重名不覆盖：hpath 追加 "YYYY-MM-DD HH:mm" 时间戳，再重复则加 (2)、(3)…
 *   - 输出 JSON 结果；任何情况下都不打印 Token
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const MD_EXT = new Set(['.md', '.markdown', '.mdown', '.mdx']);
const DEFAULT_CONFIG_FILE = path.join(os.homedir(), '.siyuan-publish.json');
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exit(1);
}

function redact(value) {
  return String(value ?? '').replace(/[A-Za-z0-9+\/=_-]{16,}/g, '***');
}

// ---- 参数解析 ----
const argv = process.argv.slice(2);
const args = { files: [], config: null, target: null, endpoint: null, notebook: null, parent: null, timeout: null, selfSigned: null, listNotebooks: false, test: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  const next = () => {
    const v = argv[++i];
    if (v === undefined) fail(`${a} 缺少参数`);
    return v;
  };
  if (a === '--config') args.config = next();
  else if (a === '--target') args.target = next();
  else if (a === '--endpoint') args.endpoint = next();
  else if (a === '--notebook') args.notebook = next();
  else if (a === '--parent') args.parent = next();
  else if (a === '--timeout') args.timeout = Number(next());
  else if (a === '--allow-self-signed') args.selfSigned = true;
  else if (a === '--list-notebooks') args.listNotebooks = true;
  else if (a === '--test') args.test = true;
  else if (a.startsWith('--')) fail(`未知选项: ${a}`);
  else args.files.push(a);
}

// ---- 配置解析 ----
function loadFileConfig(configPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeParent(value) {
  const trimmed = String(value ?? '').trim().replace(/\\/g, '/');
  if (trimmed === '' || trimmed === '/') return '/';
  return `/${trimmed.split('/').filter((p) => p !== '').join('/')}`;
}

function normalizeTimeout(value, fallback) {
  const n = Number(value);
  if (Number.isSafeInteger(n) && n >= 1000 && n <= 120000) return n;
  return fallback;
}

/**
 * 构建本次运行要执行的目标列表。
 * @returns {{ configFile: string, mode: 'targets'|'single', targets: Array }}
 * 每个 target: { name, endpoint, token, notebook, parent, timeoutMs, allowSelfSigned }
 */
function buildTargets(args) {
  const configFile = args.config || DEFAULT_CONFIG_FILE;
  const file = loadFileConfig(configFile);
  const trim = (v) => (typeof v === 'string' ? v.trim() : '');
  const rawTargets = Array.isArray(file.targets) ? file.targets.filter((t) => t && typeof t === 'object') : [];

  if (rawTargets.length > 0) {
    if (args.endpoint || args.notebook || args.parent || args.selfSigned !== null) {
      fail('多目标模式（配置文件含 targets）不支持 --endpoint/--notebook/--parent/--allow-self-signed 覆盖；请直接修改配置文件中的 targets，或用 --target 选择目标。');
    }
    let list = rawTargets.map((t, i) => ({
      name: trim(t.name) || `target-${i + 1}`,
      endpoint: trim(t.endpoint).replace(/\/+$/, ''),
      token: trim(t.token) || trim(process.env[trim(t.tokenEnv)]),
      notebook: trim(t.notebook) || trim(file.notebook),
      parent: normalizeParent(t.parentPath !== undefined ? t.parentPath : file.parentPath),
      timeoutMs: normalizeTimeout(t.timeoutMs, normalizeTimeout(file.timeoutMs, args.timeout || 15000)),
      allowSelfSigned: t.allowSelfSigned === true || file.allowSelfSigned === true,
    }));
    if (args.target) {
      const wanted = args.target.split(',').map((s) => s.trim()).filter(Boolean);
      const known = list.map((t) => t.name);
      const missing = wanted.filter((w) => !known.includes(w));
      if (missing.length > 0) fail(`--target 指定了未知目标: ${missing.join('、')}；可用目标: ${known.join('、')}`);
      list = list.filter((t) => wanted.includes(t.name));
    }
    for (const t of list) {
      if (!t.endpoint) fail(`目标「${t.name}」缺少 endpoint`);
      if (!/^https?:\/\/.+/.test(t.endpoint)) fail(`目标「${t.name}」的思源地址无效: ${redact(t.endpoint)}（应为形如 http://host:6806 的基础地址，不带 /api）`);
      if (!t.token) fail(`目标「${t.name}」缺少 API Token（在目标里配置 token 字段，或用 tokenEnv 指向环境变量）`);
      if (!t.notebook) fail(`目标「${t.name}」缺少 notebook（在目标里配置 notebook 字段，或在配置文件顶层设置默认 notebook）`);
    }
    return { configFile, mode: 'targets', targets: list };
  }

  // 单目标兼容模式
  const endpoint = (
    trim(args.endpoint) ||
    trim(process.env.SIYUAN_ENDPOINT) ||
    trim(file.endpoint)
  ).replace(/\/+$/, '');
  if (!endpoint) fail(`缺少思源地址。请设置 --endpoint、环境变量 SIYUAN_ENDPOINT，或配置文件 ${configFile} 的 endpoint。`);
  if (!/^https?:\/\/.+/.test(endpoint)) fail(`思源地址无效: ${redact(endpoint)}（应为形如 http://host:6806 的基础地址，不带 /api）`);
  const token =
    trim(process.env.SIYUAN_API_TOKEN) ||
    trim(process.env[trim(file.tokenEnv)]) ||
    trim(file.token);
  if (!token) fail(`缺少 API Token。请在思源「设置 → 关于 → API token」获取，设置环境变量 SIYUAN_API_TOKEN，或写入配置文件 ${configFile} 的 token 字段。`);
  return {
    configFile,
    mode: 'single',
    targets: [
      {
        name: 'default',
        endpoint,
        token,
        notebook: trim(args.notebook) || trim(process.env.SIYUAN_NOTEBOOK) || trim(file.notebook),
        parent: normalizeParent(args.parent || file.parentPath || '/'),
        timeoutMs: normalizeTimeout(args.timeout || file.timeoutMs, 15000),
        allowSelfSigned: args.selfSigned !== null ? args.selfSigned === true : file.allowSelfSigned === true,
      },
    ],
  };
}

// ---- SiYuan HTTP 客户端 ----
function siyuanPost(settings, api, payload) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(api, `${settings.endpoint}/`);
    } catch {
      resolve({ transport: 'bad-endpoint' });
      return;
    }
    const body = JSON.stringify(payload ?? {});
    const send = url.protocol === 'https:' ? https.request : http.request;
    const req = send(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          authorization: `Token ${settings.token}`,
        },
        timeout: settings.timeoutMs,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !settings.allowSelfSigned } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let envelope = null;
          try {
            envelope = JSON.parse(text);
          } catch {
            envelope = null;
          }
          resolve({ status: res.statusCode, envelope, text });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ transport: 'timeout' });
    });
    req.on('error', (error) => {
      resolve({ transport: error?.code ?? 'network', message: String(error?.message ?? error) });
    });
    req.end(body);
  });
}

function transportText(result) {
  switch (result.transport) {
    case 'timeout':
      return '连接思源超时：请检查地址是否可从本机访问，或调大 --timeout。';
    case 'bad-endpoint':
      return '思源地址无效：请填写形如 http://host:6806 的基础地址。';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '无法解析思源地址对应的域名：请检查地址拼写与网络。';
    case 'ECONNREFUSED':
      return '思源拒绝连接：端口是否正确？服务是否已启动？';
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return '思源的 HTTPS 证书校验失败：如使用自签名证书，请加 --allow-self-signed。';
    default:
      return `连接思源失败：${result.message ?? result.transport ?? '未知错误'}`;
  }
}

function decode(result) {
  if (result.transport !== undefined) {
    return { ok: false, code: `transport/${result.transport}`, message: transportText(result) };
  }
  if (result.envelope === null || typeof result.envelope !== 'object') {
    if (result.status === 401 || result.status === 403) {
      return { ok: false, code: 'auth', message: '思源拒绝了请求：API Token 无效或未授权。' };
    }
    return {
      ok: false,
      code: 'not-siyuan',
      message: `该地址没有返回思源的响应（HTTP ${result.status ?? '—'}）。请确认填写的是思源内核地址，而不是其它 Web 服务。`,
    };
  }
  const { code, msg, data } = result.envelope;
  if (code === 0) return { ok: true, data };
  if (result.status === 401 || result.status === 403 || (code === -1 && /token/i.test(String(msg)))) {
    return { ok: false, code: 'auth', message: `思源拒绝了请求：${redact(msg) || 'API Token 无效'}。请在思源「设置 → 关于 → API token」复制正确的 Token。` };
  }
  return { ok: false, code: 'siyuan', message: `思源返回错误：${redact(msg) || `code ${code}`}` };
}

// ---- 业务逻辑 ----
async function resolveNotebook(settings) {
  const wanted = settings.notebook;
  if (!wanted) {
    return { ok: false, code: 'not-configured', message: '还没有设置目标笔记本：请用 --notebook 指定笔记本 ID 或名称。' };
  }
  const listed = decode(await siyuanPost(settings, '/api/notebook/lsNotebooks', {}));
  if (!listed.ok) return listed;
  const notebooks = Array.isArray(listed.data?.notebooks) ? listed.data.notebooks : [];
  const exactId = notebooks.find((row) => row?.id === wanted);
  if (exactId !== undefined) return { ok: true, notebook: exactId, notebooks };
  const byName = notebooks.find((row) => typeof row?.name === 'string' && row.name === wanted);
  if (byName !== undefined) return { ok: true, notebook: byName, notebooks };
  const names = notebooks.map((row) => row?.name).filter((name) => typeof name === 'string');
  return {
    ok: false,
    code: 'notebook-missing',
    message:
      names.length === 0
        ? '思源里没有找到任何已打开的笔记本：请先在思源里打开目标笔记本。'
        : `没有找到名为「${wanted}」的笔记本；现有笔记本：${names.join('、')}。`,
  };
}

async function pathExists(settings, notebookId, hpath) {
  const found = decode(await siyuanPost(settings, '/api/filetree/getIDsByHPath', { notebook: notebookId, path: hpath }));
  if (!found.ok) return false;
  return Array.isArray(found.data) && found.data.length > 0;
}

function stamp() {
  const now = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function titleFor(fileName, markdown) {
  const stem = fileName.replace(/\.(md|markdown|mdown|mdx)$/i, '');
  const heading = /^\s{0,3}#\s+(.+?)\s*$/m.exec(markdown);
  const candidate = heading === null ? '' : heading[1].trim();
  const title = candidate !== '' && candidate.length <= 120 ? candidate : stem;
  return title.replace(/[\r\n\t]+/g, ' ').trim() || '思源文档';
}

function safeSegment(value) {
  return value
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

async function createDocument(settings, notebookId, markdown, fileName) {
  const title = safeSegment(titleFor(fileName, markdown));
  const parent = settings.parent;
  let hpath = parent === '/' ? `/${title}` : `${parent}/${title}`;
  let renamed = false;
  if (await pathExists(settings, notebookId, hpath)) {
    renamed = true;
    hpath = parent === '/' ? `/${title} ${stamp()}` : `${parent}/${title} ${stamp()}`;
    let attempt = 2;
    while (await pathExists(settings, notebookId, hpath)) {
      hpath = parent === '/' ? `/${title} ${stamp()} (${attempt})` : `${parent}/${title} ${stamp()} (${attempt})`;
      attempt += 1;
      if (attempt > 20) break;
    }
  }
  const created = decode(
    await siyuanPost(settings, '/api/filetree/createDocWithMd', {
      notebook: notebookId,
      path: hpath,
      markdown,
    })
  );
  if (!created.ok) return created;
  return { ok: true, docId: created.data, hpath, title, renamed };
}

// ---- 每目标执行 ----
async function runTest(t) {
  const resolved = await resolveNotebook(t);
  if (!resolved.ok) return { name: t.name, endpoint: t.endpoint, ok: false, code: resolved.code, error: resolved.message };
  const version = decode(await siyuanPost(t, '/api/system/version', {}));
  return {
    name: t.name,
    endpoint: t.endpoint,
    ok: true,
    notebook: { id: resolved.notebook.id, name: resolved.notebook.name },
    siyuanVersion: version.ok ? version.data : null,
  };
}

async function runListNotebooks(t) {
  const listed = decode(await siyuanPost(t, '/api/notebook/lsNotebooks', {}));
  if (!listed.ok) return { name: t.name, endpoint: t.endpoint, ok: false, code: listed.code, error: listed.message };
  const notebooks = (Array.isArray(listed.data?.notebooks) ? listed.data.notebooks : []).map((n) => ({ id: n.id, name: n.name }));
  return { name: t.name, endpoint: t.endpoint, ok: true, notebooks };
}

async function runSend(t, sources) {
  const resolved = await resolveNotebook(t);
  if (!resolved.ok) {
    return { name: t.name, endpoint: t.endpoint, ok: false, code: resolved.code, error: resolved.message, files: [] };
  }
  const notebookId = resolved.notebook.id;
  const files = [];
  for (const src of sources) {
    const markdown = fs.readFileSync(src, 'utf8');
    const created = await createDocument(t, notebookId, markdown, path.basename(src));
    if (!created.ok) {
      return { name: t.name, endpoint: t.endpoint, ok: false, code: created.code, error: created.message, files };
    }
    files.push({ source: src, docId: created.docId, hpath: created.hpath, title: created.title, renamed: created.renamed });
  }
  return {
    name: t.name,
    endpoint: t.endpoint,
    ok: true,
    notebook: { id: notebookId, name: resolved.notebook.name },
    sent: files.length,
    files,
  };
}

// ---- 主流程 ----
(async () => {
  const { mode, targets } = buildTargets(args);

  const readonlyMode = args.listNotebooks || args.test;
  if (args.files.length === 0 && !readonlyMode) {
    fail('请至少提供一个 Markdown 文件路径。用法: node siyuan-send.js <file.md> [...]');
  }

  const sources = [];
  if (!readonlyMode) {
    for (const f of args.files) {
      const abs = path.resolve(f);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) fail(`文件不存在: ${abs}`);
      const ext = path.extname(abs).toLowerCase();
      if (!MD_EXT.has(ext)) fail(`只支持 Markdown 文件（${[...MD_EXT].join(' / ')}），收到: ${abs}`);
      sources.push(abs);
    }
  }

  const runner = args.listNotebooks ? runListNotebooks : args.test ? runTest : (t) => runSend(t, sources);

  // 逐目标执行：一个目标失败不影响其余目标
  const results = [];
  for (const t of targets) {
    results.push(await runner(t));
  }

  const succeeded = results.filter((r) => r.ok).length;
  const ok = succeeded === results.length;
  console.log(JSON.stringify({ ok, mode, succeeded, failed: results.length - succeeded, targets: results }, null, 2));
  if (!ok) process.exit(1);
})().catch((e) => fail(`未预期的错误: ${redact(e?.message ?? e)}`));