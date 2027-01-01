import { TrustLayer } from '../src/index.js';

const trust = new TrustLayer();

const anchorUser = trust.anchors.register({
  anchorId: 'anc_user',
  type: 'mobile_realname',
  subjectRef: 'P_用户',
  provider: 'demo-kyc',
  verified: true
});
const anchorVendor = trust.anchors.register({
  anchorId: 'anc_vendor',
  type: 'enterprise_credit',
  subjectRef: 'P_供应商',
  provider: 'demo-kyc',
  verified: true
});

const me = trust.agents.create({
  name: '小王的分身',
  ownerPrincipalId: 'P_用户',
  anchorId: anchorUser.anchor_id,
  capabilities: ['purchase', 'send_message']
});
const vendor = trust.agents.create({
  name: '供应商分身',
  ownerPrincipalId: 'P_供应商',
  anchorId: anchorVendor.anchor_id,
  capabilities: ['purchase']
});

const credential = trust.credentials.issue(me.agent_id);
console.log('① 凭证签发:', trust.credentials.verify(credential.compact).ok ? '验签通过' : '验签失败');

const delegation = trust.delegations.create({
  grantorPrincipal: 'P_用户',
  granteeAgentId: me.agent_id,
  scopes: [
    { resource: 'order:*', actions: ['purchase'] },
    { resource: 'chat:*', actions: ['send_message'] }
  ],
  limits: { max_amount_per_action: 2000, max_total_amount: 5000, max_actions: 5 },
  approvalPolicy: { auto_approve_under: 100, require_human_over: 300 },
  note: '本月差旅与采购额度'
});
console.log('② 授权创建:', delegation.delegation_id, '单笔上限 2000 / 累计 5000 / 5 次');

const small = trust.requests.create({
  initiatorAgentId: me.agent_id,
  executorAgentId: vendor.agent_id,
  principalId: 'P_用户',
  action: 'purchase',
  resource: 'order:1001',
  amount: 60,
  delegationId: delegation.delegation_id,
  credentialCompact: credential.compact
});
console.log('③ 小额请求(60):', small.status, '-', small.decision_reason);

const big = trust.requests.create({
  initiatorAgentId: me.agent_id,
  executorAgentId: vendor.agent_id,
  principalId: 'P_用户',
  action: 'purchase',
  resource: 'order:1002',
  amount: 1200,
  delegationId: delegation.delegation_id
});
console.log('④ 大额请求(1200):', big.status, '-', big.decision_reason);

trust.requests.approve(big.request_id, {
  approverId: 'P_用户',
  principalId: 'P_用户',
  decision: 'APPROVED',
  note: '确认为本人差旅订单'
});
await trust.requests.execute(big.request_id, { result: { order_id: '1002', paid: 1200 } });
trust.requests.settle(big.request_id, { amount: 1200, receiptRef: 'receipt-1002' });
console.log('⑤ 审批→执行→结算:', trust.requests.get(big.request_id).status);

const over = trust.requests.create({
  initiatorAgentId: me.agent_id,
  executorAgentId: vendor.agent_id,
  principalId: 'P_用户',
  action: 'purchase',
  resource: 'order:1003',
  amount: 3000,
  delegationId: delegation.delegation_id
});
console.log('⑥ 超额请求(3000):', over.status, '-', over.decision_reason);

const chat = trust.requests.create({
  initiatorAgentId: me.agent_id,
  executorAgentId: vendor.agent_id,
  principalId: 'P_用户',
  action: 'send_message',
  resource: 'chat:vendor',
  params: { text: '已确认订单，请安排发货', disclosure: trust.disclosure.build(vendor.agent_id) },
  delegationId: delegation.delegation_id
});
await trust.requests.execute(chat.request_id, { result: { sent: true } });
console.log('⑦ 对外消息(含 AI 披露):', trust.requests.get(chat.request_id).status);

trust.requests.dispute(big.request_id, { by: 'P_用户', reason: '票面与实际行程不符' });
trust.requests.arbitrate(big.request_id, {
  arbiterId: 'trust_layer',
  decision: 'SPLIT',
  rationale: '双方各承担一半差额'
});
console.log('⑧ 争议→仲裁:', trust.requests.get(big.request_id).status, trust.requests.get(big.request_id).arbitration.decision);

const audit = trust.verifyAudit();
console.log('⑨ 审计链:', audit.ok ? '校验通过' : '校验失败', '共', audit.count, '条');
console.log('⑩ 平台规模:', JSON.stringify(trust.summary()));
