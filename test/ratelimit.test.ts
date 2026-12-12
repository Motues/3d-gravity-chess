/**
 * 建房限流与客户端 IP 解析单测。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientIpFromHandshake, normalizeIp } from '../src/client-ip';
import { RoomRateLimiter } from '../src/ratelimit';

test('滚动窗口内放行 max 次，超出后给出重试时间', () => {
  const limiter = new RoomRateLimiter({ max: 3, windowMs: 60_000 });
  const now = 1_000_000;

  for (let i = 0; i < 3; i += 1) {
    const decision = limiter.take('1.2.3.4', now + i);
    assert.equal(decision.allowed, true);
    assert.equal(decision.remaining, 2 - i);
    assert.equal(decision.retryAfterMs, 0);
  }

  const blocked = limiter.take('1.2.3.4', now + 3);
  assert.equal(blocked.allowed, false, '第 4 次应被拒绝');
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterMs, 59_997, '最老一条滑出窗口时才恢复');

  // 第 1 条记录（now）滑出窗口，额度恢复一次。
  assert.equal(limiter.take('1.2.3.4', now + 60_000).allowed, true);
});

test('peek 只看不记，不同 IP 各自计数', () => {
  const limiter = new RoomRateLimiter({ max: 1, windowMs: 1_000 });
  const now = 5_000;

  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.peek('a', now).allowed, true, 'peek 不能消耗额度');
  }

  assert.equal(limiter.take('a', now).allowed, true);
  assert.equal(limiter.peek('a', now).allowed, false);
  assert.equal(limiter.peek('b', now).allowed, true, '不同 IP 互不影响');
  assert.equal(limiter.peek('a', now + 1_000).allowed, true, '窗口过期后恢复');
});

test('max = 0 关闭限流', () => {
  const limiter = new RoomRateLimiter({ max: 0, windowMs: 1_000 });
  assert.equal(limiter.enabled, false);

  for (let i = 0; i < 50; i += 1) {
    assert.equal(limiter.take('a', 1_000).allowed, true);
  }

  const decision = limiter.take('b', 1_000);
  assert.equal(decision.limit, 0);
  assert.equal(decision.remaining, 0);
});

test('sweep 清掉过期 IP，长期运行不攒内存', () => {
  const limiter = new RoomRateLimiter({ max: 5, windowMs: 1_000 });
  limiter.take('a', 1_000);
  limiter.take('b', 1_000);
  assert.equal(limiter.trackedKeys, 2);

  limiter.sweep(1_500);
  assert.equal(limiter.trackedKeys, 2, '还在窗口内不能清');

  limiter.sweep(2_001);
  assert.equal(limiter.trackedKeys, 0);
});

test('IP 记录表超过上限时淘汰最老的，且保住刚写入的', () => {
  const limiter = new RoomRateLimiter({ max: 5, windowMs: 60_000 });
  for (let i = 0; i < 20_050; i += 1) limiter.take(`ip-${i}`, 1_000);

  assert.ok(limiter.trackedKeys <= 20_000, `表不应无限增长，实际 ${limiter.trackedKeys}`);
  assert.equal(limiter.peek('ip-20049', 1_000).allowed, true, '刚写入的 IP 不能被自己挤掉');
  assert.equal(limiter.peek('ip-0', 1_000).allowed, true, '最老的 IP 已被淘汰，重新计数');
});

test('IPv4-mapped IPv6 归一成 IPv4', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::1'), '::1');
  assert.equal(normalizeIp('   '), 'unknown');
});

test('默认不信任代理头，开启 TRUST_PROXY 后才读 X-Forwarded-For', () => {
  const headers = { 'x-forwarded-for': '203.0.113.9, 10.0.0.2' };

  assert.equal(clientIpFromHandshake(headers, '127.0.0.1', false), '127.0.0.1');
  assert.equal(clientIpFromHandshake(headers, '127.0.0.1', true), '203.0.113.9');
  assert.equal(
    clientIpFromHandshake({ 'x-real-ip': '198.51.100.4' }, '127.0.0.1', true),
    '198.51.100.4',
  );
  assert.equal(
    clientIpFromHandshake({ 'x-forwarded-for': 'not-an-ip' }, '127.0.0.1', true),
    '127.0.0.1',
    '伪造的非法值退回 TCP 对端地址',
  );
});
