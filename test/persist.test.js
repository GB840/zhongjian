import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { TrustNotary, FileNotaryStore, TrustError } from '../src/index.js';

/**
 * 公证处落盘（FileNotaryStore）回归：
 * 重启不丢、密钥沿用、冲突仍检出、被改拒绝启动、邮局/心跳持久化。
 */
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zj-notary-'));
}
const storeAt = (dir) => new FileNotaryStore({ dir });
const jwkOf = () => crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
const HEX_B = 'b'.repeat(64);

test('重启不丢：登记 / 规则 / 锚定 / 收据 / 审计链原样恢复，公证处密钥沿用', () => {
  const dir = tmpDir();
  try {
    const n1 = new TrustNotary({ store: storeAt(dir) });
    n1.registerAgent({ agentId: 'agt_a', ownerPrincipal: 'P_A', publicKey: jwkOf() });
    const signed = n1.issueRule({ agent_id: 'agt_a', limits: { max_amount_per_action: 500 } });
    n1.anchor('agt_a', { seq: 3, head_hash: 'a'.repeat(64) });
    n1.recordReceipt({
      requestId: 'req_1',
      receiptHash: HEX_B,
      signatures: [{ by: 'agt_a', signature: 'sig-a' }]
    });
    const auditBefore = n1.audit.entries.length;
    const headBefore = n1.audit.lastHash;

    const n2 = new TrustNotary({ store: storeAt(dir) });
    assert.equal(n2.restored, true);
    assert.deepEqual(n2.publicJwk, n1.publicJwk, '公证处公钥必须与重启前一致');

    assert.equal(n2.requireAgent('agt_a').owner_principal, 'P_A');
    assert.equal(n2.ruleOf('agt_a').rule.limits.max_amount_per_action, 500);
    assert.equal(n2.verifyRule(signed).ok, true, '重启前签发的规则，重启后仍可本地验签');

    const anchors = n2.inspect('agt_a').anchors;
    assert.deepEqual(
      anchors.map((a) => ({ seq: a.seq, head_hash: a.head_hash })),
      [{ seq: 3, head_hash: 'a'.repeat(64) }]
    );
    assert.equal(n2.receiptOf('req_1').receipt_hash, HEX_B);
    assert.equal(n2.receiptOf('req_1').signatures[0].signature, 'sig-a');

    assert.equal(n2.audit.entries.length, auditBefore);
    assert.equal(n2.audit.lastHash, headBefore);
    assert.equal(n2.audit.verify().ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重启后冲突仍检出：异钥登记 / 同 seq 异哈希 / 同收据异哈希，且冲突留痕落盘', () => {
  const dir = tmpDir();
  try {
    const n1 = new TrustNotary({ store: storeAt(dir) });
    n1.registerAgent({ agentId: 'agt_b', publicKey: jwkOf() });
    n1.anchor('agt_b', { seq: 1, head_hash: 'c'.repeat(64) });
    n1.recordReceipt({ requestId: 'req_r', receiptHash: 'd'.repeat(64) });

    const n2 = new TrustNotary({ store: storeAt(dir) });
    const isCode = (code) => (e) => e instanceof TrustError && e.code === code;

    assert.throws(() => n2.registerAgent({ agentId: 'agt_b', publicKey: jwkOf() }), isCode('E_NOTARY_KEY_CONFLICT'));
    assert.throws(() => n2.anchor('agt_b', { seq: 1, head_hash: 'e'.repeat(64) }), isCode('E_ANCHOR_CONFLICT'));
    assert.throws(
      () => n2.recordReceipt({ requestId: 'req_r', receiptHash: 'f'.repeat(64) }),
      isCode('E_RECEIPT_CONFLICT')
    );

    // 「先留痕、再拒绝」：冲突记录在抛错前已落盘
    const n3 = new TrustNotary({ store: storeAt(dir) });
    const types = n3.audit.entries.map((e) => e.type);
    assert.ok(types.includes('NOTARY_KEY_CONFLICT'));
    assert.ok(types.includes('NOTARY_ANCHOR_CONFLICT'));
    assert.ok(types.includes('NOTARY_RECEIPT_CONFLICT'));
    assert.equal(n3.audit.verify().ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘审计链被改一条：拒绝启动（E_NOTARY_STORE_TAMPERED）', () => {
  const dir = tmpDir();
  try {
    const n1 = new TrustNotary({ store: storeAt(dir) });
    n1.registerAgent({ agentId: 'agt_t', publicKey: jwkOf() });
    n1.issueRule({ agent_id: 'agt_t', limits: { max_amount_per_action: 100 } });

    const statePath = path.join(dir, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.audit.entries[0].payload.agent_id = 'agt_attacker';
    fs.writeFileSync(statePath, JSON.stringify(state));

    assert.throws(
      () => new TrustNotary({ store: storeAt(dir) }),
      (e) => e instanceof TrustError && e.code === 'E_NOTARY_STORE_TAMPERED'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('空目录首启新建；再启恢复同一把密钥；存档缺件拒绝启动', () => {
  const dir = tmpDir();
  try {
    const n1 = new TrustNotary({ store: storeAt(dir) });
    assert.equal(n1.restored, false);
    assert.ok(fs.existsSync(path.join(dir, 'key.json')));
    assert.ok(fs.existsSync(path.join(dir, 'state.json')));

    const n2 = new TrustNotary({ store: storeAt(dir) });
    assert.equal(n2.restored, true);
    assert.deepEqual(n2.publicJwk, n1.publicJwk);

    fs.rmSync(path.join(dir, 'state.json'));
    assert.throws(
      () => new TrustNotary({ store: storeAt(dir) }),
      (e) => e instanceof TrustError && e.code === 'E_NOTARY_STORE_CORRUPT'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('邮局与心跳持久化：离线邮件重启后还在，ack 照常可用', () => {
  const dir = tmpDir();
  try {
    const n1 = new TrustNotary({ store: storeAt(dir) });
    n1.registerAgent({ agentId: 'agt_a', publicKey: jwkOf() });
    n1.registerAgent({ agentId: 'agt_b', publicKey: jwkOf() });
    const mail = n1.enqueueMail({
      to: 'agt_b',
      from: 'agt_a',
      kind: 'envelope',
      body: { hello: 'world' }
    });
    n1.heartbeat('agt_a');

    const n2 = new TrustNotary({ store: storeAt(dir) });
    const mails = n2.listMail('agt_b');
    assert.equal(mails.length, 1);
    assert.equal(mails[0].message_id, mail.message_id);
    assert.deepEqual(mails[0].body, { hello: 'world' });
    assert.equal(n2.presenceOf('agt_a').online, true);

    assert.equal(n2.ackMail('agt_b', mail.message_id).ok, true);
    assert.equal(n2.listMail('agt_b').length, 0);
    assert.equal(n2.audit.verify().ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
