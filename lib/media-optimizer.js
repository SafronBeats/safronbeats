'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');

const COVER_WIDTHS = new Set([128, 256, 480, 768, 1024, 1400]);

class MediaOptimizer {
  constructor(uploadDir) {
    this.uploadDir = path.resolve(uploadDir);
    this.cacheDir = path.join(this.uploadDir, '_optimized');
    this.inFlight = new Map();
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  resolve(relativePath) {
    const absolute = path.resolve(this.uploadDir, String(relativePath || ''));
    if (absolute !== this.uploadDir && !absolute.startsWith(`${this.uploadDir}${path.sep}`)) {
      throw new Error('Media path escapes the upload directory.');
    }
    return absolute;
  }

  version(relativePath) {
    try {
      const stat = fs.statSync(this.resolve(relativePath));
      return `${Math.floor(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}`;
    } catch {
      return '0';
    }
  }

  cacheControl(res, requestedVersion, actualVersion) {
    if (requestedVersion && String(requestedVersion) === String(actualVersion)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }

  cachePath(beatId, kind, version, suffix) {
    const safeId = String(beatId).replace(/[^a-zA-Z0-9_-]/g, '');
    const digest = crypto.createHash('sha256').update(`${beatId}:${kind}:${version}:${suffix}`).digest('hex').slice(0, 20);
    const dir = path.join(this.cacheDir, safeId);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${kind}-${digest}.${suffix.includes('webp') ? 'webp' : 'mp3'}`);
  }

  cleanupBeat(beatId) {
    const safeId = String(beatId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return;
    try {
      fs.rmSync(path.join(this.cacheDir, safeId), { recursive: true, force: true });
    } catch (_) {}
  }

  async cover(beatId, relativePath, width) {
    if (!COVER_WIDTHS.has(Number(width))) throw Object.assign(new Error('Unsupported cover width.'), { status: 400 });
    const original = this.resolve(relativePath);
    const version = this.version(relativePath);
    const output = this.cachePath(beatId, 'cover', version, `webp-${Number(width)}`);
    if (fs.existsSync(output)) return { filePath: output, version, optimized: true };
    if (this.inFlight.has(output)) return this.inFlight.get(output);

    const promise = (async () => {
      const metadata = await sharp(original).metadata();
      if (metadata.pages > 1) return { filePath: original, version, optimized: false };
      const temp = `${output}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await sharp(original)
          .rotate()
          .resize({ width: Number(width), withoutEnlargement: true })
          .webp({ quality: 82, effort: 4 })
          .toFile(temp);
        fs.renameSync(temp, output);
        return { filePath: output, version, optimized: true };
      } finally {
        try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
      }
    })();
    this.inFlight.set(output, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(output);
    }
  }

  async preview(beatId, relativePath) {
    const original = this.resolve(relativePath);
    const version = this.version(relativePath);
    if (!ffmpegPath) return { filePath: original, version, optimized: false };
    const output = this.cachePath(beatId, 'preview', version, 'mp3-128k');
    if (fs.existsSync(output)) return { filePath: output, version, optimized: true };
    if (this.inFlight.has(output)) return this.inFlight.get(output);

    const promise = new Promise((resolve, reject) => {
      const temp = `${output}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.mp3`;
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', original,
        '-map', '0:a:0', '-vn', '-map_metadata', '-1',
        '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100',
        '-write_xing', '1', temp,
      ];
      const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0 && fs.existsSync(temp)) {
          try {
            fs.renameSync(temp, output);
            resolve({ filePath: output, version, optimized: true });
          } catch (error) {
            reject(error);
          }
        } else {
          reject(new Error(`Preview encoder exited ${code}: ${stderr.slice(-500)}`));
        }
        try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
      });
    });
    this.inFlight.set(output, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(output);
    }
  }
}

module.exports = { MediaOptimizer, COVER_WIDTHS };
