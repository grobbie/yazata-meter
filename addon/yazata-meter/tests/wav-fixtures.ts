// WAV fixtures for the tests: byte-level construction, so everything downstream is fed real bytes
// rather than a stub object. Shared by `wav.test.ts` (the reader) and `scan.test.ts` (the scan),
// so there is one definition of what a render looks like.

export interface WavOptions {
  /** Interleaved samples. */
  samples: number[];
  channels: number;
  sampleRate?: number;
  format?: 'float32' | 'int16';
  /** Insert a LIST chunk before `data`, to prove unknown chunks are skipped. */
  extraChunk?: boolean;
  /**
   * Write a 40-byte WAVE_FORMAT_EXTENSIBLE `fmt ` chunk with the real format in its sub-format
   * GUID, plus a `fact` chunk — which is the shape LUNA actually renders. A reader that only
   * accepted a plain format tag would reject every render the engine produces.
   */
  extensible?: boolean;
  /** Overwrite the RIFF size field, to make it lie about the file's length. */
  declaredSizeOffset?: number;
  /** Drop this many bytes from the end, to simulate a truncated download. */
  truncateBytes?: number;
}

export function buildWav(options: WavOptions): ArrayBuffer {
  const { samples, channels, sampleRate = 48_000, format = 'float32', truncateBytes = 0 } = options;
  const formatTag = format === 'float32' ? 3 : 1;
  const bytesPerSample = format === 'float32' ? 4 : 2;
  const dataBytes = samples.length * bytesPerSample;
  const fmtBytes = options.extensible ? 40 : 16;
  const extra = options.extraChunk ? 8 + 4 : 0;
  // A fact chunk follows the format chunk in everything the engine writes.
  const fact = options.extensible ? 8 + 4 : 0;
  const size = 12 + 8 + fmtBytes + fact + extra + 8 + dataBytes;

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
  view.setUint16(20, options.extensible ? 0xfffe : formatTag, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bytesPerSample * 8, true);
  if (options.extensible) {
    view.setUint16(36, 22, true); // cbSize
    view.setUint16(38, bytesPerSample * 8, true); // valid bits per sample
    view.setUint32(40, channels === 2 ? 3 : 0, true); // channel mask: stereo
    // Sub-format: the real format code, then the fixed GUID tail that marks it as a media type.
    view.setUint16(44, formatTag, true);
    [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71].forEach(
      (byte, index) => view.setUint8(46 + index, byte),
    );
  }

  let offset = 12 + 8 + fmtBytes;
  if (options.extensible) {
    ascii(offset, 'fact');
    view.setUint32(offset + 4, 4, true);
    view.setUint32(offset + 8, samples.length / channels, true);
    offset += 12;
  }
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

/**
 * A sine at exactly a quarter of the sample rate, which has an **analytic** true peak rather than
 * one this project computed: the samples land on ±A/√2 while the underlying wave reaches ±A, so
 * the true peak is exactly 20·log10(√2) = 3.0103 dB above the sample peak. The oversampler reads
 * this frequency exactly (|error| < 0.001 dB, measured in `tools/check-wasm.mjs`), which makes it a
 * reference for the true-peak path rather than a self-consistency check.
 */
export function quarterRateSine(options: {
  frames: number;
  channels: number;
  /** The true peak the wave reaches, in dBTP. Amplitude is derived from it. */
  truePeakDbtp?: number;
  sampleRate?: number;
  /** Every 90° offsets the samples; 45° is the worst case, where no sample reaches the peak. */
  phaseDeg?: number;
  /** Write it the way the engine writes a render: WAVE_FORMAT_EXTENSIBLE with a `fact` chunk. */
  extensible?: boolean;
}): WavOptions {
  const { frames, channels, truePeakDbtp = -6.0206, sampleRate = 48_000, phaseDeg = 45 } = options;
  const amplitude = 10 ** (truePeakDbtp / 20);
  const phase = (phaseDeg * Math.PI) / 180;
  const samples: number[] = [];
  for (let frame = 0; frame < frames; frame += 1) {
    // fs/4: a quarter cycle of phase per sample.
    const value = amplitude * Math.cos((Math.PI / 2) * frame + phase);
    for (let channel = 0; channel < channels; channel += 1) samples.push(value);
  }
  return { samples, channels, sampleRate, format: 'float32', extensible: options.extensible };
}

/** The sample peak of a quarter-rate sine, in dBFS, for a given true peak. */
export function quarterRateSampleDbfs(truePeakDbtp: number): number {
  return truePeakDbtp - 20 * Math.log10(Math.SQRT2);
}
