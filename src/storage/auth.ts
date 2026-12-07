/// `bun:sqlite` port of Baileys v7.1.1 `useSqliteAuthState`
/// https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Utils/use-sqlite-auth-state.ts

import { Database } from "bun:sqlite";
import {
  proto,
  initAuthCreds,
  BufferJSON,
  makeCacheableSignalKeyStore,
} from "baileys";
import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
  SignalDataSet,
} from "baileys";
import fs from "fs";
import path from "path";

const CREDS_ROW_KEY = "__creds__";

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`;

const LEGACY_TYPES = [
  "app-state-sync-version",
  "app-state-sync-key",
  "sender-key-memory",
  "identity-key",
  "lid-mapping",
  "device-list",
  "sender-key",
  "pre-key",
  "session",
  "tctoken",
].sort((a, b) => b.length - a.length);

export type SqliteAuthStateOptions = {
  cacheable?: boolean;
  database?: Database;
  fileName?: string;
};

function migrateLegacyTable(db: Database): void {
  const legacy = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_state'",
    )
    .get();
  if (!legacy) return;

  const credsUpsert = db.prepare(
    "INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const keyUpsert = db.prepare(
    "INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value",
  );

  const tx = db.transaction(() => {
    const rows = db.query("SELECT key, value FROM auth_state").all() as {
      key: string;
      value: string;
    }[];

    for (const { key, value } of rows) {
      if (key === "creds") {
        credsUpsert.run(CREDS_ROW_KEY, value);
        continue;
      }
      const type = LEGACY_TYPES.find((t) => key.startsWith(`${t}-`));
      if (!type) continue;
      keyUpsert.run(type, key.slice(type.length + 1), value);
    }

    db.run("ALTER TABLE auth_state RENAME TO auth_state_legacy");
  });

  tx.immediate();
}

export const useSQLiteAuthState = async (
  dbPath: string,
  opts: SqliteAuthStateOptions = {},
): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAll: () => void;
  close: () => void;
}> => {
  let db: Database | undefined;
  const ownsDb = !opts.database;

  try {
    if (opts.database) {
      db = opts.database;
    } else {
      if (!fs.existsSync(dbPath)) {
        fs.mkdirSync(dbPath, { recursive: true });
      }
      db = new Database(path.join(dbPath, opts.fileName ?? "auth.sqlite"), {
        create: true,
      });
    }

    db.run("PRAGMA journal_mode = WAL;");
    db.run("PRAGMA synchronous = NORMAL;");
    db.run("PRAGMA busy_timeout = 5000;");

    db.run(CREATE_SCHEMA_SQL);
    migrateLegacyTable(db);

    const stmts = {
      credsSelect: db.prepare<{ value: string }, [string]>(
        "SELECT value FROM creds WHERE key = ?",
      ),
      credsUpsert: db.prepare(
        "INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
      keySelect: db.prepare<{ value: string }, [string, string]>(
        "SELECT value FROM signal_keys WHERE type = ? AND id = ?",
      ),
      keyUpsert: db.prepare(
        "INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value",
      ),
      keyDelete: db.prepare(
        "DELETE FROM signal_keys WHERE type = ? AND id = ?",
      ),
      keyListIds: db.prepare<{ id: string }, [string]>(
        "SELECT id FROM signal_keys WHERE type = ?",
      ),
      keyList: db.prepare<{ id: string; value: string }, [string]>(
        "SELECT id, value FROM signal_keys WHERE type = ?",
      ),
      clearKeys: db.prepare("DELETE FROM signal_keys"),
      clearCreds: db.prepare("DELETE FROM creds"),
    };

    const loadCreds = (): AuthenticationCreds => {
      const row = stmts.credsSelect.get(CREDS_ROW_KEY);
      if (!row) return initAuthCreds();

      return JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds;
    };

    const creds = loadCreds();

    const parseValue = (type: string, raw: string) => {
      let value: any = JSON.parse(raw, BufferJSON.reviver);
      if (type === "app-state-sync-key" && value) {
        value = proto.Message.AppStateSyncKeyData.fromObject(value);
      }
      return value;
    };

    const applySetTx = db.transaction((data: SignalDataSet) => {
      for (const category in data) {
        const type = category as keyof SignalDataTypeMap;
        const bucket = data[type];
        if (!bucket) continue;
        for (const id in bucket) {
          const value = (bucket as any)[id];
          if (value === null || value === undefined) {
            stmts.keyDelete.run(type, id);
          } else {
            stmts.keyUpsert.run(
              type,
              id,
              JSON.stringify(value, BufferJSON.replacer),
            );
          }
        }
      }
    });

    const rawKeys: AuthenticationState["keys"] = {
      get: async (type, ids) => {
        const out: Record<string, SignalDataTypeMap[typeof type]> = {};
        for (const id of ids) {
          const row = stmts.keySelect.get(type, id);
          if (!row) continue;
          out[id] = parseValue(
            type,
            row.value,
          ) as SignalDataTypeMap[typeof type];
        }
        return out;
      },
      set: async (data) => {
        applySetTx.immediate(data);
      },
      clear: async () => {
        stmts.clearKeys.run();
      },
      list: async function* <T extends keyof SignalDataTypeMap>(
        type: T,
      ): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
        for (const row of stmts.keyList.iterate(type)) {
          yield [
            row.id,
            parseValue(type, row.value) as SignalDataTypeMap[T],
          ] as const;
        }
      },
      listIds: async function* <T extends keyof SignalDataTypeMap>(
        type: T,
      ): AsyncIterable<string> {
        for (const row of stmts.keyListIds.iterate(type)) {
          yield row.id;
        }
      },
    } as AuthenticationState["keys"];

    const keys =
      (opts.cacheable ?? true) ? makeCacheableSignalKeyStore(rawKeys) : rawKeys;

    const handle = db;
    return {
      state: { creds, keys },
      saveCreds: async () => {
        stmts.credsUpsert.run(
          CREDS_ROW_KEY,
          JSON.stringify(creds, BufferJSON.replacer),
        );
      },
      clearAll: () => {
        const tx = handle.transaction(() => {
          stmts.clearKeys.run();
          stmts.clearCreds.run();
        });
        tx.immediate();
      },
      close: () => {
        try {
          handle.run("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {}
        handle.close();
      },
    };
  } catch (err) {
    if (ownsDb && db) {
      try {
        db.close();
      } catch {}
    }
    throw err;
  }
};
