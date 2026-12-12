/**
 * 客户端 IP 解析：限流按 IP 计，取错就会把所有人算成同一个。
 *
 * 默认只看 TCP 对端地址（socket.handshake.address）：
 *   - 直连部署时它就是真实 IP；
 *   - 放在 Nginx / Caddy 后面时它是反代地址，必须显式设置 TRUST_PROXY=1，
 *     才会读 X-Forwarded-For / X-Real-IP。
 *
 * 反过来，如果不在反代后面却信任这些头，任何客户端都能伪造 IP 绕过限流，
 * 所以默认不信任。
 */

import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';

/** 把 IPv4-mapped IPv6（::ffff:127.0.0.1）收敛成 IPv4，避免同一人算成两个 IP。 */
export function normalizeIp(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return mapped;
  }
  return value || 'unknown';
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function forwardedIp(headers: IncomingHttpHeaders): string | null {
  const forwarded = headerValue(headers['x-forwarded-for']);
  if (forwarded) {
    const candidate = forwarded.split(',')[0]?.trim();
    if (candidate && isIP(candidate) !== 0) return normalizeIp(candidate);
  }

  const real = headerValue(headers['x-real-ip'])?.trim();
  if (real && isIP(real) !== 0) return normalizeIp(real);
  return null;
}

/** 握手信息 → 限流用的 IP key。 */
export function clientIpFromHandshake(
  headers: IncomingHttpHeaders,
  address: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = forwardedIp(headers);
    if (forwarded) return forwarded;
  }
  return normalizeIp(address || '');
}
