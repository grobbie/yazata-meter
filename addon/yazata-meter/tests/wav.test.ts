// The WAV reader, and the true-peak scan's own logic where it can be exercised without LUNA.
//
// The reader is the part of the true-peak path that can be tested properly here: it is handed
// bytes and must either return the samples or refuse. Every test below is about that contract,
// including the hostile cases, because a hand-written parser is exactly where a read past the end
// of a buffer would live.
import { describe, expect, it } from 'vitest';
import { decodeWav } from '../src/wav';

/** Builds a WAV in memory: float32 or int16, interleaved. */
function buildWav(options: {
  samples: number[];
  channels: number;
  sampleRate?: number;
  format?: 'float32' | 'int16';
  declaredSizeOffset?: number;
  truncateBytes?: number;
  extraChunk?: boolean;
}): ArrayBuffer {
  const { samples, channels, sampleRate = 48_000, format = 'float32', truncateBytes = 0 } = options;
  const bytesPerSample = format === 'float32' ? 4 : 2;
  const dataBytes = samples.length * bytesPerSample;
  const fmtBytes = 16;
  // A LIST chunk before data, to prove the chunk walker skips unknown chunks.
  const extra = options.extraChunk ? 8 + 4 : 0;
  const size = 12 + 8 + fmtBytes + extra + 8 + dataBytes;

  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, 'RIFF');
  view.setUint32(4, size - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, fmtBytes, true);
  view.setUint16(20, format === 'float32' ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bytesPerSample * 8, true);

  let offset = 12 + 8 + fmtBytes;
  if (options.extraChunk) {
    ascii(offset, 'LIST');
    view.setUint32(offset + 4, 4, true);
    ascii(offset + 8, 'INFO');
    offset += 12;
  }
  ascii(offset, 'data');
  view.setUint32(offset + 4, dataBytes, true);
  const body = offset + 8;
  samples.forEach((sample, index) => {
    if (format === 'float32') view.setFloat32(body + index * 4, sample, true);
    else view.setInt16(body + index * 2, sample, true);
  });

  if (options.declaredSizeOffset !== undefined) view.setUint32(4, options.declaredSizeOffset, true);
  return truncateBytes > 0 ? buffer.slice(0, size - truncateBytes) : buffer;
}

describe('the WAV reader', () => {
  it('reads interleaved 32-bit float samples exactly as written', () => {
    // The values matter: these are what a true peak is measured from, so they must not be
    // resampled, scaled or rounded on the way through. `Math.fround` is the right expectation —
    // it is the float32 value the file actually holds, so this asserts the reader returns the
    // file's own bits rather than a double-precision approximation of them.
    const samples = [0, 0.5, -0.5, 0.999999, -0.999999, 1e-7, -1e-7, 0.25];
    const audio = decodeWav(buildWav({ samples, channels: 2 }));
    expect(audio.format).toBe('float32');
    expect(audio.sampleRate).toBe(48_000);
    expect(audio.channels).toBe(2);
    expect(audio.frames).toBe(4);
    expect(Array.from(audio.samples)).toEqual(samples.map((value) => Math.fround(value)));
    // Spelled out, so the claim above is legible: the near-full-scale value survives intact.
    expect(audio.samples[3]).toBeGreaterThan(0.99999);
    expect(audio.samples[3]).toBeLessThan(1);
  });

  it('scales integer PCM into the same units', () => {
    const audio = decodeWav(buildWav({ samples: [0, 16_384, -16_384, 32_767], channels: 2, format: 'int16' }));
    expect(audio.format).toBe('int16');
    expect(audio.samples[0]).toBe(0);
    expect(audio.samples[1]).toBeCloseTo(0.5, 6);
    expect(audio.samples[2]).toBeCloseTo(-0.5, 6);
    expect(audio.samples[3]).toBeCloseTo(1, 4);
  });

  it('skips chunks it does not know', () => {
    const audio = decodeWav(buildWav({ samples: [0.5, 0.5], channels: 2, extraChunk: true }));
    expect(audio.frames).toBe(1);
    expect(audio.samples[0]).toBeCloseTo(0.5, 6);
  });

  it('refuses a file that is not a WAV', () => {
    expect(() => decodeWav(new ArrayBuffer(64))).toThrow(/too small|not a RIFF/);
    const notWav = buildWav({ samples: [0], channels: 1 });
    new DataView(notWav).setUint8(0, 0x42);
    expect(() => decodeWav(notWav)).toThrow(/not a RIFF/);
  });

  it('refuses a truncated download rather than reading past the end', () => {
    // The header claims a full data chunk; only part of it arrived. This is the case that a
    // hand-written parser gets wrong, so it is asserted explicitly.
    const truncated = buildWav({ samples: new Array(1000).fill(0.5), channels: 2, truncateBytes: 4000 });
    expect(() => decodeWav(truncated)).toThrow(/declares|no data|no format/);
  });

  it('refuses a chunk size that lies about its length', () => {
    const bytes = buildWav({ samples: [0.5, 0.5, 0.5, 0.5], channels: 2 });
    // Claim the data chunk is enormous: the reader must clamp to the bytes present.
    const view = new DataView(bytes);
    const dataOffset = 12 + 8 + 16;
    view.setUint32(dataOffset + 4, 0xfffffff0, true);
    const audio = decodeWav(bytes);
    expect(audio.frames).toBe(2);
    expect(audio.samples.length).toBe(4);
  });

  it('refuses absurd channel counts and rates', () => {
    expect(() => decodeWav(buildWav({ samples: [0, 0], channels: 99 }))).toThrow(/channels/);
    expect(() => decodeWav(buildWav({ samples: [0, 0], channels: 2, sampleRate: 7_000 }))).toThrow(/sample rate/);
    expect(() => decodeWav(buildWav({ samples: [0, 0], channels: 2, sampleRate: 999_999 }))).toThrow(/sample rate/);
  });

  it('refuses a file with no frames', () => {
    const bytes = buildWav({ samples: [], channels: 2 });
    expect(() => decodeWav(bytes)).toThrow(/no audio frames|no data/);
  });

  it('replaces NaN and infinity with silence rather than poisoning a measurement', () => {
    const bytes = buildWav({ samples: [Number.NaN, Number.POSITIVE_INFINITY, 1, -1], channels: 2 });
    // Write the non-finite values as raw float bits: setFloat32 would refuse to round-trip them
    // through the writer's own check, so they are set directly.
    const view = new DataView(bytes);
    const body = 12 + 8 + 16 + 8;
    view.setFloat32(body, Number.NaN, true);
    view.setFloat32(body + 4, Number.POSITIVE_INFINITY, true);
    const audio = decodeWav(bytes);
    expect(Number.isFinite(audio.samples[0])).toBe(true);
    expect(Number.isFinite(audio.samples[1])).toBe(true);
    expect(audio.samples[0]).toBe(0);
    expect(audio.samples[1]).toBe(0);
    expect(audio.samples[2]).toBe(1);
  });
});
