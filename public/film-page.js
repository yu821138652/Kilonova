(function () {
  'use strict';
  const canvas = document.getElementById('film-canvas');
  const query = new URLSearchParams(location.search);
  const time = query.has('t') ? Number(query.get('t')) : undefined;
  const view = window.KilonovaFilmUI.mount(canvas, {
    time: Number.isFinite(time) ? time : undefined,
    paused: query.get('pause') === '1' ? true : undefined,
  });
  const { player } = view;
  window.kilonovaFilmPlayer = player;
  const keys = [1.8, 4.4, 5.4, 7.8];
  function shortcut(event) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === ' ') player.setPaused(!player.state.paused);
    else if (/^[1-4]$/.test(key)) player.seek(keys[Number(key)-1]);
    else if (key === 'h') player.setHudVisible(!player.state.hudVisible);
    else if (key === 'r') player.pulse();
    else if (key === 's') window.KilonovaFilmUI.downloadPng(canvas);
    else return;
    event.preventDefault();
  }
  window.addEventListener('keydown', shortcut);
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    window.removeEventListener('keydown', shortcut);
    view.destroy();
  });
})();
