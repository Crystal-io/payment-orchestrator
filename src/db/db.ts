export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>
}

interface PoolClient {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>
  release(err?: boolean): void
}
export interface PoolLike {
  connect(): Promise<PoolClient>
}

/** Works with both `pg` and `@neondatabase/serverless` pools. */
export function poolDb(pool: PoolLike, schema?: string): Db {
  if (schema && !/^[a-z0-9_]+$/.test(schema)) throw new Error('bad schema name')
  const tx: Db['tx'] = async (fn) => {
    const client = await pool.connect()
    let broken = false
    try {
      await client.query('begin')
      // `local`: a pooled Neon connection does not keep session settings.
      if (schema) await client.query(`set local search_path to ${schema}`)
      await client.query(`set local lock_timeout = '5s'`)
      const result = await fn({ query: async (sql, params) => (await client.query(sql, params as any[])).rows })
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback').catch(() => (broken = true))
      throw error
    } finally {
      client.release(broken)
    }
  }
  return { tx, query: (sql, params) => tx((q) => q.query(sql, params)) }
}

export const pgCode = (error: unknown): string | undefined => (error as { code?: string })?.code
