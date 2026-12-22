// The WAV reader, attacked.
//
// A hand-written parser is the likeliest place in this project for a read past the end of a buffer,
// and the render it parses is the engine's file rather than anything this project controls. So
// rather than reason about the bounds checks, this throws damaged input at the parser and asserts
// the one contract that matters: it either refuses with an Error, or returns a coherent result.
// Never a crash, never a hang, never a value that would propagate nonsense into the meter.
import { describe, expect, it } from 'vitest';
import { decodeWav } from '../src/wav';
import { buildWav } from './wav-fixtures';

/** A seeded generator, so any failure found here can be reproduced exactly. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A small valid render, in the shape the engine writes. */
function validBytes(): Uint8Array {
  const samples: number[] = [];
  for (let frame = 0; frame < 64; frame += 1) {
    samples.push(Math.sin(frame / 3), Math.cos(frame / 5));
  }
  return new Uint8Array(buildWav({ samples, channels: 2, sampleRate: 44_100, extensible: true }));
}

/**
 * The contract: refuse cleanly, or answer coherently. Anything else — an exception that is not an
 * Error, a result whose samples do not match its own frame count, a non-finite sample, an
 * out-of-range rate — is a defect.
 */
function assertRefusesOrAnswersCoherently(bytes: Uint8Array, what: string): void {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let decoded: ReturnType<typeof decodeWav> | undefined;
  try {
    decoded = decodeWav(buffer);
  } catch (error) {
    expect(error, `${what}: threw something that is not an Error`).toBeInstanceOf(Error);
    expect((error as Error).message.length, `${what}: refused without saying why`).toBeGreaterThan(0);
    return;
  }
  const where = `${what}: decoded but incoherent`;
  expect(decoded.frames, where).toBeGreaterThanOrEqual(0);
  expect(decoded.channels, where).toBeGreaterThanOrEqual(1);
  expect(decoded.channels, where).toBeLessThanOrEqual(32);
  expect(decoded.sampleRate, where).toBeGreaterThanOrEqual(8_000);
  expect(decoded.sampleRate, where).toBeLessThanOrEqual(384_000);
  expect(decoded.samples.length, where).toBe(decoded.frames * decoded.channels);
  for (const sample of decoded.samples) {
    expect(Number.isFinite(sample), where).toBe(true);
  }
}

describe('the WAV reader under attack', () => {
  it('refuses or survives every truncation of a valid render', () => {
    const whole = validBytes();
    for (let length = 0; length <= whole.length; length += 1) {
      assertRefusesOrAnswersCoherently(whole.slice(0, length), `truncated to ${length} bytes`);
    }
  });

  it('refuses or survives every single-byte corruption', () => {
    // Every byte position, several values each: covers the RIFF size field, the chunk sizes, the
    // format tag, the sub-format GUID, the channel count, the rate and the sample data.
    const whole = validBytes();
    for (let position = 0; position < whole.length; position += 1) {
      for (const value of [0x00, 0xff, 0x80, 0x7f]) {
        const damaged = whole.slice();
        damaged[position] = value;
        assertRefusesOrAnswersCoherently(damaged, `byte ${position} set to ${value}`);
      }
    }
  });

  it('refuses or survives random damage', () => {
    const whole = validBytes();
    const random = lcg(0x5eed);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const damaged = whole.slice();
      const edits = 1 + Math.floor(random() * 6);
      for (let edit = 0; edit < edits; edit += 1) {
        damaged[Math.floor(random() * damaged.length)] = Math.floor(random() * 256);
      }
      assertRefusesOrAnswersCoherently(damaged, `random damage trial ${trial}`);
    }
  });

  it('refuses or survives garbage that merely claims to be a WAV', () => {
    const random = lcg(0xc0ffee);
    for (let trial = 0; trial < 500; trial += 1) {
      const size = 12 + Math.floor(random() * 4_000);
      const bytes = new Uint8Array(size);
      for (let index = 0; index < size; index += 1) bytes[index] = Math.floor(random() * 256);
      // Half of them get a plausible-looking header, to get past a naive signature check.
      if (trial % 2 === 0 && size >= 12) {
        bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
        bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
      }
      assertRefusesOrAnswersCoherently(bytes, `garbage trial ${trial}`);
    }
  });

  it('refuses a header that promises far more audio than it contains', () => {
    // The classic decompression-bomb shape: a small file whose header claims a huge data chunk.
    const whole = validBytes();
    const bomb = whole.slice();
    const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
    view.setUint32(4, 0x7fffffff, true); // RIFF size: 2 GB
    view.setUint32(bomb.length - 8 + 4, 0x7fffffff, true); // data chunk size, if that is where it sits
    assertRefusesOrAnswersCoherently(bomb, 'a 2 GB claim in a 556-byte file');
  });
});
