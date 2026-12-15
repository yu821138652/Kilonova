(function (root) {
  'use strict';
  const film = root.KilonovaFilm;
  const views = new WeakMap();
  const overlays = new WeakMap();

  function mount(canvas, options = {}) {
    views.get(canvas)?.destroy();
    const host = canvas.closest('[data-film-host]') || canvas.parentElement;
    const player = film.create(canvas, options);
    const events = new AbortController();
    const listen = { passive: true, signal: events.signal };
    function move(event) {
      const rect = canvas.getBoundingClientRect();
      player.setPointer((event.clientX - rect.left) * 2 / rect.width - 1,
        (event.clientY - rect.top) * 2 / rect.height - 1);
    }
    canvas.addEventListener('pointermove', move, listen);
    canvas.addEventListener('pointerleave', () => player.setPointer(0, 0), listen);
    canvas.addEventListener('pointerdown', event => { move(event); player.pulse(); }, listen);
    player.start();
    if (host) host.dataset.filmMounted = 'true';
    const view = {
      player,
      destroy() {
        if (events.signal.aborted) return;
        events.abort();
        player.destroy();
        views.delete(canvas);
        if (host) host.dataset.filmMounted = 'false';
      },
    };
    views.set(canvas, view);
    return view;
  }

  function downloadPng(canvas, filename = 'kilonova-film-frame.png') {
    const link = document.createElement('a');
    link.download = filename;
    link.href = canvas.toDataURL('image/png');
    link.click();
  }

  async function recordWebm(canvas, seconds = film.DURATION, filename = 'kilonova-film.webm') {
    const mimeType = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']
      .find(type => root.MediaRecorder?.isTypeSupported(type));
    if (!canvas.captureStream || !mimeType) throw new Error('当前浏览器不支持 WebM 导出');
    // Keep capture dimensions stable across resize and submit fresh frames
    // even when the WebGL compositor is idle.
    const output = document.createElement('canvas');
    output.width = canvas.width;
    output.height = canvas.height;
    const ctx = output.getContext('2d', { alpha: false });
    const paint = () => ctx.drawImage(canvas, 0, 0, output.width, output.height);
    paint();
    // Finish the initial GPU copy before captureStream takes its first sample.
    ctx.getImageData(0, 0, 1, 1);
    const stream = output.captureStream(30);
    const chunks = [];
    let timer, repaint;
    try {
      const recorder = new root.MediaRecorder(stream, { mimeType });
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      await new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = event => reject(event.error);
        recorder.onstart = () => {
          timer = root.setTimeout(() => recorder.stop(), Math.max(500, seconds * 1000));
        };
        recorder.start();
        paint();
        repaint = root.setInterval(paint, 1000 / 30);
      });
    } finally {
      root.clearTimeout(timer);
      root.clearInterval(repaint);
      stream.getTracks().forEach(track => track.stop());
    }
    if (!chunks.length) throw new Error('WebM 录制未收到画面');
    const blob = new Blob(chunks, { type: 'video/webm' });
    const link = document.createElement('a');
    link.download = filename;
    link.href = URL.createObjectURL(blob);
    link.click();
    root.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return blob;
  }

  function openOverlay(overlay) {
    if (!overlay) return null;
    overlays.get(overlay)?.close();
    overlay.hidden = false;
    const canvas = overlay.querySelector('canvas');
    const instance = canvas ? mount(canvas) : null;
    const events = new AbortController();
    const { signal } = events;
    function close() {
      if (signal.aborted) return;
      events.abort();
      instance?.destroy();
      overlay.hidden = true;
      overlays.delete(overlay);
    }
    overlay.querySelector('[data-film-close]')?.addEventListener('click', close, { signal });
    overlay.addEventListener('click', event => { if (event.target === overlay) close(); }, { signal });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); }, { signal });
    const handle = { instance, close };
    overlays.set(overlay, handle);
    return handle;
  }

  root.KilonovaFilmUI = Object.freeze({ mount, downloadPng, recordWebm, openOverlay });
})(typeof window === 'undefined' ? globalThis : window);
