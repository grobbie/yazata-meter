// The WAV reader, and the true-peak scan's own logic where it can be exercised without LUNA.
//
// The reader is the part of the true-peak path that can be tested properly here: it is handed
// bytes and must either return the samples or refuse. Every test below is about that contract,
// including the hostile cases, because a hand-written parser is exactly where a read past the end
// of a buffer would live.
import { describe, expect, it } from 'vitest';
import { decodeWav, decodeWavFrames, IncompleteWavHeader, parseWavHeader } from '../src/wav';
// The byte-level builder lives with the other fixtures, shared with the scan's own tests.
import { buildWav } from './wav-fixtures';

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
    // Claim the data chunk is enormous, far past the file's own end.
    const view = new DataView(bytes);
    const dataOffset = 12 + 8 + 16;
    view.setUint32(dataOffset + 4, 0xfffffff0, true);
    // Refused rather than clamped, and this changed deliberately. Clamping used to decode the part
    // of the render that did arrive, which for a *meter* means reporting a number from a render that
    // was never finished — a true peak lower than the truth, with nothing to say it was partial. A
    // truncated render is a failed measurement, so it says so.
    expect(() => decodeWav(bytes)).toThrow(/declares|truncated|runs past/);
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

  it('reads a WAVE_FORMAT_EXTENSIBLE render, which is what the engine writes', () => {
    // Measured from a real render on disk: LUNA writes 0xFFFE with an IEEE-float sub-format, a
    // `fact` chunk, and JUNK/LIST chunks around the audio. The real format lives at fmt+24, so a
    // reader that trusted the format tag would reject every render the engine produces.
    const samples = [0.5, -0.5, 0.25, -0.25, 0, 0];
    const plain = decodeWav(buildWav({ samples, channels: 2 }));
    const extensible = decodeWav(buildWav({ samples, channels: 2, extensible: true }));
    expect(extensible.format).toBe('float32');
    expect(extensible.channels).toBe(2);
    expect(extensible.frames).toBe(plain.frames);
    expect(Array.from(extensible.samples)).toEqual(Array.from(plain.samples));
    // And the same wrapping for integer audio, with an integer sub-format. The builder's samples
    // are in the format's own units, so an int16 fixture carries integers.
    const integer = decodeWav(
      buildWav({ samples: [16_384, -16_384, 8_192, -8_192, 0, 0], channels: 2, format: 'int16', extensible: true }),
    );
    expect(integer.format).toBe('int16');
    expect(integer.samples[0]).toBeCloseTo(0.5, 3);
    // A format tag this reader genuinely cannot handle is still refused, and says so.
    const bogus = buildWav({ samples, channels: 2, extensible: true });
    new DataView(bogus).setUint16(44, 7, true); // sub-format: 7 is not a wave format we can read
    expect(() => decodeWav(bogus)).toThrow();
  });

  it('refuses more channels than the caller will measure, before allocating', () => {
    // A scan measures at most 8 channels, so a wider render should be refused by its header rather
    // than decoded (up to 32 channels of allocation) and rejected afterwards.
    const wide = buildWav({ samples: new Array(12 * 8).fill(0.1), channels: 12 });
    expect(() => decodeWav(wide, { maxChannels: 8 })).toThrow(/12 channels/);
    // The same file is readable when the caller will take that many channels.
    expect(decodeWav(wide).channels).toBe(12);
  });

  it('finds the header without needing the audio, so a stream can start', () => {
    // The scanner reads a probe and asks for more if the header is not in it yet — the signal for
    // that is a distinct error, not a malformed file.
    const wav = buildWav({ samples: new Array(2048).fill(0.1), channels: 2, extensible: true });
    const header = parseWavHeader(wav, { maxChannels: 8 });
    expect(header.channels).toBe(2);
    expect(header.bytesPerFrame).toBe(8);
    expect(header.frames).toBe(1024);
    expect(header.dataOffset).toBeGreaterThan(0);
    // Only the first dozen bytes: not enough to know anything yet.
    expect(() => parseWavHeader(wav.slice(0, 12))).toThrow(IncompleteWavHeader);
    // Enough for the signature but not the chunk walk: still incomplete, not invalid.
    expect(() => parseWavHeader(wav.slice(0, 30))).toThrow(IncompleteWavHeader);
  });

  it('decodes a block of frames from a block that starts at those frames', () => {
    const samples = [0.5, -0.5, 0.25, -0.25, 0.125, -0.125, 0, 0];
    const wav = buildWav({ samples, channels: 2 });
    const header = parseWavHeader(wav);
    const all = decodeWavFrames(wav.slice(header.dataOffset), header, 4);
    expect(Array.from(all)).toEqual(samples);
    // A block asked to decode more frames than it holds returns what it has, not garbage.
    expect(decodeWavFrames(wav.slice(header.dataOffset), header, 99).length).toBe(8);
    // And a block that holds fewer whole frames than asked yields only whole frames.
    expect(decodeWavFrames(wav.slice(header.dataOffset, header.dataOffset + 11), header, 4).length).toBe(2 * 2 - 2);
  });
});
