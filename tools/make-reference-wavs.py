#!/usr/bin/env python3
"""Writes the reference WAVs the wasm check measures, with analytically known true peaks.

    python3 tools/make-reference-wavs.py

Each file is a pure sine, so its true peak is exactly its amplitude in dBTP — an independent
answer the estimator has to reproduce, and the yardstick its accuracy is measured against.

FFmpeg's `ebur128` true peak is recorded as well, as a *comparison*, not as a yardstick: its
interpolator is libebur128's own windowed sinc rather than the Annex's coefficient table, and on
these files it reads up to 0.5 dB *above* the analytic truth (see docs/gate2-truepeak.md).
"""

import json
import math
import os
import pathlib
import shutil
import struct
import subprocess
from typing import Optional

HERE = pathlib.Path(__file__).resolve().parent
RATE = 48000


def find_ffmpeg() -> str:
    for candidate in [os.environ.get("FFMPEG"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]:
        if candidate and shutil.which(candidate):
            return candidate
    for candidate in sorted(pathlib.Path.home().glob(".hermes/tools/ffmpeg-*/ffmpeg")):
        return str(candidate)
    return ""


def ffmpeg_true_peak(ffmpeg: str, path: pathlib.Path) -> Optional[float]:
    """FFmpeg's ebur128 true peak in dBFS, or None when ffmpeg is unavailable."""
    if not ffmpeg:
        return None
    try:
        result = subprocess.run(
            [ffmpeg, "-hide_banner", "-nostats", "-i", str(path),
             "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True, text=True, timeout=120,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    lines = result.stderr.splitlines()
    for index, line in enumerate(lines):
        if "True peak" in line and index + 1 < len(lines):
            try:
                return float(lines[index + 1].split()[-2])
            except (ValueError, IndexError):
                return None
    return None


def write_float32_wav(path: pathlib.Path, interleaved: list[float], channels: int) -> None:
    """32-bit IEEE float WAV (format 3), which is what the Annex's workflow produces."""
    data = b"".join(struct.pack("<f", value) for value in interleaved)
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 3, channels, RATE, RATE * channels * 4, channels * 4, 32)
    header += b"data" + struct.pack("<I", len(data))
    path.write_bytes(header + data)


def sine(frames: int, amplitude: float, fnorm: float, phase: float) -> list[float]:
    return [amplitude * math.sin(2.0 * math.pi * fnorm * n + phase) for n in range(frames)]


CASES = [
    {
        "path": "tools/reference/fs4-phase45.wav",
        "describe": "fs/4 sine, 45 deg off the grid: sample peak -4.95 dBFS, true peak = amplitude",
        "frames": 48000,
        "amplitude": 0.8,
        "fnorm": 0.25,
        "phase": math.pi / 4,
    },
    {
        "path": "tools/reference/near-nyquist-045.wav",
        "describe": "0.45 of the rate: the Annex's worst case for a 4x estimate",
        "frames": 48000,
        "amplitude": 0.9,
        "fnorm": 0.45,
        "phase": 0.0,
    },
    {
        "path": "tools/reference/mid-0.15.wav",
        "describe": "0.15 of the rate, a case every estimator should agree on",
        "frames": 48000,
        "amplitude": 0.7,
        "fnorm": 0.15,
        "phase": 0.3,
    },
]


def main() -> None:
    (HERE / "reference").mkdir(exist_ok=True)
    ffmpeg = find_ffmpeg()
    print(f"ffmpeg: {ffmpeg or 'not found (ffmpeg column left empty)'}\n")
    record = []
    for case in CASES:
        mono = sine(case["frames"], case["amplitude"], case["fnorm"], case["phase"])
        interleaved = [value for sample in mono for value in (sample, sample)]
        target = HERE.parent / case["path"]
        write_float32_wav(target, interleaved, 2)
        entry = {
            "path": case["path"],
            "describe": case["describe"],
            "fnorm": case["fnorm"],
            "analytic_dbtp": 20.0 * math.log10(case["amplitude"]),
            "sample_peak_dbfs": 20.0 * math.log10(max(abs(v) for v in mono)),
            "ffmpeg_dbtp": ffmpeg_true_peak(ffmpeg, target),
        }
        record.append(entry)
        ffmpeg_text = f"{entry['ffmpeg_dbtp']:+.2f}" if entry["ffmpeg_dbtp"] is not None else "n/a"
        print(f"{case['path']}\n"
              f"  analytic true peak {entry['analytic_dbtp']:+.4f} dBTP, sample peak "
              f"{entry['sample_peak_dbfs']:+.4f} dBFS, ffmpeg ebur128 {ffmpeg_text} dBFS")

    (HERE / "reference-truepeak.json").write_text(
        json.dumps({"rate": RATE, "files": record}, indent=2) + "\n"
    )
    print(f"\nwrote {HERE / 'reference-truepeak.json'}")


if __name__ == "__main__":
    main()
