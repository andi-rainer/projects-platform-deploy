import { DurableObject } from 'cloudflare:workers'

/** SQLite in Durable Objects takes at most 2 MB per value, and a character can need three bytes. */
const PART_LENGTH = 600_000

/** Where next/cache.mjs keeps its entries. */
export class ProjectCache extends DurableObject {
  #build

  constructor(context, env) {
    super(context, env)
    this.sql = context.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS entries (build TEXT, key TEXT, part INTEGER, value TEXT, modified INTEGER, PRIMARY KEY (build, key, part));
      CREATE TABLE IF NOT EXISTS revalidations (tag TEXT PRIMARY KEY ON CONFLICT REPLACE, revalidatedAt INTEGER, stale INTEGER, expire INTEGER);
    `)
  }

  read(build, key) {
    const parts = this.sql.exec('SELECT value, modified FROM entries WHERE build = ? AND key = ? ORDER BY part', build, key).toArray()
    return parts.length > 0 ? { value: parts.map(({ value }) => value).join(''), lastModified: parts[0].modified } : null
  }

  write(build, key, value) {
    this.ctx.storage.transactionSync(() => {
      this.#forgetOthers(build)
      this.remove(build, key)
      for (let part = 0; part * PART_LENGTH < value.length; part++) {
        const text = value.slice(part * PART_LENGTH, (part + 1) * PART_LENGTH)
        this.sql.exec('INSERT INTO entries VALUES (?, ?, ?, ?, ?)', build, key, part, text, Date.now())
      }
    })
  }

  remove(build, key) {
    this.sql.exec('DELETE FROM entries WHERE build = ? AND key = ?', build, key)
  }

  query(sql, values) {
    return [...this.sql.exec(sql, ...values).raw()]
  }

  batch(statements) {
    this.ctx.storage.transactionSync(() => {
      for (const { sql, values } of statements) this.sql.exec(sql, ...values)
    })
  }

  /** Every build starts with its own pages, so those of earlier ones are never read again. */
  #forgetOthers(build) {
    if (this.#build === build) return
    this.#build = build
    this.sql.exec('DELETE FROM entries WHERE build <> ?', build)
    this.sql.exec("DELETE FROM revalidations WHERE tag NOT LIKE ? || '/%'", build)
  }
}
