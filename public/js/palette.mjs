/**
 * Canvas 取色：所有绘制颜色都从 styles.css 的 CSS 变量读取。
 *
 * 目的：棋盘不再是"代码里写死的一套霓虹色"，而是和界面共用同一套设计令牌，
 * 换主题（或未来的浅色主题）只需要改样式表，不必改绘制逻辑。
 *
 * 变量一律用 "r, g, b" 三段式写（如 --p1-rgb: 224, 84, 95），
 * 这样代码里可以自由叠加透明度；取不到值时回落到 config.mjs 的玩家配色。
 */

import { PLAYERS } from "./config.mjs";

const cache = new Map();

function readVar(name, fallback) {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  let value = "";
  try {
    value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    value = "";
  }

  const resolved = value || fallback;
  cache.set(name, resolved);
  return resolved;
}

/** 主题切换后调用一次：清掉缓存，下一帧按新令牌重新取色。 */
export function refreshPalette() {
  cache.clear();
}

/** 取一个原样返回的令牌（rgba / 颜色字符串）。 */
export function tone(name, fallback) {
  return readVar(name, fallback);
}

/** 取一个 "r, g, b" 令牌，按需拼出 rgba。 */
export function rgb(name, fallback) {
  return readVar(name, fallback);
}

export const rgba = (triplet, alpha) => `rgba(${triplet}, ${alpha})`;

/** 棋子的四种颜色（高光 / 主色 / 暗部 / 用于描边的 rgb 三段式）。 */
export function playerPalette(player) {
  const key = player === 2 ? 2 : 1;
  const base = PLAYERS[key];

  return {
    rgb: readVar(`--p${key}-rgb`, base.rgb),
    main: readVar(`--p${key}-main`, base.main),
    bright: readVar(`--p${key}-bright`, base.bright),
    mid: readVar(`--p${key}-mid`, base.mid),
    dark: readVar(`--p${key}-dark`, base.dark),
  };
}
