import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect';
import * as os from 'node:os';
import process from 'node:process';
import type { StoredAuthData } from '../domain';
import { StoredAuthData as StoredAuthDataSchema } from '../domain';
import { AuthStorageReadError, AuthStorageWriteError } from '../errors';

// ---------------------------------------------------------------------------
// AuthStorageService
// ---------------------------------------------------------------------------

/**
 * A lock this old is taken over even if its pid runs (the pid was reused) or
 * it names no process (its holder died before writing it). The lock covers
 * one or two HTTP requests, so a holder still running after this is stuck.
 */
export const AUTH_LOCK_MAX_AGE_MS = 15 * 60_000;
/** A reclaim takes microseconds; a reclaim file this old was left by a waiter that died in it. */
const AUTH_RECLAIM_STALE_MS = 30_000;
/** How long a process waits for another one to finish refreshing. */
export const AUTH_LOCK_TIMEOUT_MS = 45_000;
const AUTH_LOCK_POLL_MS = 50;

const isAlreadyExists = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'reason' in error &&
  typeof error.reason === 'object' &&
  error.reason !== null &&
  '_tag' in error.reason &&
  error.reason._tag === 'AlreadyExists';

// Signal 0 checks that the process exists without signalling it; EPERM means
// it exists under another user.
const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
};

export class AuthStorageService extends Context.Service<AuthStorageService>()('AuthStorageService', {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;

    const homeDir = os.homedir();
    const authDir = pathService.join(homeDir, '.gigadrive');
    const authFile = pathService.join(authDir, 'auth.json');
    const lockFile = pathService.join(authDir, 'auth.lock');
    const reclaimFile = pathService.join(authDir, 'auth.lock.reclaim');

    const ensureDirectory = Effect.gen(function* () {
      yield* fs.makeDirectory(authDir, { recursive: true }).pipe(
        Effect.mapError(
          (error) =>
            new AuthStorageWriteError({
              message: 'Failed to create auth directory',
              cause: String(error),
            })
        )
      );
      yield* fs.chmod(authDir, 0o700).pipe(
        Effect.mapError(
          (error) =>
            new AuthStorageWriteError({
              message: 'Failed to set auth directory permissions',
              cause: String(error),
            })
        )
      );
    });

    const load = Effect.gen(function* () {
      const exists = yield* fs
        .exists(authFile)
        .pipe(Effect.mapError(() => new AuthStorageReadError({ message: 'Failed to check auth file existence' })));
      if (!exists) return Option.none<StoredAuthData>();

      const data = yield* fs
        .readFileString(authFile, 'utf8')
        .pipe(Effect.mapError(() => new AuthStorageReadError({ message: 'Failed to read auth file' })));

      const json = yield* Effect.try({
        try: () => JSON.parse(data) as unknown,
        catch: () => new AuthStorageReadError({ message: 'Auth file contains invalid JSON' }),
      });

      const authData = yield* Schema.decodeUnknownEffect(StoredAuthDataSchema)(json).pipe(
        Effect.mapError(() => new AuthStorageReadError({ message: 'Auth file has invalid schema' }))
      );

      return Option.some(authData);
    });

    // Written to a temporary file and renamed into place, so a process that
    // reads the auth file while another one saves never sees half of it.
    const save = Effect.fn('AuthStorageService.save')(function* (authData: StoredAuthData) {
      yield* ensureDirectory;
      const tempFile = `${authFile}.${process.pid}.tmp`;
      yield* fs.writeFileString(tempFile, JSON.stringify(authData, null, 2), { mode: 0o600 }).pipe(
        Effect.andThen(fs.rename(tempFile, authFile)),
        Effect.mapError(
          (error) =>
            new AuthStorageWriteError({
              message: 'Failed to write auth file',
              cause: String(error),
            })
        )
      );
      yield* Effect.logDebug('Auth data saved to local storage');
    });

    /**
     * Runs `effect` while holding `~/.gigadrive/auth.lock`, the lock every
     * `gigadrive` process takes before it refreshes the sign-in. The identity
     * provider rotates the refresh token on every refresh, so two processes
     * refreshing with the same token would make one of them fail; under the
     * lock the second one reads the token the first one saved instead.
     *
     * The lock is a file created exclusively (`wx`) that holds the holder's
     * pid. It is taken over when that process is gone, or after
     * {@link AUTH_LOCK_MAX_AGE_MS}, so a slow refresh keeps its lock. Waiting longer than
     * {@link AUTH_LOCK_TIMEOUT_MS} fails.
     */
    const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const lockFailure = (message: string, cause?: unknown) =>
        new AuthStorageWriteError({ message, cause: cause === undefined ? undefined : String(cause) });

      // Every file-system step is suspended so each retry looks again.
      const ageOf = (path: string) =>
        Effect.suspend(() => fs.stat(path)).pipe(
          Effect.map((info) => Date.now() - (Option.getOrUndefined(info.mtime)?.getTime() ?? 0))
        );

      // The holder exited, or the lock is too old to belong to a live refresh.
      const holderGone = Effect.suspend(() => fs.readFileString(lockFile)).pipe(
        Effect.flatMap((owner) => {
          const pid = Number(owner.trim());
          return Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)
            ? Effect.succeed(true)
            : ageOf(lockFile).pipe(Effect.map((age) => age > AUTH_LOCK_MAX_AGE_MS));
        })
      );

      // One waiter at a time removes a dead holder's lock, checking again under
      // the reclaim file: two waiters that both saw the dead holder must not
      // both remove, or the second would remove the lock the first just took.
      const reclaim = Effect.suspend(() =>
        fs.writeFileString(reclaimFile, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
      ).pipe(
        Effect.matchEffect({
          onSuccess: () =>
            holderGone.pipe(
              Effect.flatMap((gone) => (gone ? fs.remove(lockFile, { force: true }) : Effect.void)),
              Effect.ensuring(Effect.ignore(Effect.suspend(() => fs.remove(reclaimFile, { force: true }))))
            ),
          onFailure: (error) =>
            isAlreadyExists(error)
              ? ageOf(reclaimFile).pipe(
                  Effect.flatMap((age) =>
                    age > AUTH_RECLAIM_STALE_MS ? fs.remove(reclaimFile, { force: true }) : Effect.void
                  )
                )
              : Effect.void,
        }),
        Effect.ignore
      );

      const tryAcquire: Effect.Effect<boolean, AuthStorageWriteError> = Effect.suspend(() =>
        fs.writeFileString(lockFile, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
      ).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isAlreadyExists(error)
            ? holderGone.pipe(
                Effect.flatMap((gone) => (gone ? reclaim : Effect.void)),
                // Released between our attempt and the read: try again.
                Effect.ignore,
                Effect.as(false)
              )
            : Effect.fail(lockFailure('Failed to take the sign-in lock', error))
        )
      );

      const acquire = Effect.gen(function* () {
        yield* ensureDirectory;
        const deadline = Date.now() + AUTH_LOCK_TIMEOUT_MS;
        while (!(yield* tryAcquire)) {
          if (Date.now() > deadline) {
            return yield* Effect.fail(
              lockFailure(`Timed out waiting for another gigadrive process to refresh the sign-in (${lockFile})`)
            );
          }
          // `acquire` runs uninterruptibly; the wait need not, as nothing is held during it.
          yield* Effect.interruptible(Effect.sleep(Duration.millis(AUTH_LOCK_POLL_MS)));
        }
      });

      // Nobody takes over the lock of a live process, so it is still ours;
      // the pid check only guards against removing a lock we never took.
      const release = Effect.suspend(() => fs.readFileString(lockFile)).pipe(
        Effect.flatMap((owner) =>
          owner.trim() === String(process.pid) ? fs.remove(lockFile, { force: true }) : Effect.void
        ),
        Effect.ignore
      );

      return Effect.acquireUseRelease(
        acquire,
        () => effect,
        () => release
      );
    };

    const remove = Effect.gen(function* () {
      // `force: true` makes removing a missing file a no-op; other failures
      // (e.g. permissions) still surface.
      yield* fs.remove(authFile, { force: true }).pipe(
        Effect.mapError(
          (error) =>
            new AuthStorageWriteError({
              message: 'Failed to remove auth file',
              cause: String(error),
            })
        )
      );
      yield* Effect.logDebug('Auth data removed from local storage');
    });

    return { load, save, remove, withLock };
  }),
}) {
  static readonly Default = Layer.effect(this, this.make);
}
