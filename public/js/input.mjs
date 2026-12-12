/**
 * 输入交互：鼠标/触摸拖拽旋转、滚轮缩放、点击列落子、方向键选择与键盘落子。
 */

import { CONFIG, TAU, clamp } from "./config.mjs";
import { attemptDrop } from "./actions.mjs";
import { ui } from "./dom.mjs";
import { pickColumn, resetCamera } from "./projection.mjs";
import { state, invalidate } from "./state.mjs";
import { setHover } from "./ui.mjs";

function localPointerPoint(event) {
  const rect = ui.canvas.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  };
}

function isPointInsideCanvas(point) {
  return point.x >= 0 && point.y >= 0 &&
    point.x <= state.view.width && point.y <= state.view.height;
}

/** 人类点击/触摸某一列落子。 */
function handleHumanColumnInput(localX, localY) {
  const column = pickColumn(localX, localY);
  if (!column) return;
  state.selected = { x: column.x, y: column.y };
  attemptDrop(column.x, column.y);
}

/** 方向键移动选中列，同时清除鼠标悬停，确保选中高亮清晰。 */
function moveSelection(dx, dy) {
  const N = state.N;
  const x = clamp(state.selected.x + dx, 0, N - 1);
  const y = clamp(state.selected.y + dy, 0, N - 1);
  state.selected = { x, y };
  state.keyboard = true;
  setHover(null);
  invalidate();
}

function onGlobalKeyDown(event) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;

  const active = document.activeElement;
  const isTextControl = active && active.matches(
    "select, input, textarea, a[href], [contenteditable='true']",
  );
  if (isTextControl) return;

  const key = event.key;
  const isDropKey = key === "Enter" || key === " " || key === "Spacebar";
  const isArrow = key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown";
  if (!isDropKey && !isArrow) return;

  // 焦点在按钮上时保留 Enter / 空格的原生点击行为，方向键仍可移动棋盘选择。
  if (isDropKey && active && active.matches("button")) return;

  event.preventDefault();

  if (isDropKey) {
    attemptDrop(state.selected.x, state.selected.y);
    return;
  }

  if (key === "ArrowLeft") moveSelection(-1, 0);
  else if (key === "ArrowRight") moveSelection(1, 0);
  else if (key === "ArrowUp") moveSelection(0, -1);
  else if (key === "ArrowDown") moveSelection(0, 1);
}

export function setupInput() {
  ui.canvas.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const point = localPointerPoint(event);
    ui.canvas.focus({ preventScroll: true });
    if (ui.canvas.setPointerCapture) {
      try {
        ui.canvas.setPointerCapture(event.pointerId);
      } catch (error) {
        // 忽略浏览器指针捕获异常。
      }
    }

    state.pointer = {
      id: event.pointerId,
      startX: point.x,
      startY: point.y,
      lastX: point.x,
      lastY: point.y,
      dragging: false,
      pointerType: event.pointerType,
    };

    if (event.pointerType === "mouse") {
      setHover(pickColumn(point.x, point.y));
    }
    invalidate();
  });

  ui.canvas.addEventListener("pointermove", (event) => {
    const point = localPointerPoint(event);
    state.keyboard = false;

    if (state.pointer && state.pointer.id === event.pointerId) {
      const dx = point.x - state.pointer.lastX;
      const dy = point.y - state.pointer.lastY;
      const distance = Math.hypot(point.x - state.pointer.startX, point.y - state.pointer.startY);

      if (!state.pointer.dragging && distance > CONFIG.DRAG_THRESHOLD) {
        state.pointer.dragging = true;
        ui.stage.classList.add("dragging");
        setHover(null);
      }

      if (state.pointer.dragging) {
        state.camera.yaw -= dx * 0.008;
        if (state.camera.yaw > Math.PI) state.camera.yaw -= TAU;
        if (state.camera.yaw < -Math.PI) state.camera.yaw += TAU;
        state.camera.pitch = clamp(
          state.camera.pitch + dy * 0.0058,
          CONFIG.MIN_PITCH,
          CONFIG.MAX_PITCH,
        );
      } else if (event.pointerType === "mouse") {
        setHover(pickColumn(point.x, point.y));
      }

      state.pointer.lastX = point.x;
      state.pointer.lastY = point.y;
    } else if (event.pointerType === "mouse") {
      setHover(pickColumn(point.x, point.y));
    }

    invalidate();
  });

  const finishPointer = (event, cancelled = false) => {
    if (!state.pointer || state.pointer.id !== event.pointerId) return;

    const pointer = state.pointer;
    state.pointer = null;
    ui.stage.classList.remove("dragging");
    invalidate();

    if (ui.canvas.releasePointerCapture) {
      try {
        ui.canvas.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 忽略释放异常。
      }
    }

    if (cancelled) {
      setHover(null);
      return;
    }

    if (!pointer.dragging) {
      const point = localPointerPoint(event);
      if (isPointInsideCanvas(point)) {
        if (event.pointerType === "mouse") {
          setHover(pickColumn(point.x, point.y));
        }
        handleHumanColumnInput(point.x, point.y);
      }
    }
  };

  ui.canvas.addEventListener("pointerup", (event) => finishPointer(event, false));
  ui.canvas.addEventListener("pointercancel", (event) => finishPointer(event, true));

  ui.canvas.addEventListener("pointerleave", () => {
    if (!state.pointer) {
      setHover(null);
      invalidate();
    }
  });

  ui.canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0012);
    state.camera.zoom = clamp(
      state.camera.zoom * factor,
      CONFIG.MIN_ZOOM,
      CONFIG.MAX_ZOOM,
    );
    setHover(null);
    invalidate();
  }, { passive: false });

  ui.resetViewBtn.addEventListener("click", () => {
    resetCamera();
    setHover(null);
    invalidate();
  });

  window.addEventListener("keydown", onGlobalKeyDown);
}
