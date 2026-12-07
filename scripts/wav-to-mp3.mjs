#!/usr/bin/env node
/** Convert all .wav under given dirs to .mp3, then remove the .wav on success. */
import fs from 'fs/promises';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');

const dirs = process.argv.slice(2).map((d) => path.resolve(ROOT, d));
if (!dirs.length) {
  console.error('Usage: node scripts/wav-to-mp3.mjs <dir> [dir...]');
  process.exit(1);
}
if (!ffmpeg) {
  console.error('ffmpeg-static not found');
  process.exit(1);
}

async function listWav(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && path.extname(e.name).toLowerCase() === '.wav')
    .map((e) => path.join(dir, e.name));
}

async function convertOne(wavPath) {
  const mp3Path = wavPath.replace(/\.wav$/i, '.mp3');
  const r = spawnSync(ffmpeg, [
    '-y',
    '-i', wavPath,
    '-codec:a', 'libmp3lame',
    '-qscale:a', '2',
    mp3Path,
  ], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(r.stderr?.slice(0, 400) || `ffmpeg failed for ${wavPath}`);
  }
  await fs.access(mp3Path);
  await fs.unlink(wavPath);
  return mp3Path;
}

async function main() {
  let ok = 0;
  let fail = 0;
  for (const dir of dirs) {
    const files = await listWav(dir);
    console.log(`\n${dir}  (${files.length} wav)`);
    for (let i = 0; i < files.length; i++) {
      const wav = files[i];
      const name = path.basename(wav);
      process.stdout.write(`[${i + 1}/${files.length}] ${name} ... `);
      try {
        const out = await convertOne(wav);
        const st = await fs.stat(out);
        console.log(`ok (${(st.size / 1e6).toFixed(1)}MB)`);
        ok++;
      } catch (err) {
        console.log('FAIL');
        console.error(' ', err.message || err);
        fail++;
      }
    }
  }
  console.log(`\nDone. converted=${ok} failed=${fail}`);
  if (fail) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
