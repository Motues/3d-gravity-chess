/**
 * 运行期配置：全部来自环境变量，带安全默认值。
 *
 * PORT / HOST          监听地址（Docker 里用 PORT=3000）
 * DEFAULT_SIZE         随机匹配与联机默认棋盘边长（5 或 6）
 * MOVE_TIMEOUT_MS      联机每步限时（默认 30 秒，0 表示不限时），超时由 AI 代下
 * MATCH_TIMEOUT_MS     随机匹配排队超时，超时后通知客户端「没匹配到」
 * RESUME_GRACE_MS      断线后房间保留时长，期间可用令牌重连
 * ROOM_IDLE_MS         房间无操作回收时长
 * MAX_ROOMS            同时存在的房间上限（防止内存被打爆）
 * ROOM_RATE_MAX        每个 IP 在窗口内最多创建的房间数（0 表示关闭限流）
 * ROOM_RATE_WINDOW_MS  限流滚动窗口长度（毫秒）
 * TRUST_PROXY          放在 Nginx / Caddy 后时设为 1，才信任 X-Forwarded-For / X-Real-IP
 *
 * 棋盘只开放两种规格：
 *   5 × 5 × 5 —— 四子连珠
 *   6 × 6 × 6 —— 五子连珠
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const readInt = (raw: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * 版本号：APP_VERSION > npm_package_version > package.json 的 version。
 *
 * Docker 里是 `node dist/server.js` 直接启动，npm 不会注入 npm_package_version，
 * 只靠环境变量会让 /healthz 永远报同一个版本 —— 所以最后读一次 package.json
 * （镜像里 dist/ 和 package.json 同级）。
 */
function resolveVersion(): string {
  const explicit = process.env.APP_VERSION?.trim();
  if (explicit) return explicit;

  const fromScript = process.env.npm_package_version?.trim();
  if (fromScript) return fromScript;

  try {
    const raw = readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'version' in parsed) {
      const value = (parsed as { version?: unknown }).version;
      if (typeof value === 'string' && value) return value;
    }
  } catch {
    // 读不到 package.json（打包后路径变了）就退回兜底版本，不影响启动。
  }

  return '0.0.0';
}

export const MIN_SIZE = 5;
export const MAX_SIZE = 6;

/** 每步限时的允许区间：1 秒 ~ 10 分钟，0 表示不限时。 */
export const MIN_MOVE_TIMEOUT_MS = 1_000;
export const MAX_MOVE_TIMEOUT_MS = 600_000;

export const config = {
  version: resolveVersion(),
  port: readInt(process.env.PORT, 3000),
  host: process.env.HOST?.trim() || '0.0.0.0',
  defaultSize: Math.min(MAX_SIZE, Math.max(MIN_SIZE, readInt(process.env.DEFAULT_SIZE, 5))),
  moveTimeoutMs: Math.max(0, readInt(process.env.MOVE_TIMEOUT_MS, 30_000)),
  matchTimeoutMs: Math.max(5_000, readInt(process.env.MATCH_TIMEOUT_MS, 60_000)),
  resumeGraceMs: Math.max(10_000, readInt(process.env.RESUME_GRACE_MS, 120_000)),
  roomIdleMs: Math.max(60_000, readInt(process.env.ROOM_IDLE_MS, 30 * 60_000)),
  maxRooms: Math.max(1, readInt(process.env.MAX_ROOMS, 2000)),
  /** 默认每 IP 10 分钟最多 5 个房间；0 关闭限流。 */
  roomRateMax: Math.max(0, readInt(process.env.ROOM_RATE_MAX, 5)),
  roomRateWindowMs: Math.max(1_000, readInt(process.env.ROOM_RATE_WINDOW_MS, 10 * 60_000)),
  trustProxy: /^(1|true|yes|on)$/i.test((process.env.TRUST_PROXY ?? '').trim()),
} as const;

/** 把客户端传来的边长收敛成合法值；不合法返回 null。 */
export function normalizeSize(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return null;
  const size = Math.trunc(parsed);
  if (size < MIN_SIZE || size > MAX_SIZE) return null;
  return size;
}

/**
 * 把客户端传来的每步限时收敛成合法毫秒数；没传则用服务端默认值。
 * 0 表示不限时。
 */
export function normalizeMoveTimeout(value: unknown): number {
  if (value === undefined || value === null || value === '') return config.moveTimeoutMs;
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return config.moveTimeoutMs;
  if (parsed <= 0) return 0;
  return Math.min(MAX_MOVE_TIMEOUT_MS, Math.max(MIN_MOVE_TIMEOUT_MS, Math.trunc(parsed)));
}

/** 房间号：6 位数字字符串。 */
export function normalizeRoomCode(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!/^\d{6}$/.test(raw)) return null;
  return raw;
}
