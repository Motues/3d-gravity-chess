/**
 * 评估参数：集中在这里，方便自对弈调参（tools/tune.ts）整体替换。
 *
 * 权重是「窗口内有 k 个己方子」的基础分，实际分值还要乘上「还有可落子空位」
 * 的开放度奖励；nearWin 是「差一子就能成线、且落点可下」的分值。
 * 局面评估必须严格小于 WIN_SCORE，胜负永远优先于局面好坏。
 */

export interface EvalParams {
  /** 2 子窗口的倍率（相对基础权重）。 */
  scale2: number;
  scale3: number;
  scale4: number;
  scale5: number;
  /** 窗口里还有可落子空位时的倍率。 */
  openBonus: number;
  /** 差一子成线且能落时的分值。 */
  nearWin: number;
  /** 静态位置分（中心 / 低层）的倍率。 */
  staticScale: number;
}

export const DEFAULT_EVAL: EvalParams = {
  scale2: 1,
  scale3: 1,
  scale4: 1,
  scale5: 1,
  openBonus: 1.5,
  nearWin: 90_000,
  staticScale: 2,
};

/** 基础权重表：下标是窗口内己方子数。 */
export const BASE_WEIGHTS: Record<number, readonly number[]> = {
  4: [0, 2, 40, 420],
  5: [0, 2, 18, 160, 2_600],
};

export function makeWeights(win: number, params: EvalParams): Float64Array {
  const base = BASE_WEIGHTS[win] ?? BASE_WEIGHTS[4];
  const scales = [1, params.scale2, params.scale3, params.scale4, params.scale5];
  const weights = new Float64Array(base.length + 1);
  for (let i = 1; i < base.length; i += 1) weights[i] = base[i] * (scales[i] ?? 1);
  return weights;
}

export function withParams(patch: Partial<EvalParams>): EvalParams {
  return { ...DEFAULT_EVAL, ...patch };
}
