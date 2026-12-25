import { HookNotFoundError } from '@workflow/errors';
import type { Hook, ResolveData, Storage } from '@workflow/world';
import { TERMINAL_WORKFLOW_RUN_STATUSES } from '@workflow/world';
import type { Database, Statement } from '../db/client.js';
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
      const payload = resolveData === 'none' ? 'NULL' : 'data';
      const [found] = await db.read([
        {
          sql: `SELECT h.hook_id, h.created_at, length(CAST(doc AS BLOB)) + coalesce(length(${payload}), 0) AS bytes
            FROM wf_hooks h WHERE ${conditions.map(({ sql }) => sql).join(' AND ')}
            ORDER BY h.created_at ${direction}, h.hook_id ${direction} LIMIT ?`,
          args: [...conditions.flatMap(({ args }) => args), limit + 1],
        },
      ]);
      const page = found.rows.slice(0, limit);
      const data: Hook[] = [];
      for (const group of groupBySize(page, ({ bytes }) => Number(bytes))) {
        const hooks = await db.read(
          group.map((row) => ({
            sql: `SELECT doc, ${payload} AS data FROM wf_hooks WHERE hook_id = ?`,
            args: [textOf(row.hook_id)],
          }))
        );
        // One that is gone by now is left out.
        data.push(...hooks.flatMap(({ rows }) => rows.map((row) => present(parseHook(row), resolveData))));
      }
      const last = page.at(-1);
      return {
        data,
        cursor: last ? entityCursor(new Date(Number(last.created_at)), textOf(last.hook_id)) : null,
        hasMore: found.rows.length > limit,
      };
    },
  };
}
