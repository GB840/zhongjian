import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TrustNotary } from '../src/notary.js';
import { FileNotaryStore } from '../src/notary-store.js';
import { TrustError } from '../src/errors.js';
import { assertToken, bearerOk } from './auth.js';

/**
 * trust-notary HTTP 服务（中见 ZhongJian · 公证处）。
 *
 * 定位（docs/中和架构总设计.md §5.6）：
 *  - 平台只做四件事：登记簿 / 授权规则签名下发 / 收据见证 / 哈希锚定；
 *  - 只碰哈希与签名件，不碰终端间消息内容、不碰动作执行、不持有任何用户私钥；
 *  - 纯 JSON API，零依赖；进程内对象（TrustNotary）与网络客户端（NotaryClient）接口形状一致。
 *
 * 错误码 → HTTP 状态映射：
 *  404 未登记 · 409 冲突（异钥 / 锚点冲突 / 回退 / 收据冲突）· 其余 400。
 */
const STATUS_BY_CODE = {
  E_NOTARY_INVALID: 400,
  E_NOTARY_AGENT_UNKNOWN: 404,
  E_NOTARY_KEY_CONFLICT: 409,
  E_ANCHOR_CONFLICT: 409,
  E_ANCHOR_REWIND: 409,
  E_RECEIPT_CONFLICT: 409,
  E_MAIL_INVALID: 400,
  E_MAIL_NOT_FOUND: 404
};

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new TrustError('E_NOTARY_INVALID', '请求体不是合法 JSON'));
      }
    });
    req.on('error', () => reject(new TrustError('E_NOTARY_INVALID', '读取请求体失败')));
  });
}

export function createNotaryServer({ notary = new TrustNotary(), token } = {}) {
  assertToken(token, 'E_NOTARY_TOKEN_MISSING');
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;

      // 除 GET /health 外全部要求 Bearer 令牌（健康检查只回公开信息：服务名 + 公证处公钥）
      const isHealth = path === '/health' && method === 'GET';
      if (!isHealth && !bearerOk(req.headers.authorization, token)) {
        return json(res, 401, {
          error: { code: 'E_AUTH_REQUIRED', message: '缺少或错误的 Bearer 令牌' }
        });
      }

      if (isHealth) {
        return json(res, 200, {
          ok: true,
          service: 'trust-notary',
          version: '0.1.0',
          public_jwk: notary.publicJwk,
          audit_count: notary.audit.entries.length
        });
      }

      if (path === '/agents' && method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, notary.registerAgent({
          agentId: b.agent_id,
          ownerPrincipal: b.owner_principal ?? null,
          publicKey: b.public_key
        }));
      }

      const agentMatch = path.match(/^\/agents\/([^/]+)$/);
      if (agentMatch && method === 'GET') {
        return json(res, 200, notary.requireAgent(decodeURIComponent(agentMatch[1])));
      }

      if (path === '/rules/issue' && method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, notary.issueRule(b));
      }

      const ruleMatch = path.match(/^\/rules\/([^/]+)$/);
      if (ruleMatch && method === 'GET') {
        // 返回签名信封本体 { rule, signature }（无规则时为 null）。
        // 客户端在本地验签——不信任服务器"对自己签名的自述"。
        return json(res, 200, notary.ruleOf(decodeURIComponent(ruleMatch[1])));
      }

      if (path === '/rules/verify' && method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, notary.verifyRule(b));
      }

      if (path === '/anchors' && method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, notary.anchor(b.agent_id, { seq: b.seq, head_hash: b.head_hash }));
      }

      if (path === '/receipts' && method === 'POST') {
        const b = await readJson(req);
        const result = notary.recordReceipt({
          requestId: b.request_id,
          receiptHash: b.receipt_hash,
          signatures: Array.isArray(b.signatures) ? b.signatures : []
        });
        return json(res, 200, { ...result, record: notary.receiptOf(b.request_id) });
      }

      const receiptMatch = path.match(/^\/receipts\/([^/]+)$/);
      if (receiptMatch && method === 'GET') {
        return json(res, 200, { record: notary.receiptOf(decodeURIComponent(receiptMatch[1])) });
      }

      const inspectMatch = path.match(/^\/inspect\/([^/]+)$/);
      if (inspectMatch && method === 'GET') {
        return json(res, 200, notary.inspect(decodeURIComponent(inspectMatch[1])));
      }

      // ── 邮局：离线信箱 + 在线心跳（只暂存已签信封，不碰私钥、不改内容） ──

      const mailAckMatch = path.match(/^\/mailbox\/([^/]+)\/ack$/);
      if (mailAckMatch && method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, notary.ackMail(decodeURIComponent(mailAckMatch[1]), b.message_id));
      }

      const mailMatch = path.match(/^\/mailbox\/([^/]+)$/);
      if (mailMatch) {
        const agentId = decodeURIComponent(mailMatch[1]);
        if (method === 'POST') {
          const b = await readJson(req);
          return json(
            res,
            200,
            notary.enqueueMail({
              to: agentId,
              from: b.from ?? null,
              kind: b.kind ?? 'envelope',
              body: b.body,
              ttlMs: b.ttl_ms
            })
          );
        }
        if (method === 'GET') {
          return json(res, 200, { messages: notary.listMail(agentId) });
        }
      }

      const presenceMatch = path.match(/^\/presence\/([^/]+)$/);
      if (presenceMatch) {
        const agentId = decodeURIComponent(presenceMatch[1]);
        if (method === 'POST') {
          const b = await readJson(req);
          return json(res, 200, notary.heartbeat(agentId, { status: b.status ?? 'ONLINE', ttlMs: b.ttl_ms }));
        }
        if (method === 'GET') {
          return json(res, 200, notary.presenceOf(agentId));
        }
      }

      return json(res, 404, {
        error: { code: 'E_ROUTE_NOT_FOUND', message: 'no route: ' + method + ' ' + path }
      });
    } catch (err) {
      if (err instanceof TrustError) {
        return json(res, STATUS_BY_CODE[err.code] ?? 400, {
          error: { code: err.code, message: err.message }
        });
      }
      return json(res, 500, {
        error: { code: 'E_INTERNAL', message: String(err?.message ?? err) }
      });
    }
  });
}

// 直接 `node server/notary-app.js` 启动时监听；被测试 import 时不自动监听。
//
// 一键起节点（生产形状）：
//   NOTARY_TOKEN=<至少8位> node server/notary-app.js
// 可选：PORT（默认 8788）、NOTARY_DATA_DIR（默认 <仓库>/data/notary）
// 数据默认落盘，重启自动恢复；环境变量缺失直接拒绝启动。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = Number(process.env.PORT || 8788);
  const TOKEN = process.env.NOTARY_TOKEN;

  if (!TOKEN || TOKEN.length < 8) {
    console.error('拒绝启动：缺少环境变量 NOTARY_TOKEN（至少 8 位）。');
    console.error('示例：NOTARY_TOKEN=change-me-please node server/notary-app.js');
    process.exit(1);
  }

  const dataDir =
    process.env.NOTARY_DATA_DIR || fileURLToPath(new URL('../data/notary', import.meta.url));

  let notary;
  try {
    notary = new TrustNotary({ store: new FileNotaryStore({ dir: dataDir }) });
  } catch (err) {
    console.error('启动失败：' + (err?.code ?? 'ERROR') + ' — ' + err.message);
    process.exit(1);
  }

  createNotaryServer({ notary, token: TOKEN }).listen(PORT, () => {
    console.log('中见 ZhongJian · trust-notary 公证处已启动: http://localhost:' + PORT);
    console.log('只做登记 / 规则签名 / 收据见证 / 哈希锚定 —— 不碰内容、不碰动作、不持凭证。');
    console.log('落盘目录: ' + path.resolve(dataDir) + (notary.restored ? '（已从落盘恢复）' : '（新建）'));
    console.log('审计链: ' + notary.audit.entries.length + ' 条 · 鉴权: Bearer（已启用）');
  });
}
