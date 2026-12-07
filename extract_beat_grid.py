import os
import glob
import json
import numpy as np
import librosa

INPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\roop"
OUTPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\beats_json"


def analyze_track(filepath: str):
    base_name = os.path.splitext(os.path.basename(filepath))[0]
    y, sr = librosa.load(filepath, sr=44100, mono=True)
    duration = float(len(y) / sr)

    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
    bpm = float(np.atleast_1d(tempo)[0])
    beat_times = [float(t) for t in librosa.frames_to_time(beat_frames, sr=sr) if 0.0 <= t < duration]

    # 自動検出が少ない/ズレている場合のフォールバック（推定BPM等間隔）
    if len(beat_times) < 4 and bpm > 20:
        step = 60.0 / bpm
        beat_times = [float(t) for t in np.arange(0.0, duration, step)]

    data = {
        "track": base_name,
        "file": os.path.basename(filepath),
        "duration": round(duration, 4),
        "bpm": round(bpm, 2),
        "beats": [round(t, 4) for t in beat_times],
    }

    os.makedirs(OUTPUT_DIR, exist_ok=True)
    out_path = os.path.join(OUTPUT_DIR, f"{base_name}.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    print(f"出力: {out_path} (長さ: {duration:.2f}s, BPM: {bpm:.1f}, 拍数: {len(beat_times)})")


def main():
    files = []
    for ext in ("*.wav", "*.mp3", "*.ogg", "*.flac"):
        files.extend(glob.glob(os.path.join(INPUT_DIR, ext)))
    files = sorted(files)

    if not files:
        print(f"音源が見つかりません: {INPUT_DIR}")
        return

    for f in files:
        analyze_track(f)


if __name__ == "__main__":
    main()