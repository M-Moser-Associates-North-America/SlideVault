/**
 * One set of rules for connecting to the database, shared by the app (server/db.ts) and every script that
 * connects (db:setup, the importers, maintenance scripts) (Alina's review of PR #4, #14). Before, each script
 * repeated its own copy, and leaving out the CA file quietly turned certificate checking off.
 *
 * The rules:
 *  - A remote database (anything but localhost, 127.0.0.1 or ::1) is reached only over verified TLS: the server's
 *    certificate must chain to the CA in SV_DB_CA_FILE and match the host name. With no CA file, nothing connects
 *    and the error says where to get it (Supabase: Project Settings > Database > SSL Configuration > Download
 *    certificate). There is no setting that turns checking off for a remote database.
 *  - SV_DB_SSL=disable is accepted only for a database on this computer (the test databases).
 *  - Host, port, login, password and schema must all be set, the port a real port number, and the schema a plain
 *    name that is not "public" or a system schema, before anything connects.
 *
 * No 'server-only' import: scripts run outside Next.js and use this too. It reads files and settings only.
 */
import { readFileSync } from 'node:fs';
import type { ClientConfig } from 'pg';

export class DbSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbSettingsError';
  }
}

export type DbSettings = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  schema: string;
  /** localhost, 127.0.0.1 or ::1 */
  local: boolean;
  /** false only for a local database with SV_DB_SSL=disable; otherwise verified TLS */
  ssl: false | { ca: string; rejectUnauthorized: true };
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
export const isLocalHost = (host: string | undefined) => LOCAL_HOSTS.has((host ?? '').trim().toLowerCase());

/** Check the SV_DB_* settings and turn them into connection settings. Throws DbSettingsError saying what to fix. */
export function readDbSettings(env: Record<string, string | undefined> = process.env): DbSettings {
  const missing = ['SV_DB_HOST', 'SV_DB_PORT', 'SV_DB_USER', 'SV_DB_PASSWORD', 'SV_DB_SCHEMA'].filter((k) => !env[k]?.trim());
  if (missing.length) throw new DbSettingsError(`Missing database settings: ${missing.join(', ')}. See env.example.`);
  const host = env.SV_DB_HOST!.trim();
  const port = Number(env.SV_DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbSettingsError('SV_DB_PORT must be a port number, e.g. 5432.');
  const schema = env.SV_DB_SCHEMA!.trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(schema) || /^(public|pg_.*|information_schema|extensions)$/i.test(schema))
    throw new DbSettingsError(`SV_DB_SCHEMA must be SlideVault's own schema (letters, digits and _), not "${schema}".`);
  const local = isLocalHost(host);
  const sslSetting = (env.SV_DB_SSL ?? '').trim().toLowerCase();
  if (sslSetting && sslSetting !== 'disable' && sslSetting !== 'require')
    throw new DbSettingsError('SV_DB_SSL can only be empty, "require" or "disable" (disable: a database on this computer only).');

  let ssl: DbSettings['ssl'];
  if (sslSetting === 'disable') {
    if (!local) throw new DbSettingsError(`SV_DB_SSL=disable is only allowed for a database on this computer, not ${host}. Remove it to connect with verified TLS.`);
    ssl = false;
  } else {
    const caFile = env.SV_DB_CA_FILE?.trim();
    if (!caFile)
      throw new DbSettingsError(
        `SV_DB_CA_FILE is required to connect to ${host}: the database's certificate is checked against it, and nothing connects unchecked. ` +
          'Download it from Supabase (Project Settings > Database > SSL Configuration > Download certificate), or ask the project owner, then set SV_DB_CA_FILE to its path in .env.local.',
      );
    let ca: string;
    try {
      ca = readFileSync(caFile, 'utf8');
    } catch (e) {
      throw new DbSettingsError(`SV_DB_CA_FILE (${caFile}) could not be read: ${(e as Error).message}`);
    }
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new DbSettingsError(`SV_DB_CA_FILE (${caFile}) is not a PEM certificate file.`);
    ssl = { ca, rejectUnauthorized: true };
  }
  return { host, port, database: env.SV_DB_NAME?.trim() || 'postgres', user: env.SV_DB_USER!, password: env.SV_DB_PASSWORD!, schema, local, ssl };
}

/** Settings for new pg.Client(...) or new pg.Pool(...), after the checks above. */
export function dbClientConfig(env: Record<string, string | undefined> = process.env, extra: ClientConfig = {}): ClientConfig {
  const s = readDbSettings(env);
  return { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password, ssl: s.ssl, ...extra };
}

/**
 * Before a script changes tables (db:setup and the like): what it is connected to, checked (review #14). The schema must
 * already exist and SlideVault's role must be usable; the connection itself was checked by readDbSettings.
 * Returns a one-line description of the target to print. `q` runs a query on the script's connection, before SET ROLE.
 */
export async function checkSchemaTarget(q: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, settings: DbSettings): Promise<string> {
  const [me] = (await q(`select current_user as login, current_database() as database`)).rows;
  const schemaRow = (await q(`select count(*)::int as n from pg_namespace where nspname = $1`, [settings.schema])).rows[0];
  if (!Number(schemaRow?.n)) throw new DbSettingsError(`The schema "${settings.schema}" does not exist in ${String(me.database)} on ${settings.host}. Check SV_DB_SCHEMA; this script never creates a schema.`);
  const role = (await q(`select pg_has_role(current_user, 'slidevault_developer', 'member') as ok`)).rows[0];
  if (!role?.ok) throw new DbSettingsError(`The login ${String(me.login)} can't switch to slidevault_developer on ${settings.host}. Check SV_DB_USER.`);
  return `${settings.host}:${settings.port}, database ${String(me.database)}, schema ${settings.schema}, login ${String(me.login)}, ${settings.ssl ? 'verified TLS' : 'no TLS (this computer)'}`;
}
