/**
 * Baileys authentication state stored in SQLite.
 *
 * Why not `useMultiFileAuthState`? That helper writes one JSON file per key and
 * rewrites them in place. A crash or a power cut in the middle of a write can
 * leave a truncated file, and a batch of key updates is never atomic: some
 * files get the new ratchet state, others the old one. Either way the Signal
 * session is desynchronised and the only cure is to link the phone again.
 * Here every `keys.set` call is one SQLite transaction (all rows or none), the
 * journal is a write-ahead log with full fsync, and the database file is
 * private to the user (mode 0600).
 *
 * The contract matches `useMultiFileAuthState`: `state.creds`, `state.keys`
 * (`get`, `set`, `clear`), and `saveCreds`.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AUTH_DB_FILE, authDbPath } from './session.js';

export { AUTH_DB_FILE };
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataSet,
  SignalDataTypeMap,
} from 'baileys';


const SCHEMA = `
CREATE TABLE IF NOT EXISTS creds (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
) WITHOUT ROWID;
`;

export interface SqliteAuthState {
  state: AuthenticationState;
  /** Persist the current creds. Pass to Baileys as the `creds.update` handler. */
  saveCreds: () => Promise<void>;
  /** Forget everything: creds and all keys. The in-memory state is then stale: close and reopen. */
  clearAuthState: () => void;
  close: () => void;
}


/** Create the file with owner-only permissions before SQLite opens it. */
function ensurePrivateFile(path: string): void {
  if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
}

const encode = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer);
const decode = (text: string): unknown => JSON.parse(text, BufferJSON.reviver) as unknown;

export async function useSqliteAuthState(dataDir: string): Promise<SqliteAuthState> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = authDbPath(dataDir);
  ensurePrivateFile(path);

  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);

  const selectCreds = db.prepare('SELECT value FROM creds WHERE id = 1');
  const upsertCreds = db.prepare(
    'INSERT INTO creds (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value',
  );
  const selectKey = db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?');
  const upsertKey = db.prepare(
    'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value',
  );
  const deleteKey = db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?');

  const inTransaction = (work: () => void): void => {
    db.exec('BEGIN IMMEDIATE');
    try {
      work();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const row = selectCreds.get() as { value: string } | undefined;
  const creds = row ? (decode(row.value) as AuthenticationCreds) : initAuthCreds();
  if (!row) upsertCreds.run(encode(creds));

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const found = selectKey.get(type, id) as { value: string } | undefined;
          if (!found) continue;
          let value = decode(found.value);
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
          }
          out[id] = value as SignalDataTypeMap[T];
        }
        return out;
      },
      set: async (data: SignalDataSet) => {
        inTransaction(() => {
          for (const type of Object.keys(data)) {
            const entries = data[type as keyof SignalDataSet] ?? {};
            for (const [id, value] of Object.entries(entries)) {
              if (value === null || value === undefined) deleteKey.run(type, id);
              else upsertKey.run(type, id, encode(value));
            }
          }
        });
      },
      clear: async () => {
        db.exec('DELETE FROM signal_keys');
      },
    },
  };

  return {
    state,
    saveCreds: async () => {
      upsertCreds.run(encode(state.creds));
    },
    clearAuthState: () => {
      inTransaction(() => {
        db.exec('DELETE FROM signal_keys');
        db.exec('DELETE FROM creds');
      });
    },
    close: () => {
      if (db.isOpen) db.close();
    },
  };
}

export { hasLinkedSession } from './session.js';
