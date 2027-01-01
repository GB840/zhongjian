import { canonicalJson, sha256, nowIso } from './util.js';

const GENESIS = '0'.repeat(64);

/**
 * 追加式哈希链：任何一条记录被改动或删除，verify() 都会失败。
 * 用于证明"某个 agent 在某个时间做过某件事"，且事后不可抵赖。
 */
export class AuditChain {
  constructor() {
    this.entries = [];
    this.lastHash = GENESIS;
  }

  /** 从落盘记录恢复（供公证处重启用）。恢复后必须调用 verify() 自校验。 */
  restore(entries) {
    if (!Array.isArray(entries)) {
      throw new Error('AuditChain.restore 需要 entries 数组');
    }
    this.entries = entries.map((e) => ({ ...e }));
    this.lastHash = this.entries.length ? this.entries[this.entries.length - 1].hash : GENESIS;
    return this;
  }

  append(type, payload = {}, meta = {}) {
    const record = { seq: this.entries.length, type, at: nowIso(), payload, meta };
    const hash = sha256(this.lastHash + canonicalJson(record));
    const entry = { ...record, prev_hash: this.lastHash, hash };
    this.entries.push(entry);
    this.lastHash = hash;
    return entry;
  }

  verify() {
    let prev = GENESIS;
    for (const entry of this.entries) {
      const { hash, prev_hash, ...record } = entry;
      if (prev_hash !== prev) {
        return { ok: false, reason: '链断裂：prev_hash 不连续', seq: record.seq };
      }
      const recomputed = sha256(prev + canonicalJson(record));
      if (recomputed !== hash) {
        return { ok: false, reason: '记录被篡改：哈希不匹配', seq: record.seq };
      }
      prev = hash;
    }
    return { ok: true, count: this.entries.length, head: this.lastHash };
  }

  find(type) {
    return this.entries.filter((e) => e.type === type);
  }
}
