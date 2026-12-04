(() => {
  'use strict';

  const apiMeta = document.querySelector('meta[name="api-base-url"]');
  let API_BASE_URL = (window.APP_CONFIG?.apiBaseUrl || apiMeta?.content || '').trim().replace(/\/+$/, '');
  if (!API_BASE_URL && window.location.protocol === 'file:') {
    API_BASE_URL = 'http://localhost:3000';
  }

  const ALLOWED_YOUTUBE_HOSTS = new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtu.be',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com'
  ]);

  const HIND_FONT_URLS = {
    regular: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/hind/Hind-Regular.ttf',
    bold: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/hind/Hind-Bold.ttf'
  };

  const state = {
    videoInfo: null,
    jobId: null,
    frames: [],
    isExtracting: false,
    analyzeAbortController: null,
    pollTimer: null,
    activePreviewFrameId: null,
    generatedPdf: null,
    fontCache: { regular: null, bold: null }
  };

  const els = {
    themeToggle: document.getElementById('theme-toggle'),
    mobileMenuBtn: document.getElementById('mobile-menu-btn'),
    mobileNav: document.getElementById('mobile-nav'),

    analyzeForm: document.getElementById('analyze-form'),
    urlInput: document.getElementById('youtube-url'),
    urlError: document.getElementById('url-error'),
    urlErrorText: document.getElementById('url-error-text'),
    pasteUrlBtn: document.getElementById('paste-url-btn'),
    clearUrlBtn: document.getElementById('clear-url-btn'),
    analyzeBtn: document.getElementById('analyze-btn'),

    videoPreviewCard: document.getElementById('video-preview-card'),
    videoThumbnail: document.getElementById('video-thumbnail'),
    videoDuration: document.getElementById('video-duration'),
    videoTitle: document.getElementById('video-title'),
    videoChannel: document.getElementById('video-channel'),
    videoExternalLink: document.getElementById('video-external-link'),

    errorBanner: document.getElementById('error-banner'),
    errorBannerTitle: document.getElementById('error-banner-title'),
    errorBannerMsg: document.getElementById('error-banner-msg'),
    dismissErrorBtn: document.getElementById('dismiss-error-btn'),

    extractionMode: document.getElementById('extraction-mode'),
    customIntervalBox: document.getElementById('custom-interval-box'),
    customIntervalSec: document.getElementById('custom-interval-sec'),
    imageQuality: document.getElementById('image-quality'),
    maxFrames: document.getElementById('max-frames'),

    extractionProgressPanel: document.getElementById('extraction-progress-panel'),
    extractionStage: document.getElementById('extraction-stage'),
    extractionPercent: document.getElementById('extraction-percent'),
    extractionProgressTrack: document.getElementById('extraction-progress-track'),
    extractionProgressFill: document.getElementById('extraction-progress-fill'),
    progressCancelBtn: document.getElementById('progress-cancel-btn'),

    gallerySection: document.getElementById('gallery-section'),
    galleryCountSummary: document.getElementById('gallery-count-summary'),
    selectAllBtn: document.getElementById('select-all-btn'),
    deselectAllBtn: document.getElementById('deselect-all-btn'),
    analysisLanguage: document.getElementById('analysis-language'),
    analyzeAllFramesBtn: document.getElementById('analyze-all-frames-btn'),
    galleryGrid: document.getElementById('gallery-grid'),

    pdfContentMode: document.getElementById('pdf-content-mode'),
    pdfOrientation: document.getElementById('pdf-orientation'),
    pdfCustomTitle: document.getElementById('pdf-custom-title'),
    pdfLayout: document.getElementById('pdf-layout'),
    customLayoutBox: document.getElementById('custom-layout-box'),
    pdfCustomPerPage: document.getElementById('pdf-custom-per-page'),
    pdfOptimization: document.getElementById('pdf-optimization'),
    pdfLanguage: document.getElementById('pdf-language'),
    pdfReadyStatus: document.getElementById('pdf-ready-status'),
    generatePdfBtn: document.getElementById('generate-pdf-btn'),
    downloadPdfBtn: document.getElementById('download-pdf-btn'),

    previewModal: document.getElementById('modal-preview'),
    previewModalTitle: document.getElementById('preview-modal-title'),
    previewModalImg: document.getElementById('preview-modal-img'),
    previewTimestampBadge: document.getElementById('preview-timestamp-badge'),
    previewResolutionBadge: document.getElementById('preview-resolution-badge'),
    previewReasonBadge: document.getElementById('preview-reason-badge'),
    editFrameDesc: document.getElementById('edit-frame-desc'),
    editFrameText: document.getElementById('edit-frame-text'),
    editFrameFormula: document.getElementById('edit-frame-formula'),
    editFramePoints: document.getElementById('edit-frame-points'),
    previewAnalyzeBtn: document.getElementById('preview-analyze-btn'),
    previewSaveBtn: document.getElementById('preview-save-btn'),

    modalApiStatus: document.getElementById('modal-api-status'),
    toast: document.getElementById('toast')
  };

  // ---------------------------------------------------------------------------
  // Theme Toggle (System Default + Persistent Override)
  // ---------------------------------------------------------------------------

  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  const darkMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

  function getRenderedTheme() {
    try {
      const saved = localStorage.getItem('color-scheme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {}
    return darkMediaQuery.matches ? 'dark' : 'light';
  }

  els.themeToggle?.addEventListener('click', () => {
    const target = getRenderedTheme() === 'dark' ? 'light' : 'dark';
    const sys = darkMediaQuery.matches ? 'dark' : 'light';
    try {
      if (target === sys) {
        localStorage.removeItem('color-scheme');
        if (colorSchemeMeta) colorSchemeMeta.content = 'light dark';
      } else {
        localStorage.setItem('color-scheme', target);
        if (colorSchemeMeta) colorSchemeMeta.content = target;
      }
    } catch {
      if (colorSchemeMeta) colorSchemeMeta.content = target;
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme' && colorSchemeMeta) {
      colorSchemeMeta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
    }
  });

  // ---------------------------------------------------------------------------
  // Mobile Menu & Dialogs
  // ---------------------------------------------------------------------------

  els.mobileMenuBtn?.addEventListener('click', () => {
    const expanded = els.mobileMenuBtn.getAttribute('aria-expanded') === 'true';
    els.mobileMenuBtn.setAttribute('aria-expanded', String(!expanded));
    els.mobileNav.hidden = expanded;
  });

  els.mobileNav?.querySelectorAll('a').forEach((a) => {
    a.addEventListener('click', () => {
      els.mobileNav.hidden = true;
      els.mobileMenuBtn.setAttribute('aria-expanded', 'false');
    });
  });

  document.querySelectorAll('a[href="#gallery-section"]').forEach((link) => {
    link.addEventListener('click', (e) => {
      if (els.gallerySection?.hidden) {
        e.preventDefault();
        showToast('Paste a YouTube link and click Extract Screenshots first.');
        els.urlInput?.focus();
      }
    });
  });

  document.querySelectorAll('[data-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const d = document.getElementById(btn.dataset.modal);
      if (d?.showModal) {
        d.showModal();
        if (d.id === 'modal-contact') checkBackendHealth();
      }
    });
  });

  document.querySelectorAll('dialog.app-dialog').forEach((dialog) => {
    dialog.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => dialog.close());
    });
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', (e) => {
        if (e.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        const inside = r.top <= e.clientY && e.clientY <= r.top + r.height && r.left <= e.clientX && e.clientX <= r.left + r.width;
        if (!inside) dialog.close();
      });
    }
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTimestamp(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 3200);
  }

  function showError(title, message) {
    els.errorBannerTitle.textContent = title;
    els.errorBannerMsg.textContent = message;
    els.errorBanner.hidden = false;
  }

  function hideError() {
    els.errorBanner.hidden = true;
  }

  els.dismissErrorBtn?.addEventListener('click', hideError);

  function apiUrl(path) {
    return `${API_BASE_URL}${path}`;
  }

  async function apiJson(path, options = {}) {
    const resp = await fetch(apiUrl(path), {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const err = new Error(data?.error?.message || `Server returned HTTP ${resp.status}`);
      err.code = data?.error?.code || `HTTP_${resp.status}`;
      throw err;
    }
    return data;
  }

  async function checkBackendHealth() {
    try {
      const h = await apiJson('/api/health');
      const captureLabel = h.browserCaptureAvailable ? 'Browser capture ready' : 'Browser missing (set CHROME_PATH / Docker)';
      els.modalApiStatus.textContent = `Online · ${captureLabel} · Local OCR (${h.ocrEngine || 'tesseract.js'}) · 0% AI API`;
    } catch {
      els.modalApiStatus.textContent = 'Backend unreachable.';
    }
  }

  function extractYouTubeVideoId(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    let parsed;
    try {
      parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      return null;
    }
    if (!ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    let id = null;
    if (parsed.hostname.includes('youtu.be')) {
      id = parsed.pathname.split('/').filter(Boolean)[0] || null;
    } else if (parsed.pathname === '/watch') {
      id = parsed.searchParams.get('v');
    } else {
      const m = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
      id = m ? m[1] : parsed.searchParams.get('v');
    }
    return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
  }

  function validateUrlField({ showImmediately = false } = {}) {
    const val = els.urlInput.value.trim();
    if (!val) {
      els.urlInput.setCustomValidity('Please enter a YouTube URL.');
      els.urlErrorText.textContent = 'Please paste a YouTube video URL.';
    } else if (!extractYouTubeVideoId(val)) {
      els.urlInput.setCustomValidity('Invalid YouTube URL.');
      els.urlErrorText.textContent = 'Enter a valid YouTube link (youtube.com/watch?v=... or youtu.be/...).';
    } else {
      els.urlInput.setCustomValidity('');
    }
    const invalid = showImmediately ? !els.urlInput.validity.valid : els.urlInput.matches?.(':user-invalid');
    els.urlInput.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    els.urlError.classList.toggle('is-visible', Boolean(invalid));
    if (showImmediately) {
      els.urlInput.classList.toggle('user-invalid-fallback', !els.urlInput.validity.valid);
      els.urlInput.classList.toggle('user-valid-fallback', els.urlInput.validity.valid);
    }
    return els.urlInput.validity.valid;
  }

  // ---------------------------------------------------------------------------
  // Step 1: Analyze YouTube URL
  // ---------------------------------------------------------------------------

  els.urlInput.addEventListener('input', () => {
    els.clearUrlBtn.hidden = els.urlInput.value.trim().length === 0;
    validateUrlField();
  });

  els.pasteUrlBtn?.addEventListener('click', async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        els.urlInput.value = clip.trim();
        els.clearUrlBtn.hidden = false;
        validateUrlField({ showImmediately: true });
      }
    } catch {
      showToast('Clipboard denied. Paste manually with Ctrl+V / Cmd+V.');
    }
  });

  els.clearUrlBtn?.addEventListener('click', () => {
    els.urlInput.value = '';
    els.clearUrlBtn.hidden = true;
    els.urlInput.classList.remove('user-invalid-fallback', 'user-valid-fallback');
    els.urlError.classList.remove('is-visible');
    els.urlInput.setCustomValidity('');
  });

  els.analyzeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isExtracting) return;
    if (!validateUrlField({ showImmediately: true })) {
      els.urlInput.focus();
      return;
    }

    hideError();
    els.analyzeBtn.disabled = true;
    els.analyzeBtn.classList.add('is-loading');

    const rawUrl = els.urlInput.value.trim();
    const opts = getExtractionOptions();

    try {
      // 1-click automated extraction: fetches metadata & launches headless Chrome pure <video> capture
      state.isExtracting = true;
      state.jobId = null;
      state.analyzeAbortController = new AbortController();
      updateExtractionProgress(5, 'Fetching video details & starting automated video capture...');

      const resp = await apiJson('/api/extract-youtube', {
        method: 'POST',
        signal: state.analyzeAbortController.signal,
        body: JSON.stringify({
          url: rawUrl,
          mode: opts.mode,
          intervalSeconds: opts.intervalSeconds,
          quality: opts.quality,
          maxFrames: opts.maxFrames
        })
      });
      state.analyzeAbortController = null;

      const video = resp.video;
      state.videoInfo = video;
      els.videoThumbnail.src = video.thumbnail;
      els.videoDuration.textContent = video.durationFormatted || 'Unavailable';
      els.videoTitle.textContent = video.title;
      els.videoChannel.textContent = video.channel;
      els.videoExternalLink.href = video.url;
      els.videoPreviewCard.hidden = false;

      if (!els.pdfCustomTitle.value.trim()) {
        els.pdfCustomTitle.value = video.title;
      }

      state.jobId = resp.jobId;
      pollExtractionJob(resp.jobId, true);
    } catch (err) {
      state.analyzeAbortController = null;
      state.isExtracting = false;
      els.extractionProgressPanel.hidden = true;
      if (err?.name === 'AbortError') {
        showToast('Extraction cancelled.');
      } else {
        showError('Video Extraction Failed', err.message || 'Unable to analyze YouTube URL.');
      }
    } finally {
      els.analyzeBtn.disabled = false;
      els.analyzeBtn.classList.remove('is-loading');
    }
  });

  // ---------------------------------------------------------------------------
  // Step 2: Automated Capture Options & Progress Tracking
  // ---------------------------------------------------------------------------

  els.extractionMode.addEventListener('change', () => {
    els.customIntervalBox.hidden = els.extractionMode.value !== 'custom';
  });

  els.pdfLayout.addEventListener('change', () => {
    els.customLayoutBox.hidden = els.pdfLayout.value !== 'custom';
    invalidateGeneratedPdf();
  });

  [els.pdfContentMode, els.pdfOrientation, els.pdfCustomPerPage, els.pdfOptimization, els.pdfLanguage, els.pdfCustomTitle].forEach((el) => {
    el?.addEventListener('change', invalidateGeneratedPdf);
    el?.addEventListener('input', invalidateGeneratedPdf);
  });

  function getExtractionOptions() {
    const modeVal = els.extractionMode.value;
    const isScene = modeVal === 'scene_ai';
    const intervalSeconds =
      modeVal === 'custom'
        ? Math.max(2, Math.min(600, Number(els.customIntervalSec.value) || 15))
        : isScene
        ? 1
        : Number(modeVal) || 10;

    const maxFramesRaw = Number(els.maxFrames.value);
    return {
      mode: isScene ? 'scene_ai' : 'interval',
      intervalSeconds,
      quality: els.imageQuality.value,
      maxFrames: Number.isFinite(maxFramesRaw) && maxFramesRaw >= 0 ? maxFramesRaw : 0
    };
  }

  function updateExtractionProgress(percent, stageText) {
    const p = Math.max(0, Math.min(100, Math.round(percent)));
    els.extractionProgressPanel.hidden = false;
    els.extractionPercent.textContent = `${p}%`;
    els.extractionProgressFill.style.width = `${p}%`;
    els.extractionProgressTrack.setAttribute('aria-valuenow', String(p));
    els.extractionStage.textContent = stageText;
  }

  function resetExtractionUi() {
    state.isExtracting = false;
    state.analyzeAbortController = null;
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function pollExtractionJob(jobId, directProgress = false) {
    clearInterval(state.pollTimer);
    let pollFailures = 0;

    state.pollTimer = setInterval(async () => {
      if (state.jobId !== jobId) {
        clearInterval(state.pollTimer);
        return;
      }
      try {
        const job = await apiJson(`/api/jobs/${jobId}`);
        pollFailures = 0;
        const uiPct = directProgress
          ? Math.round(job.progress || 0)
          : 25 + Math.round((job.progress || 0) * 0.75);
        updateExtractionProgress(uiPct, job.stage || 'Processing...');

        if (job.status === 'completed') {
          clearInterval(state.pollTimer);
          resetExtractionUi();
          setTimeout(() => {
            els.extractionProgressPanel.hidden = true;
          }, 600);

          if (job.videoInfo) {
            state.videoInfo = { ...(state.videoInfo || {}), ...job.videoInfo };
            if (job.videoInfo.durationFormatted && els.videoDuration) {
              els.videoDuration.textContent = job.videoInfo.durationFormatted;
            }
            if (!els.pdfCustomTitle.value.trim() && state.videoInfo.title) {
              els.pdfCustomTitle.value = state.videoInfo.title;
            }
          }
          loadExtractedFrames(job.frames);
          showToast(`Captured ${job.frames.length} pure video screenshots.`);
        } else if (job.status === 'cancelled') {
          clearInterval(state.pollTimer);
          resetExtractionUi();
          els.extractionProgressPanel.hidden = true;
          showToast('Frame extraction cancelled.');
        } else if (job.status === 'error') {
          clearInterval(state.pollTimer);
          resetExtractionUi();
          els.extractionProgressPanel.hidden = true;
          showError('Extraction Error', job.error || 'Failed to capture frames from video.');
        }
      } catch (err) {
        pollFailures += 1;
        if (err.code !== 'HTTP_404' && err.code !== 'JOB_NOT_FOUND' && pollFailures < 3) {
          return;
        }
        clearInterval(state.pollTimer);
        resetExtractionUi();
        els.extractionProgressPanel.hidden = true;
        showError('Status Polling Failed', err.message);
      }
    }, 1100);
  }

  async function cancelActiveExtraction() {
    if (state.analyzeAbortController) {
      state.analyzeAbortController.abort();
      resetExtractionUi();
      els.extractionProgressPanel.hidden = true;
      return;
    }
    if (state.jobId && state.isExtracting) {
      const activeId = state.jobId;
      state.jobId = null;
      try {
        await apiJson(`/api/jobs/${activeId}/cancel`, { method: 'POST' });
      } catch {}
      resetExtractionUi();
      els.extractionProgressPanel.hidden = true;
      showToast('Extraction cancelled.');
    }
  }

  els.progressCancelBtn?.addEventListener('click', cancelActiveExtraction);

  // ---------------------------------------------------------------------------
  // Step 3: Gallery Rendering, Selection, Reordering, Delete, AI/OCR Analysis
  // ---------------------------------------------------------------------------

  function loadExtractedFrames(frames) {
    state.frames = frames.map((f, i) => ({ ...f, index: i + 1, selected: f.selected !== false }));
    invalidateGeneratedPdf();
    els.gallerySection.hidden = false;
    renderGallery();
    els.gallerySection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function updateGallerySummary() {
    const selected = state.frames.filter((f) => f.selected).length;
    els.galleryCountSummary.textContent = `${selected} of ${state.frames.length} screenshots selected for PDF`;
    els.generatePdfBtn.disabled = selected === 0;
  }

  function renderGallery() {
    updateGallerySummary();
    els.galleryGrid.innerHTML = state.frames
      .map((frame, idx) => {
        const imgSrc = apiUrl(frame.url);
        const analysis = frame.analysis;
        const analysisHtml = analysis
          ? `
            <p><strong>Description:</strong> ${escapeHtml(analysis.description)}</p>
            <p><strong>Visible Text:</strong> ${escapeHtml(analysis.visibleText).slice(0, 140)}${
              analysis.visibleText.length > 140 ? '...' : ''
            }</p>
            ${
              analysis.formulaOrDiagram
                ? `<p><strong>Formulas / Diagrams:</strong> ${escapeHtml(analysis.formulaOrDiagram).slice(0, 110)}</p>`
                : ''
            }
          `
          : `<p>Not analyzed yet. Click <strong>Analyze</strong> below or <strong>Analyze Selected Frames</strong> above.</p>`;

        return `
          <article class="frame-card ${frame.selected ? 'is-selected' : ''}" data-frame-id="${frame.id}">
            <div class="frame-media" data-preview-id="${frame.id}">
              <img src="${escapeHtml(imgSrc)}" alt="Video screenshot #${idx + 1} at ${escapeHtml(
          frame.timestampFormatted
        )}" loading="lazy">
              <span class="frame-num-badge">#${idx + 1}</span>
              <label class="frame-select-label" onclick="event.stopPropagation()">
                <input type="checkbox" class="frame-checkbox" data-toggle-id="${frame.id}" ${
          frame.selected ? 'checked' : ''
        }>
                <span>Include</span>
              </label>
            </div>

            <div class="frame-card-body">
              <div class="frame-meta-bar">
                <span class="timestamp-pill">${escapeHtml(frame.timestampFormatted)}</span>
                <span>${frame.width}×${frame.height} · ${escapeHtml(frame.reason)}</span>
              </div>

              <div class="frame-analysis-box">${analysisHtml}</div>

              <div class="frame-actions-bar">
                <div class="frame-action-group">
                  <button type="button" class="mini-btn" data-move-left="${idx}" ${
          idx === 0 ? 'disabled' : ''
        } title="Move earlier">&larr;</button>
                  <button type="button" class="mini-btn" data-move-right="${idx}" ${
          idx === state.frames.length - 1 ? 'disabled' : ''
        } title="Move later">&rarr;</button>
                  <button type="button" class="mini-btn" data-preview-btn="${frame.id}">Preview</button>
                </div>

                <div class="frame-action-group">
                  <button type="button" class="mini-btn" data-analyze-one="${frame.id}">Analyze</button>
                  <button type="button" class="mini-btn" data-download-one="${frame.id}" title="Download image">Save</button>
                  <button type="button" class="mini-btn mini-btn--danger" data-delete-id="${frame.id}" title="Delete screenshot">Del</button>
                </div>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    bindGalleryCardEvents();
  }

  function bindGalleryCardEvents() {
    els.galleryGrid.querySelectorAll('.frame-checkbox').forEach((cb) => {
      cb.addEventListener('change', () => {
        const f = state.frames.find((item) => item.id === cb.dataset.toggleId);
        if (f) {
          f.selected = cb.checked;
          invalidateGeneratedPdf();
          renderGallery();
        }
      });
    });

    els.galleryGrid.querySelectorAll('[data-move-left]').forEach((btn) => {
      btn.addEventListener('click', () => moveFrame(Number(btn.dataset.moveLeft), -1));
    });

    els.galleryGrid.querySelectorAll('[data-move-right]').forEach((btn) => {
      btn.addEventListener('click', () => moveFrame(Number(btn.dataset.moveRight), 1));
    });

    els.galleryGrid.querySelectorAll('[data-delete-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.frames = state.frames
          .filter((f) => f.id !== btn.dataset.deleteId)
          .map((f, i) => ({ ...f, index: i + 1 }));
        invalidateGeneratedPdf();
        renderGallery();
      });
    });

    els.galleryGrid.querySelectorAll('[data-download-one]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const frame = state.frames.find((f) => f.id === btn.dataset.downloadOne);
        if (!frame) return;
        try {
          const resp = await fetch(apiUrl(frame.url));
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `screenshot-${frame.index}-${frame.timestampFormatted.replace(/:/g, '-')}.${
            frame.mimeType === 'image/png' ? 'png' : 'jpg'
          }`;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
        } catch (err) {
          showError('Download Failed', err?.message || 'Unable to save screenshot.');
        }
      });
    });

    els.galleryGrid.querySelectorAll('[data-preview-id], [data-preview-btn]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.dataset.previewId || el.dataset.previewBtn;
        openFramePreviewModal(id);
      });
    });

    els.galleryGrid.querySelectorAll('[data-analyze-one]').forEach((btn) => {
      btn.addEventListener('click', () => analyzeFrames([btn.dataset.analyzeOne]));
    });
  }

  function moveFrame(idx, delta) {
    const target = idx + delta;
    if (target < 0 || target >= state.frames.length) return;
    const copy = [...state.frames];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    state.frames = copy.map((f, i) => ({ ...f, index: i + 1 }));
    invalidateGeneratedPdf();
    renderGallery();
  }

  els.selectAllBtn?.addEventListener('click', () => {
    state.frames.forEach((f) => {
      f.selected = true;
    });
    invalidateGeneratedPdf();
    renderGallery();
  });

  els.deselectAllBtn?.addEventListener('click', () => {
    state.frames.forEach((f) => {
      f.selected = false;
    });
    invalidateGeneratedPdf();
    renderGallery();
  });

  async function analyzeFrames(frameIds) {
    if (!state.jobId || !frameIds.length) return;
    els.analyzeAllFramesBtn.disabled = true;
    els.analyzeAllFramesBtn.classList.add('is-loading');
    if (els.previewAnalyzeBtn) els.previewAnalyzeBtn.disabled = true;

    try {
      showToast(`Analyzing ${frameIds.length} frame${frameIds.length > 1 ? 's' : ''}...`);
      const resp = await apiJson(`/api/jobs/${state.jobId}/analyze-frames`, {
        method: 'POST',
        body: JSON.stringify({
          frameIds,
          language: els.analysisLanguage.value
        })
      });

      const byId = new Map(resp.frames.map((f) => [f.id, f.analysis]));
      state.frames = state.frames.map((f) => ({
        ...f,
        analysis: byId.get(f.id) || f.analysis
      }));

      invalidateGeneratedPdf();
      renderGallery();
      if (state.activePreviewFrameId && els.previewModal.open) {
        populatePreviewModal(state.activePreviewFrameId);
      }
      showToast('Frame analysis complete.');
    } catch (err) {
      showError('Analysis Error', err.message);
    } finally {
      els.analyzeAllFramesBtn.disabled = false;
      els.analyzeAllFramesBtn.classList.remove('is-loading');
      if (els.previewAnalyzeBtn) els.previewAnalyzeBtn.disabled = false;
    }
  }

  els.analyzeAllFramesBtn?.addEventListener('click', () => {
    const ids = state.frames.filter((f) => f.selected).map((f) => f.id);
    if (!ids.length) {
      showToast('Select at least one screenshot first.');
      return;
    }
    analyzeFrames(ids);
  });

  // ---------------------------------------------------------------------------
  // Preview & Editor Lightbox Modal
  // ---------------------------------------------------------------------------

  function populatePreviewModal(frameId) {
    const frame = state.frames.find((f) => f.id === frameId);
    if (!frame) return;
    state.activePreviewFrameId = frameId;

    els.previewModalTitle.textContent = `Screenshot #${frame.index}`;
    els.previewModalImg.src = apiUrl(frame.url);
    els.previewTimestampBadge.textContent = frame.timestampFormatted;
    els.previewResolutionBadge.textContent = `${frame.width}×${frame.height}`;
    els.previewReasonBadge.textContent = frame.reason;

    const a = frame.analysis || {};
    els.editFrameDesc.value = a.description || '';
    els.editFrameText.value = a.visibleText || '';
    els.editFrameFormula.value = a.formulaOrDiagram || '';
    els.editFramePoints.value = Array.isArray(a.keyPoints) ? a.keyPoints.join('\n') : '';
  }

  function openFramePreviewModal(frameId) {
    populatePreviewModal(frameId);
    els.previewModal.showModal();
  }

  els.previewAnalyzeBtn?.addEventListener('click', () => {
    if (state.activePreviewFrameId) {
      analyzeFrames([state.activePreviewFrameId]);
    }
  });

  els.previewSaveBtn?.addEventListener('click', () => {
    const frame = state.frames.find((f) => f.id === state.activePreviewFrameId);
    if (!frame) return;
    frame.analysis = {
      ...(frame.analysis || {}),
      description: els.editFrameDesc.value.trim(),
      visibleText: els.editFrameText.value.trim(),
      formulaOrDiagram: els.editFrameFormula.value.trim(),
      keyPoints: els.editFramePoints.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    };
    invalidateGeneratedPdf();
    renderGallery();
    els.previewModal.close();
    showToast('Screenshot notes updated.');
  });

  // ---------------------------------------------------------------------------
  // Step 4: Professional Visual A4 PDF Builder (jsPDF + AutoTable + Unicode Hindi)
  // ---------------------------------------------------------------------------

  function invalidateGeneratedPdf() {
    state.generatedPdf = null;
    els.downloadPdfBtn.disabled = true;
    els.pdfReadyStatus.innerHTML =
      'Select frames above and click <strong>Generate PDF</strong> to compile your A4 document.';
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function loadUnicodeHindiFonts(doc) {
    if (!state.fontCache.regular) {
      const [r1, r2] = await Promise.all([
        fetch(HIND_FONT_URLS.regular),
        fetch(HIND_FONT_URLS.bold)
      ]);
      if (!r1.ok || !r2.ok) throw new Error('Unable to load Hindi Unicode fonts for PDF.');
      const [b1, b2] = await Promise.all([r1.arrayBuffer(), r2.arrayBuffer()]);
      state.fontCache.regular = arrayBufferToBase64(b1);
      state.fontCache.bold = arrayBufferToBase64(b2);
    }
    doc.addFileToVFS('Hind-Regular.ttf', state.fontCache.regular);
    doc.addFont('Hind-Regular.ttf', 'Hind', 'normal');
    doc.addFileToVFS('Hind-Bold.ttf', state.fontCache.bold);
    doc.addFont('Hind-Bold.ttf', 'Hind', 'bold');
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
      img.src = src;
    });
  }

  /**
   * Fetches and optimizes an image onto canvas according to PDF optimization level while preserving aspect ratio.
   */
  async function prepareImageForPdf(src, optimization) {
    let img;
    let objectUrl = null;
    try {
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`Image HTTP ${resp.status}`);
      const blob = await resp.blob();
      objectUrl = URL.createObjectURL(blob);
      img = await loadImageElement(objectUrl);
    } catch {
      img = await loadImageElement(src);
    }

    try {
      const presets = {
        high: { maxDim: 1600, quality: 0.92 },
        balanced: { maxDim: 1280, quality: 0.82 },
        compact: { maxDim: 920, quality: 0.65 }
      };
      const cfg = presets[optimization] || presets.balanced;

      const origW = img.naturalWidth || 1280;
      const origH = img.naturalHeight || 720;
      const scale = Math.min(1, cfg.maxDim / Math.max(origW, origH));
      const targetW = Math.max(1, Math.round(origW * scale));
      const targetH = Math.max(1, Math.round(origH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, targetW, targetH);

      return {
        dataUrl: canvas.toDataURL('image/jpeg', cfg.quality),
        width: origW,
        height: origH
      };
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }

  function cleanPdfStr(text, unicodeFont) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (unicodeFont) return s;
    return s
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/\u2192/g, '->')
      .replace(/[^\x20-\xFF]/g, '');
  }

  els.generatePdfBtn?.addEventListener('click', async () => {
    const selectedFrames = state.frames.filter((f) => f.selected);
    if (selectedFrames.length === 0) {
      showToast('Please select at least one screenshot to generate a PDF.');
      return;
    }
    if (!window.jspdf?.jsPDF) {
      showToast('jsPDF library is still loading. Please try again.');
      return;
    }

    els.generatePdfBtn.disabled = true;
    els.generatePdfBtn.classList.add('is-loading');

    try {
      const { jsPDF } = window.jspdf;
      const contentMode = els.pdfContentMode?.value || 'images_only';
      const orientSetting = els.pdfOrientation?.value || 'auto';
      const pdfTitle = els.pdfCustomTitle.value.trim() || state.videoInfo?.title || 'Video Screenshots';
      const pdfLang = els.pdfLanguage.value;
      const optLevel = els.pdfOptimization.value;
      const layoutMode = els.pdfLayout.value;
      const perPage =
        layoutMode === 'custom' ? Number(els.pdfCustomPerPage.value) || 4 : Number(layoutMode) || 1;

      const orientation =
        contentMode === 'with_notes'
          ? orientSetting === 'landscape'
            ? 'landscape'
            : 'portrait'
          : orientSetting === 'auto'
          ? perPage === 1
            ? 'landscape'
            : 'portrait'
          : orientSetting;

      const doc = new jsPDF({ orientation, unit: 'mm', format: 'a4' });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();

      // Preload & optimize all selected screenshots
      const preparedFrames = [];
      for (const frame of selectedFrames) {
        const imgAsset = await prepareImageForPdf(apiUrl(frame.url), optLevel);
        preparedFrames.push({ frame, imgAsset });
      }

      if (contentMode === 'images_only') {
        // -----------------------------------------------------------------
        // PURE IMAGES-ONLY PDF (Screenshots + clean bottom page numbers)
        // -----------------------------------------------------------------
        const margin = 8;
        const bottomMargin = 13;
        const gap = 5;
        const cols = orientation === 'landscape'
          ? perPage === 1 ? 1 : perPage <= 2 ? 2 : perPage <= 4 ? 2 : 3
          : perPage >= 3 ? 2 : 1;
        const rows = Math.ceil(perPage / cols);
        const availW = pageW - margin * 2;
        const availH = pageH - margin - bottomMargin;
        const cellW = (availW - gap * (cols - 1)) / cols;
        const cellH = (availH - gap * (rows - 1)) / rows;

        for (let i = 0; i < preparedFrames.length; i += perPage) {
          if (i > 0) doc.addPage();
          const slice = preparedFrames.slice(i, i + perPage);

          for (let slot = 0; slot < slice.length; slot++) {
            const { imgAsset } = slice[slot];
            const colIdx = slot % cols;
            const rowIdx = Math.floor(slot / cols);
            const cellX = margin + colIdx * (cellW + gap);
            const cellY = margin + rowIdx * (cellH + gap);

            // Preserve original aspect ratio & center inside cell
            const aspect = imgAsset.width / imgAsset.height;
            let drawW = cellW;
            let drawH = drawW / aspect;
            if (drawH > cellH) {
              drawH = cellH;
              drawW = drawH * aspect;
            }
            const imgX = cellX + (cellW - drawW) / 2;
            const imgY = cellY + (cellH - drawH) / 2;

            doc.addImage(imgAsset.dataUrl, 'JPEG', imgX, imgY, drawW, drawH);
          }
        }

        const totalImgPages = doc.getNumberOfPages();
        for (let p = 1; p <= totalImgPages; p++) {
          doc.setPage(p);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(8.5);
          doc.setTextColor(95, 102, 118);
          doc.text(`Page ${p} of ${totalImgPages}`, pageW / 2, pageH - 5.5, { align: 'center' });
        }
      } else {
        // -----------------------------------------------------------------
        // VISUAL STUDY NOTES MODE (Cover Page + TOC + Screenshots + Notes)
        // -----------------------------------------------------------------
        const hasDevanagari = /[\u0900-\u097F]/.test(
          pdfTitle + JSON.stringify(selectedFrames.map((f) => f.analysis || {}))
        );
        const useHindiFont = pdfLang === 'hi' || hasDevanagari;

        if (useHindiFont) {
          showToast('Embedding Hindi Unicode fonts...');
          await loadUnicodeHindiFonts(doc);
        }

        const fontName = useHindiFont ? 'Hind' : 'helvetica';
        const clean = (t) => cleanPdfStr(t, useHindiFont);

        const marginL = 16;
        const marginR = 16;
        const contentW = pageW - marginL - marginR;
        const topY = 22;

        const palette = {
          ink: [22, 22, 24],
          muted: [95, 95, 105],
          accent: [185, 28, 28],
          softBg: [246, 245, 241],
          border: [220, 217, 210]
        };

        // PAGE 1: COVER PAGE
        doc.setFillColor(...palette.accent);
        doc.rect(0, 0, pageW, 10, 'F');
        doc.setFillColor(...palette.softBg);
        doc.rect(0, 10, pageW, 64, 'F');

        doc.setFont(fontName, 'bold');
        doc.setFontSize(10);
        doc.setTextColor(...palette.accent);
        doc.text('VISUAL STUDY NOTES  |  VIDEO TO PDF', marginL, 26);

        doc.setFontSize(21);
        doc.setTextColor(...palette.ink);
        const coverTitleLines = doc.splitTextToSize(clean(pdfTitle), contentW);
        doc.text(coverTitleLines, marginL, 39, { lineHeightFactor: 1.28 });

        let coverY = 82;

        if (state.videoInfo?.videoId) {
          try {
            const thumbData = await prepareImageForPdf(
              apiUrl(`/api/proxy-thumbnail?videoId=${encodeURIComponent(state.videoInfo.videoId)}`),
              'balanced'
            );
            const thumbW = 112;
            const thumbH = thumbW * (thumbData.height / thumbData.width);
            doc.setDrawColor(...palette.border);
            doc.rect(marginL, coverY, thumbW, thumbH);
            doc.addImage(thumbData.dataUrl, 'JPEG', marginL, coverY, thumbW, thumbH);
            coverY += thumbH + 10;
          } catch {}
        }

        doc.autoTable({
          startY: coverY,
          margin: { left: marginL, right: marginR },
          theme: 'grid',
          styles: { font: fontName, fontSize: 10, cellPadding: 3, textColor: palette.ink, lineColor: palette.border },
          columnStyles: { 0: { fontStyle: 'bold', cellWidth: 42, fillColor: palette.softBg } },
          body: [
            ['Video Title', clean(state.videoInfo?.title || pdfTitle)],
            ['Channel Name', clean(state.videoInfo?.channel || 'Authorized Local Video')],
            ['Video Duration', clean(state.videoInfo?.durationFormatted || 'N/A')],
            ['Total Screenshots', `${selectedFrames.length} extracted frames`],
            ['PDF Layout', `${perPage} screenshot${perPage > 1 ? 's' : ''} per page`],
            ['Created On', new Date().toLocaleDateString()]
          ]
        });

        if (state.videoInfo?.url) {
          doc.setFont(fontName, 'normal');
          doc.setFontSize(8.5);
          doc.setTextColor(...palette.muted);
          doc.text(clean(`Source: ${state.videoInfo.url}`), marginL, pageH - 18);
        }

        // PAGE 2: RESERVED FOR TABLE OF CONTENTS
        doc.addPage();
        const TOC_PAGE = 2;
        const tocEntries = [];

        const cols = perPage >= 3 ? 2 : 1;
        const rowsPerPage = Math.ceil(perPage / cols);
        const gapX = 6;
        const gapY = 6;
        const availH = pageH - topY - 22;
        const cellW = (contentW - gapX * (cols - 1)) / cols;
        const cellH = (availH - gapY * (rowsPerPage - 1)) / rowsPerPage;

        for (let i = 0; i < preparedFrames.length; i += perPage) {
          doc.addPage();
          const currentPageNum = doc.getNumberOfPages();
          const slice = preparedFrames.slice(i, i + perPage);

          for (let slot = 0; slot < slice.length; slot++) {
            const { frame, imgAsset } = slice[slot];
            const colIdx = slot % cols;
            const rowIdx = Math.floor(slot / cols);
            const x = marginL + colIdx * (cellW + gapX);
            const y = topY + rowIdx * (cellH + gapY);

            const a = frame.analysis || {};
            const shortTitle = clean(
              a.description || frame.reason || `Frame at ${frame.timestampFormatted}`
            ).slice(0, 60);
            tocEntries.push([
              `#${frame.index}`,
              frame.timestampFormatted,
              shortTitle,
              String(currentPageNum)
            ]);

            doc.setFont(fontName, 'bold');
            doc.setFontSize(perPage === 1 ? 11.5 : 9.5);
            doc.setTextColor(...palette.accent);
            doc.text(`#${frame.index}  |  Timestamp: ${frame.timestampFormatted}`, x, y + 4);

            const maxImgH = perPage === 1 ? 102 : perPage === 2 ? cellH * 0.56 : cellH * 0.58;
            const aspect = imgAsset.width / imgAsset.height;
            let drawW = cellW;
            let drawH = drawW / aspect;
            if (drawH > maxImgH) {
              drawH = maxImgH;
              drawW = drawH * aspect;
            }
            const imgX = x + (cellW - drawW) / 2;
            const imgY = y + 7;

            doc.setDrawColor(...palette.border);
            doc.rect(imgX, imgY, drawW, drawH);
            doc.addImage(imgAsset.dataUrl, 'JPEG', imgX, imgY, drawW, drawH);

            let textStartY = imgY + drawH + 5;

            if (perPage === 1) {
              const rows = [
                ['Description', clean(a.description || `Screenshot captured at ${frame.timestampFormatted}.`)],
                ['Visible Text', clean(a.visibleText || 'None extracted')],
                ['Formulas / Diagrams', clean(a.formulaOrDiagram || 'None detected')],
                [
                  'Key Learning Points',
                  clean(
                    Array.isArray(a.keyPoints) && a.keyPoints.length
                      ? a.keyPoints.map((kp, ki) => `${ki + 1}. ${kp}`).join('  |  ')
                      : frame.reason
                  )
                ]
              ];

              doc.autoTable({
                startY: textStartY,
                margin: { left: x, right: pageW - (x + cellW) },
                theme: 'grid',
                styles: {
                  font: fontName,
                  fontSize: 9.2,
                  cellPadding: 2.6,
                  textColor: palette.ink,
                  lineColor: palette.border
                },
                columnStyles: {
                  0: { fontStyle: 'bold', cellWidth: 42, fillColor: palette.softBg }
                },
                body: rows
              });
            } else {
              doc.setFont(fontName, 'normal');
              doc.setFontSize(perPage >= 4 ? 7.8 : 8.8);
              doc.setTextColor(...palette.ink);

              const combinedCaption = [
                a.description || `Captured at ${frame.timestampFormatted}`,
                a.visibleText && a.visibleText !== 'None visible' ? `Text: ${a.visibleText}` : '',
                a.formulaOrDiagram && !/No .*formula/i.test(a.formulaOrDiagram)
                  ? `Formula: ${a.formulaOrDiagram}`
                  : ''
              ]
                .filter(Boolean)
                .join('  •  ');

              const maxLines = perPage >= 4 ? 4 : 6;
              const wrapped = doc.splitTextToSize(clean(combinedCaption), cellW).slice(0, maxLines);
              doc.text(wrapped, x, textStartY, { lineHeightFactor: 1.32 });
            }
          }
        }

        doc.setPage(TOC_PAGE);
        doc.setFont(fontName, 'bold');
        doc.setFontSize(15);
        doc.setTextColor(...palette.ink);
        doc.text('Table of Contents', marginL, topY + 2);

        doc.autoTable({
          startY: topY + 9,
          margin: { left: marginL, right: marginR, top: topY, bottom: 20 },
          head: [['#', 'Timestamp', 'Frame Summary', 'Page']],
          body: tocEntries,
          styles: {
            font: fontName,
            fontSize: 9.5,
            cellPadding: 2.8,
            textColor: palette.ink,
            lineColor: palette.border
          },
          headStyles: { fillColor: [30, 32, 38], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            0: { cellWidth: 14, fontStyle: 'bold', textColor: palette.accent },
            1: { cellWidth: 24 },
            3: { cellWidth: 16, halign: 'right', fontStyle: 'bold' }
          }
        });

        const totalNotesPages = doc.getNumberOfPages();
        const shortHdr = clean(pdfTitle).slice(0, 62) + (clean(pdfTitle).length > 62 ? '...' : '');

        for (let p = 2; p <= totalNotesPages; p++) {
          doc.setPage(p);
          doc.setFont(fontName, 'normal');
          doc.setFontSize(8.2);
          doc.setTextColor(...palette.muted);

          doc.text(shortHdr, marginL, 12);
          doc.text('Visual Video Study Notes', pageW - marginR, 12, { align: 'right' });
          doc.setDrawColor(...palette.border);
          doc.setLineWidth(0.25);
          doc.line(marginL, 14.5, pageW - marginR, 14.5);

          doc.line(marginL, pageH - 15, pageW - marginR, pageH - 15);
          doc.text(clean(state.videoInfo?.channel || 'SnapNotes'), marginL, pageH - 10);
          doc.text(`Page ${p} of ${totalNotesPages}`, pageW - marginR, pageH - 10, { align: 'right' });
        }
      }

      const totalPages = doc.getNumberOfPages();
      const blob = doc.output('blob');
      const slug = pdfTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);

      state.generatedPdf = {
        blob,
        filename: `${slug || 'video-screenshots'}.pdf`,
        pages: totalPages,
        sizeMb: (blob.size / (1024 * 1024)).toFixed(2)
      };

      els.downloadPdfBtn.disabled = false;
      els.pdfReadyStatus.innerHTML = `<strong>PDF Ready:</strong> ${totalPages} pages · ${state.generatedPdf.sizeMb} MB`;
      triggerPdfDownload();
      showToast('PDF generated and downloading!');
    } catch (err) {
      console.error('PDF build error:', err);
      const errMsg = err?.message || 'Failed to build PDF.';
      els.pdfReadyStatus.innerHTML = `<strong style="color:var(--danger)">PDF Error:</strong> ${escapeHtml(errMsg)}`;
      showError('PDF Generation Error', errMsg);
    } finally {
      els.generatePdfBtn.disabled = false;
      els.generatePdfBtn.classList.remove('is-loading');
    }
  });

  function triggerPdfDownload() {
    if (!state.generatedPdf?.blob) return;
    const url = URL.createObjectURL(state.generatedPdf.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.generatedPdf.filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  els.downloadPdfBtn?.addEventListener('click', triggerPdfDownload);
})();
