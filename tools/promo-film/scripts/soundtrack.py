"""Soundtrack for the film: sound effects at the cue times each segment logged (out/segments/*.events.json),
voiced like the app's own chimes (sine/triangle arpeggios with an octave shimmer, see
apps/web/src/services/audioChimes.ts), over a light procedural BGM bed.

usage: soundtrack.py <out.wav> <segment>[@<music energy 0..1>] ...   (segments play back to back)
"""
import json
import sys
import wave
from pathlib import Path

import numpy as np

SR = 48_000
OUT = Path(__file__).resolve().parent.parent / "out"
rng = np.random.default_rng(7)


def note_hz(name: str) -> float:
    names = {"C": -9, "D": -7, "E": -5, "F": -4, "G": -2, "A": 0, "B": 2}
    base = names[name[0]]
    i = 1
    if name[i:i + 1] == "#":
        base += 1
        i += 1
    elif name[i:i + 1] == "b":
        base -= 1
        i += 1
    octave = int(name[i:])
    return 440.0 * 2 ** ((base + (octave - 4) * 12) / 12)


def osc(wave_kind: str, freq, n: int) -> np.ndarray:
    t = np.arange(n) / SR
    phase = 2 * np.pi * (np.cumsum(np.full(n, freq) if np.isscalar(freq) else freq) / SR) if not np.isscalar(freq) else 2 * np.pi * freq * t
    if wave_kind == "sine":
        return np.sin(phase)
    if wave_kind == "triangle":
        return 2 / np.pi * np.arcsin(np.sin(phase))
    if wave_kind == "saw":
        return 2 * ((phase / (2 * np.pi)) % 1.0) - 1
    raise ValueError(wave_kind)


def env(n: int, attack: float, peak: float) -> np.ndarray:
    """Exponential attack to peak, then exponential decay to silence over the note (like the app)."""
    a = max(1, int(attack * SR))
    e = np.empty(n)
    e[:a] = np.geomspace(1e-4, peak, a) if a < n else np.geomspace(1e-4, peak, n)[:a]
    if n > a:
        e[a:] = np.geomspace(peak, 1e-4, n - a)
    return e


def tone(freq: float, dur: float, wave_kind="sine", gain=0.2, attack=0.008, shimmer=True) -> np.ndarray:
    n = int(dur * SR)
    out = osc(wave_kind, freq, n) * env(n, attack, gain)
    if shimmer:
        m = n // 2
        out[:m] += osc("sine", freq * 2, m) * env(m, 0.006, gain * 0.22)
    return out


def arpeggio(notes, step, dur, gain, wave_kind) -> np.ndarray:
    total = int((step * (len(notes) - 1) + dur) * SR) + 1
    out = np.zeros(total)
    for i, n in enumerate(notes):
        t = tone(note_hz(n), dur, wave_kind, gain)
        s = int(i * step * SR)
        place(out, s, t)
    return out


def noise_sweep(dur: float, f0: float, f1: float, gain: float, q=6.0) -> np.ndarray:
    """Band-passed noise whose centre glides f0 -> f1 (a two-pole resonator, run sample by sample)."""
    n = int(dur * SR)
    x = rng.standard_normal(n)
    f = np.geomspace(f0, f1, n)
    y = np.zeros(n)
    y1 = y2 = 0.0
    for i in range(n):
        w = 2 * np.pi * f[i] / SR
        r = 1 - w / q
        a1 = 2 * r * np.cos(w)
        a2 = -r * r
        yi = (1 - r) * x[i] + a1 * y1 + a2 * y2
        y2, y1 = y1, yi
        y[i] = yi
    y /= np.max(np.abs(y)) + 1e-9
    shape = np.sin(np.linspace(0, np.pi, n)) ** 1.5
    return y * shape * gain


def thump(dur=0.35, f0=140.0, f1=42.0, gain=0.8) -> np.ndarray:
    n = int(dur * SR)
    f = np.geomspace(f0, f1, n)
    return osc("sine", f, n) * env(n, 0.003, gain)


def glide(dur, f0, f1, gain, wave_kind="sine") -> np.ndarray:
    n = int(dur * SR)
    f = np.geomspace(f0, f1, n)
    return osc(wave_kind, f, n) * env(n, 0.004, gain)


def tick(gain=0.12) -> np.ndarray:
    n = int(0.03 * SR)
    return rng.standard_normal(n) * np.geomspace(gain, 1e-4, n)


def place(buf: np.ndarray, start: int, clip: np.ndarray) -> None:
    """Add `clip` into `buf` at sample `start`, trimmed to the buffer."""
    if start >= len(buf):
        return
    end = min(len(buf), start + len(clip))
    buf[start:end] += clip[: end - start]


def mix(*parts) -> np.ndarray:
    n = max(len(p) for p in parts)
    out = np.zeros(n)
    for p in parts:
        out[: len(p)] += p
    return out


# App chime recipes (audioChimes.ts), plus film-only effects in the same voice.
SFX = {
    "send": lambda: arpeggio(["C6", "E6"], 0.06, 0.32, 0.22, "sine"),
    "approval": lambda: arpeggio(["A5", "E6", "A5"], 0.14, 0.7, 0.26, "sine"),
    "approve": lambda: arpeggio(["C5", "E5", "G5", "C6"], 0.07, 0.55, 0.22, "triangle"),
    "deny": lambda: arpeggio(["G5", "D5"], 0.1, 0.45, 0.2, "triangle"),
    "complete": lambda: arpeggio(["C5", "E5", "G5", "B5"], 0.08, 0.6, 0.2, "triangle"),
    "mention": lambda: arpeggio(["E6", "G6"], 0.07, 0.35, 0.2, "sine"),
    "reward": lambda: mix(arpeggio(["C5", "E5", "G5", "C6", "E6"], 0.07, 0.8, 0.22, "triangle"), np.pad(tone(note_hz("G6"), 1.1, "sine", 0.12), (int(0.42 * SR), 0))),
    "build_place": lambda: mix(tone(note_hz("G4"), 0.14, "triangle", 0.17), np.pad(tone(note_hz("C5"), 0.18, "sine", 0.15), (int(0.018 * SR), 0)), np.pad(tone(note_hz("E5"), 0.2, "sine", 0.11), (int(0.036 * SR), 0))),
    "build_rotate": lambda: mix(tone(note_hz("E5"), 0.055, "triangle", 0.14), np.pad(tone(note_hz("B5"), 0.065, "sine", 0.1), (int(0.022 * SR), 0))),
    "whoosh": lambda: noise_sweep(0.38, 500, 2600, 0.22),
    "land": lambda: mix(glide(0.14, 520, 180, 0.3), tick(0.05)),
    "bell": lambda: mix(arpeggio(["E6", "B6", "E6", "B6"], 0.09, 1.2, 0.2, "sine"), tone(note_hz("E5"), 1.6, "sine", 0.12)),
    "card": lambda: SFX["reward"](),
    "open": lambda: mix(noise_sweep(0.22, 1200, 3800, 0.08), SFX["send"]()),
    "post": lambda: SFX["mention"](),
    "plane": lambda: noise_sweep(0.9, 900, 3000, 0.14, q=10),
    "impact": lambda: mix(thump(0.45, 160, 40, 0.9), noise_sweep(0.25, 300, 1200, 0.25), np.pad(arpeggio(["G5", "D5"], 0.1, 0.45, 0.25, "triangle"), (int(0.05 * SR), 0))),
    "sparkle": lambda: arpeggio(["E6", "G6", "B6", "E7"], 0.045, 0.4, 0.12, "sine"),
    "title": lambda: mix(arpeggio(["C5", "E5", "G5", "C6", "E6", "G6"], 0.06, 1.0, 0.2, "triangle"), np.pad(tone(note_hz("C7"), 1.4, "sine", 0.08), (int(0.4 * SR), 0))),
    "click": lambda: mix(tick(0.08), tone(2200, 0.03, "sine", 0.05, shimmer=False)),
    "type": lambda: tick(0.04),
    "swipe": lambda: noise_sweep(0.45, 700, 4200, 0.18, q=8),
    "pop": lambda: glide(0.12, 300, 900, 0.22, "sine"),
    "huff": lambda: mix(glide(0.18, 700, 300, 0.2, "triangle"), noise_sweep(0.15, 600, 1500, 0.08)),
}


# ── BGM: a bright I–V–vi–IV loop: pad, plucked arpeggio, bass and soft drums ──────────────────
BPM = 116
BEAT = 60 / BPM
PROG = [["C4", "E4", "G4"], ["G3", "B3", "D4"], ["A3", "C4", "E4"], ["F3", "A3", "C4"]]


def octave(n: str, k: int) -> str:
    return n[:-1] + str(int(n[-1]) + k)


def bgm(seconds: float, sections) -> np.ndarray:
    """`sections`: list of (start s, energy 0..1); energy gates the drums and the arpeggio density."""
    n = int(seconds * SR)
    out = np.zeros(n + SR * 2)

    def energy_at(t):
        e = 0.0
        for s, v in sections:
            if t >= s:
                e = v
        return e

    bar = 4 * BEAT
    t = 0.0
    k = 0
    while t < seconds:
        chord = PROG[k % len(PROG)]
        e = energy_at(t)
        s = int(t * SR)
        # Pad: soft detuned sines, slow attack.
        pad = np.zeros(int(bar * SR) + SR)
        for nm in chord:
            f = note_hz(nm)
            for det in (-0.6, 0.6):
                m = int((bar + 0.6) * SR)
                body = osc("sine", f * 2 ** (det / 1200), m)
                shape = np.minimum(1, np.arange(m) / (0.35 * SR)) * np.exp(-np.arange(m) / (bar * SR * 1.2))
                pad[:m] += body * shape * 0.028
        place(out, s, pad)
        # Bass on beats 1 and 3.
        root = octave(chord[0], -1)
        for b in (0, 2):
            bs = int((t + b * BEAT) * SR)
            bt = tone(note_hz(root), BEAT * 1.6, "triangle", 0.11 + 0.05 * e, attack=0.01, shimmer=False)
            place(out, bs, bt)
        # Plucked arpeggio: 8ths (16ths when energy is high).
        steps = 16 if e > 0.7 else 8
        pattern = [chord[0], chord[1], chord[2], octave(chord[0], 1), chord[2], chord[1], octave(chord[1], 1), chord[2]]
        for i in range(steps):
            nm = octave(pattern[i % len(pattern)], 1)
            ps = int((t + i * bar / steps) * SR)
            pt = tone(note_hz(nm), 0.32, "triangle", 0.045 + 0.02 * e)
            place(out, ps, pt)
        # Drums once the energy is up.
        if e > 0.3:
            for b in range(4):
                bs = int((t + b * BEAT) * SR)
                if b in (0, 2):
                    kt = thump(0.22, 120, 45, 0.35 * e)
                    place(out, bs, kt)
                else:
                    sn = noise_sweep(0.12, 1800, 2400, 0.06 * e, q=3)
                    place(out, bs, sn)
                for h in range(2):
                    hs = int((t + (b + h * 0.5) * BEAT) * SR)
                    ht = tick(0.03 * e)
                    place(out, hs, ht)
        t += bar
        k += 1
    out = out[:n]
    fade = int(1.5 * SR)
    out[-fade:] *= np.linspace(1, 0, fade)
    out[: int(0.3 * SR)] *= np.linspace(0, 1, int(0.3 * SR))
    return out


def main() -> None:
    out_wav = Path(sys.argv[1])
    t = 0.0
    events = []
    sections = []
    for arg in sys.argv[2:]:
        name, _, energy = arg.partition("@")
        meta = json.loads((OUT / "segments" / f"{name}.events.json").read_text(encoding="utf-8"))
        for ev in meta["events"]:
            events.append((t + ev["t"], ev["sound"], ev.get("gain") or 1.0))
        sections.append((t, float(energy) if energy else 0.5))
        t += meta["duration"]
    total = t
    sections.sort()
    music = bgm(total, sections) * 0.55
    fx = np.zeros(int((total + 3) * SR))
    for at, sound, gain in events:
        make = SFX.get(sound)
        if make is None:
            print(f"unknown sound {sound} at {at:.2f}")
            continue
        clip = make() * gain
        s = int(at * SR)
        place(fx, s, clip)
    fx = fx[: len(music)]
    # Duck the music under effects.
    level = np.convolve(np.abs(fx), np.ones(2400) / 2400, mode="same")
    duck = 1 - np.clip(level * 3.0, 0, 0.45)
    mixdown = music * duck + fx * 0.9
    mixdown = np.tanh(mixdown * 1.4) / np.tanh(1.4)
    stereo = np.stack([mixdown, mixdown], axis=1)
    pcm = (np.clip(stereo, -1, 1) * 32767 * 0.9).astype("<i2")
    with wave.open(str(out_wav), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    print(out_wav, f"{total:.2f}s", len(events), "events")


if __name__ == "__main__":
    main()
