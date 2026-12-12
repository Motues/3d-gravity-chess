# 拆分前的单文件版本

`index.html` 是重构前的完整实现：内联 CSS + 一个 IIFE 包住全部逻辑（本地双人 / 人机、比分、悔棋、三维渲染）。

留着它只作为对照参考，**不参与运行**：服务端只托管 `public/`，入口是 `public/index.html` + `public/js/main.mjs`。
