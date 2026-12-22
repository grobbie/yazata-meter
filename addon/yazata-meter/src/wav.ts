/**
 * A small, bounds-checked WAV reader.
 *
 * The Add-On reads exactly one kind of file: the 32-bit float WAV that LUNA writes when the main
 * bus is bounced for a true-peak measurement. It is parsed here rather than with `decodeAudioData`
 * for one reason that matters to this feature: **`decodeAudioData` resamples to the audio
 * context's rate**, and resampling changes peaks. A true-peak number measured from resampled
 * audio would be a different number, so the samples are read exactly as written.
 *
 * Every length is validated against the bytes actually present. A truncated download, a chunk
 * size that lies, or a file that is not a WAV at all produce a thrown Error with a message worth
 * showing a user — never a read past the end of the buffer and never a huge allocation from a
 * declared size.
 */

export interface DecodedAudio {
  sampleRate: number;
  channels: number;
  /** Frames of audio (not samples): what the true-peak core counts. */
  frames: number;
  /** The encoding found in the file, for the record. */
  format: 'float32' | 'int16' | 'int24' | 'int32';
  /** Interleaved samples, `frames * channels` long. */
  samples: Float32Array;
}

/** Sane limits: anything outside these is a corrupt file rather than an unusual recording. */
const LIMITS = {
  minSampleRate: 8_000,
  maxSampleRate: 384_000,
  maxChannels: 32,
  /** 12 hours at 192 kHz stereo — far past any session, and a bound on the allocation. */
  maxFrames: 192_000 * 3600 * 12,
};

function readAscii(view: DataView, offset: number, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += String.fromCharCode(view.getUint8(offset + index));
  }
  return text;
}

/** The bits-per-sample and encoding of a `fmt ` chunk, or a thrown Error explaining why not. */
function describeFormat(view: DataView, fmtOffset: number, fmtSize: number): { format: DecodedAudio['format']; bytes: number } {
  if (fmtSize < 16) throw new Error('the WAV has a truncated format chunk');
  const audioFormat = view.getUint16(fmtOffset, true);
  const bitsPerSample = view.getUint16(fmtOffset + 14, true);
  // 1 = integer PCM, 3 = IEEE float, 0xFFFE = extensible (which carries a real format in its
  // sub-format field; LUNA's renders are plainly 3).
  const effective = audioFormat === 0xfffe && fmtSize >= 40 ? view.getUint16(fmtOffset + 24, true) : audioFormat;
  if (effective === 3) {
    if (bitsPerSample !== 32) throw new Error(`float WAV with ${bitsPerSample} bits per sample`);
    return { format: 'float32', bytes: 4 };
  }
  if (effective === 1) {
    if (bitsPerSample === 16) return { format: 'int16', bytes: 2 };
    if (bitsPerSample === 24) return { format: 'int24', bytes: 3 };
    if (bitsPerSample === 32) return { format: 'int32', bytes: 4 };
    throw new Error(`integer WAV with ${bitsPerSample} bits per sample`);
  }
  throw new Error(`unsupported WAV encoding ${effective}`);
}

/**
 * Decodes a WAV file. Throws with a readable message for anything it will not read; the caller
 * decides what to tell the user.
 */
export interface DecodeLimits {
  /** Refuse a file claiming more channels than this, before allocating for it. */
  maxChannels?: number;
  /**
   * Refuse a file longer than this. The scanner downloads and measures a render on the main
   * thread, so the length of a file it will accept is a bound on how long the panel can freeze.
   */
  maxSeconds?: number;
}

export function decodeWav(bytes: ArrayBuffer, limits: DecodeLimits = {}): DecodedAudio {
  if (bytes.byteLength < 44) throw new Error('the file is too small to be a WAV');
  const view = new DataView(bytes);

  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('the file is not a RIFF/WAVE file');
  }
  // The RIFF size is advisory: some writers leave it wrong, so it is not trusted for reading — but
  // a file whose declared size runs past its bytes is worth refusing rather than parsing.
  const declared = view.getUint32(4, true) + 8;
  if (declared > bytes.byteLength + 2) {
    throw new Error(`the WAV declares ${declared} bytes but only ${bytes.byteLength} arrived`);
  }

  let format: DecodedAudio['format'] | undefined;
  let bytesPerSample = 0;
  let channels = 0;
  let sampleRate = 0;
  let dataOffset = -1;
  let dataBytes = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    // Clamp to what is present: a chunk size is data from the file, not a promise.
    const available = Math.max(0, bytes.byteLength - body);
    const usable = Math.min(size, available);

    if (id === 'fmt ') {
      const described = describeFormat(view, body, usable);
      format = described.format;
      bytesPerSample = described.bytes;
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataBytes = usable;
      // Stop at the first data chunk: a WAV has one, and later bytes are not this audio.
      if (format) break;
    }

    // Chunks are word-aligned: an odd size is followed by a pad byte.
    offset = body + size + (size % 2);
  }

  if (format === undefined) throw new Error('the WAV has no format chunk');
  if (dataOffset < 0) throw new Error('the WAV has no data chunk');
  const channelLimit = Math.min(limits.maxChannels ?? LIMITS.maxChannels, LIMITS.maxChannels);
  if (channels < 1 || channels > channelLimit) {
    throw new Error(`the WAV claims ${channels} channels, more than the ${channelLimit} allowed here`);
  }
  if (sampleRate < LIMITS.minSampleRate || sampleRate > LIMITS.maxSampleRate) {
    throw new Error(`the WAV claims a sample rate of ${sampleRate} Hz`);
  }

  // The length bound is applied here, before the sample buffer exists: a header promising more
  // audio than the caller will measure is refused rather than allocated and then rejected.
  const frameLimit = Math.min(
    limits.maxSeconds === undefined ? LIMITS.maxFrames : Math.floor(limits.maxSeconds * sampleRate),
    LIMITS.maxFrames,
  );
  const bytesPerFrame = bytesPerSample * channels;
  const frames = Math.min(Math.floor(dataBytes / bytesPerFrame), frameLimit);
  if (frames <= 0) throw new Error('the WAV contains no audio frames');
  if (Math.floor(dataBytes / bytesPerFrame) > frameLimit) {
    const seconds = Math.floor(frameLimit / sampleRate);
    throw new Error(`the render is longer than the ${seconds} s this scans`);
  }

  const samples = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataOffset + (frame * channels + channel) * bytesPerSample;
      let value = 0;
      switch (format) {
        case 'float32':
          value = view.getFloat32(at, true);
          break;
        case 'int16':
          value = view.getInt16(at, true) / 32_768;
          break;
        case 'int24': {
          // Little-endian 24-bit: read three bytes and sign-extend.
          const low = view.getUint8(at);
          const mid = view.getUint8(at + 1);
          const high = view.getInt8(at + 2);
          value = ((high << 16) | (mid << 8) | low) / 8_388_608;
          break;
        }
        case 'int32':
          value = view.getInt32(at, true) / 2_147_483_648;
          break;
      }
      // A NaN or infinity in a float WAV would poison every later comparison; the core's own
      // guard is the backstop, but it is cheaper to keep the buffer clean here.
      samples[frame * channels + channel] = Number.isFinite(value) ? value : 0;
    }
  }

  return { sampleRate, channels, frames, format, samples };
}
