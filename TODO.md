# TODO — 5³ 四子棋 AI（阶段二收尾）

> 更新：2026-12-15。当前最佳算法为 **v19b**，已作为 5×5×5 四子棋 **hard（困难）** 档；阶段二修订验收（先手 >90%、后手 >35%）已达成。原始「后手 >70%」未达成，且在「通用棋力 + 单线程 + 空盘」约束下不可达（后手70%约需中性胜率94.5%，约+494 Elo）。

## 1. 难度档位（当前产品口径）

| 棋盘 | 简单 easy | 中等 medium | 困难 hard |
| --- | --- | --- | --- |
| **5³ 四子棋** | **原 medium**：旧通用引擎 900ms / 5层 / 有随机扰动 / 无VCF | **原 hard**：旧通用引擎 2500ms / 14层 / 开局库 / VCF+VCT | **新最佳 v19b**：`computeFourMove` 新四子棋决策层，2500ms，单线程 |
| **6³ 五子棋** | 保持原 easy：300ms / 3层 | 保持原 medium：1200ms / 7层 / 宽16 | 保持原 hard：3600ms / 16层 / minIterFraction 0.2 |

- 5³ 原 easy（260ms 随机扰动档）退役；6³ 三档行为、预算、参数均未改。
- 入口：`src/engine/index.ts` 的 `computeMove`；`PROFILES` / `profileFor` 已按上表重映射，`four/index.ts` 只接 hard。

## 2. 当前最佳算法（v19b）

入口 `src/engine/index.ts` → `size===5 && win===4 && difficulty==='hard'` → `src/engine/four/index.ts` 的 `computeFourMove`：

1. **通用开局原则**（非针对特定对手的库）：
   - 空盘先手走角 `(1,1)`（列6）；对方中心首手走角，对方角首手走中心（旧库在这些应手一致）。
   - 先手第三手：`[6,12]`→17（180°对称 `[18,12]`→11）。
   - **v19b 修正**：删除 stones=3 写死的后手 18/6 应手；后手 stones=3/5 **跳过旧开局库、由主搜索决定**（这两个子数只可能轮到后手方，先手行为不变）。
   - stones=5 的特定主变化规则保留但实战极少触发。
2. 其余 2–10 子且未命中开局原则时使用**旧开局库**；后手 stones=3/5 除外。
3. 根节点强制链：**VCF**（20层/宽12）→ **VCT**（28层/宽14），命中直接落子。
4. 主搜索：迭代加深 **PVS**，maxDepth 14 / width 99 / nodeLimit 6M / minIterFraction 0.45 / TT 2^19（2路桶，跨手复用1代）/ 唯一封堵延伸；底层 **LMP 8/16**（depth1最多前8、depth2最多前16个安静候选）。`threatQuiesce` 默认关，`futility` 关。
5. 评估：增量窗口计数 + 静态位置分 + 威胁计数；`WIN_SCORE=1e7`。

关键文件：`src/engine/four/index.ts`（决策层）、`src/engine/four/double-two.ts`（实验工具，未接入）、`src/engine/search.ts`（PVS/TT/LMP）、`src/engine/threat.ts`（VCF/VCT）、`src/engine/position.ts`、`src/engine/params.ts`。

## 3. 达到的效果

空盘、2500ms、单线程搜索（仅并行跑对局）、10 进程、成对开局交换先后手，对手为仓库旧 `hard`（现四子棋 medium）：

| 配置 | 种子 | 局数 | 先手 | 后手 | 总分 |
| --- | ---: | ---: | ---: | ---: | ---: |
| v15 基线对照 | 24 | 100 | 49/50（98%） | 14/50（28%） | 63/100（63%，约+92 Elo） |
| **v19b 验收 #1** | 24 | 100 | **50/50（100%）** | **20/50（40%）** | **70/100（70%，约+147 Elo）** |
| **v19b 验收 #2** | 22 | 100 | **50/50（100%）** | **19/50（38%）** | **69/100（69%，约+139 Elo）** |
| **v19b 合计** | 24+22 | **200** | **100/100（100%）** | **39/100（39%）** | **139/200（69.5%，约+143 Elo）** |

后手专项（`--a-first`，每批50局全执后手对旧hard）：

| 种子 | v15 | v19b | 差值 |
| ---: | ---: | ---: | ---: |
| 24 | 13/50（26%） | 19/50（38%） | +6胜 |
| 23 | 8/50（16%） | 13/50（26%） | +5胜 |
| 合计 | 21/100（21%） | 32/100（32%） | +11胜 |

- **修订验收先手>90%、后手>35%：两批完整验收均达标**（先手100%；后手40%/38%，合计39%）。
- 旧hard自镜像先手约88%/后手12%；新层把先手拉到100%，后手从约26%提到约39%，总分约+143 Elo。批次/旧hard开局库随机与时间片搜索会带来波动，真实后手提升约+10~12pp。
- 回归：`pnpm typecheck` 通过；`pnpm test` **83/83** 通过；`pnpm bench:ai budget 60 5 2500` 最差2500ms≤2625ms，超预算0/60（20取样最差1231ms，0/20）。

## 4. 已完成工作回顾

- **基线与可行性**：测量旧hard镜像、分首手胜率（角85% vs 中心33%），确认后手70%数学上不可达；调研Qubic/威胁空间/证明数搜索。
- **v2–v15**：新增5³四子棋决策层（通用开局原则、根VCF/VCT、独立主搜索参数、TT 2^19、LMP 8/16），迭代开局决策与底层搜索；v15基线两批120局先手100%、后手26.7%、总63.3%。
- **阶段二续作（2026-12-15）**：
  - 双二递归TSS：`double-two.ts` 支持 VCF 严格复核、候选/应手排序、`depth` 递归。离线旧记录2465个非强制根局面：VCF命中352、VCT额外2、双二depth1额外56、depth2额外107；但100局对v15分别+7/-14 Elo，未转化，**不接入**。
  - 微优化：`selectMoves` 内联 `orderScore`、Position 占位掩码查表，nps对拍均下降，**已回退**（内核即v15）。
  - v18a（仅删stones3规则但继续用旧库）：完整100局种子24后手20%，**不采用**。
  - v19b：stones3&5 交由主搜索后，完整两批验收达标；**已启用**。
  - 难度重映射：四子棋 hard=新最佳、medium=原hard、easy=原medium；五子棋保持原三档。
  - 测试：新增 `test/four.test.ts`（双二判定正反例、真实局面胜着证明及相对VCF/VCT增量）；`test/ai.test.ts` 增加5³档位重映射与6³档位不变断言。

## 5. 负结果与勿重踩

- 空着裁剪 null move：后手0/30且严重拖慢；叶子VCF默认开无收益且影响6³；futility 200：后手14%/总分55%。
- TT 2^20 更大但后手下降且多占20MB；minIterFraction 0.35 后手8%；深开局书（5s宽书/20s深书/作排序先验）均无稳定收益；完全不用开局库总分下降。
- `opponentVcf`、aspiration、LMR=2 等在旧400ms实验均未赚到；v16/v17双二TSS、内联/占位掩码微优化、v18a开局规则均在本轮实测无效并回退/未接入。

## 6. 后续工作

1. **长期稳定性**：在更多随机种子/机器上累计 ≥500 局完整验收，报告中位数与置信区间；关注 hard 后手40%/38% 的批次波动。
2. **性能/位板化**：当前5³主搜索约1.4–1.7M nps；CPU热点 `selectMoves`~18%、`make/unmake`~26%、TT probe~5%、`refreshSetup`~5%。若继续追求强度，先写暴力对拍测试再做5³专用位板/更紧凑的make-unmake，目标是同时间更深一层，而非改写通用6³路径。
3. **搜索/证明引擎**：双二TSS已能离线证胜但实时收益不足；可研究TSS与PVS混合（如仅在根高威胁节点/节省预算时）、DF-PN/Pn²、更系统的前瞻排序。本轮未完成全量位板，也未有实证有效的DF-PN主搜索实现。
4. **评估/参数**：可用 `temp/arena/v20a-lmp612`、`v20b-lmp1020`、`v20c-search-odd-book` 做候选（尚未测试）；LMP阈值、eval `doubleSetup/setupMove` 等需大样本确认。任何调参须保留 v19b 为基线并在2500ms复核。
5. **若原目标70%必须达成**：需用户明确放开至少一条约束（允许针对hard离线best-response准备、放宽单步时限/并行、或降低对手档位）。

## 7. 复现与原始数据

```bash
pnpm typecheck && pnpm test
pnpm bench:ai budget 60 5 2500
# 完整验收（当前 src/engine hard 即 v19b）
pnpm exec tsx tools/arena.ts --a=src/engine --b=head --mode=engine --games=100 --opening=0 --budget=2500 --workers=10 --seed=24 --quiet --json=temp/arena/check.json
# 后手专项（B 执后手50局）
pnpm exec tsx tools/arena.ts --a=head --b=src/engine --a-first --mode=engine --games=50 --opening=0 --budget=2500 --workers=10 --seed=24 --quiet --json=temp/arena/backhand-check.json
```

- 验收：`temp/arena/four-v19b-empty100-seed24.json`、`four-v19b-empty100-seed22.json`；对照 `four-v15-head-seed24-100.json`、`bh50-*.json`。
- 负结果/实验：`four-v16-dtw-empty100.json`、`four-v17-tss2-empty100.json`、`four-v18a-empty100.json`、`diag-fixed-*.json`、`diag-v15-hard-record40.json`；快照在 `temp/arena/v15-base`、`v19b-final`、`v20*`（`temp/` 不入库）。
- 说明文档：算法简化说明见 `doc/ai-four-redesign.md`；架构与模块职责见 `doc/architecture.md`。
