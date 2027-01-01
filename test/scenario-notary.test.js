import test from 'node:test';
import assert from 'node:assert/strict';
import { TrustLayer, TrustNotary } from '../src/index.js';
import { TravelScenario, NOTARY_RULE_LIMITS } from '../src/scenarios/travel.js';

const AT_FREE = '2027-01-12T08:00:00+08:00'; // 起飞前 72h：免费改期
const AT_FEE = '2027-01-14T12:00:00+08:00';  // 起飞前 20h：收改签费

function world() {
  const trust = new TrustLayer();
  const notary = new TrustNotary();
  const scenario = new TravelScenario({ trust, notary });
  return { trust, notary, scenario };
}

test('新栈 ALLOW：免费改期自动出票，Gate 六关全过且带判定签名', async () => {
  const { trust, notary, scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: AT_FREE
  });
  assert.equal(result.outcome, 'DONE');
  assert.equal(result.request.status, 'SETTLED');

  const decision = scenario.gateDecisions.get(result.request.request_id);
  assert.ok(decision, '应保留 Gate 判定');
  assert.equal(decision.decision, 'ALLOW');
  assert.equal(decision.checks.length, 5, '五条证据关（第 6 关是判定签名本身）');
  assert.ok(decision.signature, '判定带签名');
  assert.ok(decision.checks.every((c) => c.ok === true), '证据关应全过');
  assert.ok(decision.checks.some((c) => c.check === 'notary_ceiling'), '第 4 关为公证天花板');
  // 判定签名可验（防改判）
  const gate = scenario.gates.get(scenario.traveler('li').agent.agent_id);
  assert.equal(gate.verifyDecision(decision).ok, true);

  // 收据双签 + 锚定都在公证处
  const proof = scenario.chainProofs.get(result.request.request_id);
  assert.ok(proof, '应有信封执行证据');
  const stored = notary.receiptOf(result.request.request_id);
  assert.equal(stored.signatures.length, 2, '执行方签 + 发起方回签');
  assert.ok(stored.signatures.some((s) => s.by === scenario.traveler('li').agent.agent_id));
  assert.ok(stored.signatures.some((s) => s.by === scenario.supplierAgent.agent_id));
  assert.ok(proof.anchors.length >= 1, '发起方审计链头已锚定');
  assert.equal(trust.verifyAudit().ok, true);
});

test('新栈 REQUIRE_APPROVAL：收费改签等人点头，批准后信封闭环', async () => {
  const { notary, scenario } = world();
  const first = await scenario.reschedule({
    travelerId: 'wang', flightId: 'NEXT_DAY_PM', cabin: 'Y', at: AT_FEE
  });
  assert.equal(first.outcome, 'PENDING_APPROVAL');
  const decision = scenario.gateDecisions.get(first.request.request_id);
  assert.equal(decision.decision, 'REQUIRE_APPROVAL');

  const requestId = first.request.request_id;
  scenario.approve(requestId, {
    approverId: scenario.traveler('wang').principal, decision: 'APPROVED', note: '本人确认'
  });
  const done = await scenario.executeApproved(requestId, { travelerId: 'wang' });
  assert.equal(done.request.status, 'SETTLED');
  assert.equal(notary.receiptOf(requestId).signatures.length, 2);
  assert.equal(scenario.traveler('wang').booking.status, 'REISSUED');
});

test('新栈公证天花板：公务舱差价超规则上限 → DENY 且不可审批（本地授权调多高都没用）', async () => {
  const { scenario } = world();
  // 先把本地授权调得比公证天花板还高——证明天花板与本地授权无关
  scenario.reauthorize('li', {
    limits: { max_amount_per_action: 9999, max_total_amount: 9999, max_actions: 6 }
  });
  // 李明 Y→J：差价 = 1280*2.2 - 1280 = 1536，加改签费 128 = 1664 > 规则上限 1200
  // （NEXT_DAY_AM 有 J 舱；SAME_DAY_LATE 只有 Y/F）
  const result = await scenario.reschedule({
    travelerId: 'li', flightId: 'NEXT_DAY_AM', cabin: 'J', at: AT_FEE
  });
  assert.equal(result.outcome, 'DENIED');
  assert.equal(result.request.status, 'DENIED');
  const decision = scenario.gateDecisions.get(result.request.request_id);
  assert.equal(decision.decision, 'DENY');
  assert.equal(decision.code, 'E_RULE_CEILING');
  assert.equal(decision.approvable, false, '天花板不可审批');
  const ceiling = decision.checks.find((c) => c.check === 'notary_ceiling');
  assert.equal(ceiling.ok, false);
  assert.ok(ceiling.detail.includes('1200'), '天花板数值来自公证规则');
  assert.equal(scenario.traveler('li').booking.status, 'TICKETED', '没出票');
});

test('天花板数值来自公证处签名规则，且换人同样生效', async () => {
  const { notary, scenario } = world();
  const rule = notary.ruleOf(scenario.traveler('zhang').agent.agent_id);
  assert.ok(rule, '已签发公证规则');
  assert.equal(rule.rule.limits.max_amount_per_action, NOTARY_RULE_LIMITS.max_amount_per_action);
  assert.ok(notary.verifyRule(rule).ok, '规则签名可验');

  // 张伟国际线免费改期（起飞前 72h+）：Y 舱 0 元在规则内 → 放行
  const at = '2027-01-15T09:20:00+08:00'; // 距 01-18 09:20 = 72h+，免费
  const result = await scenario.reschedule({
    travelerId: 'zhang', flightId: 'NEXT_DAY_AM', cabin: 'Y', at
  });
  assert.equal(result.outcome, 'DONE');
  const decision = scenario.gateDecisions.get(result.request.request_id);
  assert.equal(decision.decision, 'ALLOW');
});

test('业务规则拒绝仍不打扰闸门：截止时间后 INFEASIBLE 优先', async () => {
  const { scenario } = world();
  // 陈静航班 01-15T17:40 起飞，cutoff 2h → 16:10 之后航司不给改
  const result = await scenario.reschedule({
    travelerId: 'chen', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: '2027-01-15T16:10:00+08:00'
  });
  assert.equal(result.outcome, 'INFEASIBLE');
  assert.equal(result.request, null);
});

test('未授权分身连 Gate 都不进：NOT_AUTHORIZED 优先', async () => {
  const { scenario } = world();
  scenario.reset('liu');
  const result = await scenario.reschedule({
    travelerId: 'liu', flightId: 'NEXT_DAY_AM', cabin: 'Y', at: AT_FREE
  });
  assert.equal(result.outcome, 'NOT_AUTHORIZED');
  assert.equal(result.request, null);
});
