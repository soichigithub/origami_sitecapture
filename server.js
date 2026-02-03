'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const archiver = require('archiver');
const { capture } = require('./capture');

const app = express();
const PORT = process.env.PORT || 3000;

// Job storage (in-memory)
const jobs = new Map();

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// API: Start capture job
app.post('/api/capture', (req, res) => {
  const {
    url,
    depth = 1,
    format = 'jpg',
    viewportWidth = 1366,
    sameOriginOnly = true,
    timeout = 45000,
  } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  // Validate URL
  try {
    new URL(url);
  } catch {
    return res.status(400).json({ error: 'Invalid URL format' });
  }

  // Validate depth
  const depthNum = Math.min(Math.max(0, parseInt(depth, 10) || 0), 3);

  // Create job
  const jobId = uuidv4();
  const outDir = path.join(__dirname, 'captures', jobId);

  const job = {
    id: jobId,
    url,
    status: 'running',
    progress: {
      completed: 0,
      total: 1,
      currentUrl: url,
      errors: [],
    },
    outDir,
    createdAt: new Date().toISOString(),
  };

  jobs.set(jobId, job);

  // Run capture in background
  capture({
    url,
    depth: depthNum,
    outDir,
    format,
    viewportWidth: parseInt(viewportWidth, 10) || 1366,
    viewportHeight: 900,
    sameOriginOnly: sameOriginOnly !== false,
    timeout: parseInt(timeout, 10) || 45000,
    concurrency: 2,
    onProgress: (info) => {
      if (info.type === 'start') {
        job.progress.currentUrl = info.url;
      } else if (info.type === 'page') {
        job.progress.completed = info.completed;
        job.progress.total = info.total;
        job.progress.currentUrl = info.url;
      } else if (info.type === 'error') {
        job.progress.completed = info.completed;
        job.progress.total = info.total;
        job.progress.errors.push({ url: info.url, error: info.error });
      } else if (info.type === 'done') {
        job.progress.completed = info.completed;
        job.progress.total = info.total;
      }
    },
  })
    .then((result) => {
      job.status = 'completed';
      job.result = result;
    })
    .catch((err) => {
      job.status = 'failed';
      job.error = err.message;
    });

  res.json({ jobId, status: 'started' });
});

// API: Get job status
app.get('/api/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  res.json({
    id: job.id,
    url: job.url,
    status: job.status,
    progress: job.progress,
    error: job.error,
    createdAt: job.createdAt,
  });
});

// API: Download ZIP
app.get('/api/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  if (job.status !== 'completed') {
    return res.status(400).json({ error: 'Job is not completed yet' });
  }

  if (!fs.existsSync(job.outDir)) {
    return res.status(404).json({ error: 'Output directory not found' });
  }

  // Create ZIP stream
  const archive = archiver('zip', { zlib: { level: 5 } });

  res.attachment(`capture_${job.id.slice(0, 8)}.zip`);
  archive.pipe(res);

  archive.directory(job.outDir, false);
  archive.finalize();
});

// API: List jobs
app.get('/api/jobs', (req, res) => {
  const jobList = Array.from(jobs.values())
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 20)
    .map((j) => ({
      id: j.id,
      url: j.url,
      status: j.status,
      progress: j.progress,
      createdAt: j.createdAt,
    }));

  res.json(jobList);
});

// API: Delete job
app.delete('/api/jobs/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  // Delete output directory
  if (fs.existsSync(job.outDir)) {
    fs.rmSync(job.outDir, { recursive: true, force: true });
  }

  jobs.delete(req.params.jobId);
  res.json({ success: true });
});

// Start server
app.listen(PORT, () => {
  console.log(`Site Capture server running at http://localhost:${PORT}`);
});
