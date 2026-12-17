import { realpath, stat, open } from 'node:fs/promises';
import path from 'node:path';

/** Largest file `send_file` reads from `sendDir`. */
export const MAX_SEND_FILE_BYTES = 64 * 1024 * 1024;
/** Largest payload accepted as base64 (decoded size). */
export const MAX_SEND_BASE64_BYTES = 25 * 1024 * 1024;
/** Largest media returned inline as a base64 MCP block. */
export const MAX_INLINE_BYTES = 5 * 1024 * 1024;
/** Largest media written to disk by `download_media`. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  xml: 'application/xml',
  zip: 'application/zip',
  gz: 'application/gzip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  vcf: 'text/vcard',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

export const DEFAULT_MIME = 'application/octet-stream';

export function mimeFromFileName(fileName: string): string {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] ?? DEFAULT_MIME;
}

export function extensionFromMime(mime: string | null | undefined): string | null {
  if (!mime) return null;
  return EXT_BY_MIME[mime.split(';')[0]?.trim().toLowerCase() ?? ''] ?? null;
}

/**
 * Turns a name chosen by a remote sender into a safe local file name: no
 * directory part, no control characters, no leading dot, bounded length.
 */
export function sanitizeFileName(name: string | null | undefined, fallback = 'file'): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  let clean = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s_-]+/, '');
  if (clean.length > 100) {
    const ext = path.extname(clean).slice(0, 12);
    clean = clean.slice(0, 100 - ext.length) + ext;
  }
  return clean.length > 0 && clean !== '.' && clean !== '..' ? clean : fallback;
}

/** Strict standard base64 (no whitespace, no URL alphabet, correct padding). */
export function decodeStrictBase64(input: string): Buffer | null {
  if (input.length === 0 || input.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input)) return null;
  return Buffer.from(input, 'base64');
}

export function base64DecodedLength(input: string): number {
  const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  return Math.floor((input.length * 3) / 4) - padding;
}

export function isInside(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class PathNotAllowedError extends Error {}

/**
 * Reads a file the user asked to send. The path must resolve (symlinks
 * followed) to a regular file inside the real `sendDir`. A relative path is
 * taken relative to `sendDir`.
 */
export async function readFileInsideDir(
  sendDir: string,
  requested: string,
  maxBytes: number,
): Promise<{ data: Buffer; fileName: string }> {
  let realDir: string;
  try {
    realDir = await realpath(sendDir);
  } catch {
    throw new PathNotAllowedError('The configured send directory does not exist or is not readable.');
  }
  let real: string;
  try {
    real = await realpath(path.resolve(realDir, requested));
  } catch {
    throw new PathNotAllowedError(`File not found inside the send directory: ${requested}`);
  }
  if (!isInside(realDir, real)) {
    throw new PathNotAllowedError(
      'Path is outside the send directory. Only files inside the configured send directory can be sent; use data_base64 for anything else.',
    );
  }
  const info = await stat(real);
  if (!info.isFile()) throw new PathNotAllowedError('Path is not a regular file.');
  if (info.size > maxBytes) {
    throw new PathNotAllowedError(`File is too large (${info.size} bytes, limit ${maxBytes}).`);
  }
  const handle = await open(real, 'r');
  try {
    const data = await handle.readFile();
    if (data.length > maxBytes) throw new PathNotAllowedError(`File is too large (limit ${maxBytes} bytes).`);
    return { data, fileName: path.basename(real) };
  } finally {
    await handle.close();
  }
}
