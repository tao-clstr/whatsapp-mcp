import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { isOgg, toVoiceNote } from '../src/whatsapp/audio.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const originalPath = process.env['PATH'];

afterEach(() => {
  process.env['PATH'] = originalPath;
});

function silentWav(): Buffer {
  const samples = 8000; // one second of 8 kHz mono silence
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('toVoiceNote', () => {
  it('detects Ogg by its magic bytes', () => {
    expect(isOgg(Buffer.from('OggS\u0000rest'))).toBe(true);
    expect(isOgg(Buffer.from('RIFF....'))).toBe(false);
    expect(isOgg(Buffer.alloc(0))).toBe(false);
  });

  it('returns Ogg input untouched', async () => {
    const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(40, 7)]);
    expect(await toVoiceNote(ogg, 'audio/ogg')).toBe(ogg);
  });

  it('explains how to fix a missing ffmpeg', async () => {
    process.env['PATH'] = '';
    await expect(toVoiceNote(Buffer.from('not ogg'), 'audio/mpeg')).rejects.toThrow(/Install ffmpeg.*Ogg\/Opus/s);
  });

  it.skipIf(!hasFfmpeg)('converts a WAV to Ogg/Opus with ffmpeg', async () => {
    const out = await toVoiceNote(silentWav(), 'audio/wav');
    expect(isOgg(out)).toBe(true);
    expect(out.includes(Buffer.from('OpusHead'))).toBe(true);
  });

  it.skipIf(!hasFfmpeg)('reports ffmpeg failures on garbage input', async () => {
    await expect(toVoiceNote(Buffer.from('definitely not audio'), 'audio/mpeg')).rejects.toThrow(/ffmpeg could not convert/);
  });
});
