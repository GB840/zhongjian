import fs from 'node:fs';
import path from 'node:path';
import { TrustError } from './errors.js';

/**
 * FileNotaryStore —— 公证处落盘（零依赖，原子快照）。
 *
 * 设计取舍（docs/中和架构总设计.md §6 第 7 步）：
 *  - 单文件事实源 state.json（整份状态原子替换：tmp + rename），不做双写，
 *    避免「日志 + 快照」两份数据分叉；启动时对审计链整链自校验，改一条即拒绝启动；
 *  - 公证处密钥单独存 key.json（0600）：密钥丢了，历史规则/收据的签名就再也验不过，
 *    所以它和状态一样必须落盘；生产环境替换为 KMS/HSM（接口不变）。
 *  - 目录布局：
 *      <dir>/state.json   登记簿 / 规则 / 锚定 / 收据 / 邮局队列 / 心跳 / 审计链
 *      <dir>/key.json     公证处 Ed25519 密钥对（JWK）
 */
const STATE_FILE = 'state.json';
const KEY_FILE = 'key.json';

function readJson(file, label, codePrefix = 'E_NOTARY_STORE') {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new TrustError(codePrefix + '_CORRUPT', '读取落盘失败（' + label + '）: ' + err.message);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new TrustError(codePrefix + '_CORRUPT', '落盘不是合法 JSON（' + label + '）');
  }
}

export class FileNotaryStore {
  /**
   * @param {object} opts
   *   - dir: 落盘目录
   *   - stateFile / keyFile: 文件名（默认 state.json / key.json）
   *   - codePrefix: TrustError 错误码前缀（默认 E_NOTARY_STORE；其他复用方可改为自己的前缀）
   */
  constructor({ dir, stateFile = STATE_FILE, keyFile = KEY_FILE, codePrefix = 'E_NOTARY_STORE' }) {
    if (!dir) {
      throw new TrustError(codePrefix + '_INVALID', 'FileNotaryStore 需要 dir');
    }
    this.codePrefix = codePrefix;
    this.dir = path.resolve(dir);
    this.statePath = path.join(this.dir, stateFile);
    this.keyPath = path.join(this.dir, keyFile);
  }

  /** 首次启动 / 空目录 → null；有存档 → { state, key }；存档不完整 → 抛错。 */
  load() {
    const hasState = fs.existsSync(this.statePath);
    const hasKey = fs.existsSync(this.keyPath);
    if (!hasState && !hasKey) return null;
    if (!hasState || !hasKey) {
      throw new TrustError(this.codePrefix + '_CORRUPT', '落盘不完整：' + path.basename(this.statePath) + ' 与 ' + path.basename(this.keyPath) + ' 必须同时存在');
    }
    return {
      state: readJson(this.statePath, path.basename(this.statePath), this.codePrefix),
      key: readJson(this.keyPath, path.basename(this.keyPath), this.codePrefix)
    };
  }

  saveState(state) {
    this._atomic(this.statePath, state);
  }

  saveKey(key) {
    this._atomic(this.keyPath, key, 0o600);
  }

  /** 原子替换：写临时文件 → rename（同目录 rename 是原子的）。 */
  _atomic(file, obj, mode = 0o600) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, file);
      try {
        fs.chmodSync(file, mode);
      } catch {
        // Windows 上 chmod 语义有限，忽略
      }
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // 清理失败不掩盖原始错误
      }
      throw new TrustError(this.codePrefix + '_FAIL', '写入落盘失败: ' + err.message);
    }
  }
}
