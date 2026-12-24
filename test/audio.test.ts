import { expect, test } from "vitest";
import { ifNoneMatch, ifRangeMatches, parseRange } from "#src/audio/range";
import { parseWav, waveformPeaks } from "#src/audio/wav";
import { tune } from "../scripts/tone";

test.each([
  [null, "full"],
  ["bytes=0-", { start: 0, end: 99 }],
  ["bytes=0-0", { start: 0, end: 0 }],
  ["bytes=10-19", { start: 10, end: 19 }],
  ["bytes=90-500", { start: 90, end: 99 }],
  ["bytes=-10", { start: 90, end: 99 }],
  ["bytes=-500", { start: 0, end: 99 }],
  ["bytes=100-", "unsatisfiable"],
  ["bytes=-0", "unsatisfiable"],
  ["bytes=20-10", "full"],
  ["bytes=0-1,5-6", "full"],
  ["items=0-1", "full"],
  ["bytes=-", "full"],
] as const)("range %s of 100 bytes", (header, expected) => {
  expect(parseRange(header, 100)).toEqual(expected);
});

test("a suffix of an empty file cannot be served", () => expect(parseRange("bytes=-5", 0)).toBe("unsatisfiable"));

test("If-Range needs the same strong etag or the exact date", () => {
  const uploaded = new Date("2026-12-24T03:00:00.700Z");
  expect(ifRangeMatches(null, '"a"', uploaded)).toBe(true);
  expect(ifRangeMatches('"a"', '"a"', uploaded)).toBe(true);
  expect(ifRangeMatches('"b"', '"a"', uploaded)).toBe(false);
  expect(ifRangeMatches('W/"a"', '"a"', uploaded)).toBe(false);
  expect(ifRangeMatches("Thu, 24 Dec 2026 03:00:00 GMT", '"a"', uploaded)).toBe(true);
  expect(ifRangeMatches("Thu, 24 Dec 2026 02:00:00 GMT", '"a"', uploaded)).toBe(false);
});

test("If-None-Match takes lists, weak tags and *", () => {
  expect(ifNoneMatch('"x", W/"a"', '"a"')).toBe(true);
  expect(ifNoneMatch("*", '"a"')).toBe(true);
  expect(ifNoneMatch('"x"', '"a"')).toBe(false);
});

test("reads length and peaks from a WAV", () => {
  const file = tune(2, 8000);
  const wav = parseWav(file);
  expect(wav).toMatchObject({ sampleRate: 8000, channels: 1, durationMs: 2000 });
  const peaks = waveformPeaks(file, wav, 50);
  expect(peaks).toHaveLength(50);
  expect(Math.max(...peaks)).toBeGreaterThan(20);
  expect(Math.max(...peaks)).toBeLessThanOrEqual(100);
});

test("refuses files that are not complete 16-bit WAVs", () => {
  const file = tune(1, 8000);
  expect(() => parseWav(new TextEncoder().encode("<html>".repeat(20)))).toThrow("not a WAV");
  expect(() => parseWav(file.subarray(0, 5000))).toThrow("cut off");
  expect(() => parseWav(file.subarray(0, 40))).toThrow("not a WAV");
  const float = file.slice();
  new DataView(float.buffer).setUint16(20, 3, true);
  expect(() => parseWav(float)).toThrow("16-bit PCM");
});
