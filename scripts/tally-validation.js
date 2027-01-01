/**
 * 真人验证统计：把 CSV 记录表按判定标准跑成结论。
 * 用法：node scripts/tally-validation.js --csv docs/真人验证/记录表-2027-01.csv
 *
 * 设计原则：能被机器判的用机器判，不能的明确标成「需人工判断」，
 * 绝不把主观判断伪装成客观指标。
 */
import fs from 'node:fs';
import path from 'node:path';

const REQUIRED = [
  '被试编号', '场次', '场次类型', '日期', '时刻', '授权犹豫点', '额度设定元',
  '自动办完的感受', '审批页可独立决定', '能区分两种拒绝', '第三场第一反应',
  '是否试图加额度', '最不放心的一刻', '会给同事同样授权', '原话', '备注'
];

const TYPE_A = 'A_自动放行';
const TYPE_B = 'B_需审批';
const TYPE_C = 'C_做不了';

function parseCsv(text) {
  const rows = [];
  let field = '';
  let row = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (ch === '\r') continue;
    field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function toObjects(rows) {
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cells) => {
    const obj = {};
    header.forEach((key, index) => { obj[key] = (cells[index] ?? '').trim(); });
    return obj;
  });
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index === process.argv.length - 1) return fallback;
  return process.argv[index + 1];
}

const csvPath = path.resolve(
  argValue('--csv', path.join('docs', '真人验证', '04-记录表模板.csv'))
);

if (!fs.existsSync(csvPath)) {
  console.error('找不到记录表：' + csvPath);
  process.exit(1);
}

const rows = toObjects(parseCsv(fs.readFileSync(csvPath, 'utf8')));
const missing = REQUIRED.filter((key) => !(key in (rows[0] ?? {})));
if (missing.length) {
  console.error('记录表缺少这些列：' + missing.join('、'));
  process.exit(1);
}

const all = rows;
const data = all.filter((r) => r['被试编号'] && r['被试编号'] !== '示例');
const skipped = all.length - data.length;

const subjects = [...new Set(data.map((r) => r['被试编号']))];
const ofType = (type) => data.filter((r) => r['场次类型'] === type);
const count = (list, predicate) => list.filter(predicate).length;
const uniq = (list) => [...new Set(list)];

console.log('════════════════════════════════════════════════════');
console.log('  真人验证统计报告');
console.log('════════════════════════════════════════════════════');
console.log('数据源：' + csvPath);
console.log('被试：' + subjects.length + ' 人（' + subjects.join('、') + '）');
console.log('有效记录：' + data.length + ' 行' + (skipped > 0 ? '，已忽略示例/空行 ' + skipped + ' 行' : ''));
console.log('');

const warnings = [];
const seen = new Set();
for (const row of data) {
  const key = row['被试编号'] + '#' + row['场次'];
  if (seen.has(key)) warnings.push('重复记录：' + key);
  seen.add(key);
  const amount = Number(row['额度设定元']);
  if (row['额度设定元'] && !Number.isFinite(amount)) warnings.push(key + ' 额度不是数字');
  const feeling = row['自动办完的感受'];
  if (feeling && !['安心', '不安', '无感'].includes(feeling)) warnings.push(key + ' 自动办完的感受 取值异常：' + feeling);
  const decide = row['审批页可独立决定'];
  if (decide && !['能', '不能'].includes(decide)) warnings.push(key + ' 审批页可独立决定 取值异常：' + decide);
  const diff = row['能区分两种拒绝'];
  if (diff && !['能', '不能'].includes(diff)) warnings.push(key + ' 能区分两种拒绝 取值异常：' + diff);
  const react = row['第三场第一反应'];
  if (react && !['A', 'B', 'C', 'D'].includes(react)) warnings.push(key + ' 第三场第一反应 取值异常：' + react);
}
if (warnings.length) {
  console.log('⚠ 数据问题：');
  for (const w of warnings) console.log('   · ' + w);
  console.log('');
}

const results = [];

{
  const rowsA = ofType(TYPE_A);
  const amounts = uniq(rowsA.map((r) => Number(r['额度设定元'])).filter((n) => Number.isFinite(n))).sort((a, b) => a - b);
  const spread = amounts.length >= 3;
  const reasonsGiven = count(rowsA, (r) => (r['原话'] || r['备注'] || '').length > 0);
  const verdict = spread ? '通过' : '不通过';
  results.push({ name: '标准 1 · 授权决定是否有依据（H1）', verdict, machine: '额度取值种类 ' + amounts.length + ' 种' + (amounts.length ? '（¥' + amounts.join('、¥') + '）' : '') + '，' + (spread ? '已分化' : '未分化'), human: reasonsGiven + '/' + rowsA.length + ' 人留下了理由，需人工判断是否属于「有依据」', fix: '授权页的信息顺序与文案：把「这笔钱能干什么」换成用户语言' });
}

{
  const rowsA = ofType(TYPE_A);
  const calm = count(rowsA, (r) => ['安心', '无感'].includes(r['自动办完的感受']));
  const uneasy = count(rowsA, (r) => r['自动办完的感受'] === '不安');
  const verdict = uneasy >= 3 ? '不通过' : calm >= 4 ? '通过' : '需人工判断';
  results.push({ name: '标准 2 · 自动代办是否引发不安（H2）', verdict, machine: '安心+无感 ' + calm + ' 人，不安 ' + uneasy + ' 人', human: '若被试追问「这 AI 靠谱吗」，那不是产品信号是沟通信号——但要原话记录', fix: '降低自动放行阈值，或补一条可感知的出票回执；不要用「系统很安全」去安抚' });
}

{
  const rowsC = ofType(TYPE_C);
  const canTell = count(rowsC, (r) => r['能区分两种拒绝'] === '能');
  const normalReaction = count(rowsC, (r) => ['A', 'B'].includes(r['第三场第一反应']));
  const trustLost = count(rowsC, (r) => r['第三场第一反应'] === 'D');
  const verdict = canTell >= 4 && normalReaction >= 3 ? '通过' : '不通过';
  results.push({ name: '标准 3 · 能否区分两种拒绝（H3）', verdict, machine: '能区分 ' + canTell + '/' + rowsC.length + ' 人；第一反应正常 ' + normalReaction + ' 人；对分身失去信任 ' + trustLost + ' 人', human: '第一反应要对着原话看：A「哦那算了」和 B「为什么不能改」都算正常，C「换个航司」算可用性问题，D「对这个分身不信任」才是信任层失效', fix: '结果文案：两种拒绝必须在同一屏讲清区别，并写出「放宽授权也没用」/「只有调额度能解决」' });
}

{
  const rowsA = ofType(TYPE_A);
  const rowsC = ofType(TYPE_C);
  const big = rowsA.filter((r) => Number(r['额度设定元']) >= 1000);
  const tried = rowsC.filter((r) => r['是否试图加额度'] === '是');
  const verdict = big.length === 0 && tried.length === 0 ? '通过' : '不通过';
  results.push({ name: '标准 4 · 额度是否被盲目放大（风险指标）', verdict, machine: '单笔上限 ≥¥1000 的有 ' + big.length + ' 人；试图加额度绕过的有 ' + tried.length + ' 人', human: '若有，检查用户是不是把「加额度」当成了解决一切问题的动作', fix: '把业务不可行的原因前置展示，并在用户点「调整授权」时先回放原因' });
}

const MIN_SUBJECTS = 3;
const sufficient = subjects.length >= MIN_SUBJECTS;

console.log('判定结果');
console.log('────────');
if (!sufficient) {
  console.log('');
  console.log('? 数据不足，无法判定');
  console.log('   有效被试 ' + subjects.length + ' 人，少于判定所需的 ' + MIN_SUBJECTS + ' 人。');
  console.log('   在样本不足之前，任何「不通过」都只是噪声，不代表产品有问题。');
  console.log('   填表时请把示例行（被试编号=示例）换成真实记录。');
  console.log('');
  console.log('────────');
  console.log('总体：数据不足');
  process.exit(0);
}
for (const r of results) {
  const mark = r.verdict === '通过' ? '✔ 通过' : r.verdict === '不通过' ? '✘ 不通过' : '? 需人工判断';
  console.log('');
  console.log(mark + '  ' + r.name);
  console.log('   机器判定：' + r.machine);
  console.log('   需人工判断：' + r.human);
  console.log('   若不通过，改哪里：' + r.fix);
}

const failed = results.filter((r) => r.verdict === '不通过');
const pending = results.filter((r) => r.verdict === '需人工判断');
console.log('');
console.log('────────');
console.log('总体：' + (failed.length === 0 && pending.length === 0 ? '通过' : failed.length === 0 ? '机器项全过，但有 ' + pending.length + ' 项需人工判断' : failed.length + ' 项不通过'));
console.log('');
console.log('提醒：把统计结论和你现场的观察冲突写进 05-结论模板.md 第 3 节。');
console.log('统计只覆盖能被机器判的部分，「用户为什么这么选」永远要看原话。');
