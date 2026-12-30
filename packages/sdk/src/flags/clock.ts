/** Above any correction that a running clock gets. */
const TOLERANCE_MS = 60_000;
/** The clocks drift apart by less than this between two looks at them, unless something happened to one. */
const DRIFT_MS = 1_000;

/** A time that only this module can compare. */
export interface Moment {
  readonly counted: number;
  readonly breaks: number;
}

const look = () => ({ wall: Date.now(), steady: performance.now() });

let anchor = { ...look(), counted: 0 };
/** Milliseconds since this module was loaded. It never goes back. */
let counted = 0;
/** How often the time was lost, because the clock was set back too far. */
let breaks = 0;
/** What to add to `counted` for the time of day. */
let origin = anchor.wall;

/**
 * Counts time with both clocks of the process, because neither is enough: one can be corrected, and the other can
 * stand still while the process is paused. The faster one is right.
 */
export const moment = (): Moment => {
  const { wall, steady } = look();
  const byWall = wall - anchor.wall;
  const bySteady = steady - anchor.steady;
  counted = Math.max(counted, anchor.counted + Math.max(byWall, bySteady));
  if (byWall < bySteady - TOLERANCE_MS || bySteady < 0) {
    // Nobody can tell how much time passed, for example when the process was paused too.
    breaks++;
    origin = wall - counted;
  }
  // From here on, a pause counts from now, whatever happened to the clock before.
  if (Math.abs(byWall - bySteady) > DRIFT_MS || bySteady < 0) anchor = { wall, steady, counted };
  return { counted, breaks };
};

/** Milliseconds since then, or `null` when nobody can tell. Once it is `null`, it stays so. */
export const elapsedSince = (start: Moment): number | null => {
  const now = moment();
  return now.breaks === start.breaks ? now.counted - start.counted : null;
};

/** The time of day by this process, in Unix milliseconds. It goes back only when the time was lost. */
export const timeOfDay = (): number => {
  // First, because it can change the origin.
  const now = moment();
  return origin + now.counted;
};
