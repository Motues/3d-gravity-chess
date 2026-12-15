/**
 * 诊断计数的唯一开关。
 *
 * 为什么不做成「复制一份源码再文本打补丁」：那种做法只要 `search.ts` 里换一行
 * 锚点就失效（本轮的置换表重写直接把三个锚点全废了）。这里改成引擎内置计数，
 * 热路径只多一次 `DIAG.on` 的布尔判断（可预测分支，实测 nps 影响 < 1%），
 * `tools/diag/*` 打开开关后读计数即可。
 *
 * 约定：
 *  - `DIAG.on === false` 时**所有**计数都不更新，生产路径没有可观测副作用；
 *  - 计数只增不减，`resetDiag()` 负责归零；调用方自己记「前后差」也行；
 *  - 这里不放任何会改变搜索行为的东西，只做观测（否则 A/B 就不干净了）。
 */

export interface TtStats {
  /** 表项探测次数（negamax 里每次都会探测）。 */
  probe: number;
  /** 命中且深度足够（真正省掉了一次搜索）。 */
  hit: number;
  /** 命中但深度不足（只用来拿排序着法，不返回分数）。 */
  shallow: number;
  /** 槽位是空的 / 已被老化淘汰。 */
  missEmpty: number;
  /** 槽位上是别的键（直接映射被冲掉，2 路桶里两个槽都不同的情况）。 */
  missKey: number;
  /** 键相同但 lock 不同（等价 64 位键撞车）。 */
  missLock: number;
  /** 写入次数。 */
  store: number;
  /** 写入时顶掉了一个「键不同」的活条目。 */
  replace: number;
  /** 写入时顶掉了一个「同键但更浅」的条目。 */
  deepen: number;
}

export interface SearchStats {
  nodes: number;
  /** 静态搜索（强制手链）节点数。 */
  quiesce: number;
  /** `findDoubleThreat` 的调用次数与其中真正扫列的次数。 */
  doubleCall: number;
  doubleScan: number;
  /** 唯一封堵延伸的次数。 */
  forcedExt: number;
  /** LMR 降深次数与其中的「重搜」次数。 */
  lmr: number;
  lmrResearch: number;
  /** 根节点 aspiration 窗口的重搜次数与失败次数。 */
  aspRetry: number;
  aspFail: number;
  /** 叶子 VCF 延伸的调用次数与命中次数。 */
  tssRuns: number;
  tssHits: number;
}

export interface ThreatStats {
  /** 强制链搜索（VCF/VCT）节点数。 */
  nodes: number;
  /** 其中被置换表直接判定（省掉展开）的节点数 —— 这就是「重复访问率」的分母补数。 */
  dedup: number;
  /** 真正展开的节点数。 */
  expand: number;
  /** 置换表因为「深度不够」没能剪掉的节点数。 */
  shallow: number;
  /** 每步 VCF / VCT 的耗时（毫秒）与命中次数。 */
  vcfMs: number;
  vcfHits: number;
  vcfRuns: number;
  vctMs: number;
  vctHits: number;
  vctRuns: number;
}

export const DIAG: {
  on: boolean;
  tt: TtStats;
  search: SearchStats;
  threat: ThreatStats;
} = {
  on: false,
  tt: {
    probe: 0,
    hit: 0,
    shallow: 0,
    missEmpty: 0,
    missKey: 0,
    missLock: 0,
    store: 0,
    replace: 0,
    deepen: 0,
  },
  search: {
    nodes: 0,
    quiesce: 0,
    doubleCall: 0,
    doubleScan: 0,
    forcedExt: 0,
    lmr: 0,
    lmrResearch: 0,
    aspRetry: 0,
    aspFail: 0,
    tssRuns: 0,
    tssHits: 0,
  },
  threat: {
    nodes: 0,
    dedup: 0,
    expand: 0,
    shallow: 0,
    vcfMs: 0,
    vcfHits: 0,
    vcfRuns: 0,
    vctMs: 0,
    vctHits: 0,
    vctRuns: 0,
  },
};

export function resetDiag(): void {
  const { tt, search, threat } = DIAG;
  tt.probe = 0;
  tt.hit = 0;
  tt.shallow = 0;
  tt.missEmpty = 0;
  tt.missKey = 0;
  tt.missLock = 0;
  tt.store = 0;
  tt.replace = 0;
  tt.deepen = 0;
  search.nodes = 0;
  search.quiesce = 0;
  search.doubleCall = 0;
  search.doubleScan = 0;
  search.forcedExt = 0;
  search.lmr = 0;
  search.lmrResearch = 0;
  search.aspRetry = 0;
  search.aspFail = 0;
  search.tssRuns = 0;
  search.tssHits = 0;
  threat.nodes = 0;
  threat.dedup = 0;
  threat.expand = 0;
  threat.shallow = 0;
  threat.vcfMs = 0;
  threat.vcfHits = 0;
  threat.vcfRuns = 0;
  threat.vctMs = 0;
  threat.vctHits = 0;
  threat.vctRuns = 0;
}

/** 打开 / 关闭计数（返回之前的状态，方便嵌套调用时还原）。 */
export function setDiag(on: boolean): boolean {
  const before = DIAG.on;
  DIAG.on = on;
  return before;
}
