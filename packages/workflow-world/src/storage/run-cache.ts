import { runRead, type RunRow, type Store } from './store.js';
import type { Loaded } from './transaction.js';

/** Runs one process keeps. It works on a few at a time, and a row has no payloads. */
const MAX_RUNS = 1000;

/**
 * What this process knows about runs, so that a write to a run it just wrote to does not read it first.
 *
 * Nothing here has to be true: a write decided on it is guarded by it, and is decided again when the run
 * changed in the meantime.
 */
export class RunCache {
  readonly #runs = new Map<string, Loaded<RunRow>>();

  get(runId: string): Loaded<RunRow> | undefined {
    const known = this.#runs.get(runId);
    if (known) this.#keep(runId, known);
    return known;
  }

  /**
   * Notes what the run was when it was read, or what a write left it as.
   *
   * @param read - Whether `row` itself is news. If only the counters are, the row known before is kept.
   */
  set(runId: string, row: Loaded<RunRow>, read = true): void {
    const known = this.#runs.get(runId);
    if (!known) return this.#keep(runId, row);
    // Answers can arrive in another order than the writes ran. The counters only ever grow.
    this.#keep(runId, {
      current: read ? row.current : known.current,
      value: {
        run: read ? row.value.run : known.value.run,
        seq: Math.max(row.value.seq, known.value.seq),
        seqInBand: Math.max(row.value.seqInBand, known.value.seqInBand),
      },
    });
  }

  /** Notes what a committed transaction left the run as. */
  committed(store: Store, runId: string): void {
    const after = store.runAfterCommit(runId);
    if (after) this.set(runId, after.row, after.isNews || store.tx.isFresh(runRead(runId)));
  }

  #keep(runId: string, row: Loaded<RunRow>): void {
    this.#runs.delete(runId);
    this.#runs.set(runId, row);
    if (this.#runs.size > MAX_RUNS) this.#runs.delete(this.#runs.keys().next().value!);
  }
}
