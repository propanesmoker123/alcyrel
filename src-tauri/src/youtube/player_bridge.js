(() => {
  if (location.hostname !== 'www.youtube.com' && location.hostname !== 'm.youtube.com') return;
  if (window !== window.top) {
    // On Windows WebView2, initialization scripts always execute inside subframes too.
    // Never run the /watch playback controller inside a guest /embed/ iframe (its default
    // wantPlay=false would fight embed_bridge.html by pausing playback every 220ms).
    // Only hide YouTube's embed chrome overlays so guest mode matches Alcyrel's clean stage.
    if (location.pathname.startsWith('/embed/')) {
      const EMBED_STYLE_ID = 'alcyrel-yt-embed-chrome-style';
      const EMBED_CSS = `
.ytp-chrome-top,
.ytp-gradient-top,
.ytp-chrome-bottom,
.ytp-gradient-bottom,
.ytp-pause-overlay,
.ytp-pause-overlay-container,
.ytp-watermark,
.ytp-endscreen-content,
.html5-endscreen,
.ytp-videowall-still,
.ytp-cued-thumbnail-overlay,
.ytp-cued-thumbnail-overlay-image,
.ytp-title-enable-channel-logo,
.ytp-spinner,
.ytp-bezel,
.ytp-bezel-text-wrapper,
.ytp-doubletap-ui,
.ytp-doubletap-ui-legacy,
.ytp-paid-content-overlay,
.ytp-cards-teaser,
.ytp-cards-button,
.ytp-ce-element,
.ytp-impression-link,
.ytp-suggested-action {
  display: none !important;
  opacity: 0 !important;
  pointer-events: none !important;
}
`;
      const ensureEmbedStyle = () => {
        const root = document.head || document.documentElement;
        if (!root || document.getElementById(EMBED_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = EMBED_STYLE_ID;
        style.textContent = EMBED_CSS;
        root.appendChild(style);
      };
      ensureEmbedStyle();
      document.addEventListener('DOMContentLoaded', ensureEmbedStyle, { once: true });
    }
    return;
  }
  if (window.__alcyrelYtPlayer) return;

  const STYLE_ID = 'alcyrel-yt-stage-style';
  const STAGE_CSS = `
html, body {
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  background: #000 !important;
  width: 100vw !important;
  height: 100vh !important;
  user-select: none !important;
}
/* Strip ancestor transform/contain/padding so #movie_player never gets trapped in a quarter-screen watch box */
ytd-app,
#content,
#page-manager,
ytd-watch-flexy,
#columns,
#primary,
#primary-inner,
#player,
#player-theater-container,
#player-wide-container,
#player-full-bleed-container,
#full-bleed-container,
#player-container-outer,
#player-container-inner,
#player-container,
#ytd-player,
ytd-player,
#container.ytd-player {
  transform: none !important;
  contain: none !important;
  filter: none !important;
  perspective: none !important;
  clip-path: none !important;
  will-change: auto !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  max-width: none !important;
  max-height: none !important;
  min-width: 100vw !important;
  min-height: 100vh !important;
  width: 100vw !important;
  height: 100vh !important;
  background: #000 !important;
  overflow: hidden !important;
}
ytd-masthead,
#masthead-container,
#secondary,
#below,
#chat,
#panels,
#related,
ytd-mini-guide-renderer,
tp-yt-app-drawer,
ytd-popup-container,
tp-yt-paper-dialog,
tp-yt-iron-overlay-backdrop,
ytd-consent-bump-v2-lightbox,
yt-mealbar-promo-renderer,
ytd-enforcement-message-view-model,
.ytp-chrome-top,
.ytp-chrome-bottom,
.ytp-gradient-top,
.ytp-gradient-bottom,
.ytp-ce-element,
.ytp-cards-teaser,
.ytp-cards-button,
.ytp-watermark,
.ytp-pause-overlay,
.ytp-paid-content-overlay,
.ytp-suggested-action,
.ytp-endscreen-content,
.html5-endscreen,
.ytp-autonav-endscreen-upnext-container,
.ytp-spinner,
.ytp-bezel-text-wrapper,
.ytp-bezel,
.ytp-doubletap-ui,
.ytp-doubletap-ui-legacy,
.ytp-iv-video-content,
.ytp-player-content.ytp-iv-player-content,
.ytp-ad-overlay-container,
.ytp-ad-player-overlay-layout,
.ytp-ad-player-overlay-instream-info,
.ytp-ad-survey-player-overlay-instream-info,
.ytp-title-enable-channel-logo,
.ytp-player-content.videowall-endscreen,
.ytp-cued-thumbnail-overlay,
.ytp-cued-thumbnail-overlay-image,
.ytp-videowall-still,
.ytp-miniplayer-scrim,
ytd-miniplayer {
  display: none !important;
  opacity: 0 !important;
  pointer-events: none !important;
}
html:not([data-alcyrel-captions="1"]) .ytp-caption-window-container {
  display: none !important;
  opacity: 0 !important;
}
#movie_player,
.html5-video-player {
  position: fixed !important;
  inset: 0 !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: 100vw !important;
  max-height: 100vh !important;
  min-width: 100vw !important;
  min-height: 100vh !important;
  transform: none !important;
  z-index: 2147483640 !important;
  background: #000 !important;
  overflow: hidden !important;
}
#movie_player .html5-video-container {
  position: fixed !important;
  inset: 0 !important;
  top: 0 !important;
  left: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  transform: none !important;
  background: #000 !important;
}
#movie_player video.html5-main-video,
video.html5-main-video {
  position: fixed !important;
  inset: 0 !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: 100vw !important;
  max-height: 100vh !important;
  transform: none !important;
  object-fit: contain !important;
  background: #000 !important;
}
html[data-alcyrel-fit="cover"] #movie_player video.html5-main-video,
html[data-alcyrel-fit="cover"] video.html5-main-video {
  object-fit: cover !important;
  transform: scale(1.006) !important;
}
`;

  function ensureStyle() {
    const root = document.head || document.documentElement;
    if (!root) return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STAGE_CSS;
    root.appendChild(style);
  }

  let observedVideo = null;
  let videoStyleObs = null;
  let observedContainer = null;
  let containerStyleObs = null;
  let observedFrameVideo = null;
  function desiredFit() {
    return ctrl.zoomFill ? 'cover' : 'contain';
  }
  function desiredVideoCss(fit) {
    const tf = fit === 'cover' ? 'scale(1.006)' : 'none';
    return `position:fixed !important;inset:0 !important;top:0 !important;left:0 !important;width:100vw !important;height:100vh !important;object-fit:${fit} !important;transform:${tf} !important;background:#000 !important;`;
  }
  const CONTAINER_PIN_CSS = 'position:fixed !important;inset:0 !important;top:0 !important;left:0 !important;width:100vw !important;height:100vh !important;transform:none !important;background:#000 !important;';
  function watchVideoFrames(v) {
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return;
    if (!ctrl.requestedVideoId) return;
    if (ctrl.paintedFramesForVideo === ctrl.requestedVideoId && ctrl.paintedFramesCount >= 3) return;
    if (observedFrameVideo === v) return;
    observedFrameVideo = v;
    const onFrame = () => {
      if (observedFrameVideo !== v) return;
      if (!ctrl.requestedVideoId) {
        observedFrameVideo = null;
        return;
      }
      const mp = getMoviePlayer();
      const actualVid = currentVideoId(mp);
      const targetVid = ctrl.requestedVideoId;
      if (
        actualVid &&
        (!targetVid || actualVid === targetVid) &&
        !isAdActive(mp) &&
        v.videoWidth > 0 &&
        v.videoHeight > 0
      ) {
        if (ctrl.paintedFramesForVideo !== actualVid) {
          ctrl.paintedFramesForVideo = actualVid;
          ctrl.paintedFramesCount = 1;
        } else if (ctrl.paintedFramesCount < 10) {
          ctrl.paintedFramesCount += 1;
        }
        if (ctrl.paintedFramesCount <= 3) {
          pinVideoEl(v);
        }
        if (ctrl.paintedFramesCount >= 3) {
          // Frame is ready and pinned: stop 60fps per-frame callbacks until the next video switch.
          observedFrameVideo = null;
          return;
        }
      }
      try {
        v.requestVideoFrameCallback(onFrame);
      } catch {
        observedFrameVideo = null;
      }
    };
    try {
      v.requestVideoFrameCallback(onFrame);
    } catch {
      observedFrameVideo = null;
    }
  }
  function pinVideoEl(v) {
    if (!v) return;
    const fit = desiredFit();
    const want = desiredVideoCss(fit);
    if (v.getAttribute('data-alcyrel-pinned') !== fit || v.style.width !== '100vw' || v.style.height !== '100vh' || v.style.left !== '0px' || v.style.top !== '0px') {
      v.style.cssText = want;
      v.setAttribute('data-alcyrel-pinned', fit);
    }
    const container = v.closest ? v.closest('.html5-video-container') : null;
    if (container && (container.style.width !== '100vw' || container.style.height !== '100vh' || container.style.left !== '0px' || container.style.top !== '0px')) {
      container.style.cssText = CONTAINER_PIN_CSS;
    }
    if (container && observedContainer !== container && typeof MutationObserver !== 'undefined') {
      containerStyleObs?.disconnect();
      observedContainer = container;
      containerStyleObs = new MutationObserver(() => {
        if (observedContainer === container) {
          if (container.style.width !== '100vw' || container.style.height !== '100vh' || container.style.left !== '0px' || container.style.top !== '0px') {
            container.style.cssText = CONTAINER_PIN_CSS;
          }
        }
      });
      containerStyleObs.observe(container, { attributes: true, attributeFilter: ['style'] });
    }
    if (observedVideo !== v && typeof MutationObserver !== 'undefined') {
      videoStyleObs?.disconnect();
      observedVideo = v;
      videoStyleObs = new MutationObserver(() => {
        if (observedVideo === v) {
          const curFit = desiredFit();
          if (v.style.width !== '100vw' || v.style.height !== '100vh' || v.style.left !== '0px' || v.style.top !== '0px') {
            v.style.cssText = desiredVideoCss(curFit);
          }
        }
      });
      videoStyleObs.observe(v, { attributes: true, attributeFilter: ['style'] });
    }
    watchVideoFrames(v);
  }

  ensureStyle();
  document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
  window.addEventListener('resize', () => {
    const mp = getMoviePlayer();
    const v = getVideoEl();
    pinVideoEl(v);
    try { mp && typeof mp.setSize === 'function' && mp.setSize(); } catch { /* ignore */ }
  });

  const BRIDGE_INSTANCE = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const ctrl = {
    configured: false,
    requestedVideoId: '',
    startAt: 0,
    startApplied: false,
    volume: 0.8,
    muted: false,
    rate: 1,
    audioOnly: false,
    preferredQuality: 'auto',
    qualityAppliedFor: '',
    zoomFill: false,
    fullscreen: false,
    captionsOn: false,
    captionLang: '',
    captionsAppliedFor: '',
    wantPlay: false,
    switchStartedAt: 0,
    sawTargetVideo: false,
    frameShownForVideo: '',
    paintedFramesForVideo: '',
    paintedFramesCount: 0,
    reportedEnded: false,
    autoplayBlocked: false,
    lastPlayKickAt: 0,
    lastPointerAt: 0,
    userToggleSeq: 0,
    lastUserToggle: '',
    userFullscreenSeq: 0,
    userEscapeSeq: 0,
    userMuteSeq: 0,
    singleClickTimer: null,
    autonavDisabled: false,
    lastError: '',
    lastErrorStatus: '',
  };

  function getMoviePlayer() {
    const mp = document.getElementById('movie_player');
    return mp && typeof mp.getPlayerState === 'function' ? mp : null;
  }

  function getVideoEl() {
    const mp = document.getElementById('movie_player');
    if (mp) {
      const v = mp.querySelector('video.html5-main-video') || mp.querySelector('video');
      if (v) return v;
    }
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function urlVideoId() {
    try {
      return new URLSearchParams(location.search).get('v') || '';
    } catch {
      return '';
    }
  }

  function currentVideoId(mp) {
    try {
      const d = mp && typeof mp.getVideoData === 'function' ? mp.getVideoData() : null;
      if (d && typeof d.video_id === 'string' && d.video_id) return d.video_id;
    } catch {
      /* ignore */
    }
    return urlVideoId();
  }

  function isAdActive(mp) {
    if (!mp) return false;
    try {
      if (mp.classList && (mp.classList.contains('ad-showing') || mp.classList.contains('ad-interrupting'))) {
        return true;
      }
    } catch {
      /* ignore */
    }
    return Boolean(document.querySelector('.ytp-ad-player-overlay-layout, .ytp-skip-ad-button, .ytp-ad-skip-button'));
  }

  function clampVol(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return ctrl.volume;
    return Math.max(0, Math.min(1, n));
  }

  function clampRate(r) {
    const n = Number(r);
    if (!Number.isFinite(n)) return ctrl.rate;
    return Math.max(0.25, Math.min(2, Math.round(n * 100) / 100));
  }

  function applyDomFlags() {
    const el = document.documentElement;
    if (!el) return;
    el.dataset.alcyrelFit = desiredFit();
    el.dataset.alcyrelCaptions = ctrl.captionsOn ? '1' : '0';
  }

  function applyAudioParams(mp, v, ad) {
    if (ad) {
      if (v && !v.muted) v.muted = true;
      try { mp && mp.mute && mp.mute(); } catch { /* ignore */ }
      return;
    }
    const hasSound = !ctrl.muted && ctrl.volume > 0;
    const volPct = hasSound ? Math.max(1, Math.min(100, Math.round(ctrl.volume * 100))) : 0;
    try {
      if (mp && typeof mp.setVolume === 'function') mp.setVolume(volPct);
      if (mp && typeof mp.mute === 'function' && typeof mp.unMute === 'function') {
        if (!hasSound) mp.mute();
        else mp.unMute();
      }
    } catch {
      /* ignore */
    }
    if (v) {
      try {
        const targetVol = hasSound ? Math.min(1, Math.max(1e-6, ctrl.volume)) : 0;
        if (Math.abs(v.volume - targetVol) > 1e-6) v.volume = targetVol;
        const shouldMute = !hasSound;
        if (v.muted !== shouldMute) v.muted = shouldMute;
        if (Math.abs(v.playbackRate - ctrl.rate) > 0.01) {
          v.defaultPlaybackRate = ctrl.rate;
          v.playbackRate = ctrl.rate;
        }
      } catch {
        /* ignore */
      }
    }
    try {
      if (mp && typeof mp.setPlaybackRate === 'function' && typeof mp.getPlaybackRate === 'function') {
        if (Math.abs(mp.getPlaybackRate() - ctrl.rate) > 0.01) {
          mp.setPlaybackRate(ctrl.rate);
        }
      }
    } catch {
      /* ignore */
    }
  }

  function applyQuality(mp) {
    if (!mp) return;
    const desired = ctrl.audioOnly ? 'tiny' : (ctrl.preferredQuality || 'auto');
    const vid = currentVideoId(mp) || ctrl.requestedVideoId || '';
    const key = `${vid}:${desired}`;
    if (ctrl.qualityAppliedFor === key) return;
    try {
      if (ctrl.audioOnly) {
        if (typeof mp.setPlaybackQualityRange === 'function') mp.setPlaybackQualityRange('tiny', 'small');
        if (typeof mp.setPlaybackQuality === 'function') mp.setPlaybackQuality('tiny');
      } else if (desired === 'auto' || desired === 'default') {
        if (typeof mp.setPlaybackQualityRange === 'function') mp.setPlaybackQualityRange('tiny', 'highres');
        if (typeof mp.setPlaybackQuality === 'function') mp.setPlaybackQuality('default');
      } else {
        if (typeof mp.setPlaybackQualityRange === 'function') mp.setPlaybackQualityRange(desired, desired);
        if (typeof mp.setPlaybackQuality === 'function') mp.setPlaybackQuality(desired);
      }
      ctrl.qualityAppliedFor = key;
    } catch {
      /* ignore */
    }
  }

  function applyCaptions(mp) {
    applyDomFlags();
    if (!mp) return;
    const vid = currentVideoId(mp) || ctrl.requestedVideoId || '';
    const key = `${vid}:${ctrl.captionsOn ? '1' : '0'}:${ctrl.captionLang || ''}`;
    if (ctrl.captionsAppliedFor === key) return;
    try {
      if (ctrl.captionsOn) {
        if (typeof mp.loadModule === 'function') mp.loadModule('captions');
        if (typeof mp.setOption === 'function') {
          const list = typeof mp.getOption === 'function' ? mp.getOption('captions', 'tracklist') : null;
          let track = null;
          if (Array.isArray(list) && list.length > 0) {
            if (ctrl.captionLang) {
              track = list.find((t) => t && t.languageCode === ctrl.captionLang) || null;
            }
            if (!track) track = list[0];
          }
          if (track) {
            mp.setOption('captions', 'track', track);
            ctrl.captionsAppliedFor = key;
          }
        }
      } else if (typeof mp.setOption === 'function') {
        mp.setOption('captions', 'track', {});
        ctrl.captionsAppliedFor = key;
      }
    } catch {
      /* ignore */
    }
  }

  function disableAutonav(mp) {
    if (ctrl.autonavDisabled) return;
    try {
      if (mp && typeof mp.setAutonav === 'function') {
        mp.setAutonav(false);
        ctrl.autonavDisabled = true;
        return;
      }
      const btn = document.querySelector('.ytp-autonav-toggle-button[aria-checked="true"]');
      if (btn && typeof btn.click === 'function') {
        btn.click();
        ctrl.autonavDisabled = true;
      }
    } catch {
      /* ignore */
    }
  }

  function readPlayabilityError(mp) {
    try {
      const resp = mp && typeof mp.getPlayerResponse === 'function' ? mp.getPlayerResponse() : null;
      const ps = resp && resp.playabilityStatus;
      if (ps && typeof ps.status === 'string' && ps.status !== 'OK' && ps.status !== 'LIVE_STREAM_OFFLINE') {
        const reason =
          (typeof ps.reason === 'string' && ps.reason) ||
          (ps.errorScreen &&
            ps.errorScreen.playerErrorMessageRenderer &&
            ps.errorScreen.playerErrorMessageRenderer.reason &&
            (ps.errorScreen.playerErrorMessageRenderer.reason.simpleText ||
              (Array.isArray(ps.errorScreen.playerErrorMessageRenderer.reason.runs) &&
                ps.errorScreen.playerErrorMessageRenderer.reason.runs.map((r) => r.text || '').join('')))) ||
          '';
        return { status: ps.status, reason: String(reason || '').trim() };
      }
    } catch {
      /* ignore */
    }
    const domReason = document.querySelector('.ytp-error-content-wrap-reason');
    if (domReason && domReason.textContent && domReason.textContent.trim()) {
      return { status: 'ERROR', reason: domReason.textContent.trim() };
    }
    return null;
  }

  function triggerPlay(mp, v) {
    const now = Date.now();
    if (now - ctrl.lastPlayKickAt < 350) return;
    ctrl.lastPlayKickAt = now;
    try {
      if (mp && typeof mp.playVideo === 'function') mp.playVideo();
    } catch {
      /* ignore */
    }
    if (v && v.paused) {
      try {
        const p = v.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              ctrl.autoplayBlocked = true;
            }
          });
        }
      } catch {
        /* ignore */
      }
    }
  }

  function tick() {
    ensureStyle();
    applyDomFlags();
    const mp = getMoviePlayer();
    const v = getVideoEl();
    pinVideoEl(v);
    if (!mp) return;

    disableAutonav(mp);

    const actualVid = currentVideoId(mp);
    const targetVid = ctrl.requestedVideoId;
    const matchesTarget = !targetVid || actualVid === targetVid;
    if (targetVid && actualVid === targetVid) {
      ctrl.sawTargetVideo = true;
    }

    const ad = isAdActive(mp);
    applyAudioParams(mp, v, ad);

    if (ad) {
      const skipBtn = document.querySelector(
        '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, button.ytp-ad-skip-button-modern',
      );
      if (skipBtn && typeof skipBtn.click === 'function') {
        try { skipBtn.click(); } catch { /* ignore */ }
      }
      if (v && Number.isFinite(v.duration) && v.duration > 0.5 && v.currentTime < v.duration - 0.25) {
        try { v.currentTime = Math.max(0, v.duration - 0.1); } catch { /* ignore */ }
      }
      return;
    }

    if (!matchesTarget) return;

    applyQuality(mp);
    applyCaptions(mp);

    const pState = typeof mp.getPlayerState === 'function' ? mp.getPlayerState() : -1;

    if (ctrl.startAt > 0.5 && !ctrl.startApplied && (pState === 1 || pState === 2 || pState === 3 || pState === 5)) {
      const cur = typeof mp.getCurrentTime === 'function' ? Number(mp.getCurrentTime()) : 0;
      if (!Number.isFinite(cur) || Math.abs(cur - ctrl.startAt) > 1.5) {
        try { mp.seekTo && mp.seekTo(ctrl.startAt, true); } catch { /* ignore */ }
      }
      ctrl.startApplied = true;
    }

    if (pState === 0 || (v && v.ended)) {
      ctrl.reportedEnded = true;
      ctrl.wantPlay = false;
      try { mp.pauseVideo && mp.pauseVideo(); } catch { /* ignore */ }
      return;
    }

    if (pState === 1) {
      ctrl.autoplayBlocked = false;
      ctrl.lastError = '';
      ctrl.lastErrorStatus = '';
    }

    if (ctrl.wantPlay && !ctrl.reportedEnded && (pState === -1 || pState === 2 || pState === 5)) {
      triggerPlay(mp, v);
    } else if (!ctrl.wantPlay && pState === 1) {
      try { mp.pauseVideo && mp.pauseVideo(); } catch { /* ignore */ }
      if (v && !v.paused) {
        try { v.pause(); } catch { /* ignore */ }
      }
    }

    if (pState !== 1 && Date.now() - ctrl.switchStartedAt > 1500) {
      const err = readPlayabilityError(mp);
      if (err) {
        ctrl.lastError = err.reason || err.status;
        ctrl.lastErrorStatus = err.status;
      }
    }
  }

  let tickTimer = null;
  function startTick() {
    if (tickTimer !== null) return;
    tickTimer = setInterval(tick, 220);
  }
  function stopTick() {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    observedFrameVideo = null;
  }
  startTick();

  // Capture user interactions inside the child WebView2 so Alcyrel owns playback & fullscreen
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  }, true);

  let lastMoveStamp = 0;
  let lastMoveX = -1;
  let lastMoveY = -1;
  document.addEventListener('pointermove', (e) => {
    const x = Number(e.clientX) || 0;
    const y = Number(e.clientY) || 0;
    if (lastMoveX >= 0 && Math.hypot(x - lastMoveX, y - lastMoveY) < 8) return;
    lastMoveX = x;
    lastMoveY = y;
    const now = Date.now();
    if (now - lastMoveStamp >= 150) {
      lastMoveStamp = now;
      ctrl.lastPointerAt = now;
    }
  }, true);

  document.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    const mp = getMoviePlayer();
    if (!mp) return;
    e.preventDefault();
    e.stopPropagation();
    if (ctrl.singleClickTimer) {
      clearTimeout(ctrl.singleClickTimer);
      ctrl.singleClickTimer = null;
    }
    ctrl.singleClickTimer = setTimeout(() => {
      ctrl.singleClickTimer = null;
      const nextPlay = !ctrl.wantPlay;
      ctrl.wantPlay = nextPlay;
      ctrl.reportedEnded = false;
      ctrl.userToggleSeq += 1;
      ctrl.lastUserToggle = nextPlay ? 'play' : 'pause';
      const v = getVideoEl();
      if (nextPlay) triggerPlay(mp, v);
      else {
        try { mp.pauseVideo && mp.pauseVideo(); } catch { /* ignore */ }
        if (v && !v.paused) try { v.pause(); } catch { /* ignore */ }
      }
    }, 260);
  }, true);

  document.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (ctrl.singleClickTimer) {
      clearTimeout(ctrl.singleClickTimer);
      ctrl.singleClickTimer = null;
    }
    ctrl.userFullscreenSeq += 1;
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    const mp = getMoviePlayer();
    const v = getVideoEl();
    if (k === ' ' || k === 'k' || k === 'K' || k === 'л' || k === 'Л') {
      e.preventDefault();
      e.stopPropagation();
      const nextPlay = !ctrl.wantPlay;
      ctrl.wantPlay = nextPlay;
      ctrl.reportedEnded = false;
      ctrl.userToggleSeq += 1;
      ctrl.lastUserToggle = nextPlay ? 'play' : 'pause';
      if (nextPlay) triggerPlay(mp, v);
      else {
        try { mp && mp.pauseVideo && mp.pauseVideo(); } catch { /* ignore */ }
        if (v && !v.paused) try { v.pause(); } catch { /* ignore */ }
      }
    } else if (k === 'f' || k === 'F' || k === 'а' || k === 'А') {
      e.preventDefault();
      e.stopPropagation();
      ctrl.userFullscreenSeq += 1;
    } else if (k === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ctrl.userEscapeSeq += 1;
    } else if (k === 'm' || k === 'M' || k === 'ь' || k === 'Ь') {
      e.preventDefault();
      e.stopPropagation();
      ctrl.muted = !ctrl.muted;
      ctrl.userMuteSeq += 1;
      applyAudioParams(mp, v, isAdActive(mp));
    } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      ctrl.reportedEnded = false;
      if (mp && typeof mp.getCurrentTime === 'function' && typeof mp.seekTo === 'function') {
        const cur = Number(mp.getCurrentTime()) || 0;
        const dur = Number(mp.getDuration && mp.getDuration()) || 0;
        const delta = k === 'ArrowRight' ? 5 : -5;
        const nextPos = Math.max(0, dur > 0 ? Math.min(dur, cur + delta) : cur + delta);
        try { mp.seekTo(nextPos, true); } catch { /* ignore */ }
      }
    }
  }, true);

  window.__alcyrelYtPlayer = {
    configure(opts) {
      if (!opts || typeof opts !== 'object') return 'bad';
      startTick();
      ctrl.configured = true;
      const vid = typeof opts.videoId === 'string' ? opts.videoId.trim() : '';
      const startAt = Number.isFinite(Number(opts.startAt)) ? Math.max(0, Number(opts.startAt)) : 0;
      if (opts.volume !== undefined) ctrl.volume = clampVol(opts.volume);
      if (opts.muted !== undefined) ctrl.muted = Boolean(opts.muted);
      if (opts.rate !== undefined) ctrl.rate = clampRate(opts.rate);
      if (opts.audioOnly !== undefined) {
        const nextAo = Boolean(opts.audioOnly);
        if (nextAo !== ctrl.audioOnly) {
          ctrl.audioOnly = nextAo;
          ctrl.qualityAppliedFor = '';
        }
      }
      if (typeof opts.quality === 'string' && opts.quality) {
        if (opts.quality !== ctrl.preferredQuality) {
          ctrl.preferredQuality = opts.quality;
          ctrl.qualityAppliedFor = '';
        }
      }
      if (opts.zoomFill !== undefined) ctrl.zoomFill = Boolean(opts.zoomFill);
      if (opts.fullscreen !== undefined) ctrl.fullscreen = Boolean(opts.fullscreen);
      if (opts.captionsOn !== undefined) {
        const nextOn = Boolean(opts.captionsOn);
        if (nextOn !== ctrl.captionsOn) {
          ctrl.captionsOn = nextOn;
          ctrl.captionsAppliedFor = '';
        }
      }
      if (typeof opts.captionLang === 'string' && opts.captionLang !== ctrl.captionLang) {
        ctrl.captionLang = opts.captionLang;
        ctrl.captionsAppliedFor = '';
      }
      ctrl.wantPlay = opts.wantPlay !== false;
      ctrl.autoplayBlocked = false;
      ctrl.lastError = '';
      ctrl.lastErrorStatus = '';
      applyDomFlags();

      const mp = getMoviePlayer();
      const v = getVideoEl();

      if (vid) {
        const sameRequested = ctrl.requestedVideoId === vid;
        ctrl.requestedVideoId = vid;
        ctrl.startAt = startAt;
        ctrl.reportedEnded = false;
        const actual = currentVideoId(mp);

        if (mp && typeof mp.loadVideoById === 'function' && actual && actual !== vid) {
          ctrl.switchStartedAt = Date.now();
          ctrl.sawTargetVideo = false;
          ctrl.frameShownForVideo = '';
          ctrl.paintedFramesForVideo = '';
          ctrl.paintedFramesCount = 0;
          ctrl.startApplied = true;
          ctrl.qualityAppliedFor = '';
          ctrl.captionsAppliedFor = '';
          try {
            mp.loadVideoById({ videoId: vid, startSeconds: startAt });
            pinVideoEl(getVideoEl());
            try { mp.setSize && mp.setSize(); } catch { /* ignore */ }
            applyAudioParams(mp, v, false);
            applyQuality(mp);
            applyCaptions(mp);
            if (!ctrl.wantPlay && typeof mp.pauseVideo === 'function') mp.pauseVideo();
            return 'spa';
          } catch {
            return 'nav';
          }
        }

        if (actual === vid) {
          ctrl.sawTargetVideo = true;
          const curTime = mp && typeof mp.getCurrentTime === 'function' ? Number(mp.getCurrentTime()) : 0;
          const curState = mp && typeof mp.getPlayerState === 'function' ? mp.getPlayerState() : -1;
          const needsSeek =
            !sameRequested ||
            startAt > 0.5 ||
            curState === 0 ||
            (Number.isFinite(curTime) && Math.abs(curTime - startAt) > 1.0);
          if (needsSeek) {
            ctrl.startApplied = false;
            if (mp && typeof mp.seekTo === 'function') {
              try {
                mp.seekTo(startAt, true);
                ctrl.startApplied = true;
              } catch { /* ignore */ }
            }
          }
          if (mp) {
            applyAudioParams(mp, v, isAdActive(mp));
            applyQuality(mp);
            applyCaptions(mp);
            if (ctrl.wantPlay) triggerPlay(mp, v);
            else {
              try { mp.pauseVideo && mp.pauseVideo(); } catch { /* ignore */ }
            }
            return 'same';
          }
        } else {
          ctrl.switchStartedAt = Date.now();
          ctrl.sawTargetVideo = false;
          ctrl.frameShownForVideo = '';
          ctrl.paintedFramesForVideo = '';
          ctrl.paintedFramesCount = 0;
          ctrl.startApplied = false;
          observedFrameVideo = null;
          if (v) watchVideoFrames(v);
        }
      }

      if (mp) {
        applyAudioParams(mp, v, isAdActive(mp));
        applyQuality(mp);
        applyCaptions(mp);
        if (ctrl.wantPlay) triggerPlay(mp, v);
      }
      return mp ? 'ok' : 'pending';
    },

    control(action, value) {
      const mp = getMoviePlayer();
      const v = getVideoEl();
      switch (action) {
        case 'play':
          startTick();
          ctrl.wantPlay = true;
          ctrl.reportedEnded = false;
          ctrl.autoplayBlocked = false;
          if (mp) {
            applyAudioParams(mp, v, isAdActive(mp));
            triggerPlay(mp, v);
            return true;
          }
          return false;
        case 'pause':
        case 'stop':
          ctrl.wantPlay = false;
          if (action === 'stop') {
            ctrl.requestedVideoId = '';
            ctrl.frameShownForVideo = '';
            ctrl.paintedFramesForVideo = '';
            ctrl.paintedFramesCount = 0;
            ctrl.reportedEnded = false;
            stopTick();
          }
          if (mp && typeof mp.pauseVideo === 'function') {
            try { mp.pauseVideo(); } catch { /* ignore */ }
          }
          if (v && !v.paused) {
            try { v.pause(); } catch { /* ignore */ }
          }
          return true;
        case 'seek': {
          const sec = Number(value);
          if (!Number.isFinite(sec) || sec < 0) return false;
          ctrl.reportedEnded = false;
          ctrl.startApplied = true;
          if (mp && typeof mp.seekTo === 'function') {
            try {
              mp.seekTo(sec, true);
              if (ctrl.wantPlay) {
                setTimeout(() => {
                  if (ctrl.wantPlay && !ctrl.reportedEnded) {
                    const liveMp = getMoviePlayer();
                    const liveV = getVideoEl();
                    const st = liveMp && typeof liveMp.getPlayerState === 'function' ? liveMp.getPlayerState() : -1;
                    if (st === 2 || st === -1 || st === 5) triggerPlay(liveMp, liveV);
                  }
                }, 80);
              }
              return true;
            } catch { /* ignore */ }
          }
          if (v) {
            try {
              v.currentTime = sec;
              if (ctrl.wantPlay && v.paused) triggerPlay(mp, v);
              return true;
            } catch { /* ignore */ }
          }
          return false;
        }
        case 'volume':
          ctrl.volume = clampVol(value);
          applyAudioParams(mp, v, isAdActive(mp));
          return true;
        case 'mute':
          ctrl.muted = Boolean(value);
          applyAudioParams(mp, v, isAdActive(mp));
          return true;
        case 'rate':
          ctrl.rate = clampRate(value);
          applyAudioParams(mp, v, isAdActive(mp));
          return true;
        case 'quality':
          ctrl.preferredQuality = typeof value === 'string' && value ? value : 'auto';
          ctrl.qualityAppliedFor = '';
          applyQuality(mp);
          return true;
        case 'audioOnly':
          ctrl.audioOnly = Boolean(value);
          ctrl.qualityAppliedFor = '';
          applyQuality(mp);
          return true;
        case 'zoomFill':
          ctrl.zoomFill = Boolean(value);
          applyDomFlags();
          pinVideoEl(v);
          return true;
        case 'fullscreen':
          ctrl.fullscreen = Boolean(value);
          applyDomFlags();
          pinVideoEl(v);
          return true;
        case 'captions':
          if (value && typeof value === 'object') {
            ctrl.captionsOn = Boolean(value.on);
            if (typeof value.lang === 'string') ctrl.captionLang = value.lang;
          } else {
            ctrl.captionsOn = Boolean(value);
          }
          ctrl.captionsAppliedFor = '';
          applyCaptions(mp);
          return true;
        default:
          return false;
      }
    },

    state() {
      const mp = getMoviePlayer();
      const v = getVideoEl();
      const actualVid = currentVideoId(mp);
      const targetVid = ctrl.requestedVideoId;
      const transitioning = Boolean(targetVid && actualVid !== targetVid && !ctrl.sawTargetVideo);
      const ad = isAdActive(mp);

      if (!mp || transitioning) {
        return {
          bridgeInstance: BRIDGE_INSTANCE,
          configured: ctrl.configured,
          ready: false,
          frameReady: false,
          videoId: actualVid || targetVid || '',
          requestedVideoId: targetVid,
          playing: false,
          paused: !ctrl.wantPlay,
          buffering: ctrl.wantPlay,
          ended: false,
          position: ctrl.startAt,
          duration: 0,
          buffered: 0,
          isLive: false,
          quality: '',
          qualities: [],
          captionTracks: [],
          videoWidth: 0,
          videoHeight: 0,
          adPlaying: ad,
          autoplayBlocked: ctrl.autoplayBlocked,
          error: ctrl.lastError,
          errorStatus: ctrl.lastErrorStatus,
          lastPointerAt: ctrl.lastPointerAt,
          userToggleSeq: ctrl.userToggleSeq,
          lastUserToggle: ctrl.lastUserToggle,
          userFullscreenSeq: ctrl.userFullscreenSeq,
          userEscapeSeq: ctrl.userEscapeSeq,
          userMuteSeq: ctrl.userMuteSeq,
        };
      }

      const pState = typeof mp.getPlayerState === 'function' ? mp.getPlayerState() : -1;
      const rawPos = typeof mp.getCurrentTime === 'function' ? Number(mp.getCurrentTime()) : (v ? v.currentTime : 0);
      const rawDur = typeof mp.getDuration === 'function' ? Number(mp.getDuration()) : (v ? v.duration : 0);
      const frac = typeof mp.getVideoLoadedFraction === 'function' ? Number(mp.getVideoLoadedFraction()) : 0;
      const dur = !ad && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
      const pos = !ad && Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : 0;
      const buffered = dur > 0 && Number.isFinite(frac) && frac >= 0 ? Math.min(dur, dur * frac) : 0;
      const vdata = typeof mp.getVideoData === 'function' ? mp.getVideoData() : null;
      const isLive = Boolean(vdata && vdata.isLive);

      let qualities = [];
      let quality = '';
      try {
        if (typeof mp.getAvailableQualityLevels === 'function') {
          const list = mp.getAvailableQualityLevels();
          if (Array.isArray(list)) qualities = list.filter((q) => typeof q === 'string' && q !== 'auto');
        }
        if (typeof mp.getPlaybackQuality === 'function') {
          const q = mp.getPlaybackQuality();
          if (typeof q === 'string') quality = q;
        }
      } catch {
        /* ignore */
      }

      let captionTracks = [];
      try {
        if (typeof mp.getOption === 'function') {
          const tl = mp.getOption('captions', 'tracklist');
          if (Array.isArray(tl)) {
            captionTracks = tl
              .filter((t) => t && typeof t.languageCode === 'string')
              .map((t) => ({
                languageCode: t.languageCode,
                name: String(t.displayName || t.name || t.languageCode),
              }));
          }
        }
      } catch {
        /* ignore */
      }

      const playing = !ad && pState === 1;
      const ended = !ad && (ctrl.reportedEnded || pState === 0 || Boolean(v && v.ended));
      const buffering = ad || (ctrl.wantPlay && !ended && (pState === -1 || pState === 3 || pState === 5));
      const ready = !ad && (pState === 1 || pState === 2 || pState === 3 || pState === 0 || (v ? v.readyState >= 2 : false));
      const vRect = v ? v.getBoundingClientRect() : null;
      const fillsViewport = Boolean(
        vRect &&
          window.innerWidth > 0 &&
          window.innerHeight > 0 &&
          Math.abs(vRect.left) <= 4 &&
          Math.abs(vRect.top) <= 4 &&
          vRect.width >= window.innerWidth * 0.9 &&
          vRect.height >= window.innerHeight * 0.9,
      );
      const switchAge = ctrl.switchStartedAt > 0 ? Date.now() - ctrl.switchStartedAt : 1000;
      const playedPastStart = Boolean(
        v &&
          Number.isFinite(v.currentTime) &&
          v.currentTime > (ctrl.startAt > 0 ? ctrl.startAt : 0) + 0.08 &&
          switchAge >= 220,
      );
      const paintedRealFrame = Boolean(
        (ctrl.paintedFramesForVideo === actualVid && ctrl.paintedFramesCount >= 2) ||
          playedPastStart ||
          (v && v.readyState >= 3 && switchAge >= 450),
      );
      const firstFrameDecoded = Boolean(
        !ad &&
          !transitioning &&
          (!targetVid || actualVid === targetVid) &&
          v &&
          v.readyState >= 2 &&
          v.videoWidth > 0 &&
          v.videoHeight > 0 &&
          fillsViewport &&
          paintedRealFrame &&
          (pState === 1 || pState === 2 || pState === 0),
      );
      if (firstFrameDecoded && actualVid) {
        ctrl.frameShownForVideo = actualVid;
      }
      const frameReady = Boolean(
        !ad &&
          !transitioning &&
          actualVid &&
          (firstFrameDecoded || (ctrl.frameShownForVideo === actualVid && fillsViewport)),
      );

      return {
        bridgeInstance: BRIDGE_INSTANCE,
        configured: ctrl.configured,
        ready,
        frameReady,
        videoId: actualVid,
        requestedVideoId: targetVid,
        playing,
        paused: !playing && !buffering && !ended,
        buffering,
        ended,
        position: pos,
        duration: dur,
        buffered,
        isLive,
        quality,
        qualities,
        captionTracks,
        videoWidth: v && Number.isFinite(v.videoWidth) ? v.videoWidth : 0,
        videoHeight: v && Number.isFinite(v.videoHeight) ? v.videoHeight : 0,
        adPlaying: ad,
        autoplayBlocked: ctrl.autoplayBlocked,
        error: playing ? '' : ctrl.lastError,
        errorStatus: playing ? '' : ctrl.lastErrorStatus,
        lastPointerAt: ctrl.lastPointerAt,
        userToggleSeq: ctrl.userToggleSeq,
        lastUserToggle: ctrl.lastUserToggle,
        userFullscreenSeq: ctrl.userFullscreenSeq,
        userEscapeSeq: ctrl.userEscapeSeq,
        userMuteSeq: ctrl.userMuteSeq,
      };
    },
  };
})();
