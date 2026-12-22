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
 *
 * The parse is split so a long render can be read in blocks: `parseWavHeader` finds the format and
 * where the audio starts; `decodeWavFrames` turns a block of audio bytes into samples. The
 * whole-file `decodeWav` is those two composed, so there is one parser rather than two.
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

/** Where the audio is and what shape it is, without the audio itself. */
export interface WavHeader {
  format: DecodedAudio['format'];
  bytesPerSample: number;
  channels: number;
  sampleRate: number;
  /** Byte offset of the first audio byte in the file. */
  dataOffset: number;
  /** Audio bytes the file declares. */
  dataBytes: number;
  bytesPerFrame: number;
  /** Whole frames the declared audio contains. */
  frames: number;
}

/**
 * Thrown when the bytes offered do not yet contain the whole header — a chunk list can be long, so
 * the caller reads more and asks again rather than treating it as a malformed file.
 */
export class IncompleteWavHeader extends Error {}

/** Sane limits: anything outside these is a corrupt file rather than an unusual recording. */
const LIMITS = {
  minSampleRate: 8_000,
  maxSampleRate: 384_000,
  maxChannels: 32,
  /** 12 hours at 192 kHz stereo. A sanity bound on a declared length, not a session limit. */
  maxFrames: 192_000 * 3600 * 12,
};

export interface DecodeLimits {
  /** Refuse a file claiming more channels than this. */
  maxChannels?: number;
}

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
 * Finds the format and the audio's position. Throws [`IncompleteWavHeader`] if the bytes given do
 * not contain the whole header yet, and a plain Error for a file this reader will not read.
 */
export function parseWavHeader(bytes: ArrayBuffer, limits: DecodeLimits = {}): WavHeader {
  if (bytes.byteLength < 12) throw new IncompleteWavHeader('the header is not complete yet');
  const view = new DataView(bytes);

  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('the file is not a RIFF/WAVE file');
  }
  // The RIFF size field is deliberately not checked here. It describes the whole file, and a
  // streamed read offers only the first block of one — so the useful check is "does the audio the
  // header declares actually arrive", which is `decodeWav`'s job below and the scan's to make
  // block by block.

  let format: DecodedAudio['format'] | undefined;
  let bytesPerSample = 0;
  let channels = 0;
  let sampleRate = 0;
  let dataOffset = -1;
  let dataBytes = 0;

  let offset = 12;
  let sawEnd = false;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    // Clamp to what is present: a chunk size is data from the file, not a promise.
    const available = Math.max(0, bytes.byteLength - body);
    const usable = Math.min(size, available);

    if (id === 'fmt ') {
      // A chunk that has not fully arrived cannot be judged yet: the next read may complete it. This
      // matters because a streamed header probe can land in the middle of a chunk, and calling that
      // a malformed file would break the scan on a long render rather than read more.
      if (size > available) throw new IncompleteWavHeader('the header is not complete yet');
      const described = describeFormat(view, body, usable);
      format = described.format;
      bytesPerSample = described.bytes;
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
    } else if (id === 'data') {
      dataOffset = body;
      // The declared size is what the file claims; the caller knows how much really arrived.
      dataBytes = size;
      // Stop at the first data chunk: a WAV has one, and later bytes are not this audio.
      if (format) break;
    }

    // Chunks are word-aligned: an odd size is followed by a pad byte.
    const next = body + size + (size % 2);
    if (next <= offset) throw new Error('the WAV has a chunk with an impossible size');
    if (next > bytes.byteLength) {
      sawEnd = true;
      break;
    }
    offset = next;
  }

  if (format === undefined || dataOffset < 0) {
    // Ran out of bytes before finding what we need: more may be coming.
    if (sawEnd || offset + 8 > bytes.byteLength) {
      throw new IncompleteWavHeader('the header is not complete yet');
    }
    throw new Error(format === undefined ? 'the WAV has no format chunk' : 'the WAV has no data chunk');
  }

  const channelLimit = Math.min(limits.maxChannels ?? LIMITS.maxChannels, LIMITS.maxChannels);
  if (channels < 1 || channels > channelLimit) {
    throw new Error(`the WAV claims ${channels} channels, more than the ${channelLimit} allowed here`);
  }
  if (sampleRate < LIMITS.minSampleRate || sampleRate > LIMITS.maxSampleRate) {
    throw new Error(`the WAV claims a sample rate of ${sampleRate} Hz`);
  }

  const bytesPerFrame = bytesPerSample * channels;
  const frames = Math.floor(dataBytes / bytesPerFrame);
  if (frames <= 0) throw new Error('the WAV contains no audio frames');
  if (frames > LIMITS.maxFrames) {
    throw new Error(`the WAV claims ${(frames / sampleRate / 3600).toFixed(1)} hours of audio`);
  }

  return { format, bytesPerSample, channels, sampleRate, dataOffset, dataBytes, bytesPerFrame, frames };
}

/**
 * Decodes whole frames from a block whose first byte is the first sample of `header`'s channel 0.
 * Returns `frameCount * channels` samples, or fewer if the block ran short.
 */
export function decodeWavFrames(bytes: ArrayBuffer, header: WavHeader, frameCount: number): Float32Array {
  const view = new DataView(bytes);
  const { bytesPerSample, channels, format } = header;
  const availableFrames = Math.floor(bytes.byteLength / header.bytesPerFrame);
  const frames = Math.min(frameCount, availableFrames);
  const samples = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const at = (frame * channels + channel) * bytesPerSample;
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
  return samples;
}

/**
 * Decodes a whole WAV file in one go. Throws with a readable message for anything it will not
 * read; the caller decides what to tell the user.
 */
export function decodeWav(bytes: ArrayBuffer, limits: DecodeLimits = {}): DecodedAudio {
  // Offered the whole file, a file too short even for a header is a file, not a stream: say so.
  if (bytes.byteLength < 44) throw new Error('the file is too small to be a WAV');
  let header: WavHeader;
  try {
    header = parseWavHeader(bytes, limits);
  } catch (error) {
    // Offered the whole file, "the header is not complete" means the file itself is: a chunk size
    // that lies about how much follows, or a download that stopped mid-header.
    if (error instanceof IncompleteWavHeader) {
      throw new Error('the WAV is truncated or has a chunk size that runs past the file');
    }
    throw error;
  }
  if (bytes.byteLength < header.dataOffset + header.dataBytes) {
    throw new Error(
      `the WAV declares ${header.dataBytes} bytes of audio but only ${Math.max(0, bytes.byteLength - header.dataOffset)} arrived`,
    );
  }
  const samples = decodeWavFrames(
    bytes.slice(header.dataOffset, header.dataOffset + header.frames * header.bytesPerFrame),
    header,
    header.frames,
  );
  if (samples.length !== header.frames * header.channels) {
    throw new Error('the WAV ended before its audio did');
  }
  return { sampleRate: header.sampleRate, channels: header.channels, frames: header.frames, format: header.format, samples };
}
