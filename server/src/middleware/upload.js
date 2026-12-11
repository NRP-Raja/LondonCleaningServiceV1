import crypto from 'node:crypto';
import fs from 'node:fs';
import multer from 'multer';
import { env } from '../config/env.js';
import { AppError } from './validate.js';

const ALLOWED_MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);
const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);
const JPEG_DROP_MARKERS = new Set([0xe1, 0xed, 0xfe]);

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

export function detectImageFormat(buffer) {
  const buf = toBuffer(buffer);
  if (!buf || buf.length < 3) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return 'image/png';
  }

  // WEBP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

function normalizeImageFormat(format, buf) {
  const raw = String(format || detectImageFormat(buf) || '')
    .trim()
    .toLowerCase();
  if (raw === 'image/jpeg' || raw === 'jpeg' || raw === 'jpg') {
    return 'image/jpeg';
  }
  if (raw === 'image/png' || raw === 'png') {
    return 'image/png';
  }
  if (raw === 'image/webp' || raw === 'webp') {
    return 'image/webp';
  }
  return null;
}

function stripJpegMetadata(buf) {
  if (buf.length < 2 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return buf;
  }

  const out = [buf.subarray(0, 2)];
  let offset = 2;

  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      out.push(buf.subarray(offset));
      break;
    }

    const segmentStart = offset;
    let markerPos = offset;
    while (markerPos < buf.length && buf[markerPos] === 0xff) {
      markerPos += 1;
    }
    if (markerPos >= buf.length) {
      out.push(buf.subarray(segmentStart));
      break;
    }

    const marker = buf[markerPos];

    // EOI (End of Image)
    if (marker === 0xd9) {
      out.push(Buffer.from([0xff, 0xd9]));
      break;
    }

    // SOS (Start of Scan): copy entropy-coded scan data through EOI verbatim
    if (marker === 0xda) {
      out.push(buf.subarray(segmentStart));
      break;
    }

    // Standalone markers without length field (TEM, RST0..RST7, SOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(buf.subarray(segmentStart, markerPos + 1));
      offset = markerPos + 1;
      continue;
    }

    // Markers with 2-byte big-endian length field (includes the 2 length bytes)
    if (markerPos + 3 > buf.length) {
      out.push(buf.subarray(segmentStart));
      break;
    }

    const segLength = buf.readUInt16BE(markerPos + 1);
    const nextOffset = markerPos + 1 + segLength;
    if (segLength < 2 || nextOffset > buf.length) {
      out.push(buf.subarray(segmentStart));
      break;
    }

    if (!JPEG_DROP_MARKERS.has(marker)) {
      out.push(buf.subarray(segmentStart, nextOffset));
    }

    offset = nextOffset;
  }

  return Buffer.concat(out);
}

function stripPngMetadata(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return buf;
  }

  const out = [buf.subarray(0, 8)];
  let offset = 8;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const totalChunkSize = 12 + length;

    if (offset + totalChunkSize > buf.length) {
      out.push(buf.subarray(offset));
      break;
    }

    if (!PNG_DROP_CHUNKS.has(type)) {
      out.push(buf.subarray(offset, offset + totalChunkSize));
    }

    offset += totalChunkSize;

    if (type === 'IEND') {
      break;
    }
  }

  return Buffer.concat(out);
}

function stripWebpMetadata(buf) {
  if (
    buf.length < 12 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return buf;
  }

  const keptChunks = [];
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const paddedSize = chunkSize + (chunkSize % 2);
    const nextOffset = Math.min(buf.length, offset + 8 + paddedSize);

    if (chunkId === 'EXIF' || chunkId === 'XMP ') {
      offset = nextOffset;
      continue;
    }

    if (chunkId === 'VP8X' && chunkSize >= 10 && offset + 9 <= buf.length) {
      const vp8xCopy = Buffer.from(buf.subarray(offset, nextOffset));
      // Clear EXIF (bit 3, 0x08) and XMP (bit 2, 0x04) feature flags
      vp8xCopy[8] &= ~(0x08 | 0x04);
      keptChunks.push(vp8xCopy);
    } else {
      keptChunks.push(buf.subarray(offset, nextOffset));
    }

    offset = nextOffset;
  }

  const body = Buffer.concat(keptChunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([header, body]);
}

export function stripImageMetadata(buffer, format) {
  const buf = toBuffer(buffer);
  if (!buf) return buffer;

  const resolvedFormat = normalizeImageFormat(format, buf);
  if (resolvedFormat === 'image/jpeg') {
    return stripJpegMetadata(buf);
  }
  if (resolvedFormat === 'image/png') {
    return stripPngMetadata(buf);
  }
  if (resolvedFormat === 'image/webp') {
    return stripWebpMetadata(buf);
  }
  return buf;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

export function validateAndSanitizeUploadedImage(req, _res, next) {
  if (!req.file) {
    return next();
  }

  const filePath = req.file.path;
  try {
    const rawBuffer = fs.readFileSync(filePath);
    const detected = detectImageFormat(rawBuffer);

    if (
      !detected ||
      !ALLOWED_MIME_EXT[detected] ||
      detected !== req.file.mimetype
    ) {
      safeUnlink(filePath);
      return next(
        new AppError(
          400,
          'INVALID_FILE_TYPE',
          'Uploaded file content does not match an allowed JPEG, PNG, or WEBP image.'
        )
      );
    }

    const sanitized = stripImageMetadata(rawBuffer, detected);
    fs.writeFileSync(filePath, sanitized);
    req.file.size = sanitized.length;
    return next();
  } catch (err) {
    safeUnlink(filePath);
    return next(err);
  }
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(env.uploadsDir, { recursive: true });
    cb(null, env.uploadsDir);
  },
  filename: (_req, file, cb) => {
    const ext = ALLOWED_MIME_EXT[file.mimetype] || '.jpg';
    const randomName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    cb(null, randomName);
  }
});

function fileFilter(_req, file, cb) {
  if (!ALLOWED_MIME_EXT[file.mimetype]) {
    cb(
      new AppError(
        400,
        'INVALID_FILE_TYPE',
        'Only JPEG, PNG, and WEBP image files are allowed.'
      )
    );
    return;
  }
  cb(null, true);
}

export const uploadPhoto = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024
  }
});
