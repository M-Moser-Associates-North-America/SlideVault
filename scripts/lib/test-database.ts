/**
 * A throwaway schema for one run of a database test suite (Alina's review of PR #4, #11).
 *
 * The database suites create, fill and drop tables. They used to do that in whatever schema SV_DB_SCHEMA named, so a
 * local development database with real work in it would lose its tables, and two suites shared table names. Now each
 * run makes a brand-new, empty schema of its own, works only there, and drops only that schema at the end:
 *
 *   const testDb = await disposableSchema('tags');   // before the first query
 *   ...
 *   await testDb.drop();                              // before process.exit
 *
 * Guards, in order:
 *  - only a database on this computer with SSL off (SV_DB_HOST=localhost or 127.0.0.1, SV_DB_SSL=disable), as before
 *  - SV_DB_SCHEMA is ignored for the run: the suite gets sv_test_<suite>_<time>_<random>, made new, and nothing else
 *  - the schema is labelled when it is made, and drop() removes it only if the label and name still match, so cleanup
 *    can never reach a schema this run didn't make
 *
 * If a run is killed before drop(), its schema stays behind under that name (it holds only synthetic test rows);
 * `drop schema <name> cascade` removes it.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const LABEL = 'SlideVault test run: synthetic data, made and dropped by one test run';
export const TEST_SCHEMA_PREFIX = 'sv_test_';

export function isLocalTestDatabase(env: Record<string, string | undefined> = process.env): boolean {
  return ['localhost', '127.0.0.1'].includes(env.SV_DB_HOST ?? '') && env.SV_DB_SSL === 'disable';
}

/** The login from SV_DB_* itself (no role switch): making a schema needs the login's own rights on the database. */
function connect(env: Record<string, string | undefined>) {
  return new pg.Client({
    host: env.SV_DB_HOST,
    port: Number(env.SV_DB_PORT || 5432),
    database: env.SV_DB_NAME || 'postgres',
    user: env.SV_DB_USER,
    password: env.SV_DB_PASSWORD,
    ssl: false,
  });
}

export type TestSchema = { name: string; drop: () => Promise<void> };

export async function disposableSchema(suite: string, env: Record<string, string | undefined> = process.env): Promise<TestSchema> {
  if (!isLocalTestDatabase(env)) throw new Error('Test databases must be on this computer with SSL off (SV_DB_HOST=localhost, SV_DB_SSL=disable).');
  const name = `${TEST_SCHEMA_PREFIX}${suite.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  const client = connect(env);
  await client.connect();
  try {
    await client.query(`create schema ${pg.escapeIdentifier(name)} authorization slidevault_developer`);
    await client.query(`comment on schema ${pg.escapeIdentifier(name)} is ${pg.escapeLiteral(LABEL)}`);
  } catch (e) {
    throw new Error(`Could not make a test schema (${(e as Error).message}). The SV_DB_USER login needs CREATE on the database and the slidevault_developer role; scripts/ci-db-setup.sql sets up a local database that way.`);
  } finally {
    await client.end();
  }
  // Everything after this, the app's own connections included, works in the new schema. A pool the app already
  // opened has connections set to the old schema, so it is closed and the next query opens a fresh one.
  env.SV_DB_SCHEMA = name;
  const shared = (globalThis as typeof globalThis & { __slidevaultDb?: { pool?: pg.Pool; prepared?: unknown } }).__slidevaultDb;
  if (shared?.pool) {
    const old = shared.pool;
    delete shared.pool;
    delete shared.prepared;
    await old.end().catch(() => {});
  }
  console.log(`Test schema for this run: ${name}`);

  let dropped = false;
  return {
    name,
    drop: async () => {
      if (dropped) return;
      dropped = true;
      // Let the app's pool go first, so nothing is holding the schema's tables.
      try {
        const { db } = await import('../../features/slide-vault/server/db');
        await db().end();
      } catch {
        /* the suite never opened it */
      }
      const c = connect(env);
      await c.connect();
      try {
        const rows = await c.query<{ label: string | null }>(
          `select obj_description(n.oid, 'pg_namespace') as label from pg_namespace n where n.nspname = $1`,
          [name],
        );
        if (!name.startsWith(TEST_SCHEMA_PREFIX) || rows.rows[0]?.label !== LABEL) {
          console.warn(`Left ${name} alone: it is not a schema this run made.`);
          return;
        }
        await c.query(`drop schema ${pg.escapeIdentifier(name)} cascade`);
      } finally {
        await c.end();
      }
    },
  };
}
