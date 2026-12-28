import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

const CONFIG_FILE = path.join(os.homedir(), '.siyuan-publish.json');

function redact(v) {
  return String(v ?? '').replace(/[A-Za-z0-9+/_=-]{16,}/g, '***');
}

/**
 * 解析上传目标列表。
 * 配置文件含非空 targets 数组时逐目标上传；否则回退单目标（环境变量或顶层字段）。
 * 每个目标: { name, endpoint, token, timeoutMs, allowSelfSigned }
 */
function buildTargets(configPath, targetFilter) {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {}
  const trim = (v) => (typeof v === 'string' ? v.trim() : '');
  const defaults = {
    timeoutMs: Number(file.timeoutMs) || 15000,
    allowSelfSigned: file.allowSelfSigned === true,
  };
  const raw = Array.isArray(file.targets) ? file.targets.filter((t) => t && typeof t === 'object') : [];
  let list =
    raw.length > 0
      ? raw.map((t, i) => ({
          name: trim(t.name) || `target-${i + 1}`,
          endpoint: trim(t.endpoint).replace(/\/+$/, ''),
          token: trim(t.token) || trim(process.env[trim(t.tokenEnv)]),
          timeoutMs:
            Number.isSafeInteger(t.timeoutMs) && t.timeoutMs >= 1000 && t.timeoutMs <= 120000
              ? t.timeoutMs
              : defaults.timeoutMs,
          allowSelfSigned: t.allowSelfSigned === true || defaults.allowSelfSigned,
        }))
      : [
          {
            name: 'default',
            endpoint: (trim(process.env.SIYUAN_ENDPOINT) || trim(file.endpoint)).replace(/\/+$/, ''),
            token: trim(process.env.SIYUAN_API_TOKEN) || trim(process.env[trim(file.tokenEnv)]) || trim(file.token),
            timeoutMs: defaults.timeoutMs,
            allowSelfSigned: defaults.allowSelfSigned,
          },
        ];
  if (targetFilter) {
    const wanted = targetFilter.split(',').map((s) => s.trim()).filter(Boolean);
    list = list.filter((t) => wanted.includes(t.name));
    const missing = wanted.filter((w) => !list.some((t) => t.name === w));
    if (missing.length > 0) throw new Error(`unknown target: ${missing.join(',')}`);
  }
  for (const t of list) {
    if (!t.endpoint || !t.token) throw new Error(`target "${t.name}" missing endpoint or token`);
  }
  return list;
}

function postJson(settings, api, payload) {
  return new Promise((resolve) => {
    const url = new URL(api, `${settings.endpoint}/`);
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
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let envelope = null;
          try {
            envelope = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, envelope, text });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ transport: 'timeout' });
    });
    req.on('error', (e) => resolve({ transport: e?.code ?? 'network', message: String(e?.message ?? e) }));
    req.end(body);
  });
}

function decode(result) {
  if (result.transport !== undefined) return { ok: false, code: `transport/${result.transport}`, message: result.message ?? result.transport };
  if (result.envelope === null) return { ok: false, code: 'not-siyuan', message: `HTTP ${result.status}: ${redact(result.text).slice(0, 300)}` };
  const { code, msg, data } = result.envelope;
  if (code === 0) return { ok: true, data };
  return { ok: false, code: 'siyuan', message: redact(msg) || `code ${code}` };
}

function postMultipart(settings, api, fieldName, fileName, contentType, fileBuf, textFields = {}) {
  return new Promise((resolve) => {
    const url = new URL(api, `${settings.endpoint}/`);
    const boundary = `----siyuan${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const parts = [];
    for (const [name, value] of Object.entries(textFields)) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          'utf8'
        )
      );
    }
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
        'utf8'
      ),
      fileBuf,
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    );
    const body = Buffer.concat(parts);
    const send = url.protocol === 'https:' ? https.request : http.request;
    const req = send(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': body.length,
          authorization: `Token ${settings.token}`,
        },
        timeout: settings.timeoutMs,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !settings.allowSelfSigned } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let envelope = null;
          try {
            envelope = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, envelope, text });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ transport: 'timeout' });
    });
    req.on('error', (e) => resolve({ transport: e?.code ?? 'network', message: String(e?.message ?? e) }));
    req.end(body);
  });
}

// 参数: <图片路径> [assetsDirPath] [--config <路径>] [--target <名1,名2>]
const rawArgs = process.argv.slice(2);
const pos = [];
let configPath = CONFIG_FILE;
let targetFilter = null;
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--config') { configPath = rawArgs[++i] || configPath; continue; }
  if (a === '--target') { targetFilter = rawArgs[++i] || targetFilter; continue; }
  pos.push(a);
}
const imgPath = pos[0];
const assetsDirPath = pos[1] || '/assets/';

if (!imgPath || !fs.existsSync(imgPath)) {
  console.error(JSON.stringify({ ok: false, error: 'image not found' }));
  process.exit(1);
}

const buf = fs.readFileSync(imgPath);
const ext = path.extname(imgPath).toLowerCase();
const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : 'application/octet-stream';

let targets;
try {
  targets = buildTargets(configPath, targetFilter);
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: redact(e.message) }));
  process.exit(1);
}

// 逐目标上传：一个目标失败不影响其余目标
const results = [];
for (const t of targets) {
  const r = decode(
    await postMultipart(t, '/api/asset/upload', 'file[]', path.basename(imgPath), mime, buf, { assetsDirPath })
  );
  results.push({ name: t.name, endpoint: t.endpoint, ok: r.ok, code: r.code ?? 0, data: r.data ?? r.message });
}
const ok = results.every((r) => r.ok);
console.log(
  JSON.stringify(
    {
      ok,
      mode: results.length > 1 ? 'targets' : 'single',
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      assetsDirPath,
      bytes: buf.length,
      mime,
      results,
    },
    null,
    2
  )
);
if (!ok) process.exit(1);