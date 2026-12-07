const express = require('express');
const fs = require('fs/promises');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DIRS = {
  roop: path.join(ROOT, 'nursery-rhyme'),
  beats: path.join(ROOT, 'beats'),
  full: path.join(ROOT, 'midi_wav'),
};
const AUDIO_EXT = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.aac', '.flac', '.webm']);
const SONGS_JSON = path.join(ROOT, '..', 'humguesser', 'src', 'data', 'songs.json');
const LOCAL_TITLE_IDS = path.join(ROOT, 'data', 'song-title-ids.json');

const EXTRA_IDS = {
  'ten little indians': '009',
  'ive been working on the railroad': '015',
  'parade of the tin soldiers': '018',
  'funiculi funicula': '076',
  'jingle bells': '081',
  bolero: '098',
};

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

function normTitle(s) {
  return String(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[',.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function displayName(file) {
  return path.parse(file).name; // 拡張子なし
}

async function loadTitleMap() {
  const map = new Map();
  try {
    const songs = JSON.parse(await fs.readFile(SONGS_JSON, 'utf8'));
    for (const s of songs) map.set(normTitle(s.title.en), s.id);
  } catch {
    try {
      const local = JSON.parse(await fs.readFile(LOCAL_TITLE_IDS, 'utf8'));
      for (const [title, id] of Object.entries(local)) map.set(normTitle(title), id);
    } catch { /* empty */ }
  }
  for (const [k, id] of Object.entries(EXTRA_IDS)) map.set(k, id);
  return map;
}

function songBase(file) {
  return displayName(file).replace(/_\d+(?:\.\d+)?bpm$/i, '');
}

const app = express();

app.get('/api/files', async (_req, res) => {
  const [roopFiles, beatFiles, fullFiles, titleMap] = await Promise.all([
    listAudio(DIRS.roop),
    listAudio(DIRS.beats),
    listAudio(DIRS.full),
    loadTitleMap(),
  ]);

  const fullById = new Map();
  for (const f of fullFiles) {
    const m = f.match(/^(\d{3})_/);
    if (m && !fullById.has(m[1])) fullById.set(m[1], f);
  }

  const roop = roopFiles.map((file) => {
    const label = displayName(file);
    const id = titleMap.get(normTitle(songBase(file))) || EXTRA_IDS[normTitle(songBase(file))] || null;
    return { file, label, full: id ? fullById.get(id) || null : null };
  });

  const beats = beatFiles.map((file) => ({ file, label: displayName(file) }));

  res.set('Cache-Control', 'no-store');
  res.json({ roop, beats });
});

app.use('/audio/roop', express.static(DIRS.roop));
app.use('/audio/beats', express.static(DIRS.beats));
app.use('/audio/full', express.static(DIRS.full));

app.get('/manifest.webmanifest', (_req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(ROOT, 'public', 'manifest.webmanifest'));
});

app.use(express.static(path.join(ROOT, 'public')));

app.listen(PORT, () => {
  console.log(`Nursery Beats running: http://localhost:${PORT}`);
});

