'use strict';

require('dotenv').config();

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const puppeteer = require('puppeteer-core');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
const { createWorker } = require('tesseract.js');
const { Innertube, Log } = require('youtubei.js');

if (Log && Log.Level) {
  Log.setLevel(Log.Level.NONE);
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const MAX_UPLOAD_MB = Math.max(50, Number(process.env.MAX_UPLOAD_MB) || 500);

const JOBS_ROOT = path.join(os.tmpdir(), 'yt-video-pdf-jobs');
fs.mkdirSync(JOBS_ROOT, { recursive: true });

app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

function isOriginAllowed(origin, req) {
  if (!origin || (!IS_PROD && origin === 'null')) return true;

  // Always allow same-origin requests (browsers send Origin header on same-origin POST/fetch)
  const reqHost = String(req.get('x-forwarded-host') || req.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (reqHost) {
    try {
      if (new URL(origin).host.toLowerCase() === reqHost) return true;
    } catch {}
  }

  if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return true;

  if (!IS_PROD && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }

  if (
    allowedOrigins.some((pattern) => {
      if (!pattern.startsWith('https://*.')) return false;
      const suffix = pattern.slice('https://*'.length);
      return origin.startsWith('https://') && origin.endsWith(suffix);
    })
  ) {
    return true;
  }

  // Allow Cloudflare Pages & Render web origins when CORS_ORIGIN is not explicitly restricted
  if (allowedOrigins.length === 0 && /^https:\/\/[a-z0-9-]+\.(pages\.dev|onrender\.com)$/i.test(origin)) {
    return true;
  }

  return false;
}

app.use(
  cors((req, callback) => {
    const origin = req.header('Origin');
    if (isOriginAllowed(origin, req)) {
      return callback(null, {
        origin: true,
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Accept']
      });
    }
    return callback(new AppError('ORIGIN_NOT_ALLOWED', 'Origin not allowed by CORS policy.', 403));
  })
);

app.use(express.json({ limit: '25mb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const ip = req.ip || '';
    if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
    if (!IS_PROD) return true;
    return req.method === 'GET';
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests from this IP. Please wait a few minutes and try again.'
      }
    });
  }
});

app.use('/api/', apiLimiter);

// ---------------------------------------------------------------------------
// Error Class, Job Store & Multer Upload Setup
// ---------------------------------------------------------------------------

class AppError extends Error {
  constructor(code, message, statusCode = 400, details = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const jobs = new Map();

const uploadStorage = multer.diskStorage({
  destination(req, _file, cb) {
    const jobId = req.uploadJobId || crypto.randomUUID();
    req.uploadJobId = jobId;
    const dir = path.join(JOBS_ROOT, jobId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(_req, file, cb) {
    const ext = path.extname(file.originalname || '.mp4').toLowerCase() || '.mp4';
    const safeExt = /^\.[a-z0-9]{2,6}$/.test(ext) ? ext : '.mp4';
    cb(null, `source${safeExt}`);
  }
});

const uploadVideo = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const allowedMimes = /^video\/(mp4|webm|quicktime|x-matroska|ogg|avi|mpeg|mp2t)$/i;
    const allowedExts = /\.(mp4|webm|mov|mkv|ogv|avi|m4v)$/i;
    if (allowedMimes.test(file.mimetype) || allowedExts.test(file.originalname || '')) {
      return cb(null, true);
    }
    return cb(
      new AppError(
        'UNSUPPORTED_FILE',
        'Please upload a valid video file (MP4, WebM, MOV, or MKV).'
      )
    );
  }
});

// Clean up stale jobs older than 60 minutes
setInterval(async () => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, job] of jobs.entries()) {
    if (job.updatedAt < cutoff) {
      jobs.delete(id);
      await fsp.rm(path.join(JOBS_ROOT, id), { recursive: true, force: true }).catch(() => {});
    }
  }
}, 10 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// YouTube Metadata Helpers
// ---------------------------------------------------------------------------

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

function extractYouTubeVideoId(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withProtocol);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) return null;

  let videoId = null;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0] || null;
  } else if (parsed.pathname === '/watch') {
    videoId = parsed.searchParams.get('v');
  } else {
    const pathMatch = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
    videoId = pathMatch ? pathMatch[1] : parsed.searchParams.get('v');
  }

  return videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId) ? videoId : null;
}

function formatTimestamp(totalSeconds) {
  const sec = Number(totalSeconds);
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const rounded = Math.floor(sec);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

let innertubePromise = null;
async function getInnertube() {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({ retrieve_player: false }).catch((err) => {
      innertubePromise = null;
      throw err;
    });
  }
  return innertubePromise;
}

async function fetchYouTubeMetadata(videoId) {
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const defaultThumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  let title = '';
  let channel = '';
  let thumbnail = defaultThumb;
  let durationSeconds = 0;

  try {
    const yt = await getInnertube();
    const basic = await yt.getBasicInfo(videoId);
    const bi = basic?.basic_info;
    if (bi) {
      title = bi.title || '';
      channel = bi.author || bi.channel?.name || '';
      durationSeconds = Number(bi.duration) || 0;
      const thumbList = Array.isArray(bi.thumbnail) ? bi.thumbnail : [];
      if (thumbList.length > 0 && thumbList[0]?.url) {
        thumbnail = thumbList[0].url;
      }
    }
  } catch {
    // Fallback to oEmbed below
  }

  if (!title || !channel) {
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
      const oembedResp = await fetch(oembedUrl, { signal: AbortSignal.timeout(8000) });
      if (oembedResp.status === 404 || oembedResp.status === 401 || oembedResp.status === 403) {
        throw new AppError(
          'VIDEO_UNAVAILABLE',
          'This video is unavailable, private, or restricted on YouTube.',
          404
        );
      }
      if (oembedResp.ok) {
        const oembed = await oembedResp.json();
        title = title || oembed.title || 'Untitled YouTube Video';
        channel = channel || oembed.author_name || 'YouTube Creator';
        thumbnail = oembed.thumbnail_url || thumbnail;
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        'YOUTUBE_UNREACHABLE',
        'Could not connect to YouTube to fetch video information.',
        502
      );
    }
  }

  if (!title) {
    throw new AppError(
      'VIDEO_UNAVAILABLE',
      'Unable to fetch video metadata. Please ensure the video is public and valid.',
      404
    );
  }

  return {
    videoId,
    url: canonicalUrl,
    embedUrl: `https://www.youtube.com/embed/${videoId}?enablejsapi=1`,
    title,
    channel: channel || 'YouTube Creator',
    thumbnail,
    durationSeconds,
    durationFormatted: durationSeconds > 0 ? formatTimestamp(durationSeconds) : 'Unavailable',
    embeddable: true
  };
}

// ---------------------------------------------------------------------------
// FFprobe & FFmpeg Frame Extraction + Scene-Change / Sharpness Filtering
// ---------------------------------------------------------------------------

function probeVideoFile(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffprobePath, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ]);

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new AppError('FFPROBE_FAILED', `Could not read video stream: ${stderr || 'invalid file'}`, 400));
      }
      try {
        const parsed = JSON.parse(stdout);
        const videoStream = (parsed.streams || []).find((s) => s.codec_type === 'video');
        if (!videoStream) {
          return reject(new AppError('NO_VIDEO_STREAM', 'No video stream found in the uploaded file.', 400));
        }
        const duration = Number(parsed.format?.duration || videoStream.duration || 0);
        return resolve({
          duration,
          width: Number(videoStream.width) || 1280,
          height: Number(videoStream.height) || 720
        });
      } catch (err) {
        return reject(err);
      }
    });
  });
}

/**
 * Computes a 64-bit difference hash (dHash), 64x36 grayscale signature,
 * and Laplacian edge sharpness metric using Sharp.
 */
async function computeFrameMetrics(imageInput) {
  const { data: gray36 } = await sharp(imageInput)
    .resize(64, 36, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // 9x8 buffer for 64-bit horizontal dHash
  const { data: hashBuf } = await sharp(imageInput)
    .resize(9, 8, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let dhash = 0n;
  let bit = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const left = hashBuf[row * 9 + col];
      const right = hashBuf[row * 9 + col + 1];
      if (left > right) {
        dhash |= 1n << bit;
      }
      bit += 1n;
    }
  }

  // Laplacian edge sharpness + mean brightness on 320px width sample
  const { data: lapBuf, info: lapInfo } = await sharp(imageInput)
    .resize({ width: 320, withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = lapInfo.width;
  const h = lapInfo.height;
  let lapSum = 0;
  let lapCount = 0;
  let brightSum = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const center = lapBuf[idx];
      brightSum += center;
      const lap = Math.abs(
        4 * center - lapBuf[idx - 1] - lapBuf[idx + 1] - lapBuf[idx - w] - lapBuf[idx + w]
      );
      lapSum += lap;
      lapCount++;
    }
  }

  const sharpness = lapCount > 0 ? lapSum / lapCount : 0;
  const brightness = lapCount > 0 ? brightSum / lapCount : 128;

  return { dhash, gray36, sharpness, brightness };
}

function hammingDistance(a, b) {
  let xor = a ^ b;
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}

function compareFrameBuffers(bufA, bufB) {
  if (!bufA || !bufB || bufA.length !== bufB.length) return { mae: 255, changedRatio: 1 };
  let diffSum = 0;
  let changedPixels = 0;
  for (let i = 0; i < bufA.length; i++) {
    const d = Math.abs(bufA[i] - bufB[i]);
    diffSum += d;
    if (d > 18) changedPixels++;
  }
  return {
    mae: diffSum / bufA.length,
    changedRatio: changedPixels / bufA.length
  };
}

/**
 * Runs FFmpeg extraction on an authorized video file.
 * Supports interval modes (5s, 10s, 30s, 60s, custom) and smart scene-change detection.
 */
async function runFfmpegExtractionJob(job) {
  const { videoPath, mode, intervalSeconds, quality, maxFrames } = job.options;
  const jobDir = path.join(JOBS_ROOT, job.id);
  const rawDir = path.join(jobDir, 'raw');
  const finalDir = path.join(jobDir, 'frames');
  await fsp.mkdir(rawDir, { recursive: true });
  await fsp.mkdir(finalDir, { recursive: true });

  const probe = await probeVideoFile(videoPath);
  job.videoInfo = {
    ...(job.videoInfo || {}),
    width: probe.width,
    height: probe.height,
    durationSeconds: probe.duration || job.videoInfo?.durationSeconds || 0,
    durationFormatted:
      probe.duration > 0
        ? formatTimestamp(probe.duration)
        : job.videoInfo?.durationFormatted || 'Unavailable'
  };

  job.progress = 10;
  job.stage = 'Scanning video frames with FFmpeg...';
  job.updatedAt = Date.now();

  const isSceneMode = mode === 'scene_ai';
  // For scene detection, sample every 1s (or 2s on very long videos > 25m) so we catch screen transitions accurately
  const scanStepSec = isSceneMode
    ? probe.duration > 1500
      ? 2
      : 1
    : Math.max(1, Number(intervalSeconds) || 10);

  const rawPattern = path.join(rawDir, 'cand_%05d.png');

  await new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', videoPath,
      '-vf', `fps=1/${scanStepSec}`,
      '-vsync', 'vfr',
      rawPattern
    ];

    const proc = spawn(ffmpegPath, args);
    job.activeProcess = proc;

    let stderr = '';
    let progressTick = setInterval(() => {
      if (job.cancelled) return;
      if (job.progress < 52) {
        job.progress = Math.min(52, job.progress + 3);
        job.updatedAt = Date.now();
      }
    }, 600);

    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    proc.on('error', (err) => {
      clearInterval(progressTick);
      job.activeProcess = null;
      reject(err);
    });

    proc.on('close', (code) => {
      clearInterval(progressTick);
      job.activeProcess = null;
      if (job.cancelled) {
        return reject(new AppError('JOB_CANCELLED', 'Extraction was cancelled by the user.', 499));
      }
      if (code !== 0) {
        return reject(
          new AppError('FFMPEG_ERROR', `FFmpeg failed while decoding video: ${stderr || `exit ${code}`}`, 500)
        );
      }
      return resolve();
    });
  });

  if (job.cancelled) {
    throw new AppError('JOB_CANCELLED', 'Extraction was cancelled by the user.', 499);
  }

  const candidateFiles = (await fsp.readdir(rawDir))
    .filter((f) => f.endsWith('.png'))
    .sort();

  if (candidateFiles.length === 0) {
    throw new AppError('NO_FRAMES', 'No frames could be decoded from this video.', 422);
  }

  job.progress = 58;
  job.stage = isSceneMode
    ? 'Detecting screen changes, skipping blurry & duplicate frames...'
    : 'Filtering blurry/duplicate frames & optimizing quality...';
  job.updatedAt = Date.now();

  const metricsList = [];
  for (let i = 0; i < candidateFiles.length; i++) {
    if (job.cancelled) {
      throw new AppError('JOB_CANCELLED', 'Extraction was cancelled by the user.', 499);
    }
    const filePath = path.join(rawDir, candidateFiles[i]);
    const timestampSec = i * scanStepSec;
    const m = await computeFrameMetrics(filePath);
    metricsList.push({ filePath, timestampSec, ...m });

    if (i % 5 === 0) {
      job.progress = 58 + Math.round(((i + 1) / candidateFiles.length) * 24);
      job.updatedAt = Date.now();
    }
  }

  // Select final frames based on mode
  const selectedCandidates = [];
  const keptHashes = [];

  if (isSceneMode) {
    // Always evaluate from frame 0, then capture whenever the screen changes and settles
    let lastAnchorGray = null;
    for (let i = 0; i < metricsList.length; i++) {
      const curr = metricsList[i];
      // Skip truly blank/black transition frames while preserving dark-theme slides
      if (curr.brightness < 1.5 && curr.sharpness < 0.35 && metricsList.length > 3) continue;

      if (!lastAnchorGray) {
        selectedCandidates.push({ ...curr, reason: 'Opening screen' });
        keptHashes.push(curr.dhash);
        lastAnchorGray = curr.gray36;
        continue;
      }

      const deltaFromAnchor = compareFrameBuffers(lastAnchorGray, curr.gray36);
      const screenChanged = deltaFromAnchor.changedRatio >= 0.045 || deltaFromAnchor.mae >= 5.5;

      if (screenChanged) {
        // Look ahead 1 step to avoid mid-transition/fade blur: if next frame is still changing rapidly, settle there
        let chosen = curr;
        if (i + 1 < metricsList.length) {
          const next = metricsList[i + 1];
          const settleDelta = compareFrameBuffers(curr.gray36, next.gray36);
          if (settleDelta.changedRatio >= 0.03 && next.sharpness >= curr.sharpness * 0.92) {
            chosen = next;
            i += 1;
          }
        }

        // Reject overly blurry frames if a sharper duplicate isn't lost
        if (chosen.sharpness < 0.35 && selectedCandidates.length > 0) continue;

        // Deduplicate against all previously kept frames (avoids repeated speaker shots on same slide)
        const isDuplicate = keptHashes.some((h) => hammingDistance(h, chosen.dhash) <= 5);
        if (!isDuplicate) {
          selectedCandidates.push({ ...chosen, reason: 'Screen change detected' });
          keptHashes.push(chosen.dhash);
          lastAnchorGray = chosen.gray36;
        }
      }

      if (selectedCandidates.length >= maxFrames) break;
    }
  } else {
    // Interval mode: keep requested intervals while skipping exact frozen duplicates & pitch-black frames
    for (const curr of metricsList) {
      if (curr.brightness < 5 && metricsList.length > 2) continue;
      const isExactDup = keptHashes.some((h) => hammingDistance(h, curr.dhash) <= 1);
      if (isExactDup && selectedCandidates.length > 0) continue;

      selectedCandidates.push({ ...curr, reason: `Every ${scanStepSec}s` });
      keptHashes.push(curr.dhash);
      if (selectedCandidates.length >= maxFrames) break;
    }
  }

  // Fallback: ensure at least first crisp frame if filtering was overly strict
  if (selectedCandidates.length === 0 && metricsList.length > 0) {
    const sharpest = [...metricsList].sort((a, b) => b.sharpness - a.sharpness)[0];
    selectedCandidates.push({ ...sharpest, reason: 'Key frame' });
  }

  job.progress = 85;
  job.stage = 'Saving high-resolution extracted frames...';
  job.updatedAt = Date.now();

  const usePng = quality === 'original';
  const ext = usePng ? 'png' : 'jpg';
  const jpegQuality = quality === 'compact' ? 76 : 90;
  const maxWidth = quality === 'compact' ? 1440 : null;

  const frames = [];
  for (let idx = 0; idx < selectedCandidates.length; idx++) {
    if (job.cancelled) {
      throw new AppError('JOB_CANCELLED', 'Extraction was cancelled by the user.', 499);
    }

    const cand = selectedCandidates[idx];
    const filename = `frame_${String(idx + 1).padStart(3, '0')}.${ext}`;
    const outPath = path.join(finalDir, filename);

    let pipeline = sharp(cand.filePath);
    if (maxWidth && probe.width > maxWidth) {
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
    }

    const outInfo = usePng
      ? await pipeline.png({ compressionLevel: 6 }).toFile(outPath)
      : await pipeline.jpeg({ quality: jpegQuality, mozjpeg: true }).toFile(outPath);

    frames.push({
      id: `f_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: idx + 1,
      filename,
      url: `/api/jobs/${job.id}/frames/${filename}`,
      mimeType: usePng ? 'image/png' : 'image/jpeg',
      width: outInfo.width,
      height: outInfo.height,
      sizeBytes: outInfo.size,
      timestampSeconds: cand.timestampSec,
      timestampFormatted: formatTimestamp(cand.timestampSec),
      sharpness: Number(cand.sharpness.toFixed(2)),
      reason: cand.reason,
      selected: true,
      analysis: null
    });
  }

  // Remove raw temporary frames immediately to free disk space
  await fsp.rm(rawDir, { recursive: true, force: true }).catch(() => {});

  job.frames = frames;
  job.progress = 100;
  job.status = 'completed';
  job.stage = `Extracted ${frames.length} crisp frames.`;
  job.updatedAt = Date.now();
}

// ---------------------------------------------------------------------------
// Local Frame Understanding: Sharp Visual Metrics + Tesseract OCR (Zero AI API)
// ---------------------------------------------------------------------------

const ocrWorkers = new Map();
async function getOcrWorker(langCode = 'eng') {
  if (!ocrWorkers.has(langCode)) {
    const promise = createWorker(langCode).catch((err) => {
      ocrWorkers.delete(langCode);
      throw err;
    });
    ocrWorkers.set(langCode, promise);
  }
  return ocrWorkers.get(langCode);
}

/**
 * Local OCR + Sharp visual analyzer (zero external AI API calls).
 * Strictly reports observed visual metrics & OCR text from the frame.
 */
async function analyzeFrameLocally(imagePath, frameMeta, language) {
  const isHindi = language === 'hi';
  const metrics = await computeFrameMetrics(imagePath);

  let ocrText = '';
  try {
    const worker = await getOcrWorker(isHindi ? 'hin+eng' : 'eng');
    const { data } = await worker.recognize(imagePath);
    ocrText = (data?.text || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line.length >= 3)
      .slice(0, 12)
      .join('\n');
  } catch {
    ocrText = '';
  }

  const lines = ocrText ? ocrText.split('\n').filter(Boolean) : [];
  const formulaLines = lines.filter((l) => /[=+\-*/^%<>]|∑|∫|√|π|\bO\([^)]+\)/.test(l));

  const toneLabel =
    metrics.brightness > 165
      ? isHindi
        ? 'हल्के बैकग्राउंड वाली स्लाइड/दस्तावेज़ फ्रेम'
        : 'Light-background presentation slide or document frame'
      : metrics.brightness < 85
      ? isHindi
        ? 'डार्क-बैकग्राउंड कोड/बोर्ड फ्रेम'
        : 'Dark-background board, code editor, or visual scene frame'
      : isHindi
      ? 'संतुलित दृश्य वीडियो फ्रेम'
      : 'Balanced visual lecture or demonstration frame';

  const description = isHindi
    ? `${frameMeta.width}×${frameMeta.height} रिज़ॉल्यूशन पर टाइमस्टैम्प ${frameMeta.timestampFormatted} पर कैप्चर किया गया ${toneLabel}।`
    : `${toneLabel} (${frameMeta.width}×${frameMeta.height}) captured at ${frameMeta.timestampFormatted}.`;

  const visibleText = ocrText
    ? ocrText
    : isHindi
    ? 'इस फ्रेम में स्पष्ट पठनीय पाठ नहीं मिला।'
    : 'No legible text detected in this frame via OCR.';

  const formulaOrDiagram = formulaLines.length
    ? formulaLines.join(' | ')
    : isHindi
    ? 'स्पष्ट गणितीय सूत्र नहीं मिला; मुख्य दृश्य सामग्री ऊपर दर्शाई गई है।'
    : 'No explicit mathematical formula detected in OCR text.';

  const keyPoints =
    lines.length > 0
      ? lines.slice(0, 4)
      : [
          isHindi
            ? `टाइमस्टैम्प ${frameMeta.timestampFormatted} पर दृश्य परिवर्तन (${frameMeta.reason})`
            : `Visual scene captured at ${frameMeta.timestampFormatted} (${frameMeta.reason})`
        ];

  return {
    description,
    visibleText,
    formulaOrDiagram,
    keyPoints,
    source: 'local-ocr-sharp'
  };
}

// ---------------------------------------------------------------------------
// API Endpoints
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'SnapNotes API',
    ffmpegConfigured: Boolean(ffmpegPath),
    browserCaptureAvailable: Boolean(findBrowserExecutable()),
    ocrEngine: 'tesseract.js-local',
    aiApiUsed: false,
    maxUploadMb: MAX_UPLOAD_MB
  });
});

// ---------------------------------------------------------------------------
// Automated Local Browser Video Scanner (Pure <video> Frame Capture)
// ---------------------------------------------------------------------------

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const OVERLAY_HIDE_CSS =
  '.ytp-chrome-top, .ytp-chrome-bottom, .ytp-gradient-top, .ytp-gradient-bottom, .ytp-bezel, .ytp-watermark, .iv-branding, .branding-img-container, .ytp-ce-element, .ytp-pause-overlay, .ytp-spinner, .ytp-cards-teaser, .ytp-cards-button, .ytp-ad-overlay-container, .ytp-suggested-action, .annotation { opacity: 0 !important; visibility: hidden !important; display: none !important; }';

async function setupLightweightPage(browser, vpWidth, vpHeight) {
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  await page.setViewport({ width: vpWidth, height: vpHeight, deviceScaleFactor: 1 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('yt3.ggpht.com') || (u.includes('i.ytimg.com') && !u.includes('storyboard'))) {
      return req.abort();
    }
    return req.continue();
  });
  return page;
}

async function loadYouTubeWindowAt(page, videoId, startSec, job) {
  const url = startSec > 0
    ? `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(startSec)}s&hl=en`
    : `https://www.youtube.com/watch?v=${videoId}&hl=en`;

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  if (job.cancelled) throw new AppError('JOB_CANCELLED', 'Extraction was cancelled.', 499);

  await page.waitForSelector('video', { timeout: 14000 }).catch(() => null);

  const pageState = await page.evaluate(() => {
    const errText =
      document.querySelector('.ytp-error-content-wrap-reason')?.textContent?.trim() ||
      document.querySelector('#reason')?.textContent?.trim() ||
      '';
    const bodyText = document.body?.innerText || '';
    const botGate = /sign in to confirm you.?re not a bot/i.test(bodyText);
    const hasAd = Boolean(document.querySelector('.ad-showing'));
    const hasVideo = Boolean(document.querySelector('video'));
    return { errText, botGate, hasAd, hasVideo };
  });

  if (pageState.botGate) {
    throw new AppError(
      'VIDEO_RESTRICTED',
      'YouTube blocked automated playback from this cloud server IP ("Sign in to confirm you are not a bot"). Run SnapNotes locally or configure a residential proxy.',
      403
    );
  }
  if (pageState.errText) {
    throw new AppError('VIDEO_UNAVAILABLE', `YouTube player reported: ${pageState.errText}`, 422);
  }
  if (!pageState.hasVideo) {
    throw new AppError('VIDEO_UNAVAILABLE', 'Could not initialize YouTube video player for this link.', 422);
  }

  // Wait for any pre-roll ad to complete so ad frames are never captured
  if (pageState.hasAd) {
    job.stage = `Waiting for YouTube ad to finish before capturing ${formatTimestamp(startSec)}...`;
    job.updatedAt = Date.now();
    await page
      .waitForFunction(() => !document.querySelector('.ad-showing'), { timeout: 35000 })
      .catch(() => {});
    const stillAd = await page.evaluate(() => Boolean(document.querySelector('.ad-showing')));
    if (stillAd) {
      throw new AppError('AD_ACTIVE', 'Pre-roll ad did not finish in time for this window.', 408);
    }
  }

  await page.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return (
        !document.querySelector('.ad-showing') &&
        v &&
        v.videoWidth > 0 &&
        v.readyState >= 3 &&
        Number.isFinite(v.duration) &&
        v.duration > 0
      );
    },
    { timeout: 18000 }
  );

  await page.addStyleTag({ content: OVERLAY_HIDE_CSS });

  const winInfo = await page.evaluate(() => {
    const v = document.querySelector('video');
    const mp = document.getElementById('movie_player');
    if (mp && typeof mp.pauseVideo === 'function') mp.pauseVideo();
    else v.pause();

    let bufStart = v.currentTime;
    let bufEnd = v.currentTime + 15;
    for (let i = 0; i < v.buffered.length; i++) {
      const s = v.buffered.start(i);
      const e = v.buffered.end(i);
      if (v.currentTime >= s - 1 && v.currentTime <= e + 1) {
        bufStart = s;
        bufEnd = e;
        break;
      }
    }
    return { duration: v.duration, currentTime: v.currentTime, bufStart, bufEnd };
  });

  const vHandle = await page.waitForSelector('video');
  return { ...winInfo, vHandle };
}

/**
 * Parallel Chrome scanner: opens public YouTube watch player across up to 4 parallel tabs,
 * hides overlays, captures strictly the <video> element at every 30s/custom interval
 * (or scene changes), and saves sorted high-resolution screenshots fast.
 */
async function runBrowserYouTubeCaptureJob(job) {
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new AppError(
      'BROWSER_NOT_FOUND',
      'Chromium/Chrome was not found on this server. Set CHROME_PATH or deploy using the included Dockerfile (Docker runtime).',
      501
    );
  }

  const { videoId, mode, intervalSeconds, quality, maxFrames } = job.options;
  const finalDir = path.join(JOBS_ROOT, job.id, 'frames');
  await fsp.mkdir(finalDir, { recursive: true });

  job.progress = 5;
  job.stage = 'Starting automated YouTube video scanner...';
  job.updatedAt = Date.now();

  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-blink-features=AutomationControlled',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });
  job.activeBrowser = browser;

  try {
    const vpWidth = quality === 'original' ? 1600 : 1280;
    const vpHeight = quality === 'original' ? 900 : 720;
    const firstPage = await setupLightweightPage(browser, vpWidth, vpHeight);

    job.progress = 10;
    job.stage = 'Loading video metadata & stream...';
    job.updatedAt = Date.now();

    const firstWin = await loadYouTubeWindowAt(firstPage, videoId, 0, job);
    const videoDuration = firstWin.duration;

    if (videoDuration > 0 && (!job.videoInfo.durationSeconds || job.videoInfo.durationSeconds <= 0)) {
      job.videoInfo.durationSeconds = Math.round(videoDuration);
      job.videoInfo.durationFormatted = formatTimestamp(videoDuration);
    }

    const isSceneMode = mode === 'scene_ai';
    const usePng = quality === 'original';
    const ext = usePng ? 'png' : 'jpg';
    const jpegQuality = quality === 'compact' ? 76 : 91;
    const maxWidth = quality === 'compact' ? 1440 : null;

    const saveRawShot = async (rawShot, tempName) => {
      const outPath = path.join(finalDir, tempName);
      const shotMeta = await sharp(rawShot).metadata();
      let pipeline = sharp(rawShot);
      if (maxWidth && (shotMeta.width || 0) > maxWidth) {
        pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
      }
      return usePng
        ? await pipeline.png({ compressionLevel: 6 }).toFile(outPath)
        : await pipeline.jpeg({ quality: jpegQuality, mozjpeg: true }).toFile(outPath);
    };

    const collected = [];

    if (!isSceneMode) {
      // FULL VIDEO PARALLEL INTERVAL CAPTURE (covers 100% of video in 1 go)
      const step = Math.max(2, Number(intervalSeconds) || 30);
      const effectiveLimit = maxFrames === 0 ? 1000 : maxFrames;
      const timestamps = [];
      for (let t = 0; t < Math.max(1, videoDuration - 1) && timestamps.length < effectiveLimit; t += step) {
        timestamps.push(Math.floor(t));
      }
      // Include final slide near the end of the video if gap > 6s
      const lastTs = timestamps[timestamps.length - 1] ?? 0;
      const tailTs = Math.floor(Math.max(0, videoDuration - 2));
      if (timestamps.length < effectiveLimit && tailTs - lastTs >= 6) {
        timestamps.push(tailTs);
      }

      // Capture t=0 from firstPage immediately
      const shot0 = await firstWin.vHandle.screenshot({ type: 'jpeg', quality: 92 });
      const m0 = await computeFrameMetrics(shot0);
      const out0 = await saveRawShot(shot0, `raw_0000.${ext}`);
      collected.push({
        orderIdx: 0,
        tempName: `raw_0000.${ext}`,
        width: out0.width,
        height: out0.height,
        sizeBytes: out0.size,
        tsSec: 0,
        sharpness: m0.sharpness,
        dhash: m0.dhash,
        reason: `Every ${step}s`
      });

      // Group remaining timestamps into 16s buffered batches
      const remaining = timestamps.slice(1).map((t, idx) => ({ orderIdx: idx + 1, t }));
      const batches = [];
      for (const item of remaining) {
        const lastBatch = batches[batches.length - 1];
        if (lastBatch && item.t - lastBatch[0].t <= 15) {
          lastBatch.push(item);
        } else {
          batches.push([item]);
        }
      }

      let doneTargets = 1;
      const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
      const envTabs = Number(process.env.MAX_CAPTURE_TABS);
      const maxAllowedTabs =
        Number.isFinite(envTabs) && envTabs >= 1
          ? Math.min(6, Math.floor(envTabs))
          : totalMemMb <= 768
          ? 1
          : totalMemMb <= 1800
          ? 2
          : 6;
      const concurrency = Math.min(maxAllowedTabs, Math.max(1, batches.length));

      const runWorker = async (existingPage = null) => {
        let page = existingPage || (await setupLightweightPage(browser, vpWidth, vpHeight));
        try {
          while (!job.cancelled && batches.length > 0) {
            const batch = batches.shift();
            if (!batch) break;

            let win = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                win = await loadYouTubeWindowAt(page, videoId, batch[0].t, job);
                break;
              } catch (err) {
                if (err instanceof AppError && (err.code === 'JOB_CANCELLED' || err.code === 'VIDEO_RESTRICTED')) {
                  throw err;
                }
                // Replace stalled/ad-stuck tab cleanly on retry
                if (attempt < 2) {
                  await page.close().catch(() => {});
                  page = await setupLightweightPage(browser, vpWidth, vpHeight);
                }
              }
            }

            if (!win) {
              doneTargets += batch.length;
              continue;
            }

            for (const item of batch) {
              if (job.cancelled) break;
              try {
                let actualTime = item.t;
                if (item.t > batch[0].t && item.t <= win.bufEnd - 0.5) {
                  actualTime = await page.evaluate(
                    (targetSec) =>
                      new Promise((resolve) => {
                        const v = document.querySelector('video');
                        if (!v) return resolve(targetSec);
                        let settled = false;
                        const finish = () => {
                          if (settled) return;
                          settled = true;
                          v.removeEventListener('seeked', finish);
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve(v.currentTime)));
                        };
                        v.addEventListener('seeked', finish);
                        setTimeout(finish, 1000);
                        v.currentTime = targetSec;
                      }),
                    item.t
                  );
                  await new Promise((r) => setTimeout(r, 50));
                }

                const rawShot = await win.vHandle.screenshot({ type: 'jpeg', quality: 92 });
                const metrics = await computeFrameMetrics(rawShot);
                const tempName = `raw_${String(item.orderIdx).padStart(4, '0')}.${ext}`;
                const outInfo = await saveRawShot(rawShot, tempName);

                collected.push({
                  orderIdx: item.orderIdx,
                  tempName,
                  width: outInfo.width,
                  height: outInfo.height,
                  sizeBytes: outInfo.size,
                  tsSec: Math.round(actualTime || item.t),
                  sharpness: metrics.sharpness,
                  dhash: metrics.dhash,
                  reason: `Every ${step}s`
                });
              } catch {
                // Skip single failed frame cleanly without aborting whole job
              } finally {
                doneTargets++;
                job.progress = 12 + Math.round((doneTargets / timestamps.length) * 84);
                job.stage = `Fast capture (${concurrency} parallel tabs): ${collected.length} / ${timestamps.length} screenshots (${formatTimestamp(item.t)})...`;
                job.updatedAt = Date.now();
              }
            }
          }
        } finally {
          await page.close().catch(() => {});
        }
      };

      const workerPromises = [runWorker(firstPage)];
      for (let w = 1; w < concurrency; w++) {
        workerPromises.push(runWorker(null));
      }
      await Promise.all(workerPromises);
    } else {
      // SCENE-CHANGE DETECTION MODE ACROSS WINDOWS
      const numWindows = Math.min(6, Math.max(1, Math.ceil(videoDuration / 180)));
      const windowStarts = [];
      for (let w = 0; w < numWindows; w++) {
        const winStart =
          numWindows === 1
            ? 0
            : Math.min(
                Math.max(0, Math.floor(videoDuration - 16)),
                Math.floor((w / (numWindows - 1)) * Math.max(0, videoDuration - 20))
              );
        windowStarts.push({ wi: w, winStart });
      }

      const rawCollected = [];
      let currentWin = firstWin;
      let orderCounter = 0;

      for (const { wi, winStart } of windowStarts) {
        if (job.cancelled) throw new AppError('JOB_CANCELLED', 'Extraction was cancelled.', 499);
        job.progress = 15 + Math.round(((wi + 0.3) / windowStarts.length) * 78);
        job.stage = `Scanning screen changes around ${formatTimestamp(winStart)} · ${rawCollected.length} frames...`;
        job.updatedAt = Date.now();

        if (wi > 0) {
          try {
            currentWin = await loadYouTubeWindowAt(firstPage, videoId, winStart, job);
          } catch (winErr) {
            if (winErr instanceof AppError && winErr.code === 'JOB_CANCELLED') throw winErr;
            if (rawCollected.length > 0) continue;
            throw winErr;
          }
        }

        const sceneLimit = maxFrames === 0 ? 200 : maxFrames;
        const winEnd = Math.min(videoDuration - 0.5, Math.max(winStart + 10, currentWin.bufEnd - 1));
        for (let t = Math.max(winStart, Math.floor(currentWin.bufStart)); t <= winEnd; t += 4) {
          if (job.cancelled || rawCollected.length >= sceneLimit) break;
          try {
            const actualTime = await firstPage.evaluate(
              (targetSec) =>
                new Promise((resolve) => {
                  const v = document.querySelector('video');
                  if (!v) return resolve(targetSec);
                  if (Math.abs(v.currentTime - targetSec) <= 0.8) {
                    return requestAnimationFrame(() => requestAnimationFrame(() => resolve(v.currentTime)));
                  }
                  let settled = false;
                  const finish = () => {
                    if (settled) return;
                    settled = true;
                    v.removeEventListener('seeked', finish);
                    requestAnimationFrame(() => requestAnimationFrame(() => resolve(v.currentTime)));
                  };
                  v.addEventListener('seeked', finish);
                  setTimeout(finish, 1100);
                  v.currentTime = targetSec;
                }),
              t
            );
            await new Promise((r) => setTimeout(r, 60));
            const rawShot = await currentWin.vHandle.screenshot({ type: 'jpeg', quality: 92 });
            const metrics = await computeFrameMetrics(rawShot);
            if (metrics.brightness < 3 && metrics.sharpness < 0.45) continue;

            const prev = rawCollected[rawCollected.length - 1];
            const screenChanged = !prev || compareFrameBuffers(prev.gray36, metrics.gray36).changedRatio >= 0.055;
            const isDup = rawCollected.some((p) => hammingDistance(p.dhash, metrics.dhash) <= 4);
            if (!screenChanged || isDup || metrics.sharpness < 0.45) continue;

            const tempName = `raw_${String(orderCounter).padStart(4, '0')}.${ext}`;
            const outInfo = await saveRawShot(rawShot, tempName);
            rawCollected.push({
              orderIdx: orderCounter++,
              tempName,
              width: outInfo.width,
              height: outInfo.height,
              sizeBytes: outInfo.size,
              tsSec: Math.round(actualTime ?? t),
              sharpness: metrics.sharpness,
              dhash: metrics.dhash,
              gray36: metrics.gray36,
              reason: rawCollected.length === 0 ? 'Opening screen' : 'Screen change detected'
            });
          } catch {
            // Skip single transient seek/screenshot glitch without aborting job
          }
        }
      }
      collected.push(...rawCollected);
      await firstPage.close().catch(() => {});
    }

    if (collected.length === 0) {
      throw new AppError('NO_FRAMES', 'No crisp video frames could be captured from this video.', 422);
    }

    // Sort chronologically and assign clean sequential filenames frame_001..N
    collected.sort((a, b) => a.orderIdx - b.orderIdx);
    const frames = [];
    for (let i = 0; i < collected.length; i++) {
      const c = collected[i];
      const idx = i + 1;
      const finalName = `frame_${String(idx).padStart(3, '0')}.${ext}`;
      await fsp.rename(path.join(finalDir, c.tempName), path.join(finalDir, finalName));
      frames.push({
        id: `f_${idx}_${crypto.randomBytes(3).toString('hex')}`,
        index: idx,
        filename: finalName,
        url: `/api/jobs/${job.id}/frames/${finalName}`,
        mimeType: usePng ? 'image/png' : 'image/jpeg',
        width: c.width,
        height: c.height,
        sizeBytes: c.sizeBytes,
        timestampSeconds: c.tsSec,
        timestampFormatted: formatTimestamp(c.tsSec),
        sharpness: Number(c.sharpness.toFixed(2)),
        reason: c.reason,
        selected: true,
        analysis: null
      });
    }

    job.frames = frames;
    job.progress = 100;
    job.status = 'completed';
    job.stage = `Captured ${frames.length} pure video screenshots.`;
    job.updatedAt = Date.now();
  } finally {
    job.activeBrowser = null;
    await browser.close().catch(() => {});
  }
}

/**
 * 1. Analyze YouTube URL metadata (title, channel, duration, thumbnail, embed info).
 */
app.post('/api/analyze-video', async (req, res, next) => {
  try {
    const { url } = req.body || {};
    const videoId = extractYouTubeVideoId(url);
    if (!videoId) {
      throw new AppError(
        'INVALID_URL',
        'Please enter a valid YouTube video URL (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...).',
        400
      );
    }

    const video = await fetchYouTubeMetadata(videoId);
    return res.json({ video });
  } catch (err) {
    return next(err);
  }
});

/**
 * Proxy YouTube cover thumbnail cleanly for jsPDF Cover Page embedding without browser CORS issues.
 */
app.get('/api/proxy-thumbnail', async (req, res, next) => {
  try {
    const videoId = String(req.query.videoId || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      throw new AppError('INVALID_VIDEO_ID', 'Valid 11-character videoId required.', 400);
    }
    const candidates = [
      `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    ];

    for (const thumbUrl of candidates) {
      const resp = await fetch(thumbUrl, { signal: AbortSignal.timeout(7000) });
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        // Convert WebP/any format cleanly to JPEG for universal jsPDF compatibility
        const jpegBuf = await sharp(buf).jpeg({ quality: 88 }).toBuffer();
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(jpegBuf);
      }
    }
    throw new AppError('THUMBNAIL_NOT_FOUND', 'Could not load video thumbnail.', 404);
  } catch (err) {
    return next(err);
  }
});

/**
 * 2A. Start an FFmpeg extraction job from an authorized uploaded video file.
 */
app.post(
  '/api/extract-upload',
  (req, _res, next) => {
    req.uploadJobId = crypto.randomUUID();
    next();
  },
  uploadVideo.single('video'),
  async (req, res, next) => {
    try {
      if (!req.file) {
        throw new AppError('MISSING_VIDEO', 'Please choose an authorized video file to process.', 400);
      }

      const jobId = req.uploadJobId;
      const mode = String(req.body.mode || 'scene_ai');
      const intervalSeconds = Math.max(2, Math.min(600, Number(req.body.intervalSeconds) || 10));
      const quality = ['original', 'high', 'compact'].includes(req.body.quality)
        ? req.body.quality
        : 'high';
      const maxFrames = Math.max(4, Math.min(120, Number(req.body.maxFrames) || 45));

      let videoInfo = {};
      if (req.body.videoInfo) {
        try {
          videoInfo = JSON.parse(req.body.videoInfo);
        } catch {
          videoInfo = {};
        }
      }

      const job = {
        id: jobId,
        status: 'processing',
        progress: 5,
        stage: 'Preparing uploaded video for FFmpeg...',
        cancelled: false,
        activeProcess: null,
        videoInfo: {
          title: videoInfo.title || req.file.originalname || 'Uploaded Video',
          channel: videoInfo.channel || 'Local Authorized Video',
          durationFormatted: videoInfo.durationFormatted || 'Detecting...',
          durationSeconds: videoInfo.durationSeconds || 0,
          thumbnail: videoInfo.thumbnail || '',
          videoId: videoInfo.videoId || '',
          url: videoInfo.url || ''
        },
        options: {
          videoPath: req.file.path,
          mode,
          intervalSeconds,
          quality,
          maxFrames
        },
        frames: [],
        error: null,
        updatedAt: Date.now()
      };

      jobs.set(jobId, job);

      // Run FFmpeg extraction asynchronously so frontend receives live progress & can cancel
      runFfmpegExtractionJob(job).catch((err) => {
        if (job.cancelled) {
          job.status = 'cancelled';
          job.stage = 'Extraction cancelled.';
        } else {
          job.status = 'error';
          job.error = err.message || 'Video extraction failed.';
          job.stage = 'Extraction failed.';
        }
        job.updatedAt = Date.now();
      });

      return res.status(202).json({ jobId, status: job.status });
    } catch (err) {
      return next(err);
    }
  }
);

/**
 * 2B. Receive real frames captured via browser Live Tab Capture (getDisplayMedia)
 * and run Sharp deduplication/sharpness + optimization on the server.
 */
app.post('/api/client-frames', async (req, res, next) => {
  try {
    const { videoInfo = {}, quality = 'high', frames = [] } = req.body || {};
    if (!Array.isArray(frames) || frames.length === 0) {
      throw new AppError('NO_FRAMES', 'No captured frames were provided.', 400);
    }

    const jobId = crypto.randomUUID();
    const finalDir = path.join(JOBS_ROOT, jobId, 'frames');
    await fsp.mkdir(finalDir, { recursive: true });

    const usePng = quality === 'original';
    const ext = usePng ? 'png' : 'jpg';
    const jpegQuality = quality === 'compact' ? 76 : 90;
    const maxWidth = quality === 'compact' ? 1440 : null;

    const savedFrames = [];
    const keptHashes = [];

    for (let i = 0; i < frames.length; i++) {
      const item = frames[i];
      const match = String(item.dataUrl || '').match(/^data:image\/(?:png|jpeg|webp);base64,(.+)$/i);
      if (!match) continue;

      const rawBuf = Buffer.from(match[1], 'base64');
      const metrics = await computeFrameMetrics(rawBuf);

      const isDup = keptHashes.some((h) => hammingDistance(h, metrics.dhash) <= 3);
      if (isDup && savedFrames.length > 0) continue;

      const idx = savedFrames.length + 1;
      const filename = `frame_${String(idx).padStart(3, '0')}.${ext}`;
      const outPath = path.join(finalDir, filename);

      const meta = await sharp(rawBuf).metadata();
      let pipeline = sharp(rawBuf);
      if (maxWidth && (meta.width || 0) > maxWidth) {
        pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
      }

      const outInfo = usePng
        ? await pipeline.png({ compressionLevel: 6 }).toFile(outPath)
        : await pipeline.jpeg({ quality: jpegQuality, mozjpeg: true }).toFile(outPath);

      keptHashes.push(metrics.dhash);
      savedFrames.push({
        id: `f_${idx}_${crypto.randomBytes(3).toString('hex')}`,
        index: idx,
        filename,
        url: `/api/jobs/${jobId}/frames/${filename}`,
        mimeType: usePng ? 'image/png' : 'image/jpeg',
        width: outInfo.width,
        height: outInfo.height,
        sizeBytes: outInfo.size,
        timestampSeconds: Number(item.timestampSeconds) || 0,
        timestampFormatted: formatTimestamp(Number(item.timestampSeconds) || 0),
        sharpness: Number(metrics.sharpness.toFixed(2)),
        reason: item.reason || 'Live screen change',
        selected: true,
        analysis: null
      });
    }

    if (savedFrames.length === 0) {
      throw new AppError('NO_FRAMES', 'Captured frames were duplicates or invalid images.', 422);
    }

    const job = {
      id: jobId,
      status: 'completed',
      progress: 100,
      stage: `Processed ${savedFrames.length} captured frames.`,
      cancelled: false,
      activeProcess: null,
      videoInfo,
      frames: savedFrames,
      updatedAt: Date.now()
    };

    jobs.set(jobId, job);
    return res.json({ jobId, videoInfo: job.videoInfo, frames: job.frames });
  } catch (err) {
    return next(err);
  }
});

/**
 * 2C. Direct 1-click YouTube URL frame extraction via local Chrome scanner.
 */
app.post('/api/extract-youtube', async (req, res, next) => {
  try {
    const {
      url,
      mode = 'scene_ai',
      intervalSeconds = 10,
      quality = 'high',
      maxFrames = 45
    } = req.body || {};

    const videoId = extractYouTubeVideoId(url);
    if (!videoId) {
      throw new AppError(
        'INVALID_URL',
        'Please enter a valid YouTube video URL (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...).',
        400
      );
    }

    const videoInfo = await fetchYouTubeMetadata(videoId);
    const jobId = crypto.randomUUID();
      const rawLimit = Number(maxFrames);
      const normalizedMaxFrames =
        Number.isFinite(rawLimit) && rawLimit === 0 ? 0 : Math.max(4, Math.min(1000, rawLimit || 0));

      const job = {
        id: jobId,
        status: 'processing',
        progress: 4,
        stage: 'Starting automated YouTube video scanner...',
        cancelled: false,
        activeProcess: null,
        activeBrowser: null,
        videoInfo,
        options: {
          videoId,
          mode: mode === 'interval' ? 'interval' : 'scene_ai',
          intervalSeconds: Math.max(2, Math.min(600, Number(intervalSeconds) || 30)),
          quality: ['original', 'high', 'compact'].includes(quality) ? quality : 'high',
          maxFrames: normalizedMaxFrames
        },
      frames: [],
      error: null,
      updatedAt: Date.now()
    };

    jobs.set(jobId, job);

    runBrowserYouTubeCaptureJob(job).catch((err) => {
      if (job.cancelled) {
        job.status = 'cancelled';
        job.stage = 'Extraction cancelled.';
      } else {
        job.status = 'error';
        job.error = err.message || 'Automated YouTube capture failed.';
        job.stage = 'Extraction failed.';
      }
      job.updatedAt = Date.now();
    });

    return res.status(202).json({ jobId, video: videoInfo, status: job.status });
  } catch (err) {
    return next(err);
  }
});

/**
 * Poll extraction job progress & retrieve extracted frames.
 */
app.get('/api/jobs/:jobId', (req, res, next) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return next(new AppError('JOB_NOT_FOUND', 'Extraction job not found or expired.', 404));
  }
  job.updatedAt = Date.now();
  return res.json({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    videoInfo: job.videoInfo,
    frames: job.frames || [],
    error: job.error
  });
});

/**
 * Cancel an active FFmpeg extraction job immediately.
 */
app.post('/api/jobs/:jobId/cancel', async (req, res, next) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return next(new AppError('JOB_NOT_FOUND', 'Extraction job not found.', 404));
  }
  job.cancelled = true;
  job.status = 'cancelled';
  job.stage = 'Extraction cancelled by user.';
  if (job.activeProcess) {
    try {
      job.activeProcess.kill('SIGKILL');
    } catch {
      // Ignore already exited
    }
  }
  if (job.activeBrowser) {
    try {
      await job.activeBrowser.close();
    } catch {
      // Ignore already closed
    }
  }
  await fsp.rm(path.join(JOBS_ROOT, job.id), { recursive: true, force: true }).catch(() => {});
  return res.json({ ok: true, status: 'cancelled' });
});

/**
 * Serve extracted frame image safely.
 */
app.get('/api/jobs/:jobId/frames/:filename', async (req, res, next) => {
  try {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      throw new AppError('JOB_NOT_FOUND', 'Frame session expired.', 404);
    }
    const safeName = path.basename(req.params.filename);
    const framePath = path.join(JOBS_ROOT, job.id, 'frames', safeName);
    if (!fs.existsSync(framePath)) {
      throw new AppError('FRAME_NOT_FOUND', 'Requested frame image was not found.', 404);
    }
    return res.sendFile(framePath);
  } catch (err) {
    return next(err);
  }
});

/**
 * 3. Local OCR + Sharp Frame Analysis (0% external AI API usage).
 */
app.post('/api/jobs/:jobId/analyze-frames', async (req, res, next) => {
  try {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      throw new AppError('JOB_NOT_FOUND', 'Extraction job not found or expired.', 404);
    }

    const { frameIds = [], language = 'en' } = req.body || {};
    const targetIds = new Set(Array.isArray(frameIds) && frameIds.length ? frameIds : job.frames.map((f) => f.id));
    const targetLang = language === 'hi' ? 'hi' : 'en';

    const updated = [];
    for (const frame of job.frames) {
      if (!targetIds.has(frame.id)) continue;

      const framePath = path.join(JOBS_ROOT, job.id, 'frames', frame.filename);
      if (!fs.existsSync(framePath)) continue;

      const analysis = await analyzeFrameLocally(framePath, frame, targetLang);
      frame.analysis = analysis;
      updated.push({ id: frame.id, analysis });
    }

    job.updatedAt = Date.now();
    return res.json({
      jobId: job.id,
      analyzedCount: updated.length,
      frames: job.frames
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// Explicit Safe Static Serving
// ---------------------------------------------------------------------------

const PUBLIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/style.css', 'style.css'],
  ['/script.js', 'script.js']
]);

app.get(['/', '/index.html', '/style.css', '/script.js'], (req, res, next) => {
  const filename = PUBLIC_FILES.get(req.path);
  if (!filename) return next();
  return res.sendFile(path.join(__dirname, filename));
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API endpoint not found.' } });
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({
      error: {
        code: 'UPLOAD_ERROR',
        message:
          err.code === 'LIMIT_FILE_SIZE'
            ? `Video file exceeds the ${MAX_UPLOAD_MB} MB upload limit.`
            : err.message
      }
    });
  }
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {})
      }
    });
  }

  console.error('[Server Error]', err);
  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected server error occurred while processing your video.'
    }
  });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SnapNotes running on http://0.0.0.0:${PORT}`);
  });
}

module.exports = app;
