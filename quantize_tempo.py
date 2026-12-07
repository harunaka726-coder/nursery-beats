import os
import glob
import numpy as np
import librosa
import soundfile as sf
import pyrubberband as pyrb

INPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\roop"
OUTPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\roop_fixed"
TARGET_BPM = 90.0  # 揃えたい固定BPM


def stretch_segment(seg: np.ndarray, sr: int, target_duration: float) -> np.ndarray:
    if len(seg) == 0 or target_duration <= 0:
        return np.array([], dtype=np.float32)

    current_duration = len(seg) / sr
    # 极端な伸縮（0.5倍未満や2.0倍超）は音質が崩れやすいため制限
    rate = np.clip(current_duration / target_duration, 0.6, 1.67)

    try:
        # rate > 1 で速く（短く）、rate < 1 で遅く（長く）なる
        stretched = pyrb.time_stretch(seg, sr, rate)
    except Exception:
        # rubberband未導入時のフォールバック
        stretched = librosa.effects.time_stretch(seg, rate=rate)

    target_len = int(round(target_duration * sr))
    if len(stretched) > target_len:
        stretched = stretched[:target_len]
    elif len(stretched) < target_len:
        stretched = np.pad(stretched, (0, target_len - len(stretched)))

    return stretched.astype(np.float32)


def process_track(filepath: str, target_bpm: float):
    base_name = os.path.splitext(os.path.basename(filepath))[0]
    print(f"\n=== 処理中: {base_name} (目標: {target_bpm} BPM) ===")

    y, sr = librosa.load(filepath, sr=44100, mono=True)
    _, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
    beat_times = librosa.frames_to_time(beat_frames, sr=sr)

    # 先頭と末尾を境界として追加
    total_sec = len(y) / sr
    boundaries = [0.0]
    for t in beat_times:
        if 0.05 < t < total_sec - 0.05:
            boundaries.append(float(t))
    boundaries.append(total_sec)

    target_beat_sec = 60.0 / target_bpm
    output_chunks = []

    for i in range(len(boundaries) - 1):
        start_t = boundaries[i]
        end_t = boundaries[i + 1]
        seg_dur = end_t - start_t

        start_idx = int(round(start_t * sr))
        end_idx = int(round(end_t * sr))
        seg = y[start_idx:end_idx]

        # 最初の区間や最後の端数は元の比率を活かしつつ、拍単位の区間は固定拍長に近づける
        if i == 0 or i == len(boundaries) - 2:
            # 元の長さを維持（または極端なズレだけ補正）
            expected_beats = max(1, round(seg_dur / target_beat_sec))
            ideal_dur = expected_beats * target_beat_sec
            # 大きく乖離している場合のみ補正
            if abs(seg_dur - ideal_dur) / max(ideal_dur, 1e-6) < 0.35:
                out_dur = ideal_dur
            else:
                out_dur = seg_dur
        else:
            # 拍間隔が 2拍分くらい空いている場合は 2 * target_beat_sec に合わせる
            beats_in_seg = max(1, int(round(seg_dur / target_beat_sec)))
            out_dur = beats_in_seg * target_beat_sec

        stretched_seg = stretch_segment(seg, sr, out_dur)
        output_chunks.append(stretched_seg)

    result = np.concatenate(output_chunks) if output_chunks else y
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    out_path = os.path.join(OUTPUT_DIR, f"{base_name}_{int(target_bpm)}bpm_fixed.wav")
    sf.write(out_path, result, sr)
    print(f"完了 -> {out_path} (長さ: {len(result)/sr:.2f}秒)")


def main():
    files = []
    for ext in ("*.wav", "*.mp3", "*.ogg", "*.flac"):
        files.extend(glob.glob(os.path.join(INPUT_DIR, ext)))
    files = sorted(files)

    if not files:
        print(f"音源が見つかりません: {INPUT_DIR}")
        return

    for f in files:
        process_track(f, TARGET_BPM)


if __name__ == "__main__":
    main()