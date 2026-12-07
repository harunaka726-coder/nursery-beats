#!/usr/bin/env node
/**
 * Build a Cloudflare Pages–ready static site into dist/
 * - Copies public/
 * - Copies nursery-rhyme → audio/roop, beats → audio/beats
 * - Transcodes files > 24MB to MP3 (Pages limit is 25MB)
 * - Writes files.json for the client
 */
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const MAX_BYTES = 24 * 1024 * 1024;
const AUDIO_EXT = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.aac', '.flac', '.webm']);

const EXTRA_IDS = {
  'ten little indians': '009',
  'ive been working on the railroad': '015',
  'parade of the tin soldiers': '018',
  'funiculi funicula': '076',
  'jingle bells': '081',
  bolero: '098',
};

function normTitle(s) {
  return String(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[',.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function displayName(file) {
  return path.parse(file).name;
}

function songBase(file) {
  return displayName(file).replace(/_\d+(?:\.\d+)?bpm$/i, '');
}

async function rmrf(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) await copyDir(from, to);
    else await fs.copyFile(from, to);
  }
}

async function listAudio(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

function resolveFfmpeg() {
  try {
    const require = createRequire(import.meta.url);
    return require('ffmpeg-static');
  } catch {
    return null;
  }
}

async function ensureUnderLimit(srcFile, destDir) {
  const base = path.basename(srcFile);
  const dest = path.join(destDir, base);
  const st = await fs.stat(srcFile);
  if (st.size <= MAX_BYTES) {
    await fs.copyFile(srcFile, dest);
    return base;
  }

  const ffmpeg = resolveFfmpeg();
  const mp3Name = path.parse(base).name + '.mp3';
  const mp3Dest = path.join(destDir, mp3Name);
  if (!ffmpeg) {
    console.warn(`[warn] ${base} is ${(st.size / 1e6).toFixed(1)}MB (>24MB) and ffmpeg-static is missing; copying anyway (Pages may reject)`);
    await fs.copyFile(srcFile, dest);
    return base;
  }

  console.log(`[transcode] ${base} (${(st.size / 1e6).toFixed(1)}MB) → ${mp3Name}`);
  const r = spawnSync(ffmpeg, [
    '-y', '-i', srcFile,
    '-codec:a', 'libmp3lame', '-qscale:a', '4',
    mp3Dest,
  ], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.warn(`[warn] transcode failed for ${base}: ${r.stderr?.slice(0, 200)}`);
    await fs.copyFile(srcFile, dest);
    return base;
  }
  const outSt = await fs.stat(mp3Dest);
  if (outSt.size > MAX_BYTES) {
    console.warn(`[warn] ${mp3Name} still ${(outSt.size / 1e6).toFixed(1)}MB`);
  }
  return mp3Name;
}

async function copyAudioFolder(srcDir, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  const names = await listAudio(srcDir);
  const mapping = new Map(); // original file → deployed file
  for (const name of names) {
    const deployed = await ensureUnderLimit(path.join(srcDir, name), destDir);
    mapping.set(name, deployed);
  }
  return mapping;
}

async function main() {
  console.log('Building static site → dist/');
  await rmrf(DIST);
  await copyDir(path.join(ROOT, 'public'), DIST);

  const roopMap = await copyAudioFolder(
    path.join(ROOT, 'nursery-rhyme'),
    path.join(DIST, 'audio', 'roop')
  );
  const beatMap = await copyAudioFolder(
    path.join(ROOT, 'beats'),
    path.join(DIST, 'audio', 'beats')
  );

  // Full midi_wav tracks are too large for Pages/GitHub — omit `full`
  const roop = [...roopMap.entries()].map(([orig, deployed]) => ({
    file: deployed,
    label: displayName(orig),
    full: null,
  })).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  const beats = [...beatMap.entries()].map(([orig, deployed]) => ({
    file: deployed,
    label: displayName(orig),
  })).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  // Keep EXTRA_IDS available for future full-track hosting
  void EXTRA_IDS;
  void normTitle;
  void songBase;

  await fs.writeFile(
    path.join(DIST, 'files.json'),
    JSON.stringify({ roop, beats }, null, 2)
  );

  // Cloudflare: correct MIME for webmanifest
  await fs.writeFile(
    path.join(DIST, '_headers'),
    `/manifest.webmanifest
  Content-Type: application/manifest+json
`
  );

  console.log(`Done. ${roop.length} songs, ${beats.length} beats.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
