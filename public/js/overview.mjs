/**
 * 分层视图：棋盘下方一行小图，从顶层到底层展示每一层的 x × y 平面。
 *
 * 小图可点击 / 悬停：点任意格等于在该列落子，悬停会同步三维棋盘的列高亮。
 * 不直接依赖输入层，落子与悬停回调由 main.mjs 通过 bindStrip() 注入，
 * 避免 actions → flow → ui → overview 的循环引用。
 */

import { cellKey } from "./config.mjs";
import { ui } from "./dom.mjs";
import { state } from "./state.mjs";
import { isHumanTurn } from "./turn.mjs";

let signature = "";
let cards = [];
let handlers = { hover() {}, drop() {} };

/** 由 main.mjs 注入悬停与落子回调。 */
export function bindStrip(next) {
  handlers = { ...handlers, ...next };
}

function buildCards() {
  const n = state.N;
  if (signature === String(n)) return;
  signature = String(n);
  cards = [];
  ui.stripTrack.textContent = "";
  const fragment = document.createDocumentFragment();

  for (let z = n - 1; z >= 0; z -= 1) {
    const layer = document.createElement("div");
    layer.className = "layer";
    layer.setAttribute("role", "listitem");

    const head = document.createElement("div");
    head.className = "lhead";
    const name = document.createElement("span");
    name.textContent = `第 ${z + 1} 层`;
    const tag = document.createElement("span");
    tag.className = "ltag";
    tag.textContent = z === n - 1 ? "顶" : z === 0 ? "底" : "";
    if (!tag.textContent) tag.hidden = true;
    head.append(name, tag);

    const grid = document.createElement("div");
    grid.className = "mgrid";
    grid.style.setProperty("--n", String(n));

    const cells = [];
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        const col = y * n + x;
        const cell = col * n + z;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "mcell";
        button.dataset.col = String(col);
        button.dataset.cell = String(cell);
        button.dataset.z = String(z);
        button.title = `${String.fromCharCode(65 + x)}${y + 1} · 第 ${z + 1} 层`;
        button.addEventListener("pointerenter", () => handlers.hover(col));
        button.addEventListener("pointerleave", () => handlers.hover(null));
        button.addEventListener("click", (event) => {
          event.preventDefault();
          handlers.drop(col);
        });
        grid.appendChild(button);
        cells.push(button);
      }
    }

    layer.append(head, grid);
    fragment.appendChild(layer);
    cards.push({ layer, cells, z });
  }

  ui.stripTrack.appendChild(fragment);
}

/** 刷新分层小图的棋子、落点、悬停列、获胜格与最后一手。 */
export function updateStrip() {
  const n = state.N;
  const playable = isHumanTurn();
  const hover = state.hover;
  const last = state.history.length ? state.history[state.history.length - 1] : null;
  const winning = new Set();
  for (const cell of state.winningCells || []) winning.add(cellKey(cell.x, cell.y, cell.z));

  buildCards();
  const columnHeights = new Map();
  for (let col = 0; col < n * n; col += 1) {
    let z = 0;
    while (z < n && state.board[col % n][(col / n) | 0][z] !== null) z += 1;
    columnHeights.set(col, z);
  }

  for (const { cells, z } of cards) {
    for (const button of cells) {
      const col = Number(button.dataset.col);
      const cell = Number(button.dataset.cell);
      const value = state.board[col % n][(col / n) | 0][z];
      let className = "mcell";
      if (value) {
        className += ` p${value}`;
      } else if (playable && columnHeights.get(col) === z) {
        className += " landing";
      }
      if (hover && hover.x === col % n && hover.y === (col / n | 0)) className += " colhover";
      if (winning.has(cellKey(col % n, (col / n | 0), z))) className += " win";
      if (last && last.x === col % n && last.y === (col / n | 0) && last.z === z && !state.gameOver) {
        className += " last";
      }
      if (button.className !== className) button.className = className;
      button.style.cursor = playable ? "pointer" : "default";
    }
  }
}
