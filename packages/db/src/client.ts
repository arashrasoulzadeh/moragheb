import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema/index.js";

export type MoraghebDb = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: MoraghebDb;
  sql: Sql;
  close: () => Promise<void>;
}

export function createDb(databaseUrl: string, options?: { max?: number }): DbHandle {
  const sql = postgres(databaseUrl, {
    max: options?.max ?? 10,
    idle_timeout: 20,
    connect_timeout: 10,
  });

  const db = drizzle(sql, { schema });

  return {
    db,
    sql,
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}
