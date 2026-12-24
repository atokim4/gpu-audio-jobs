/** Makes a short synthetic tune as 16-bit mono WAV. No recorded or third-party audio is used anywhere. */
export function tune(seconds: number, sampleRate: number, seed = 1): Uint8Array {
  const samples = Math.floor(seconds * sampleRate);
  const file = new Uint8Array(44 + samples * 2);
  const view = new DataView(file.buffer);
  const tag = (at: number, text: string) => [...text].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  tag(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); tag(8, "WAVE");
  tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, samples * 2, true);
  const scale = [0, 3, 5, 7, 10, 12, 15, 17];
  const beat = 0.25;
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const step = Math.floor(t / beat);
    const into = t - step * beat;
    const pick = (step * 7 + seed * 5 + (step >> 2) * 3) % scale.length;
    const lead = 220 * 2 ** (scale[pick]! / 12);
    const bass = 55 * 2 ** (scale[((step >> 3) + seed) % 4]! / 12);
    const swell = 0.55 + 0.45 * Math.sin((2 * Math.PI * t) / 6 + seed);
    const value =
      0.4 * swell * Math.exp(-into * 9) * (Math.sin(2 * Math.PI * lead * t) + 0.3 * Math.sin(4 * Math.PI * lead * t)) +
      0.3 * Math.sin(2 * Math.PI * bass * t) * Math.exp(-(t % (beat * 4)) * 1.5);
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, value)) * 30000), true);
  }
  return file;
}
