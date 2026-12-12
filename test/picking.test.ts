/**
 * 顶面拾取回归：把每个顶面格心投影到屏幕，再用 pickColumn 反解回格子。
 *
 * 早期版本的拾取盒顶到顶面以上近一层，射线会在到达顶面之前先穿过
 * 前排柱子在上方那段"空气盒子"，顶面 hover 因此整体偏移半格到两格，
 * 必须把鼠标往屏幕上方挪半格才能选到目标列。这条测试把"格心 → 屏幕 → 格心"
 * 钉死，防止以后再把 zMax 抬高。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { CONFIG } from "../public/js/config.mjs";
import { state } from "../public/js/state.mjs";
import { pickColumn, projectWorld, updateProjection } from "../public/js/projection.mjs";

function configure(size: number, yaw: number, pitch: number): void {
  state.N = size;
  state.camera.yaw = yaw;
  state.camera.pitch = pitch;
  state.view.width = 1400;
  state.view.height = 900;
  state.view.dpr = 1;
  updateProjection();
}

const VIEWS: Array<[number, number]> = [
  [-0.9, 0.44], // 默认视角
  [0.35, 0.2], // 低俯仰，顶面接近侧视
  [2.4, 1.05], // 高俯仰，几乎俯视
];

for (const size of [5, 6]) {
  for (const [yaw, pitch] of VIEWS) {
    test(`顶面格心拾取 ${size}³ · yaw=${yaw} pitch=${pitch}`, () => {
      configure(size, yaw, pitch);

      const top = size * CONFIG.LAYER;
      const cxw = (x: number): number => (x - (size - 1) / 2) * CONFIG.CELL;
      const cyw = (y: number): number => (y - (size - 1) / 2) * CONFIG.CELL;

      for (let x = 0; x < size; x += 1) {
        for (let y = 0; y < size; y += 1) {
          const p = projectWorld(cxw(x), cyw(y), top);
          const hit = pickColumn(p.x, p.y);
          assert.deepEqual(
            hit,
            { x, y },
            `格 ${x},${y} 的顶面格心拾取到了 ${JSON.stringify(hit)}`,
          );
        }
      }
    });
  }
}
