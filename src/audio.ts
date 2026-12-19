let context: AudioContext | null = null;

function ctx(): AudioContext {
  if (!context) {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    context = new Ctx();
  }
  return context;
}

export async function unlockAudio(): Promise<void> {
  const audio = ctx();
  if (audio.state === "suspended") await audio.resume();
  const buffer = audio.createBuffer(1, 1, 22050);
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  source.start();
}

function tone(frequency: number, start: number, duration: number, type: OscillatorType, gain: number) {
  const audio = ctx();
  const osc = audio.createOscillator();
  const amp = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, start);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(gain, start + 0.02);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(amp);
  amp.connect(audio.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

export function playInhale() {
  const audio = ctx();
  const start = audio.currentTime;
  const osc = audio.createOscillator();
  const amp = audio.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(392, start);
  osc.frequency.linearRampToValueAtTime(523, start + 0.18);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(0.06, start + 0.03);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
  osc.connect(amp);
  amp.connect(audio.destination);
  osc.start(start);
  osc.stop(start + 0.24);
}

export function playExhale() {
  const audio = ctx();
  const start = audio.currentTime;
  const osc = audio.createOscillator();
  const amp = audio.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(440, start);
  osc.frequency.linearRampToValueAtTime(311, start + 0.2);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(0.05, start + 0.02);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + 0.24);
  osc.connect(amp);
  amp.connect(audio.destination);
  osc.start(start);
  osc.stop(start + 0.26);
}

export function playHoldStart() {
  const audio = ctx();
  const start = audio.currentTime;
  tone(196, start, 0.16, "sine", 0.07);
  tone(146, start + 0.14, 0.22, "sine", 0.06);
}

export function playHoldEnd() {
  const audio = ctx();
  const start = audio.currentTime;
  tone(523, start, 0.14, "sine", 0.06);
  tone(659, start + 0.1, 0.2, "sine", 0.05);
}

export function playUrge() {
  const audio = ctx();
  tone(880, audio.currentTime, 0.07, "triangle", 0.04);
}

export function playSoft() {
  const audio = ctx();
  tone(330, audio.currentTime, 0.08, "sine", 0.03);
}

let wake: WakeLockSentinel | null = null;
let wantWake = false;

export async function setWakeLock(on: boolean): Promise<boolean> {
  wantWake = on;
  if (!on) {
    await wake?.release().catch(() => undefined);
    wake = null;
    return false;
  }
  const locks = navigator.wakeLock;
  if (!locks) return false;
  try {
    wake = await locks.request("screen");
    wake.addEventListener("release", () => {
      wake = null;
    });
    return true;
  } catch {
    return false;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wantWake) void setWakeLock(true);
});
