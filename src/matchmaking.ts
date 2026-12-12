/**
 * 随机匹配队列。
 *
 * 只负责「把两个等待中的 socket 配到一起」，建房与协议下发交给 online.ts。
 * 同尺寸才配对：5×5×5（四子）的玩家不会匹配到 6×6×6（五子）。
 */

export interface QueueEntry {
  socketId: string;
  size: number;
  /** 排队时选的每步限时（毫秒，0 = 不限时），配对成功后带给新房间。 */
  moveTimeoutMs: number;
  enqueuedAt: number;
}

const queue: QueueEntry[] = [];

export function enqueue(socketId: string, size: number, moveTimeoutMs: number): QueueEntry {
  removeSocket(socketId);
  const entry: QueueEntry = { socketId, size, moveTimeoutMs, enqueuedAt: Date.now() };
  queue.push(entry);
  return entry;
}

export function removeSocket(socketId: string): QueueEntry | undefined {
  const index = queue.findIndex((entry) => entry.socketId === socketId);
  if (index < 0) return undefined;
  return queue.splice(index, 1)[0];
}

/** 取一个同尺寸的对手；同时把它从队列里摘掉。 */
export function takePartner(size: number, socketId: string): QueueEntry | undefined {
  const index = queue.findIndex(
    (entry) => entry.socketId !== socketId && entry.size === size,
  );
  if (index < 0) return undefined;
  return queue.splice(index, 1)[0];
}
