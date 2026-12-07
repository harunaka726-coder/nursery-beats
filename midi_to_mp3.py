import os
import glob
import subprocess
import mido

INPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\midi"
OUTPUT_DIR = r"C:\Users\harun\OneDrive\2026\classicalbeats\midi_wav"

# 解凍したfluidsynthのbinフォルダ
FLUIDSYNTH_BIN_DIR = r"C:\Users\harun\fluidsynth-v2.6.3-win10-x64-cpp11\fluidsynth-v2.6.3-win10-x64-cpp11\bin"
FLUIDSYNTH_EXE = os.path.join(FLUIDSYNTH_BIN_DIR, "fluidsynth.exe")

# サウンドフォント
SOUNDFONT_PATH = r"C:\Users\harun\gm.sf2"
DEFAULT_BPM = 120.0


def detect_bpm(midi_path: str, default_bpm: float = 120.0) -> tuple[float, bool]:
    mid = mido.MidiFile(midi_path)
    tempos = []
    for track in mid.tracks:
        for msg in track:
            if msg.type == "set_tempo":
                tempos.append(round(mido.tempo2bpm(msg.tempo), 2))
    if not tempos:
        return default_bpm, False
    return tempos[0], len(set(tempos)) > 1


def render_wav(midi_path: str, wav_path: str):
    cmd = [
        FLUIDSYNTH_EXE,
        "-ni",
        "-F", wav_path,      # 先にオプションを指定
        "-r", "44100",
        SOUNDFONT_PATH,      # その後にサウンドフォントとMIDI
        midi_path,
    ]
    subprocess.run(cmd, check=True)


def main():
    if not os.path.exists(FLUIDSYNTH_EXE):
        print(f"fluidsynth.exe が見つかりません: {FLUIDSYNTH_EXE}")
        return

    if not os.path.exists(SOUNDFONT_PATH):
        print(f"サウンドフォントが見つかりません: {SOUNDFONT_PATH}")
        return

    midi_files = sorted(
        glob.glob(os.path.join(INPUT_DIR, "*.mid")) +
        glob.glob(os.path.join(INPUT_DIR, "*.midi"))
    )
    if not midi_files:
        print(f"MIDIファイルが見つかりません: {INPUT_DIR}")
        return

    os.makedirs(OUTPUT_DIR, exist_ok=True)
    print(f"使用FluidSynth: {FLUIDSYNTH_EXE}")

    for path in midi_files:
        base_name = os.path.splitext(os.path.basename(path))[0]
        bpm, has_changes = detect_bpm(path, DEFAULT_BPM)
        out_path = os.path.join(OUTPUT_DIR, f"{base_name}_{int(round(bpm))}bpm.wav")
        render_wav(path, out_path)
        note = " (曲中にテンポ変化あり)" if has_changes else ""
        print(f"完了: {os.path.basename(out_path)} [BPM: {bpm}]{note}")


if __name__ == "__main__":
    main()