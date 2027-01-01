import test from 'node:test';
import assert from 'node:assert/strict';
import { TrustLayer } from '../src/index.js';
import { TravelScenario } from '../src/scenarios/travel.js';

const AT_FREE = '2027-01-12T08:00:00+08:00';
const AT_FEE = '2027-01-14T12:00:00+08:00';
const AT_CUTOFF = '2027-01-15T06:30:00+08:00';

function world() {
  const trust = new TrustLayer();
  const scenario = new TravelScenario({ trust });
  return { trust, scenario };
}

test('起飞前 48 小时外免费改期：自动放行并出票结算', async () => {
  const { trust, scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FREE
  });
  assert.equal(result.outcome, 'DONE');
  assert.equal(result.kind, 'AUTO');
  assert.equal(result.quote.total, 0);
  assert.equal(result.request.status, 'SETTLED');
  assert.ok(result.ticket.ticket_no.startsWith('784-'));
  assert.equal(scenario.traveler('li').booking.status, 'REISSUED');
  assert.equal(trust.verifyAudit().ok, true);
});

test('起飞前 48 小时内改期且收取改签费：供应商要求本人确认', async () => {
  const { scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FEE
  });
  assert.equal(result.outcome, 'PENDING_APPROVAL');
  assert.equal(result.kind, 'APPROVAL');
  assert.match(result.reason, /附加审批条件/);
  assert.equal(result.request.status, 'PENDING_APPROVAL');
});

test('升舱导致金额超阈值：命中人工审批闸门', async () => {
  const { scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'F',
    at: AT_FREE
  });
  assert.equal(result.outcome, 'PENDING_APPROVAL');
  assert.match(result.reason, /命中人工审批策略/);
  assert.ok(result.quote.total > 300);
});

test('人工批准后完成出票与结算', async () => {
  const { scenario } = world();
  const pending = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'F',
    at: AT_FREE
  });
  scenario.approve(pending.request.request_id, {
    approverId: 'P_李明',
    decision: 'APPROVED',
    note: '确认升舱'
  });
  const done = await scenario.executeApproved(pending.request.request_id, { travelerId: 'li' });
  assert.equal(done.request.status, 'SETTLED');
  assert.equal(done.request.approvals.length, 1);
  assert.equal(done.request.approvals[0].approver_id, 'P_李明');
});

test('人工拒绝后不再执行', async () => {
  const { scenario } = world();
  const pending = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'F',
    at: AT_FREE
  });
  scenario.approve(pending.request.request_id, {
    approverId: 'P_李明',
    decision: 'REJECTED',
    note: '不升舱了'
  });
  const request = scenario.trust.requests.require(pending.request.request_id);
  assert.equal(request.status, 'REJECTED');
  await assert.rejects(
    () => scenario.executeApproved(pending.request.request_id, { travelerId: 'li' }),
    (error) => error.code === 'E_REQUEST_STATE'
  );
});

test('起飞前不足 2 小时属于业务不可行，不是权限拒绝', async () => {
  const { trust, scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_CUTOFF
  });
  assert.equal(result.outcome, 'INFEASIBLE');
  assert.equal(result.kind, 'BUSINESS');
  assert.equal(result.request, null);
  assert.match(result.reason, /航司规则/);
  assert.ok(trust.audit.find('TRAVEL_INFEASIBLE').length > 0);
});

test('额度不足属于权限拒绝，与业务不可行严格区分', async () => {
  const { scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'zhao',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FEE
  });
  assert.equal(result.outcome, 'DENIED');
  assert.equal(result.kind, 'AUTHORITY');
  assert.match(result.reason, /额度/);
});

test('超出单笔额度直接硬拒绝，人工审批绕不过', async () => {
  const { scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'J',
    at: AT_FREE
  });
  assert.equal(result.outcome, 'DENIED');
  assert.match(result.reason, /超出单笔额度/);
});

test('撤销授权后同样的请求立刻被拒', async () => {
  const { scenario } = world();
  scenario.revoke('li', { by: 'P_李明', reason: '行程取消，不用了' });
  const result = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FREE
  });
  assert.equal(result.outcome, 'DENIED');
  assert.match(result.reason, /撤销/);
});

test('改签出票后可以发起争议并仲裁', async () => {
  const { scenario } = world();
  const done = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FREE
  });
  scenario.dispute(done.request.request_id, {
    by: 'P_李明',
    reason: '航班取消无法出行，要求退改签费',
    evidence: [{ type: 'airline_notice', ref: 'notice-001' }]
  });
  const disputed = scenario.trust.requests.require(done.request.request_id);
  assert.equal(disputed.status, 'DISPUTED');
  scenario.arbitrate(done.request.request_id, {
    arbiterId: 'trust_layer',
    decision: 'INITIATOR_FAVORED',
    rationale: '航司取消导致不可抗力，改签费应予退还'
  });
  const arbitrated = scenario.trust.requests.require(done.request.request_id);
  assert.equal(arbitrated.status, 'ARBITRATED');
  assert.equal(arbitrated.arbitration.decision, 'INITIATOR_FAVORED');
});

test('国际航线的规则与国内不同', async () => {
  const { scenario } = world();
  const result = await scenario.reschedule({
    travelerId: 'zhang',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: '2027-01-14T09:00:00+08:00'
  });
  // 国际/亚太 免费窗口 72 小时，此处距起飞约 96 小时，应免费
  assert.equal(result.outcome, 'DONE');
  assert.equal(result.quote.total, 0);
});

test('出票动作必须携带 AI 披露', async () => {
  const { trust, scenario } = world();
  const pending = await scenario.reschedule({
    travelerId: 'li',
    flightId: 'NEXT_DAY_AM',
    cabin: 'Y',
    at: AT_FEE
  });
  const request = trust.requests.require(pending.request.request_id);
  assert.equal(request.params.disclosure.is_ai, true);
  assert.equal(request.params.disclosure.agent_id, scenario.supplierAgent.agent_id);
});
