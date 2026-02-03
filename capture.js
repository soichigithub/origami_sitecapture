#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

/**
 * Capture options
 * @typedef {Object} CaptureOptions
 * @property {string} url - Start URL
 * @property {number} [depth=1] - Max crawl depth
 * @property {string} [outDir='captures'] - Output directory
 * @property {string} [format='jpg'] - Image format (jpg|png)
 * @property {number} [concurrency=2] - Number of concurrent workers
 * @property {string} [waitUntil='networkidle'] - Page load wait condition
 * @property {number} [timeout=45000] - Page load timeout in ms
 * @property {boolean} [sameOriginOnly=true] - Only follow same-origin links
 * @property {number} [viewportWidth=1366] - Viewport width
 * @property {number} [viewportHeight=900] - Viewport height
 * @property {function} [onProgress] - Progress callback
 */

/**
 * Progress info
 * @typedef {Object} ProgressInfo
 * @property {string} type - 'start'|'page'|'error'|'done'
 * @property {string} [url] - Current URL
 * @property {number} [depth] - Current depth
 * @property {number} [completed] - Completed pages count
 * @property {number} [total] - Total discovered pages
 * @property {string} [error] - Error message
 * @property {string} [filePath] - Saved file path
 */

function normalizeUrl(u) {
  try {
    const url = new URL(u);
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function isHttpUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function sameOrigin(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin;
  } catch {
    return false;
  }
}

function fileNameForUrl(u, format) {
  const url = new URL(u);
  const safePath = url.pathname
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .replace(/^\//, '')
    .replace(/[^\w\-./]/g, '_')
    .replace(/\//g, '__');
  const base = (safePath && safePath.length > 0) ? safePath : 'index';
  const hash = crypto.createHash('sha1').update(u).digest('hex').slice(0, 10);
  const ext = (format === 'jpeg' || format === 'jpg') ? 'jpg' : 'png';
  return `${url.hostname}__${base}__${hash}.${ext}`;
}

async function extractLinks(page, baseUrl) {
  const hrefs = await page.$$eval('a[href]', (as) => as.map(a => a.getAttribute('href')));
  const out = new Set();
  for (const h of hrefs) {
    if (!h) continue;
    const trimmed = h.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('mailto:') || trimmed.startsWith('tel:') || trimmed.startsWith('javascript:')) continue;
    try {
      const abs = new URL(trimmed, baseUrl).toString();
      out.add(abs);
    } catch {}
  }
  return Array.from(out);
}

async function workerLoop(id, browser, queue, visited, options, state) {
  const { outDir, format, waitUntil, timeout, sameOriginOnly, viewportWidth, viewportHeight, onProgress, startUrl, maxDepth } = options;

  const page = await browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });

  try {
    while (true) {
      let job;

      // Safely get next job
      while (true) {
        job = queue.shift();
        if (job) break;

        // No job available - check if other workers are still active
        state.activeWorkers--;
        if (state.activeWorkers === 0 && queue.length === 0) {
          // All workers idle and queue empty - we're done
          return;
        }

        // Wait for other workers to potentially add more URLs
        await new Promise(r => setTimeout(r, 100));
        state.activeWorkers++;

        // Re-check queue
        if (queue.length === 0 && state.activeWorkers === 1) {
          // Still empty and we're the only active worker
          state.activeWorkers--;
          return;
        }
      }

      const { url, depth } = job;

      try {
        await page.goto(url, { waitUntil, timeout });

        const depthDir = path.join(outDir, `depth_${depth}`);
        fs.mkdirSync(depthDir, { recursive: true });

        const filePath = path.join(depthDir, fileNameForUrl(url, format));
        await page.screenshot({
          path: filePath,
          fullPage: true,
          type: (format === 'jpg' || format === 'jpeg') ? 'jpeg' : 'png',
          quality: (format === 'jpg' || format === 'jpeg') ? 85 : undefined,
        });

        state.completed++;

        if (onProgress) {
          onProgress({
            type: 'page',
            url,
            depth,
            completed: state.completed,
            total: visited.size,
            filePath,
          });
        }

        if (depth < maxDepth) {
          const links = await extractLinks(page, url);
          for (const l of links) {
            const n = normalizeUrl(l);
            if (!n) continue;
            if (!isHttpUrl(n)) continue;
            if (sameOriginOnly && !sameOrigin(startUrl, n)) continue;
            if (visited.has(n)) continue;
            visited.add(n);
            queue.push({ url: n, depth: depth + 1 });
          }
        }
      } catch (e) {
        state.completed++;
        if (onProgress) {
          onProgress({
            type: 'error',
            url,
            depth,
            completed: state.completed,
            total: visited.size,
            error: e.message || String(e),
          });
        }
      }
    }
  } finally {
    await page.close();
  }
}

/**
 * Run capture
 * @param {CaptureOptions} options
 * @returns {Promise<{pages: number, outDir: string}>}
 */
async function capture(options) {
  const {
    url,
    depth: maxDepth = 1,
    outDir = 'captures',
    format = 'jpg',
    concurrency = 2,
    waitUntil = 'networkidle',
    timeout = 45000,
    sameOriginOnly = true,
    viewportWidth = 1366,
    viewportHeight = 900,
    onProgress = null,
  } = options;

  if (!url) throw new Error('URL is required');

  const normalizedFormat = (format || 'jpg').toLowerCase();
  if (!['jpg', 'jpeg', 'png'].includes(normalizedFormat)) {
    throw new Error('Format must be jpg, jpeg, or png');
  }

  const startUrl = normalizeUrl(url);
  if (!startUrl) throw new Error('Invalid URL');

  fs.mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const queue = [{ url: startUrl, depth: 0 }];
  const visited = new Set([startUrl]);
  const state = {
    activeWorkers: concurrency,
    completed: 0,
  };

  if (onProgress) {
    onProgress({ type: 'start', url: startUrl, total: 1 });
  }

  const workerOptions = {
    outDir,
    format: normalizedFormat,
    waitUntil,
    timeout,
    sameOriginOnly,
    viewportWidth,
    viewportHeight,
    onProgress,
    startUrl,
    maxDepth,
  };

  const workers = [];
  for (let i = 0; i < concurrency; i++) {
    workers.push(workerLoop(i + 1, browser, queue, visited, workerOptions, state));
  }

  await Promise.all(workers);
  await browser.close();

  if (onProgress) {
    onProgress({ type: 'done', completed: state.completed, total: visited.size });
  }

  return { pages: visited.size, outDir };
}

// CLI mode
if (require.main === module) {
  function getArg(name, def = undefined) {
    const i = process.argv.indexOf(`--${name}`);
    if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
    return def;
  }

  const url = getArg('url');
  if (!url) {
    console.error('Usage: node capture.js --url https://example.com --depth 2 [--out captures] [--format jpg|png]');
    process.exit(1);
  }

  capture({
    url,
    depth: parseInt(getArg('depth', '1'), 10),
    outDir: getArg('out', 'captures'),
    format: getArg('format', 'jpg'),
    concurrency: parseInt(getArg('concurrency', '2'), 10),
    waitUntil: getArg('waitUntil', 'networkidle'),
    timeout: parseInt(getArg('timeout', '45000'), 10),
    sameOriginOnly: (getArg('sameOrigin', 'true') || 'true') === 'true',
    viewportWidth: parseInt(getArg('viewportWidth', '1366'), 10),
    viewportHeight: parseInt(getArg('viewportHeight', '900'), 10),
    onProgress: (info) => {
      if (info.type === 'page') {
        console.log(`[${info.completed}/${info.total}] depth=${info.depth} ${info.url}`);
      } else if (info.type === 'error') {
        console.warn(`[${info.completed}/${info.total}] FAILED depth=${info.depth} ${info.url}: ${info.error}`);
      } else if (info.type === 'done') {
        console.log(`Done. pages=${info.total} output=captures`);
      }
    },
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { capture };
