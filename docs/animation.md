# Kilonova 双星协同动画

从 Web 侧栏点击「✧ 双星协同动画」打开 [独立页](/film.html)，或在 MCP 面板点击「✧ 双星」。两处共用 9 秒循环。面板重启时展示约 3.2 秒的开场，重启请求照常执行。手动重新打开的弹层会持续播放，直到你关闭它。

## 取景和交互

移动鼠标或拖动可改变视角，点击或轻触会从落点发出共振波。独立页按空格暂停或继续，按 H 显隐刻度和波形，按 R 触发共振，按 S 保存画布 PNG。数字键只跳转，保留当前播放状态。

| 幕 | 时间（秒） | 数字键 | 定格链接 |
| --- | --- | --- | --- |
| inspiral · 双星旋进 | 0 至 3.60 | 1 | [1.8 秒](/film.html?t=1.8&pause=1) |
| chirp · 轨道收紧 | 3.60 至 4.86 | 2 | [4.4 秒](/film.html?t=4.4&pause=1) |
| kilonova · 合并与抛射 | 4.86 至 7.02 | 3 | [5.4 秒](/film.html?t=5.4&pause=1) |
| rebirth · 冷却与再凝聚 | 7.02 至 9 | 4 | [7.8 秒](/film.html?t=7.8&pause=1) |

系统开启减少动态效果时默认停在 1.8 秒，可用 `t` 指定其他时刻。页面隐藏时停止请求动画帧，恢复时沿用原播放位置。

## 渲染与复用

`public/film-engine.js` 内嵌 GLSL ES 3.00。WebGL2 依次绘制双星和体积等离子体、30,000 个实例化四边形粒子、亮部提取、四级双向 Kawase 泛光、水平光斑及最终合成。合成阶段使用 ACES 近似曲线、色散、暗角、抖动和抗锯齿 HUD。轨道角速度按半径的 −3/2 次方加速。末幕沿下一轮轨道提前凝聚，镜头和噪声使用整周期函数。引力偏折、喷流和冷却色温用于视觉表现，参数没有天体物理标定。

优先使用 `EXT_color_buffer_float` 与 `RGBA16F`。缺少扩展时将场景光强按对数编码到 `RGBA8`，单独累加粒子再合成。没有 WebGL2 时使用 Canvas 2D 简化绘制。MCP 由 `src/mcp/server.js` 内联带 `data-kilonova-film` 标记的 CSS 和 JS，不请求外部脚本、纹理或着色器文件。

`KilonovaFilmUI.mount(canvas)` 返回带 `player` 和 `destroy()` 的视图。独立页可读取 `window.kilonovaFilmPlayer.state` 的 `renderer`、`format`、`time`、`paused` 和 `hudVisible`。关闭弹层时释放监听、帧缓冲、纹理、顶点数组和程序，保留原画布供再次打开。

## 导出

```js
const canvas = document.getElementById('film-canvas');
const player = window.kilonovaFilmPlayer;
player.setPaused(true).seek(5.4).setHudVisible(false);
KilonovaFilmUI.downloadPng(canvas);
player.seek(0).setPaused(false);
await KilonovaFilmUI.recordWebm(canvas, 9);
```

PNG 与 WebM 包含画布上的 HUD，标题和关闭按钮属于页面元素。需要带标题时使用页面截图。WebM 依赖浏览器的 `captureStream` 和 `MediaRecorder`，按实时播放状态录制，暂停时录制静帧。

## 验证

用 `npm test` 检查时间边界、暂停恢复、降级、销毁与 MCP 内联。浏览器验证可按上表在 1280 × 720 视口打开四个链接，确认渲染器、控制台和画面，随后检查静帧导出与弹层反复开关。
