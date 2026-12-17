/**
 * Voice notes must be Ogg/Opus for WhatsApp to show the push-to-talk player.
 * Ogg input is passed through; anything else is converted with ffmpeg when it
 * is installed.
 */
import { spawn } from 'node:child_process';

const OGG_MAGIC = Buffer.from('OggS');

export function isOgg(data: Buffer): boolean {
  return data.length >= OGG_MAGIC.length && data.subarray(0, OGG_MAGIC.length).equals(OGG_MAGIC);
}

const FFMPEG_ARGS = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-i',
  'pipe:0',
  '-vn',
  '-c:a',
  'libopus',
  '-b:a',
  '32k',
  '-ar',
  '48000',
  '-ac',
  '1',
  '-f',
  'ogg',
  'pipe:1',
];

export async function toVoiceNote(input: Buffer, mimeType: string): Promise<Buffer> {
  if (isOgg(input)) return input;

  return new Promise<Buffer>((resolve, reject) => {
    const missing = (): Error =>
      new Error(
        `Cannot send "${mimeType}" as a voice note: WhatsApp needs Ogg/Opus and ffmpeg was not found in PATH. ` +
          'Install ffmpeg (https://ffmpeg.org/download.html) or provide the audio as Ogg/Opus.',
      );
    const child = spawn('ffmpeg', FFMPEG_ARGS, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.stdin.on('error', () => {
      // ffmpeg exited before reading everything: the exit handler reports why.
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      reject(e.code === 'ENOENT' ? missing() : e);
    });
    child.on('close', (code) => {
      if (code === 0 && out.length > 0) {
        resolve(Buffer.concat(out));
      } else {
        const detail = Buffer.concat(err).toString('utf8').trim().slice(0, 500);
        reject(new Error(`ffmpeg could not convert the audio to Ogg/Opus (exit ${code ?? 'null'}): ${detail}`));
      }
    });
    child.stdin.end(input);
  });
}
