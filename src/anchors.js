import { TrustError } from './errors.js';
import { nowIso } from './util.js';

export const ANCHOR_TYPES = Object.freeze({
  MOBILE_REALNAME: 'mobile_realname',
  WECHAT_OPENID: 'wechat_openid',
  ALIPAY_REALNAME: 'alipay_realname',
  ENTERPRISE_CREDIT: 'enterprise_credit',
  EIDV: 'eidv'
});

/**
 * 身份锚点 = 信任的根。
 * 分身的所有权限最终都追溯到一个人类或组织主体的真实身份锚点。
 * 最小实现里核验是"人工/模拟"的，接口设计成可替换为真实 KYC。
 */
export class AnchorRegistry {
  constructor({ audit } = {}) {
    this.map = new Map();
    this.audit = audit;
  }

  register({ anchorId, type, subjectRef, provider = 'manual', verified = false, evidenceRef = null }) {
    if (!anchorId || !type || !subjectRef) {
      throw new TrustError('E_ANCHOR_INVALID', 'anchorId、type、subjectRef 必填');
    }
    const record = {
      anchor_id: anchorId,
      type,
      subject_ref: subjectRef,
      provider,
      verified: Boolean(verified),
      verified_at: verified ? nowIso() : null,
      evidence_ref: evidenceRef
    };
    this.map.set(anchorId, record);
    this.audit?.append('ANCHOR_REGISTERED', {
      anchor_id: anchorId,
      type,
      subject_ref: subjectRef,
      verified: record.verified
    });
    return record;
  }

  get(anchorId) {
    return this.map.get(anchorId) ?? null;
  }

  requireVerified(anchorId) {
    const anchor = this.get(anchorId);
    if (!anchor) {
      throw new TrustError('E_ANCHOR_NOT_FOUND', '身份锚点不存在: ' + anchorId);
    }
    if (!anchor.verified) {
      throw new TrustError('E_ANCHOR_UNVERIFIED', '身份锚点未通过核验: ' + anchorId);
    }
    return anchor;
  }

  revoke(anchorId, { by, reason } = {}) {
    const anchor = this.get(anchorId);
    if (!anchor) {
      throw new TrustError('E_ANCHOR_NOT_FOUND', '身份锚点不存在: ' + anchorId);
    }
    anchor.verified = false;
    anchor.verified_at = null;
    this.audit?.append('ANCHOR_REVOKED', { anchor_id: anchorId, by: by ?? null, reason: reason ?? null });
    return anchor;
  }

  // ── 落盘 ──

  snapshot() {
    return [...this.map.values()];
  }

  /** 恢复：不写审计（历史事件已在恢复的链里）。 */
  restore(records = []) {
    for (const record of records) {
      if (!record?.anchor_id) {
        throw new TrustError('E_ANCHOR_INVALID', '恢复的锚点档案缺少 anchor_id');
      }
      this.map.set(record.anchor_id, record);
    }
    return this;
  }
}
