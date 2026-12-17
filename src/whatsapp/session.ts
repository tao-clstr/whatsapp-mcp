/**
 * Read-only check of the linked session on disk. It must not import Baileys:
 * the CLI and the "not linked" server path call it without loading the
 * WhatsApp library.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const AUTH_DB_FILE = 'auth.db';

export function authDbPath(dataDir: string): string {
  return join(dataDir, AUTH_DB_FILE);
}

/**
 * True when `<dataDir>/auth.db` exists and holds creds of a registered (linked)
 * device. Read-only: never creates a file.
 */
export function hasLinkedSession(dataDir: string): boolean {
  const path = authDbPath(dataDir);
  if (!existsSync(path)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare('SELECT value FROM creds WHERE id = 1').get() as { value: string } | undefined;
    if (!row) return false;
    // Only a plain boolean is read: Buffer fields are encoded as JSON objects and ignored here.
    const creds = JSON.parse(row.value) as { registered?: unknown };
    return creds.registered === true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
