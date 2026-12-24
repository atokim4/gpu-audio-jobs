import { parseWav } from "../src/audio/wav.ts";

/** Stands in for the model: a low-pass filter and an echo, so the result is audibly and measurably different. */
export function processAudio(input: Uint8Array): Uint8Array {
  const wav = parseWav(input);
  const output = new Uint8Array(input);
  const view = new DataView(output.buffer, wav.dataOffset, wav.dataBytes);
  const samples = Math.floor(wav.dataBytes / 2);
  const delay = Math.round(wav.sampleRate * 0.18) * wav.channels;
  const low = new Float64Array(wav.channels);
  const wet = new Float64Array(samples);
  for (let i = 0; i < samples; i++) {
    const c = i % wav.channels;
    low[c]! += 0.35 * (view.getInt16(i * 2, true) - low[c]!);
    wet[i] = low[c]! + 0.35 * (wet[i - delay] ?? 0);
  }
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(wet[i]! * 0.8))), true);
  return output;
}
