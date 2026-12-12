/**
 * 服务端代下 AI（联机「每步限时」超时用）。
 *
 * 与浏览器端共用 `src/engine`：同一套评估、搜索与威胁识别，
 * 只是预算更小（默认 120ms），不做开局库与 VCF。
 */

export { chooseAutoMove } from './engine';
export type { AutoMove, DifficultyProfile, MoveInput } from './engine';
