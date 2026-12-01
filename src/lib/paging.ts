/** `?limit=&offset=` with a route's own default and maximum. */
export function pageQuery(query: (name: string) => string | undefined, fallback: number, max: number): { limit: number; offset: number } {
  return {
    limit: Math.max(Math.min(parseInt(query('limit') ?? String(fallback), 10) || fallback, max), 1),
    offset: Math.max(parseInt(query('offset') ?? '0', 10) || 0, 0),
  }
}

/** `rows` were asked for with one more than `limit`: the extra one only says there is a next page. */
export function pageOf<T>(rows: T[], limit: number, offset: number): { rows: T[]; next_offset: number | null } {
  return { rows: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null }
}
