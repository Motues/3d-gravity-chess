/**
 * 浏览器冒烟测试：用本机 Chrome 驱动真实页面，验证新界面、两种棋盘模式、
 * 本地双人、6×6×6 五连判胜、联机房间（两个页面）、断线重连、
 * 联机结算（双方确认再来一局 / 退出）、人机与窄屏布局。
 *
 * 需要先安装依赖（playwright-core 已在 devDependencies），然后：
 *   1. 启动服务：pnpm dev   或   node dist/server.js
 *   2. 在仓库根目录运行：pnpm test:browser
 *
 * 可用环境变量覆盖：
 *   BASE_URL     默认 http://127.0.0.1:3000
 *   CHROME_PATH  浏览器可执行文件路径（默认自动找 Chrome / Edge）
 */

import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Users/" + (process.env.USERNAME || "") + "/AppData/Local/Google/Chrome/Application/chrome.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

const CHROME = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!CHROME) {
  console.error("找不到 Chrome / Edge，请用 CHROME_PATH 指定浏览器可执行文件");
  process.exit(1);
}

mkdirSync("doc/images", { recursive: true });

const failures = [];
const problems = [];
let step = 0;

function check(name, condition, detail = "") {
  step += 1;
  if (condition) {
    console.log(`  ok ${String(step).padStart(2)}. ${name}`);
    return;
  }
  const message = `  FAIL ${name}${detail ? ` — ${detail}` : ""}`;
  console.log(message);
  failures.push(message);
}

async function openPage(browser, label, width = 1440, height = 900) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();

  page.on("pageerror", (error) => problems.push(`${label} pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`${label} console: ${message.text()}`);
  });
  page.on("requestfailed", (request) => {
    problems.push(`${label} requestfailed: ${request.url()} ${request.failure()?.errorText ?? ""}`);
  });

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForFunction(() => {
    const canvas = document.getElementById("boardCanvas");
    return Boolean(canvas && canvas.width > 10 && canvas.height > 10);
  });
  return { context, page };
}

/** 点分层小图最后一层（第 1 层）的某一列。 */
async function clickBottomColumn(page, column) {
  await page.locator("#stripTrack .layer").last().locator(`.mcell[data-col="${column}"]`).click();
  await page.waitForTimeout(360);
}

/** 等某一侧的回合卡变成指定文案。 */
function waitTurn(page, text) {
  return page.waitForFunction(
    (t) => document.getElementById("turnSub").textContent.includes(t),
    text,
    { timeout: 8000 },
  );
}

/** 联机落子：等服务端广播 + 动画播完，再让下一步。 */
async function dropBottom(page, column) {
  await clickBottomColumn(page, column);
  await page.waitForTimeout(140);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

try {
  console.log("本地双人 · 5 × 5 × 5 四子棋");
  const { context: localCtx, page: local } = await openPage(browser, "local");

  check("页面标题正确", (await local.title()).includes("三维重力棋"));
  check("默认棋盘是 5 × 5 × 5 · 四子", (await local.textContent("#boardBadge")).includes("四子"));
  check("初始回合是红方", (await local.textContent("#turnName")).trim() === "红方");
  check("默认选中双人同屏", (await local.getAttribute('#segMode button[data-mode="local"]', "aria-pressed")) === "true");
  await local.waitForFunction(
    () => /联机在线 \d+/.test(document.getElementById("onlineBadge").textContent),
    null,
    { timeout: 5000 },
  );
  const readOnlineBadge = async (page) => {
    const match = /联机在线 (\d+)/.exec(await page.textContent("#onlineBadge"));
    return match ? Number(match[1]) : NaN;
  };
  const onlineAtLocalStart = await readOnlineBadge(local);
  check("顶栏显示联机在线人数", Number.isInteger(onlineAtLocalStart));
  check("在线徽标明确标注「联机在线」", (await local.textContent("#onlineBadge")).includes("联机在线"));

  const palette = await local.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    return {
      p1: css.getPropertyValue("--p1-main").trim(),
      p2: css.getPropertyValue("--p2-main").trim(),
      p2rgb: css.getPropertyValue("--p2-rgb").trim(),
    };
  });
  check("棋子配色为红蓝双方", palette.p1 === "#dd5560" && palette.p2 === "#5a93f5", JSON.stringify(palette));
  check("界面文案已无「黄方 / 黄胜」残留", !(await local.textContent("body")).includes("黄"));
  check("分层小图 5 层", (await local.locator("#stripTrack .layer").count()) === 5);
  check(
    "每层 5 × 5",
    (await local.locator("#stripTrack .layer").first().locator(".mcell").count()) === 25,
  );

  await local.click("#gridToggleBtn");
  check("净屏：隐藏格线", (await local.getAttribute("#gridToggleBtn", "aria-pressed")) === "true");
  // 净屏后只剩底面与棋子：鼠标指着后排底面格 A5，就应该选中 A5 这一列，
  // 而不是被前排一根看不见的空柱子用透明包围盒把射线截走。
  const cleanFloorA5 = await local.evaluate(async () => {
    const { state } = await import("/js/state.mjs");
    const { CONFIG } = await import("/js/config.mjs");
    const { projectWorld } = await import("/js/projection.mjs");
    const n = state.N;
    const p = projectWorld(
      (0 - (n - 1) / 2) * CONFIG.CELL,
      (n - 1 - (n - 1) / 2) * CONFIG.CELL,
      0,
    );
    return { sx: p.x, sy: p.y };
  });
  const stageBox = await local.locator("#boardCanvas").boundingBox();
  await local.mouse.move(stageBox.x + cleanFloorA5.sx, stageBox.y + cleanFloorA5.sy);
  await local.waitForFunction(
    () => !document.getElementById("hoverHud").hidden &&
      document.getElementById("hoverHud").textContent.includes("A5"),
    null,
    { timeout: 3000 },
  );
  check("净屏：指到底面 A5 就选中 A5 列", (await local.textContent("#hoverHud")).includes("A5"));
  await local.mouse.move(stageBox.x + stageBox.width - 8, stageBox.y + 8);
  await local.click("#gridToggleBtn");
  check("净屏：再次点击恢复", (await local.getAttribute("#gridToggleBtn", "aria-pressed")) === "false");

  await local.locator("#boardCanvas").focus();
  await local.keyboard.press("Enter");
  await local.waitForFunction(
    () => document.getElementById("turnName").textContent.trim() === "蓝方",
    null,
    { timeout: 3000 },
  );
  check("落子后轮到蓝方", true);
  check("对局记录出现 1 手", (await local.locator("#moveLog .mv").count()) === 1);
  check("上一手显示坐标", (await local.textContent("#lastHint")).includes("C3"));
  check("落点小格标出红子", (await local.locator('#stripTrack .mcell.p1').count()) === 1);
  check("悔棋按钮已启用", await local.locator("#undoBtn").isEnabled());

  await local.click("#undoBtn");
  await local.waitForFunction(
    () => document.getElementById("turnName").textContent.trim() === "红方",
    null,
    { timeout: 3000 },
  );
  check("悔棋后回到红方", true);

  const canvasBox = await local.locator("#boardCanvas").boundingBox();
  await local.mouse.move(
    canvasBox.x + canvasBox.width * 0.5,
    canvasBox.y + canvasBox.height * 0.45,
  );
  await local.waitForFunction(
    () => !document.getElementById("hoverHud").hidden,
    null,
    { timeout: 3000 },
  );
  check("悬停列显示落点读数", (await local.textContent("#hoverHud")).includes("落在第"));

  console.log("切换到 6 × 6 × 6 五子棋并判胜");
  await local.click('#segBoard button[data-size="6"]');
  await local.waitForFunction(
    () => document.getElementById("boardBadge").textContent.includes("6 × 6 × 6"),
    null,
    { timeout: 3000 },
  );
  check("棋盘徽标切换为 6 × 6 × 6 · 五子", (await local.textContent("#boardBadge")).includes("五子"));
  check("分层小图 6 层", (await local.locator("#stripTrack .layer").count()) === 6);
  check(
    "每层 6 × 6",
    (await local.locator("#stripTrack .layer").first().locator(".mcell").count()) === 36,
  );
  check("规则改为连 5 子即胜", (await local.textContent("#ruleWin")).includes("5"));
  check("规则说明显示 6³ 五子棋", (await local.textContent("#ruleMode")).includes("五子棋"));

  // 红方沿底层 y=0 连下 5 子，蓝方在 F 列垫子。
  for (let i = 0; i < 5; i += 1) {
    await clickBottomColumn(local, i);
    if (i < 4) await clickBottomColumn(local, 5);
  }
  await local.waitForSelector("#resultCard", { state: "visible", timeout: 5000 });
  check("五连后弹出结算条", true);
  check("结算标题为红方获胜", (await local.textContent("#resultTitle")).includes("红方获胜"));
  check("结算副标题写明连成 5 子", (await local.textContent("#resultSubtitle")).includes("连成 5 子"));
  check("获胜连线高亮 5 格", (await local.locator("#stripTrack .mcell.win").count()) === 5);
  check("红方胜场 +1", (await local.textContent("#redScore")).trim() === "1");
  check("结算条「悔棋」按钮已移除", (await local.locator("#resultUndoBtn").count()) === 0);
  check("本地模式结算条不显示「退出」", await local.locator("#resultExitBtn").isHidden());
  check("结算条保留「再来一局」", await local.locator("#resultRestartBtn").isVisible());
  await local.screenshot({ path: "doc/images/game-local.png" });

  await local.click("#resultRestartBtn");
  await local.waitForSelector("#resultCard", { state: "hidden", timeout: 3000 });
  check("本地结算条「再来一局」可开新局", true);

  console.log("联机模式：建房 + 加入 + 落子同步");
  await local.click('#segMode button[data-mode="online"]');
  await local.waitForSelector("#onlineLobby", { state: "visible" });
  await local.waitForFunction(
    (expected) => document.getElementById("onlineBadge").textContent.trim() === `联机在线 ${expected}`,
    onlineAtLocalStart + 1,
    { timeout: 5000 },
  );
  check("切到联机模式后计入联机在线人数 +1", true);
  check("切换联机显示大厅", true);
  check("大厅可选择每步限时", (await local.locator("#segMoveLimit button").count()) === 3);

  // 大厅里可以先选棋盘，创建房间时会带给服务端。
  await local.click('#segBoard button[data-size="5"]');
  await local.waitForFunction(
    () => document.getElementById("boardBadge").textContent.includes("5 × 5 × 5"),
    null,
    { timeout: 3000 },
  );
  await local.click('#segBoard button[data-size="6"]');
  await local.waitForFunction(
    () => document.getElementById("boardBadge").textContent.includes("6 × 6 × 6"),
    null,
    { timeout: 3000 },
  );
  check("联机大厅可预选 6 × 6 × 6", true);

  await local.click("#createRoomBtn");
  await local.waitForSelector("#onlineRoom", { state: "visible" });
  await local.waitForFunction(
    () => /^\d{6}$/.test(document.getElementById("roomCodeText").textContent.trim()),
    null,
    { timeout: 5000 },
  );
  const roomCode = (await local.textContent("#roomCodeText")).trim();
  check("生成 6 位房间号", /^\d{6}$/.test(roomCode), roomCode);
  check("房主是红方", (await local.textContent("#roomRoleText")).includes("红方"));
  check("等待对手加入", (await local.textContent("#roomRoleText")).includes("等待对手加入"));

  const { context: guestCtx, page: guest } = await openPage(browser, "guest");
  await guest.waitForFunction(
    (expected) => document.getElementById("onlineBadge").textContent.trim() === `联机在线 ${expected}`,
    onlineAtLocalStart + 1,
    { timeout: 5000 },
  );
  check("只打开页面的本地/人机访客不计入联机在线人数", true);
  await guest.click('#segMode button[data-mode="online"]');
  await local.waitForFunction(
    (expected) => document.getElementById("onlineBadge").textContent.trim() === `联机在线 ${expected}`,
    onlineAtLocalStart + 2,
    { timeout: 5000 },
  );
  check("第二位玩家切到联机模式后联机在线人数再 +1", true);
  await guest.waitForSelector("#onlineLobby", { state: "visible" });
  await guest.fill("#roomInput", roomCode);
  await guest.click("#joinRoomBtn");
  await guest.waitForSelector("#onlineRoom", { state: "visible" });
  await guest.waitForFunction(
    () => document.getElementById("roomRoleText").textContent.includes("蓝方"),
    null,
    { timeout: 5000 },
  );
  check("第二位玩家以蓝方加入", true);

  await local.waitForFunction(
    () => document.getElementById("roomRoleText").textContent.includes("对局进行中"),
    null,
    { timeout: 5000 },
  );
  check("房主看到对局开始", true);
  check("对局中棋盘模式锁定", (await local.getAttribute("#segBoard", "data-disabled")) === "1");

  await local.waitForTimeout(150);
  check("房间实时显示对手在线", (await local.textContent("#oppStatusText")).includes("在线"));
  check("房间显示每步限时", (await local.textContent("#roomRoleText")).includes("每步 30 秒"));
  check("开局后显示回合倒计时", !(await local.locator("#turnTimer").isHidden()));

  await local.locator("#boardCanvas").focus();
  await local.keyboard.press("Enter");
  await guest.waitForFunction(
    () => document.getElementById("turnName").textContent.includes("你"),
    null,
    { timeout: 5000 },
  );
  check("红方落子同步到蓝方", true);
  check("对手页面出现落子记录", (await guest.locator("#moveLog .mv").count()) === 1);
  check("对手页面小图同步红子", (await guest.locator("#stripTrack .mcell.p1").count()) === 1);

  await guest.locator("#boardCanvas").focus();
  await guest.keyboard.press("Enter");
  await local.waitForFunction(
    () => document.getElementById("turnName").textContent.includes("你"),
    null,
    { timeout: 5000 },
  );
  check("蓝方落子同步回红方", true);
  await local.screenshot({ path: "doc/images/game-online.png" });

  console.log("刷新后自动重连");
  await guest.reload({ waitUntil: "networkidle" });
  await guest.waitForSelector("#onlineRoom", { state: "visible" });
  await guest.waitForFunction(
    (code) => document.getElementById("roomCodeText").textContent.trim() === code,
    roomCode,
    { timeout: 6000 },
  );
  check("刷新后自动回到原房间", true);
  check("重连后仍是蓝方", (await guest.textContent("#roomRoleText")).includes("蓝方"));

  console.log("联机结算：双方弹窗、对等确认、退出");
  // 第一局：红方（房主）在底层 y=0 连下 5 子；蓝方在 F1 列垫子。
  for (let i = 0; i < 5; i += 1) {
    await waitTurn(local, "轮到你");
    await dropBottom(local, i);
    if (i < 4) {
      await waitTurn(guest, "轮到你");
      await dropBottom(guest, 5);
    }
  }
  await local.waitForSelector("#resultCard", { state: "visible", timeout: 8000 });
  await guest.waitForSelector("#resultCard", { state: "visible", timeout: 8000 });
  check("联机终局双方同时弹窗", true);
  check("联机弹窗已无「悔棋」", (await local.locator("#resultUndoBtn").count()) === 0);
  check("联机弹窗出现「退出」", await local.locator("#resultExitBtn").isVisible());
  check("联机结算标题", (await local.textContent("#resultTitle")).includes("你赢了"));

  await local.click("#resultRestartBtn");
  await guest.waitForFunction(
    () => document.getElementById("resultRestartBtn").textContent.includes("对手已同意"),
    null,
    { timeout: 8000 },
  );
  // 两页各自收到 room:state 的先后不保证，房主自己的按钮也等到位再断言。
  await local.waitForFunction(
    () => document.getElementById("resultRestartBtn").textContent.includes("等待对方"),
    null,
    { timeout: 8000 },
  );
  check("房主投票后按钮转为等待", true);

  await guest.click("#resultRestartBtn");
  await local.waitForSelector("#resultCard", { state: "hidden", timeout: 8000 });
  await guest.waitForSelector("#resultCard", { state: "hidden", timeout: 8000 });
  check("双方都确认后才开始新一局", true);
  check("新一局清空记录", (await local.locator("#moveLog .mv").count()) === 0);
  check("新一局交换先手", (await local.textContent("#turnName")).includes("蓝方"));

  // 第二局：蓝方先手连下 5 子，然后房主点「退出」回大厅。
  for (let i = 0; i < 5; i += 1) {
    await waitTurn(guest, "轮到你");
    await dropBottom(guest, 6 + i);
    if (i < 4) {
      await waitTurn(local, "轮到你");
      await dropBottom(local, 11);
    }
  }
  await local.waitForSelector("#resultCard", { state: "visible", timeout: 8000 });
  await local.click("#resultExitBtn");
  await local.waitForSelector("#onlineLobby", { state: "visible", timeout: 5000 });
  check("结算「退出」回到联机大厅", true);
  await guest.waitForFunction(
    () => document.getElementById("roomRoleText").textContent.includes("对手已离开"),
    null,
    { timeout: 8000 },
  );
  check("对手收到「已离开」提示", true);

  console.log("比分隔离：本地局与联机局互不影响");
  await local.click('#segMode button[data-mode="local"]');
  await local.waitForFunction(
    () => document.getElementById("redScore").textContent.trim() === "1",
    null,
    { timeout: 3000 },
  );
  check("切回本地恢复本地比分", true);
  await local.waitForFunction(
    (expected) => document.getElementById("onlineBadge").textContent.trim() === `联机在线 ${expected}`,
    onlineAtLocalStart + 1,
    { timeout: 5000 },
  );
  check("切回本地双人后不再计入联机在线人数", true);

  console.log("人机模式");
  const { context: aiCtx, page: ai } = await openPage(browser, "ai");
  await ai.click('#segMode button[data-mode="ai"]');
  await ai.waitForFunction(
    () => document.getElementById("turnSub").textContent.includes("轮到你"),
    null,
    { timeout: 3000 },
  );
  check("人机模式打开难度选项", (await ai.getAttribute("#segDifficulty", "data-disabled")) === "0");

  await ai.locator("#boardCanvas").focus();
  await ai.keyboard.press("Enter");
  await ai.waitForFunction(
    () => document.getElementById("turnName").textContent.includes("你"),
    null,
    { timeout: 8000 },
  );
  check("电脑应手后回到玩家回合", true);
  check("对局记录包含电脑落子", (await ai.locator("#moveLog .mv").count()) >= 2);

  console.log("窄屏布局");
  const { context: mobileCtx, page: mobile } = await openPage(browser, "mobile", 390, 844);
  const overflow = await mobile.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  check("窄屏没有横向溢出", !overflow);
  check("窄屏显示分层小图", (await mobile.locator("#stripTrack .layer").count()) === 5);
  await mobile.screenshot({ path: "doc/images/game-mobile.png", fullPage: true });

  await mobileCtx.close();
  await aiCtx.close();
  await guestCtx.close();
  await localCtx.close();
} finally {
  await browser.close();
}

if (problems.length > 0) {
  console.log("\n浏览器错误 / 失败请求：");
  for (const problem of problems) console.log("  -", problem);
}

console.log(`\n断言失败：${failures.length}，浏览器问题：${problems.length}`);
process.exit(failures.length === 0 && problems.length === 0 ? 0 : 1);
