import type { ResultSet } from '@libsql/client/http';
import { WorkflowRunNotFoundError } from '@workflow/errors';
import type { DeleteRunDataResult, ResolveData, Storage, WorkflowRun } from '@workflow/world';
import {
  applyAttributeChanges,
  DeleteRunsDataRequestSchema,
  isTerminalWorkflowRunStatus,
  validateAttributeChanges,
} from '@workflow/world';
import type { Database, Statement } from '../db/client.js';
import { resolvePayloads, textOf, type StoredData } from '../db/codec.js';
import { assertSafeEntityId } from '../ids.js';
import { without } from '../objects.js';
import { runEnded, waitForSignal } from '../signals.js';
import { withoutRunPayloads } from './create.js';
import { afterEntityCursor, entityCursor, groupBySize, pageLimit } from './pages.js';
import type { RunCache } from './run-cache.js';
import { isPurged, parseRunRow, purgeStatements, RUN_COLUMNS, runRead, Store } from './store.js';
import { transact } from './transaction.js';

/** How often a caller that waits for a run to end looks: soon at first, for short runs. */
const MIN_POLL_MS = 100;
const MAX_POLL_MS = 1000;

export const runDataStatement = (runId: string): Statement => ({
  sql: 'SELECT part, data FROM wf_run_data WHERE run_id = ?',
  args: [runId],
});

export const parseRunData = (result: ResultSet): StoredData =>
  new Map(result.rows.map((row) => [Number(row.part), row.data as ArrayBuffer]));

/** A run without its payloads, if the caller did not ask for them. */
export const filterRun = (run: WorkflowRun, resolveData: ResolveData | undefined): WorkflowRun => {
  if (resolveData !== 'none') return run;
  return { ...without(run, 'dynamicWorkflowCode'), input: undefined, output: undefined } as WorkflowRun;
};

export interface RunsOptions {
  db: Database;
  runs: RunCache;
}

/** `world.runs`. */
export function createRuns({ db, runs }: RunsOptions): Storage['runs'] {
  /** Reads runs with their payloads, in as many requests as the size of an answer allows. */
  async function withPayloads(found: WorkflowRun[]): Promise<WorkflowRun[]> {
    if (found.length === 0) return [];
    const [sizes] = await db.read([
      {
        sql: `SELECT run_id, sum(length(data)) AS bytes FROM wf_run_data
          WHERE run_id IN (${found.map(() => '?').join(', ')}) GROUP BY run_id`,
        args: found.map(({ runId }) => runId),
      },
    ]);
    const bytesOf = new Map(sizes.rows.map((row) => [textOf(row.run_id), Number(row.bytes)]));
    const resolved: WorkflowRun[] = [];
    for (const group of groupBySize(found, ({ runId }) => bytesOf.get(runId) ?? 0)) {
      const data = await db.read(group.map(({ runId }) => runDataStatement(runId)));
      resolved.push(...group.map((run, index) => resolvePayloads(run, parseRunData(data[index]))));
    }
    return resolved;
  }

  const resolveRuns = async (found: WorkflowRun[], resolveData: ResolveData | undefined): Promise<WorkflowRun[]> =>
    resolveData === 'none'
      ? found.map((run) => filterRun(resolvePayloads(run, new Map()), 'none'))
      : withPayloads(found);

  async function get(runId: string, resolveData: ResolveData | undefined): Promise<WorkflowRun> {
    assertSafeEntityId('runId', runId);
    const read = runRead(runId);
    const [row, data] = await db.read(
      resolveData === 'none' ? [read.statement] : [read.statement, runDataStatement(runId)]
    );
    const { value, current } = read.parse(row);
    if (!value) throw new WorkflowRunNotFoundError(runId);
    runs.set(runId, { value, current });
    return filterRun(resolvePayloads(value.run, data ? parseRunData(data) : new Map()), resolveData);
  }

  /** Deletes one finished run's data. Its row and the shape of its log stay. */
  const deleteData = (runId: string): Promise<DeleteRunDataResult> =>
    transact<DeleteRunDataResult>(db, {
      prefetch: [runRead(runId)],
      // Deleting twice is the same as deleting once.
      written: () => undefined,
      decide: (tx) => {
        const store = new Store(tx);
        const run = store.getRun(runId)?.run;
        if (!run) return { result: () => ({ runId, outcome: 'not_found' }) };
        const { status } = run;
        if (!isTerminalWorkflowRunStatus(status)) {
          return { result: () => ({ runId, outcome: 'skipped', reason: 'run_not_terminal', status }) };
        }
        const already = isPurged(run) && run.expiredAt !== undefined;
        if (!already) store.updateRun(withoutRunPayloads(run, new Date()));
        // Also when it was deleted before: anything an earlier pass left behind goes now.
        for (const statement of purgeStatements(runId)) tx.write(statement);
        return {
          result: () => {
            runs.committed(store, runId);
            return { runId, outcome: already ? 'already_deleted' : 'deleted' };
          },
        };
      },
    });

  return {
    get: ((runId, params) => get(runId, params?.resolveData)) as Storage['runs']['get'],

    getMany: (async (runIds, params) => {
      if (runIds.length === 0) return [];
      const [rows] = await db.read([
        {
          sql: `SELECT run_id, ${RUN_COLUMNS} FROM wf_runs WHERE run_id IN (SELECT value FROM json_each(?))`,
          args: [JSON.stringify(runIds)],
        },
      ]);
      const found = await resolveRuns(
        rows.rows.map((row) => parseRunRow(row).run),
        params?.resolveData
      );
      const byId = new Map(found.map((run) => [run.runId, run]));
      return runIds.map((runId) => byId.get(runId) ?? null);
    }) as NonNullable<Storage['runs']['getMany']>,

    waitForTerminalStatus: (async (runId, params) => {
      const deadline = Date.now() + (params?.timeoutMs ?? 0);
      for (let delay = MIN_POLL_MS; ; delay = Math.min(delay * 1.5, MAX_POLL_MS)) {
        const run = await get(runId, 'none');
        const remaining = deadline - Date.now();
        if (isTerminalWorkflowRunStatus(run.status) || remaining <= 0 || params?.signal?.aborted) {
          return params?.resolveData === 'none' ? run : get(runId, params?.resolveData);
        }
        await waitForSignal(runEnded(runId), Math.min(delay, remaining), params?.signal);
      }
    }) as NonNullable<Storage['runs']['waitForTerminalStatus']>,

    list: (async (params) => {
      const { workflowName, status, resolveData, pagination } = params ?? {};
      const sortOrder = pagination?.sortOrder ?? 'desc';
      const limit = pageLimit(pagination?.limit, 200);
      const conditions: Statement[] = [];
      if (workflowName) conditions.push({ sql: 'workflow_name = ?', args: [workflowName] });
      if (status !== undefined) {
        const statuses = [status].flat();
        conditions.push({ sql: `status IN (${statuses.map(() => '?').join(', ')})`, args: statuses });
      }
      const after = afterEntityCursor(pagination?.cursor, sortOrder, 'run_id');
      if (after) conditions.push(after);
      const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
      const [result] = await db.read([
        {
          sql: `SELECT ${RUN_COLUMNS} FROM wf_runs
            ${conditions.length > 0 ? `WHERE ${conditions.map(({ sql }) => sql).join(' AND ')}` : ''}
            ORDER BY created_at ${direction}, run_id ${direction} LIMIT ?`,
          args: [...conditions.flatMap(({ args }) => args), limit + 1],
        },
      ]);
      const page = result.rows.slice(0, limit).map((row) => parseRunRow(row).run);
      const last = page.at(-1);
      return {
        data: await resolveRuns(page, resolveData),
        cursor: last ? entityCursor(last.createdAt, last.runId) : null,
        hasMore: result.rows.length > limit,
      };
    }) as Storage['runs']['list'],

    async experimentalSetAttributes(runId, changes, options) {
      assertSafeEntityId('runId', runId);
      return transact(db, {
        prefetch: [runRead(runId)],
        // Setting the same values again changes nothing.
        written: () => undefined,
        decide: (tx) => {
          const store = new Store(tx);
          const run = store.getRun(runId)?.run;
          if (!run) throw new WorkflowRunNotFoundError(runId);
          validateAttributeChanges(changes, {
            existingKeys: Object.keys(run.attributes ?? {}),
            allowReservedAttributes: options?.allowReservedAttributes,
          });
          const attributes = applyAttributeChanges(run.attributes, changes);
          store.updateRun({ ...run, attributes, updatedAt: new Date() });
          return {
            result: () => {
              runs.committed(store, runId);
              return { attributes };
            },
          };
        },
      });
    },

    async deleteDataMany(request) {
      const { runIds } = DeleteRunsDataRequestSchema.parse(request);
      const results: DeleteRunDataResult[] = [];
      for (const runId of runIds) {
        try {
          results.push(await deleteData(runId));
        } catch (error) {
          console.error(`[workflow-world] Could not delete the data of run "${runId}":`, error);
          results.push({ runId, outcome: 'failed', code: 'internal_error', retryable: true });
        }
      }
      const count = (outcome: DeleteRunDataResult['outcome']) =>
        results.filter((result) => result.outcome === outcome).length;
      return {
        summary: {
          requested: runIds.length,
          deleted: count('deleted'),
          alreadyDeleted: count('already_deleted'),
          skipped: count('skipped'),
          notCreated: count('not_created'),
          notFound: count('not_found'),
          failed: count('failed'),
        },
        results,
      };
    },
  };
}
