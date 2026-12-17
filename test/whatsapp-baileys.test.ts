import { describe, expect, it } from 'vitest';

// The module is imported dynamically and never instantiated: no socket is opened.
describe('baileys module', () => {
  it('imports without side effects and exports the client class', async () => {
    const mod = await import('../src/whatsapp/baileys.js');
    expect(typeof mod.BaileysClient).toBe('function');
    expect(typeof mod.createBaileysClient).toBe('function');
  });

  it('classifies disconnect codes', async () => {
    const { classifyDisconnect } = await import('../src/whatsapp/baileys.js');
    expect(classifyDisconnect(515).kind).toBe('restart');
    expect(classifyDisconnect(401).kind).toBe('logged_out');
    expect(classifyDisconnect(440).kind).toBe('replaced');
    expect(classifyDisconnect(405).kind).toBe('outdated');
    expect(classifyDisconnect(403).kind).toBe('forbidden');
    for (const code of [408, 428, 500, 503, undefined]) expect(classifyDisconnect(code).kind).toBe('retry');
  });

  it('backs off exponentially, capped, with jitter', async () => {
    const { reconnectDelay } = await import('../src/whatsapp/baileys.js');
    expect(reconnectDelay(0, () => 0)).toBe(1_000);
    expect(reconnectDelay(1, () => 0)).toBe(2_000);
    expect(reconnectDelay(3, () => 0)).toBe(8_000);
    expect(reconnectDelay(10, () => 0)).toBe(30_000);
    expect(reconnectDelay(10, () => 1)).toBe(37_500);
    const sample = reconnectDelay(2);
    expect(sample).toBeGreaterThanOrEqual(4_000);
    expect(sample).toBeLessThanOrEqual(5_000);
  });
});
