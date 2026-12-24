export type Wav = { sampleRate: number; channels: number; dataOffset: number; dataBytes: number; durationMs: number };

/** Reads a 16-bit PCM WAV header. Throws on anything else: a broken GPU output must not count as a result. */
export function parseWav(file: Uint8Array): Wav {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (at: number) => String.fromCharCode(...file.subarray(at, at + 4));
  if (file.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");

  let format: { sampleRate: number; channels: number } | undefined;
  let at = 12;
  while (at + 8 <= file.byteLength) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (tag(at) === "fmt ") {
      if (size < 16 || body + 16 > file.byteLength) throw new Error("WAV header is cut off");
      const pcm = view.getUint16(body, true) === 1 && view.getUint16(body + 14, true) === 16;
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      if (!pcm || channels < 1 || sampleRate < 1) throw new Error("only 16-bit PCM WAV is supported");
      format = { channels, sampleRate };
    } else if (tag(at) === "data") {
      if (!format) throw new Error("WAV has no format before its data");
      if (body + size > file.byteLength) throw new Error("WAV data is cut off");
      const frame = format.channels * 2;
      if (size < frame) throw new Error("WAV has no samples");
      return { ...format, dataOffset: body, dataBytes: size, durationMs: Math.round((size / frame / format.sampleRate) * 1000) };
    }
    at = body + size + (size % 2);
  }
  throw new Error("WAV has no samples");
}

/** Loudest absolute sample in each of `count` slices, as 0-100. */
export function waveformPeaks(file: Uint8Array, wav: Wav, count = 240): number[] {
  const view = new DataView(file.buffer, file.byteOffset + wav.dataOffset, wav.dataBytes);
  const samples = Math.floor(wav.dataBytes / 2);
  const slices = Math.min(count, samples);
  return Array.from({ length: slices }, (_, i) => {
    const to = Math.floor(((i + 1) * samples) / slices);
    let max = 0;
    for (let s = Math.floor((i * samples) / slices); s < to; s++) max = Math.max(max, Math.abs(view.getInt16(s * 2, true)));
    return Math.round((max / 32768) * 100);
  });
}
