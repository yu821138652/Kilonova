import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { APP_RESOURCE_URI, createMcpServer } from '../src/mcp/server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('品牌动画资源包含核心 API 与独立展示入口', async () => {
  const [engine, ui, page, css] = await Promise.all([
    fs.readFile(path.join(root, 'public', 'film-engine.js'), 'utf8'),
    fs.readFile(path.join(root, 'public', 'film-ui.js'), 'utf8'),
    fs.readFile(path.join(root, 'public', 'film.html'), 'utf8'),
    fs.readFile(path.join(root, 'public', 'film.css'), 'utf8'),
  ]);
  assert.match(engine, /frameState/);
  assert.match(engine, /renderFrame/);
  assert.match(engine, /KilonovaFilm/);
  assert.match(ui, /recordWebm/);
  assert.match(page, /data-kilonova-film="js"/);
  assert.doesNotMatch(page, /film-controls/);
  assert.doesNotMatch(page, /导出 WebM 片段/);
  assert.match(page, /KILONOVA · DUAL-STAR FORGE/);
  assert.match(engine, /#version 300 es/);
  assert.match(engine, /drawArraysInstanced\(gl.TRIANGLE_STRIP, 0, 4, 30000\)/);
  assert.doesNotMatch(engine, /gl_PointSize|WEBGL_lose_context|fetch\(/);
  assert.match(engine, /preserveDrawingBuffer: true/);
  assert.match(css, /film-overlay/);
});

test('MCP App 读取时会内联动画 CSS 与 JS', async () => {
  const server = createMcpServer({ dataDir: path.join(root, 'tmp', 'film-test-data') });
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  const html = response.result.contents[0].text;
  assert.doesNotMatch(html, /src="\/film-(engine|ui)\.js"/);
  assert.doesNotMatch(html, /href="\/film\.css"/);
  assert.match(html, /data-kilonova-film-inline="css"/);
  assert.match(html, /data-kilonova-film-inline="js"/);
  assert.match(html, /KILONOVA · DUAL-STAR FORGE/);
  for (const file of ['film-engine.js', 'film-ui.js']) {
    const source = await fs.readFile(path.join(root, 'public', file), 'utf8');
    assert.ok(html.includes(source), file);
  }
  await server.close();
});

const source = await fs.readFile(path.join(root, 'public/film-engine.js'), 'utf8');

function sandbox(reduced = false) {
  const media = new EventTarget();
  media.matches = reduced;
  const document = new EventTarget();
  const frames = new Map();
  let id = 0;
  const window = {
    document,
    matchMedia: () => media,
    requestAnimationFrame(callback) { frames.set(++id, callback); return id; },
    cancelAnimationFrame(index) { frames.delete(index); },
  };
  vm.runInNewContext(source, { window });
  const ctx = {
    createRadialGradient: () => ({ addColorStop() {} }),
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    fillRect() {}, lineTo() {}, beginPath() {}, stroke() {}, ellipse() {}, fill() {},
  };
  const canvas = {
    getContext: kind => kind === '2d' ? ctx : null,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  };
  function tick(time) {
    assert.equal(frames.size, 1);
    const callback = frames.get(id);
    frames.delete(id);
    callback(time);
  }
  return { film: window.KilonovaFilm, canvas, media, document, frames, tick };
}

test('四幕使用左闭右开区间，负时间与自定义时长循环', () => {
  const { film } = sandbox();
  assert.equal(film.DURATION, 9);
  for (const [t, act] of [[0, 'inspiral'], [3.6, 'chirp'], [4.86, 'kilonova'], [7.02, 'rebirth']]) {
    const state = film.frameState(t);
    assert.equal(state.act, act);
    assert.equal(state.mode, act);
    assert.ok(state.progress < 1e-12);
    assert.notEqual(film.frameState(t - .00001).act, act);
    assert.equal(film.frameState(t + 9).act, act);
  }
  assert.deepEqual(film.frameState(0), film.frameState(9));
  assert.deepEqual(film.frameState(-.5), film.frameState(8.5));
  assert.equal(film.frameState(3, 5).act, 'kilonova');
  assert.equal(film.renderFrame(null, 0, 0, 3, { duration: 5 }).act, 'kilonova');
});

test('2D 回退支持暂停、定位、指针阻尼、后台恢复和释放', () => {
  const { film, canvas, document, frames, tick } = sandbox();
  const player = film.create(canvas).start().start();
  assert.equal(player.state.renderer, 'canvas2d');
  player.setPointer(2, -2).pulse();
  tick(0);
  tick(100);
  assert.ok(player.state.pointer.x > 0 && player.state.pointer.x < 1);
  assert.ok(player.state.pulse > 0 && player.state.pulse < 1);
  tick(1500);
  player.setPaused(true).seek(5.4).setHudVisible(false);
  assert.equal(frames.size, 0);
  assert.equal(player.state.hudVisible, false);
  assert.equal(player.render().act, 'kilonova');
  player.setPaused(false);
  tick(2000);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(frames.size, 0);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  tick(62000);
  assert.equal(player.state.time, 5.4);
  player.stop().start();
  player.destroy();
  player.destroy();
  assert.equal(frames.size, 0);
  assert.equal(player.state.destroyed, true);
});

test('减少动态效果时默认静帧，无空转或点击闪光', () => {
  const { film, canvas, media, frames } = sandbox(true);
  const player = film.create(canvas).start().pulse();
  assert.equal(player.state.time, 1.8);
  assert.equal(player.state.paused, true);
  assert.equal(player.state.pulse, 0);
  assert.equal(frames.size, 0);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  assert.equal(frames.size, 1);
  player.destroy();
  assert.equal(frames.size, 0);
});
