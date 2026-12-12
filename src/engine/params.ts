/**
 * 评估参数：集中在这里，方便自对弈调参（tools/tune.ts）整体替换。
 *
 * 权重是「窗口内有 k 个己方子」的基础分，实际分值还要乘上「还有可落子空位」
 * 的开放度奖励。差一子成线、补点也能落的窗口按 nearWin 计（按窗口），
 * 另外 threat 表再按「不同落点」计一次 winMove —— 这样同一个补点被两个窗口
 * 共享时不会重复放大，而双杀（两个不同补点）仍然明显更值钱。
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
  /** 差一子成线、且补点能落时每个窗口的分值（按窗口计）。 */
  nearWin: number;
  /** 静态位置分（中心 / 低层）的倍率。 */
  staticScale: number;
  /** 一个「落下即胜」落点的分值（按不同落点计，不再按窗口重复计价）。 */
  winMove: number;
  /**
   * 一个「一手造出双威胁」落点的分值。
   *
   * 默认 0：双杀与反双杀已经由静态搜索精确判定（直接给必胜/必败分），
   * 静态评估里再加一项只会重复计价；需要时可以用 `pnpm tune:ai` 打开再调。
   */
  doubleSetup: number;
  /** 一个「能造出单个成线点」的强制手分值（默认同上，交给搜索判定）。 */
  setupMove: number;
}

export const DEFAULT_EVAL: EvalParams = {
  scale2: 1,
  scale3: 1,
  scale4: 1,
  scale5: 1,
  openBonus: 1.5,
  nearWin: 45_000,
  staticScale: 2,
  winMove: 45_000,
  doubleSetup: 0,
  setupMove: 0,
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
