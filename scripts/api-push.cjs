// 通过 GitHub Git Data API 推送整个仓库（不经 git 协议，只走 api.github.com）
// 用法: node scripts/api-push.js <token>
const TOKEN = process.argv[2];
if (!TOKEN) { console.error('usage: node scripts/api-push.js <token>'); process.exit(1); }
const API = 'https://api.github.com';
const OWNER = 'GB840';
const REPO = 'zhongjian';
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, body, tries = 6) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(API + url, {
        method,
        headers: {
          Authorization: `token ${TOKEN}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'zhongjian-push'
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (res.status >= 200 && res.status < 300) return json;
      if (res.status === 409 || res.status >= 500) throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      throw new Fatal(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    } catch (e) {
      if (e instanceof Fatal) throw e;
      console.log(`  retry ${i}/${tries} (${e.message?.slice(0, 60)})`);
      await sleep(1500 * i);
    }
  }
  throw new Error('retries exhausted: ' + url);
}

class Fatal extends Error {}

(async () => {
  // 1. 从本地 git 索引拿文件清单（自动遵守 .gitignore）
  const files = execSync('git -c core.quotepath=false ls-files -z', { maxBuffer: 10 * 1024 * 1024 })
    .toString()
    .split('\0')
    .filter(Boolean);
  console.log(`本地待上传文件: ${files.length} 个`);

  // 2. 逐个创建 blob
  const tree = [];
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const content = fs.readFileSync(rel);
    const { sha } = await api('POST', `/repos/${OWNER}/${REPO}/git/blobs`, {
      content: content.toString('base64'),
      encoding: 'base64'
    });
    tree.push({ path: rel.split('\\').join('/'), mode: '100644', type: 'blob', sha });
    if ((i + 1) % 10 === 0 || i === files.length - 1) console.log(`  blob ${i + 1}/${files.length}`);
  }

  // 3. 建树
  const { sha: treeSha } = await api('POST', `/repos/${OWNER}/${REPO}/git/trees`, { tree });
  console.log(`tree: ${treeSha}`);

  // 4. 建 commit（若有父提交则追加）
  const parents = [];
  try {
    const ref = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/main`);
    parents.push(ref.object.sha);
    console.log(`父提交: ${ref.object.sha}`);
  } catch { console.log('无父提交（根提交）'); }
  const commitMsg = process.argv[3] || `中见 ZhongJian v0.1.0：AI分身信任层与撮合公证网络

- 信任层：身份锚点/Ed25519凭证/授权委托/审批闸门/审计哈希链
- 信任层拆分：trust-agent SDK（终端）+ trust-notary（公证处 HTTP 服务）
- escrow 担保交易状态机（交付/验收/争议/仲裁有出口）
- A2A v1.0 适配层：Agent Card 发现 + SendMessage，信任信封挂 metadata
- Gate 统一判定点：六关判定管线 + 判定签名，HTTP 服务供 AOS 侧接线
- 任务市场：挂牌/需求板/报价/信誉排序，成单落 escrow
- 可验证存证凭证：双签背书、绑交付物哈希、跨平台离线可验
- 79/79 测试全绿，8 个可运行演示`;
  const { sha: commitSha } = await api('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
    message: commitMsg,
    tree: treeSha,
    parents
  });
  console.log(`commit: ${commitSha}`);

  // 5. 更新 main 引用（存在则 PATCH，不存在则 POST）
  try {
    await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/main`);
    await api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/main`, { sha: commitSha, force: true });
    console.log('refs/heads/main 已更新');
  } catch {
    await api('POST', `/repos/${OWNER}/${REPO}/git/refs`, { ref: 'refs/heads/main', sha: commitSha });
    console.log('ref refs/heads/main 已建立');
  }

  // 6. 校验（树必须递归展开，只数 blob）
  const check = await api('GET', `/repos/${OWNER}/${REPO}/commits?per_page=1`);
  const checkTree = await api('GET', `/repos/${OWNER}/${REPO}/git/trees/${treeSha}?recursive=1`);
  const blobs = (checkTree.tree ?? []).filter((e) => e.type === 'blob');
  console.log('=== 校验 ===');
  console.log(`远端最新 commit: ${check[0]?.sha}`);
  console.log(`远端 blob 文件数: ${blobs.length}`);
  console.log(`本地文件数: ${files.length}`);
  if (checkTree.truncated || blobs.length !== files.length) {
    console.log('!! 数目不一致或被截断，请检查');
    process.exit(2);
  }
  console.log('全部上传完成且校验一致 ✓');
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
