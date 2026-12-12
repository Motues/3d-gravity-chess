/**
 * 建房限流：按 IP 的滚动窗口计数器（纯内存）。
 *
 * 只记录「创建房间」这一动作，不限制加入房间 —— 被限流的人仍然可以
 * 进别人的房间下棋。窗口是滚动的：旧记录过期后额度自动恢复。
 *
 * 多实例部署时各进程各算各的；需要全局额度得换成共享存储（当前未实现）。
 */

export interface RoomRateLimitOptions {
  /** 窗口内允许创建的房间数；<= 0 表示关闭限流。 */
  max: number;
  /** 滚动窗口长度（毫秒）。 */
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** 窗口内还剩几次额度（被拒绝时为 0）。 */
  remaining: number;
  /** 被拒绝时还要等多少毫秒；放行时为 0。 */
  retryAfterMs: number;
  /** 回给客户端的规则快照，方便界面解释「为什么被拦」。 */
  limit: number;
  windowMs: number;
}

/** IP 记录表上限：防止被大量伪造来源撑爆内存（可信代理下才可能发生）。 */
const MAX_TRACKED_KEYS = 20_000;

export class RoomRateLimiter {
  /** key -> 命中时间戳（升序）。 */
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly options: RoomRateLimitOptions) {}

  get enabled(): boolean {
    return this.options.max > 0 && this.options.windowMs > 0;
  }

  /** 已跟踪的 IP 数（测试与运维观测用）。 */
  get trackedKeys(): number {
    return this.hits.size;
  }

  /**
   * 只看不记：用于「先确认还能创建，再执行有副作用的操作」。
   * 与 take() 在同一个 tick 内调用时结果一致（中间没有 await）。
   */
  peek(key: string, now = Date.now()): RateLimitDecision {
    if (!this.enabled) return this.decision(true, 0, 0);

    const recent = this.recent(key, now);
    if (recent.length < this.options.max) {
      return this.decision(true, this.options.max - recent.length, 0);
    }
    return this.decision(false, 0, this.retryAfter(recent, now));
  }

  /** 记一次；额度用完时返回 allowed: false，不写入记录。 */
  take(key: string, now = Date.now()): RateLimitDecision {
    if (!this.enabled) return this.decision(true, 0, 0);

    const recent = this.recent(key, now);
    if (recent.length >= this.options.max) {
      return this.decision(false, 0, this.retryAfter(recent, now));
    }

    recent.push(now);
    this.hits.set(key, recent);
    this.trimTrackedKeys(key);
    return this.decision(true, this.options.max - recent.length, 0);
  }

  /** 清掉已过期的记录；由房间清扫器定时调用，避免长期运行时表越攒越大。 */
  sweep(now = Date.now()): void {
    if (!this.hits.size) return;
    for (const key of [...this.hits.keys()]) {
      this.recent(key, now);
    }
  }

  private decision(allowed: boolean, remaining: number, retryAfterMs: number): RateLimitDecision {
    return {
      allowed,
      remaining,
      retryAfterMs,
      limit: this.options.max,
      windowMs: this.options.windowMs,
    };
  }

  /** 返回窗口内的记录（升序），顺带把过期记录清掉。 */
  private recent(key: string, now: number): number[] {
    const hits = this.hits.get(key);
    if (!hits || !hits.length) return [];

    const cutoff = now - this.options.windowMs;
    let first = 0;
    while (first < hits.length && hits[first] <= cutoff) first += 1;

    if (first === 0) return hits;
    if (first >= hits.length) {
      this.hits.delete(key);
      return [];
    }

    const recent = hits.slice(first);
    this.hits.set(key, recent);
    return recent;
  }

  /** 最老的一条记录滑出窗口时，额度就回来了。 */
  private retryAfter(recent: number[], now: number): number {
    return Math.max(1, recent[0] + this.options.windowMs - now);
  }

  /** 表超过上限时按插入顺序淘汰最老的 IP，但保住刚写入的那条。 */
  private trimTrackedKeys(keep: string): void {
    if (this.hits.size <= MAX_TRACKED_KEYS) return;
    for (const key of this.hits.keys()) {
      if (this.hits.size <= MAX_TRACKED_KEYS) return;
      if (key === keep) continue;
      this.hits.delete(key);
    }
  }
}
