import { HookNotFoundError } from '@workflow/errors';
import type { Hook, ResolveData, Storage } from '@workflow/world';
import { TERMINAL_WORKFLOW_RUN_STATUSES } from '@workflow/world';
import type { Database, Statement, Value } from '../db/client.js';
import { textOf } from '../db/codec.js';
import { assertSafeEntityId } from '../ids.js';
import { afterEntityCursor, entityCursor, groupBySize, pageLimit } from './pages.js';
import { parseHook } from './store.js';

/**
 * A hook can be read while its run is running, and after that for as long as its token is retained. A row
 * can outlive both: retention ends without anything being written.
 */
const available = (): Statement => ({
  sql: `NOT EXISTS (SELECT 1 FROM wf_hook_disposals d WHERE d.hook_id = h.hook_id)
    AND (h.retention_until > ? OR EXISTS (
      SELECT 1 FROM wf_runs r WHERE r.run_id = h.run_id
        AND r.status NOT IN (${TERMINAL_WORKFLOW_RUN_STATUSES.map((status) => `'${status}'`).join(', ')})
    ))`,
  args: [Date.now()],
});

const present = (hook: Hook, resolveData: ResolveData | undefined): Hook => {
  const { metadata, ...rest } = hook;
  return { ...rest, ...(resolveData !== 'none' && { metadata }), isWebhook: hook.isWebhook ?? true };
};

/** `world.hooks`. */
export function createHooks(db: Database): Storage['hooks'] {
  async function find(condition: Statement): Promise<Hook | undefined> {
    const { sql, args } = available();
    const [result] = await db.read([
      {
        sql: `SELECT h.doc, h.data FROM wf_hooks h WHERE ${condition.sql} AND ${sql} LIMIT 1`,
        args: [...condition.args, ...args],
      },
    ]);
    const row = result?.rows[0];
    return row && parseHook(row);
  }

  /** The metadata of hooks by hook id, read in as many requests as the size of an answer allows. */
  async function readMetadata(hooks: { hookId: string; bytes: number }[]): Promise<Map<string, Value>> {
    const metadata = new Map<string, Value>();
    for (const group of groupBySize(hooks, ({ bytes }) => bytes)) {
      const results = await db.read(
        group.map(({ hookId }) => ({ sql: 'SELECT data FROM wf_hooks WHERE hook_id = ?', args: [hookId] }))
      );
      group.forEach(({ hookId }, index) => metadata.set(hookId, results[index]?.rows[0]?.data ?? null));
    }
    return metadata;
  }

  return {
    async get(hookId, params) {
      assertSafeEntityId('hookId', hookId);
      const hook = await find({ sql: 'h.hook_id = ?', args: [hookId] });
      if (!hook) throw new HookNotFoundError(hookId);
      return present(hook, params?.resolveData);
    },

    async getByToken(token, params) {
      const hook = await find({
        sql: 'h.hook_id = (SELECT hook_id FROM wf_hook_tokens WHERE token = ?) AND h.token = ?',
        args: [token, token],
      });
      if (!hook) throw new HookNotFoundError(token);
      return present(hook, params?.resolveData);
    },

    async list({ runId, resolveData, pagination }) {
      const sortOrder = pagination?.sortOrder ?? 'asc';
      const limit = pageLimit(pagination?.limit, 20);
      const conditions = [available()];
      if (runId) conditions.push({ sql: 'h.run_id = ?', args: [runId] });
      const after = afterEntityCursor(pagination?.cursor, sortOrder, 'hook_id');
      if (after) conditions.push(after);
      const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
      const [result] = await db.read([
        {
          sql: `SELECT h.hook_id, h.doc, length(h.data) AS bytes FROM wf_hooks h
            WHERE ${conditions.map(({ sql }) => sql).join(' AND ')}
            ORDER BY h.created_at ${direction}, h.hook_id ${direction} LIMIT ?`,
          args: [...conditions.flatMap(({ args }) => args), limit + 1],
        },
      ]);
      const rows = result.rows.slice(0, limit);
      const sizes = rows.map((row) => ({ hookId: textOf(row.hook_id), bytes: Number(row.bytes ?? 0) }));
      const metadata = await readMetadata(resolveData === 'none' ? [] : sizes.filter(({ bytes }) => bytes > 0));
      const data = rows.map((row, index) =>
        present(parseHook({ doc: row.doc, data: metadata.get(sizes[index].hookId) ?? null }), resolveData)
      );
      const last = data.at(-1);
      return {
        data,
        cursor: last ? entityCursor(last.createdAt, last.hookId) : null,
        hasMore: result.rows.length > limit,
      };
    },
  };
}
