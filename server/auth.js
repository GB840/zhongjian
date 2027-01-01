import crypto from 'node:crypto';
import { TrustError } from '../src/errors.js';

/**
 * 服务层鉴权（中见 ZhongJian · HTTP 服务硬化）。
 *
 * 约定：除 GET /health（探活 + 取公证处公钥，公开信息）外，所有接口要求
 * `Authorization: Bearer <token>`。令牌从环境变量读取，缺失即拒绝启动（fail-fast），
 * 不给"默认无鉴权"留口子。
 *
 * 已知边界：当前是「单令牌 = 单节点」模型，能访问节点的人都能读写同一节点；
 * 按 agent 分令牌 + 权限范围（多租户）留到接入真实外部用户前（P1，见 docs/中和架构总设计.md）。
 */
export const MIN_TOKEN_LENGTH = 8;

/** 令牌缺失/过短 → 直接抛错（caller 在创建服务时调用，启动即失败）。 */
export function assertToken(token, code) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    throw new TrustError(
      code,
      '缺少服务令牌：需要至少 ' + MIN_TOKEN_LENGTH + ' 位的 Bearer token（环境变量注入）'
    );
  }
  return token;
}

/** 常量时间比较请求头与期望令牌。 */
export function bearerOk(headerValue, token) {
  if (typeof headerValue !== 'string' || typeof token !== 'string' || !token) return false;
  const got = Buffer.from(headerValue, 'utf8');
  const want = Buffer.from('Bearer ' + token, 'utf8');
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}
