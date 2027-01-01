import { ApiError, ConfigurationError } from '../errors';
import { jsonCopy, type FlagValue } from '../flags/json';
import type { FlagAttribute, FlagUnitKind } from '../flags/wire';
import type { HttpClient } from '../http-client';
import { BaseResource } from './base-resource';
import { resolveStorageApplicationId } from './storage-context';

/** Selects the application whose flags a call is about. */
export interface FlagScopeOptions {
  /** Application UUID. Defaults to the client's application, `GIGADRIVE_APPLICATION_ID` in a deployment. */
  applicationId?: string;
}

/** Selects one environment of the application. Rules, segments and keys belong to an environment. */
export interface FlagEnvironmentOptions extends FlagScopeOptions {
  /** Environment UUID, for example from {@link Flag.environments}. */
  environmentId: string;
}

/** One page of a list. Pass `nextCursor` as `cursor` for the next page. It is `null` on the last one. */
export interface FlagPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** Selects a page of a list. */
export interface FlagPageQuery {
  /** Items per page, 1 to 100. Default 50. */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

/** One of the values that a flag can have. */
export interface FlagVariation {
  /** Used in rules. Lowercase letters, digits and hyphens. */
  id: string;
  name: string;
  /**
   * What your code gets, depending on the type of the flag. The value of a JSON flag is an object, and a field that
   * several variations have needs the same type in all of them. Never put a secret here.
   */
  value: FlagValue;
}

/** What the values of a flag are. */
export type FlagType = 'boolean' | 'string' | 'number' | 'json';

/** What a flag is, for the whole application. */
export interface FlagDefinition {
  id: string;
  /** The key that code asks for. */
  key: string;
  type: FlagType;
  /** What the flag is decided for: one of your users or one of your organizations. */
  unit: FlagUnitKind;
  name: string;
  description: string;
  owner: string;
  /** ISO 8601 date on which somebody should decide whether the flag is still needed. */
  reviewOn: string | null;
  variations: FlagVariation[];
  /** Whether everybody can ask for its value in a browser, with the client key of an environment. */
  clientVisible: boolean;
  /** Another one after every change of this definition. Name it as `expectedVersion`. */
  version: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An environment in which a flag has rules or a draft. */
export interface FlagEnvironment {
  id: string;
  name: string;
  slug: string;
  /** `production`, `preview`, `custom` or `local`. */
  type: string;
  /** Changes when an erasure or a move to another organization makes earlier edits unusable. */
  generation: string;
  /** Newest revision of the flag here. 0 before the first publication. */
  revision: number;
  /** State in the newest rules. `null` before the first publication and once the flag is archived. */
  state: 'on' | 'off' | null;
  /** Version of the draft. 0 while there is none. */
  draftVersion: number;
  updatedAt: string;
}

/** A flag with the environments that have rules or a draft for it. */
export interface Flag extends FlagDefinition {
  environments: FlagEnvironment[];
}

/** Filters a list of flags. */
export interface ListFlagsQuery extends FlagPageQuery {
  /** Lists the archived flags instead of the active ones. */
  archived?: boolean;
}

/** Fields that can still change after a flag was created. */
interface FlagDetails {
  /** What the flag changes. */
  description?: string;
  /** Who decides about it, for example a team. Name a role and not a person. */
  owner?: string;
  /** ISO 8601 date, or `null` for none. */
  reviewOn?: string | null;
  /** The values of the flag. A boolean flag without them gets `off` and `on`. */
  variations?: FlagVariation[];
  /**
   * Lets `useFlag` and other code in a browser ask for the value. Everybody can then read every value of the flag, and
   * nobody checks who asks, so it must not protect anything. The rules never leave Gigadrive. `false` for a new flag.
   */
  clientVisible?: boolean;
}

/** A new flag. Key, type and unit cannot be changed later. */
export interface CreateFlagInput extends FlagDetails {
  key: string;
  type: FlagType;
  unit: FlagUnitKind;
  name: string;
}

/**
 * Changes of a definition. Send all variations if you change them: the
 * existing ones stay in their order with their IDs and values, and new ones go
 * at the end.
 */
export interface UpdateFlagInput extends FlagDetails {
  /** The `version` that the change is based on. */
  expectedVersion: string;
  name?: string;
}

/** Confirms what is given up by archiving a flag. */
export interface ArchiveFlagInput {
  /** The `version` that you loaded. */
  expectedVersion: string;
  /**
   * What you loaded for each of {@link Flag.environments}, by environment ID.
   * Leave out environments of the type `local`.
   */
  expectedEnvironments: Record<string, Pick<FlagEnvironment, 'generation' | 'revision' | 'draftVersion'>>;
}

/** A condition of a segment. */
export type FlagSegmentCondition =
  /** The ID is one of these. */
  | { op: 'unit_in'; values: string[] }
  | { op: 'equals'; attribute: string; value: FlagAttribute }
  | { op: 'in'; attribute: string; values: FlagAttribute[] }
  | { op: 'lt' | 'lte' | 'gt' | 'gte'; attribute: string; value: number };

/** A condition of a rule or a rollout. It can name one version of a segment. */
export type FlagCondition = FlagSegmentCondition | { op: 'segment'; id: string; version: number };

/**
 * The rules of a flag in one environment. They are checked in this order:
 * `state`, `deny`, `allow`, `testGrants`, `rules`, `rollout`, default variation.
 */
export interface FlagRules {
  /** While the flag is `off`, everybody gets the off variation, whatever the rules say. */
  state: 'on' | 'off';
  offVariation: string;
  defaultVariation: string;
  /** IDs that always get the off variation. */
  deny: string[];
  /** IDs that always get a variation. */
  allow: { id: string; units: string[]; variation: string }[];
  /**
   * A variation for one ID for a short time. `expiresAt` is a Unix time in milliseconds. Rules that you load can
   * have grants that ended meanwhile. Leave them out when you publish, or the call fails with the status `400`.
   */
  testGrants: { id: string; unitId: string; variation: string; expiresAt: number }[];
  /** The first rule whose conditions all match decides. */
  rules: { id: string; conditions: FlagCondition[]; variation: string }[];
  /** Decides for everybody whom nothing above selected. */
  rollout: {
    id: string;
    /** Another value draws new people. Keep it while you raise the percentage, so nobody loses the change. */
    allocationId: string;
    conditions: FlagCondition[];
    /** Share of those who match the conditions, in hundredths of a percent. 2500 is 25 %. */
    basisPoints: number;
    /** How the drawn ones are shared out among variations. The weights add up to 10000. */
    split: { variation: string; weight: number }[];
  } | null;
}

/**
 * Whether your code gets the published rules. In every state but `live` it gets
 * its fallback: `unpublished` without any, `transferred` until the new
 * organization of the application publishes, `unusable` when they are damaged.
 */
export type FlagServing = 'live' | 'unpublished' | 'transferred' | 'unusable';

/** The published rules and the draft of a flag, with everything that a change has to name. */
export interface FlagEnvironmentRules {
  key: string;
  type: FlagType;
  unit: FlagUnitKind;
  serving: FlagServing;
  generation: string;
  /** 0 before the first publication. */
  revision: number;
  rules: FlagRules | null;
  draft: {
    /** Raised by every save. Name it as `draftVersion`. */
    version: number;
    /** The revision that was live when the draft was started. */
    baseRevision: number;
    savedBy: string | null;
    savedAt: string | null;
    /** `null` when what was saved is damaged. */
    rules: FlagRules | null;
  } | null;
}

/** What a change was based on. The call fails with a `409` when it is no longer live. */
export interface FlagRulesBase {
  /** The `generation` that you loaded with the rules. */
  generation: string;
  /** The `revision` that you loaded. 0 before the first publication. */
  expectedRevision: number;
}

/** What goes with a publication. */
interface FlagPublicationDetails extends FlagRulesBase {
  /** Why it changes, up to 500 characters. Do not name users here, because an erasure does not look here. */
  comment?: string;
  /** A new random value for each change. Repeating a call with the same key publishes only once. */
  idempotencyKey?: string;
}

/** Rules to publish. They replace all rules of the flag in the environment. */
export interface PublishFlagInput extends FlagPublicationDetails {
  rules: FlagRules;
}

/** Rules to keep without publishing them. */
export interface SaveFlagDraftInput extends FlagRulesBase {
  /** The `version` of the draft that you loaded. 0 without one. */
  draftVersion: number;
  rules: FlagRules;
}

/** The draft to publish. */
export interface PublishFlagDraftInput extends FlagPublicationDetails {
  /** The `version` of the draft that you loaded. */
  draftVersion: number;
}

/** The earlier rules to publish again. */
export interface RollbackFlagInput extends FlagPublicationDetails {
  /** The revision whose rules come back. */
  toRevision: number;
}

/** What a publication did. */
export interface FlagPublication {
  /** New revision of the flag. */
  revision: number;
  epoch: number;
  /** New revision of what your code reads: all flags of the environment together. */
  snapshotRevision: number;
  /** Whether this is the answer to an earlier call with the same `idempotencyKey`. */
  replayed: boolean;
}

/** A flag to bring along, with the rules that it gets in the environment. */
export interface ImportedFlag extends CreateFlagInput {
  rules: FlagRules;
}

/** The flags of an import. */
export interface ImportFlagsInput {
  /** Any number, each key once. */
  flags: ImportedFlag[];
  /** Why they change, up to 500 characters. Do not name users here, because an erasure does not look here. */
  comment?: string;
  /**
   * The `generation` that you loaded with the segments or rules of the environment, before you collected the flags. With
   * it, the flags cannot bring back an ID that somebody erased meanwhile, also when you repeat the call. Without it, the
   * call loads the newest one, for which the credential also needs the scope `network:flags:read`.
   */
  generation?: string;
}

/** What one call of an import did. */
export interface FlagImport {
  /** Flags that the application did not have yet. */
  created: number;
  /** Flags whose rules went live. */
  published: number;
  /** Flags that were live with the same rules already. */
  unchanged: number;
}

/** Rules to try out, and whom to decide for. */
export interface PreviewFlagInput {
  rules?: FlagRules;
  /** What your code would pass. Nobody is looked up. */
  context?: {
    units?: Partial<Record<FlagUnitKind, string>>;
    attributes?: Record<string, FlagAttribute>;
  };
}

/** A decision of {@link FlagsResource.preview}. */
export interface FlagPreviewDecision {
  value: FlagValue;
  /** What decided, for example `rule`, `rollout` or `default`. */
  reason: string;
  variation: string | null;
  /** ID of the rule, allow entry, test grant or rollout. */
  rule: string | null;
  bucket: number | null;
  variantBucket: number | null;
}

/** What rules would change. */
export interface FlagPreview {
  generation: string;
  revision: number;
  serving: FlagServing;
  /** Parts of the rules that differ from what is live. */
  changed: string[];
  /** Bytes of all flags of the environment together. */
  size: { before: number; after: number | null; limit: number };
  /** `live` now, and `next` with the rules that you passed. */
  decisions: { live: FlagPreviewDecision | null; next: FlagPreviewDecision | null };
}

/** One publication of a flag in an environment. */
export interface FlagRevision {
  revision: number;
  /** For example `publish`, `rollback`, `advance` or `archive`. New ones may be added. */
  action: string;
  /** The revision that a rollback published again. */
  restoredRevision: number | null;
  publishedBy: string | null;
  comment: string;
  createdAt: string;
}

/** A step of a schedule. */
export interface FlagScheduleStage {
  /** Share of those whom the percentage of the flag is for, in hundredths of a percent. */
  basisPoints: number;
  /** How long the stage before has to be live. 0 for the first stage, which goes live at once. */
  waitMinutes: number;
  /** Whether somebody has to approve the stage once its time has come. `false` for the first stage. */
  approval: boolean;
}

/** Raises the percentage of a flag step by step. */
export interface FlagSchedule {
  id: string;
  /** Changes with every step. Name it when you pause, resume, approve or end the schedule. */
  version: string;
  status: 'running' | 'waiting' | 'paused' | 'completed' | 'ended';
  /** Why it is paused or ended, for example `person` or `flag_changed`. New ones may be added. */
  reason: string | null;
  stages: FlagScheduleStage[];
  /** Position in `stages` of the stage that is live, counted from 0. */
  stage: number;
  revision: number;
  /** Revision of the flag before the schedule. Roll back to it to undo everything. */
  baseRevision: number;
  /** Whether the history still has the rules of `baseRevision`. */
  canRollBack: boolean;
  dueAt: string | null;
  /** Whether the next stage should be live already. */
  isLate: boolean;
  /** While it is paused: whether the live rules still belong to it. `null` otherwise. */
  canResume: boolean | null;
  authorizedBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** What happened to it, newest first. */
  events: {
    id: string;
    /** For example `started`, `advanced` or `paused`. New ones may be added. */
    kind: string;
    stage: number;
    revision: number;
    reason: string | null;
    actorId: string | null;
    createdAt: string;
  }[];
}

/** The plan of a new schedule. It cannot be changed later. */
export interface StartFlagScheduleInput extends FlagPublicationDetails {
  stages: FlagScheduleStage[];
}

/** When a difference between requests with and without a variation is a problem. */
export interface FlagHealthLimits {
  /** How many more requests may fail with the variation, in hundredths of a percent of all requests. */
  errorPoints: number;
  /** A request that takes longer than this, in milliseconds, counts as slow. */
  slowMs: number;
  /** How many more requests may be slow with the variation, in hundredths of a percent of all requests. */
  slowPoints: number;
  /** Requests that both groups need in a window before it says anything. */
  minimumRequests: number;
  /** Length of a window: 5, 15 or 60. */
  windowMinutes: number;
  /** How many windows in a row have to show the same problem. */
  windows: number;
  /** How long the same problem is not reported again. */
  cooldownMinutes: number;
}

/** Requests of one group in a window. */
export interface FlagHealthGroup {
  requests: number;
  /** Those with a status from 500 on, or without any answer. */
  errors: number;
  slow: number;
}

/** What both groups had in one window. */
export interface FlagHealthWindow {
  startedAt: string;
  deploymentId: string;
  /** For how many requests the percentage picked another variation, in hundredths of a percent. */
  share: number;
  /** Requests that got another variation than the default. */
  changed: FlagHealthGroup;
  /** Requests that the percentage was for as well, and that got the default. */
  control: FlagHealthGroup;
  /** Requests that code reported and that Gigadrive has no result of. */
  unmatched: number;
}

/** What the health checks of a flag do. */
export interface FlagHealthSettings {
  /**
   * `advisory` compares and tells people. `automatic` can also stop a schedule, once an owner or admin approved these
   * limits. `off` does nothing.
   */
  mode: 'off' | 'advisory' | 'automatic';
  /** What `automatic` does: keep the live percentage, or also go back to the one of the stage before. */
  action: 'pause' | 'lower';
  limits: FlagHealthLimits;
}

/** Compares how requests go with and without a variation. */
export interface FlagHealth extends FlagHealthSettings {
  /** Raised by every change. 0 before the first one. Name it when you change or approve the checks. */
  version: number;
  approvedBy: string | null;
  /** When an owner or admin approved this version. `null` while the checks only tell people. */
  approvedAt: string | null;
  /**
   * For how many requests the live percentage picks another variation, in hundredths of a percent. With 0 or 10,000 there
   * is nothing to compare.
   */
  share: number;
  /** Requests are counted until then. */
  countedUntil: string | null;
  /** What the newest windows of the live rules say. `null` while the checks are off. */
  current: {
    state: 'clear' | 'watching' | 'problem' | 'unknown';
    /** `errors` or `slow`. */
    problem: string | null;
    /** Why nobody can tell, for example `too_few` or `no_control`. New ones may be added. */
    gap: string | null;
  } | null;
  /** The last 24 hours, newest first. */
  windows: (FlagHealthWindow & {
    /** `clear`, a problem or why it tells nothing. New ones may be added. */
    verdict: string;
  })[];
  /** Problems that lasted, newest first. */
  problems: {
    id: string;
    status: 'open' | 'recovered' | 'superseded';
    /** `errors` or `slow`. */
    problem: string;
    /** What was done about it. */
    step: 'none' | 'paused' | 'lowered';
    scheduleId: string | null;
    revision: number;
    /** What the decision was based on. */
    evidence: {
      policyVersion: number;
      basisPoints: number;
      limits: FlagHealthLimits;
      approvedBy: string | null;
      approvedAt: string | null;
      windows: FlagHealthWindow[];
    };
    createdAt: string;
    closedAt: string | null;
  }[];
}

/** What somebody decides before an experiment starts. */
export interface FlagExperimentPlan {
  /** What you expect, and why. Do not name users here or in the name, because an erasure does not look here. */
  hypothesis: string;
  /** The name that your code passes to `flags.converted()`. This one outcome decides. */
  metric: string;
  /** ID of the variation that the others are compared with. */
  control: string;
  /** `server` counts only what your own servers saw. `client` also counts what browsers and apps told them. */
  source: 'server' | 'client';
  /** For how long people can start to take part, 1 to 90 days. */
  days: number;
  /** How long after somebody first used their variation an outcome counts, 60 minutes to 30 days. */
  windowMinutes: number;
  /** How many users or organizations every variation needs before you rely on the result, 20 to 1,000,000. */
  minimumUnits: number;
}

/** One start of an experiment. */
export interface FlagExperimentStart {
  /** Counts the starts of the experiment from 1. */
  version: number;
  startedAt: string;
  /** Until when people can start to take part, or when it ended early. */
  endsAt: string;
  /** Why it ended before its plan was fulfilled, for example `person` or `turned_off`. New ones may be added. */
  endReason: string | null;
  /** When no outcome can count or arrive any more. */
  settledAt: string;
}

/** An experiment without its result. */
export interface FlagExperimentSummary {
  id: string;
  /** Changes with everything that somebody does with the experiment. Name the one that you loaded with every change. */
  changeId: string;
  name: string;
  /** The plan of the next start. The result has the plan that it was started with. */
  plan: FlagExperimentPlan;
  /** `collecting` when nobody new takes part and outcomes still count or arrive. */
  status: 'draft' | 'running' | 'collecting' | 'finished' | 'stopped' | 'archived';
  /** Until when this experiment keeps the rules of the flag as they are. `null` when it does not. */
  lockedUntil: string | null;
  /** The newest start. `null` when it never started. */
  latest: FlagExperimentStart | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

/** The ends of a range that probably has the true value. */
export interface FlagExperimentInterval {
  low: number;
  high: number;
}

/** What one start of an experiment found so far. */
export interface FlagExperimentResult extends FlagExperimentStart {
  plan: FlagExperimentPlan;
  unit: FlagUnitKind;
  /** Revision of the flag that it started with. */
  revision: number;
  allocationId: string;
  /** Share of those whom the percentage of the flag is for, in hundredths of a percent. */
  basisPoints: number;
  split: { variation: string; weight: number }[];
  arms: {
    variation: string;
    /** Users or organizations that used the variation. Each counts once. */
    units: number;
    /** Those of them that had the outcome in time. `null` until the experiment is over. */
    converted: number | null;
    /** `converted` divided by `units`. */
    rate: number | null;
    /** 95 % interval of the rate. */
    rateInterval: FlagExperimentInterval | null;
  }[];
  /**
   * Every other variation that somebody used, against the control. Empty until the experiment is over, and when nobody
   * used the control.
   */
  comparisons: {
    variation: string;
    /** Rate of the variation minus the rate of the control. 0.02 for 12 % against 10 %. */
    difference: number;
    /** Made so that all intervals of the result together miss a true difference in about 5 % of experiments. */
    differenceInterval: FlagExperimentInterval;
    /** The difference as a share of the rate of the control. */
    relative: number | null;
    relativeInterval: FlagExperimentInterval | null;
    /** Whether `differenceInterval` leaves out 0. It only means something while `obstacles` is empty. */
    isClear: boolean;
  }[];
  /**
   * Why you cannot rely on the comparisons, for example `not_over`, `ended_early`, `split`, `incomplete`,
   * `no_control` or `too_few`. New ones may be added, so rely on the comparisons only when it is empty.
   */
  obstacles: string[];
  /** How likely chance divides the units at least as unevenly. */
  splitProbability: number | null;
  /**
   * Units that had the outcome only before they used their variation or too late after it. `null` until the experiment is
   * over, like the next two.
   */
  outside: number | null;
  /** Units that had the outcome, but of which nobody reported that they used their variation. */
  unexposed: number | null;
  latestReportAt: string | null;
}

/** An experiment with the result of one of its starts. */
export interface FlagExperiment extends FlagExperimentSummary {
  /** Every start, newest first. */
  versions: FlagExperimentStart[];
  /** `null` when it never started. */
  result: FlagExperimentResult | null;
}

/** The experiment to plan. */
export interface CreateFlagExperimentInput {
  name: string;
  plan: FlagExperimentPlan;
}

/** The name and the whole plan of the next start. */
export interface UpdateFlagExperimentInput extends CreateFlagExperimentInput {
  /** The `changeId` that you loaded. */
  changeId: string;
}

/** The experiment to start, and the rules that it starts with. */
export interface LaunchFlagExperimentInput extends FlagPublicationDetails {
  /** The `changeId` that you loaded. */
  changeId: string;
}

/** A group that several flags of an environment use, without its conditions. */
export interface FlagSegmentSummary {
  id: string;
  /** Flags keep the version that their rules name. */
  version: number;
  name: string;
  unit: FlagUnitKind;
  savedBy: string | null;
  /** When this version was saved. */
  createdAt: string;
}

/** A segment in a list, with the flags that use it. */
export interface FlagSegmentListItem extends FlagSegmentSummary {
  /**
   * The first 100 uses by the key of the flag. A flag is here several times when its live rules and its draft use the
   * segment, or several versions of it.
   */
  usedBy: { key: string; version: number; source: 'live' | 'draft' }[];
  /** How many flags use the segment, live or in a draft. */
  flagCount: number;
  /** How many of these flags use an older version of it. */
  outdatedFlagCount: number;
}

/** A segment with its conditions. All of them have to match. */
export interface FlagSegment extends FlagSegmentSummary {
  conditions: FlagSegmentCondition[];
}

/** A new segment. Its unit cannot be changed later. */
export interface CreateFlagSegmentInput {
  /** The `generation` that you loaded with the segments or rules. */
  generation: string;
  name: string;
  unit: FlagUnitKind;
  conditions: FlagSegmentCondition[];
}

/** A new version of a segment. */
export interface SaveFlagSegmentInput extends CreateFlagSegmentInput {
  /** The newest version when you loaded the segment. */
  expectedVersion: number;
}

/** What the Functions of an environment may do with its flags. */
export interface FlagAccess {
  /** They can read them. */
  functions: boolean;
  /** They can also report exposures and conversions for experiments. */
  reports: boolean;
  /** What a page passes to `FlagsProvider`. It is no secret, and only gives the values of flags with `clientVisible`. */
  clientKey: string;
  grantedBy: string | null;
  grantedAt: string | null;
}

/** What to change about the access of the Functions. What you leave out stays as it is, but name at least one. */
export type SetFlagAccessInput = { functions: boolean; reports?: boolean } | { functions?: boolean; reports: boolean };

/** A key that reads the flags of one environment. */
export interface FlagKey {
  id: string;
  name: string;
  /** The last characters of the secret, to tell keys apart. */
  hint: string;
  /** It can also report exposures and conversions for experiments. */
  reports: boolean;
  expiresAt: string;
  revokedAt: string | null;
  /** When a rotation replaced the key. It works until `expiresAt`. */
  replacedAt: string | null;
  /** To the hour. */
  lastUsedAt: string | null;
  createdBy: string | null;
  createdAt: string;
}

/** A new key with its secret, which is never shown again. */
export interface FlagKeyWithSecret extends FlagKey {
  secret: string;
}

/**
 * A copy of the input, because the request starts later, and the caller can change it until then. `JSON.stringify` would
 * turn some mistakes, such as `NaN`, into a value that the API has to believe, so they end here.
 */
const checked = <Input extends { variations?: FlagVariation[] }>(input: Input): Input => {
  // Copied before anything is looked at, because a getter could answer differently the next time.
  const copy = { ...input };
  if (copy.variations) {
    copy.variations = copy.variations.map((original) => {
      const variation = { ...original };
      try {
        return { ...variation, value: jsonCopy(variation.value) as FlagValue };
      } catch {
        throw new ConfigurationError(
          `The value of the variation "${variation.id}" has to be JSON. NaN, Infinity, dates and undefined entries are not.`
        );
      }
    });
  }
  return copy;
};

/** What the API takes in one import: this many flags, and a little less than 10 MiB. */
const IMPORTED_FLAGS = 500;
const IMPORTED_BYTES = 8 * 1024 * 1024;
const FLAG_KEY = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/**
 * The flags of an import in parts that each fit into one request. They are copies, because the later requests start long
 * after the call.
 */
const importParts = (flags: readonly ImportedFlag[]): ImportedFlag[][] => {
  const encoder = new TextEncoder();
  const keys = new Set<string>();
  const parts: ImportedFlag[][] = [];
  let bytes = 0;
  for (const original of flags) {
    let flag: ImportedFlag;
    try {
      flag = jsonCopy(original) as ImportedFlag;
    } catch {
      throw new ConfigurationError(
        `The flag "${original.key}" has to be JSON. NaN, Infinity, dates and undefined entries are not.`
      );
    }
    // The API would refuse it only when the parts before are live, and name it by its place in the part.
    const key: unknown = flag.key;
    if (typeof key !== 'string' || !FLAG_KEY.test(key)) {
      throw new ConfigurationError(
        `"${String(key)}" cannot be the key of a flag. A key has up to 100 lowercase letters, digits, dots, hyphens and underscores, and starts with a letter or digit.`
      );
    }
    if (keys.has(flag.key)) throw new ConfigurationError(`The import has the flag "${flag.key}" twice.`);
    keys.add(flag.key);
    const size = encoder.encode(JSON.stringify(flag)).length;
    const part = parts.at(-1);
    if (part && part.length < IMPORTED_FLAGS && bytes + size <= IMPORTED_BYTES) {
      part.push(flag);
      bytes += size;
    } else {
      parts.push([flag]);
      bytes = size;
    }
  }
  return parts;
};

/** The API names a field that it cannot read by the place of its flag in the request, which the caller does not know. */
const withFlagKey = (error: unknown, flags: readonly ImportedFlag[]): unknown => {
  if (!(error instanceof ApiError) || error.flag !== undefined) return error;
  const [place, index, dotted] = /^Property 'flags\.(\d+)(?:\.([^']+))?'/.exec(error.message) ?? [];
  const flag = flags[Number(index)]?.key;
  if (place === undefined || flag === undefined) return error;
  // As in every other `flagPath`: `variations[0].id`.
  const field = dotted?.replace(/\.(\d+)(?=\.|$)/g, '[$1]');
  const message = `${field ? `Property '${field}' of the flag` : 'The flag'} "${flag}"${error.message.slice(place.length)}`;
  return new ApiError(message, error.status, error.code, error.reason, { flag, flagPath: field });
};

/**
 * Feature flags over REST: define flags, publish rules, and manage segments,
 * schedules, experiments and keys.
 *
 * This is for scripts and tools. To read flags in your application, use
 * `createFlags()` from `@gigadrive/sdk/flags`.
 *
 * Changes to flags, rules, schedules, experiments, health checks and segments name what they are
 * based on, such as `expectedRevision`. If somebody else changed it in the meantime, the
 * call throws an `ApiError` with the status `409` and nothing changes. Changes
 * to keys and to the access of Functions do not check a version. A key can be
 * replaced only once, and another `rotateKey` fails with the status `409`.
 */
export class FlagsResource extends BaseResource {
  constructor(
    httpClient: HttpClient,
    private readonly defaultApplicationId?: string
  ) {
    super(httpClient);
  }

  private application(options: FlagScopeOptions | undefined): string {
    return `/applications/${encodeURIComponent(
      resolveStorageApplicationId(this.defaultApplicationId, options?.applicationId)
    )}`;
  }

  private definition(key: string, options: FlagScopeOptions | undefined): string {
    return `${this.application(options)}/flags/${encodeURIComponent(key)}`;
  }

  private environment(options: FlagEnvironmentOptions): string {
    return `${this.application(options)}/environments/${encodeURIComponent(options.environmentId)}`;
  }

  private rules(key: string, options: FlagEnvironmentOptions): string {
    return `${this.environment(options)}/flags/${encodeURIComponent(key)}`;
  }

  /** Lists the flags of an application in the order of their keys. */
  async list(query: ListFlagsQuery = {}, options?: FlagScopeOptions): Promise<FlagPage<Flag>> {
    return this.httpClient.get(`${this.application(options)}/flags`, { query: { ...query } });
  }

  /** Fetches one flag with the environments that have rules or a draft for it. */
  async get(key: string, options?: FlagScopeOptions): Promise<Flag> {
    return this.httpClient.get(this.definition(key, options));
  }

  /** Defines a flag. Your code gets its fallback until you publish rules in the environment. */
  async create(input: CreateFlagInput, options?: FlagScopeOptions): Promise<FlagDefinition> {
    return this.httpClient.post(`${this.application(options)}/flags`, checked(input));
  }

  /** Changes what a flag is called, who owns it and which variations it offers. No environment changes what it decides. */
  async update(key: string, input: UpdateFlagInput, options?: FlagScopeOptions): Promise<FlagDefinition> {
    return this.httpClient.patch(this.definition(key, options), checked(input));
  }

  /**
   * Retires a flag in every environment for good. Your code gets its fallback
   * from then on, so remove the flag from the code first. Nobody can use the
   * key again.
   */
  async archive(key: string, input: ArchiveFlagInput, options?: FlagScopeOptions): Promise<FlagDefinition> {
    return this.httpClient.post(`${this.definition(key, options)}/archive`, input);
  }

  /**
   * Removes one ID from the live rules, drafts, segments and history of every
   * environment, for example when a person asks you to delete their data.
   * Repeat the call if it fails.
   */
  async eraseTarget(
    target: { unit: FlagUnitKind; unitId: string },
    options?: FlagScopeOptions
  ): Promise<{ flags: number; environmentIds: string[] }> {
    return this.httpClient.post(`${this.application(options)}/flag-targets/erase`, target);
  }

  /** Fetches the published rules and the draft of a flag in one environment. */
  async getRules(key: string, options: FlagEnvironmentOptions): Promise<FlagEnvironmentRules> {
    return this.httpClient.get(this.rules(key, options));
  }

  /** Replaces the rules of a flag in one environment. Running code picks them up without a deployment. */
  async publish(key: string, input: PublishFlagInput, options: FlagEnvironmentOptions): Promise<FlagPublication> {
    return this.httpClient.post(`${this.rules(key, options)}/publish`, input);
  }

  /**
   * Creates flags with their rules in one environment, for example to move from another tool. Up to 500 of them, or
   * 8 MiB, go live together in one publication, and more in several, one after the other.
   *
   * It never replaces anything. A flag that the application has already only gets the rules, and only if none are live
   * yet. When it has another type, unit, other variations or other live rules, the call throws an `ApiError` with the
   * status `409` and the key in `flag`. What went live before that stays. Repeat the call to go on after an error,
   * because flags that are live with the same rules stay as they are.
   *
   * With the code `stale_generation`, somebody may have erased an ID meanwhile. Remove that ID from your flags before you
   * repeat the call with the new `generation`.
   */
  async import(input: ImportFlagsInput, options: FlagEnvironmentOptions): Promise<FlagImport> {
    const { comment } = input;
    const parts = importParts(input.flags);
    const path = this.environment(options);
    const done: FlagImport = { created: 0, published: 0, unchanged: 0 };
    if (parts.length === 0) return done;
    const generation = input.generation ?? (await this.listSegments({ limit: 1 }, options)).generation;
    for (const flags of parts) {
      const part = await this.httpClient
        .post<FlagImport>(`${path}/flags/import`, { generation, comment, flags })
        .catch((error: unknown) => {
          throw withFlagKey(error, flags);
        });
      done.created += part.created;
      done.published += part.published;
      done.unchanged += part.unchanged;
    }
    return done;
  }

  /** Checks rules as {@link publish} would and keeps them without changing what your code gets. */
  async saveDraft(
    key: string,
    input: SaveFlagDraftInput,
    options: FlagEnvironmentOptions
  ): Promise<{ version: number; baseRevision: number }> {
    return this.httpClient.put(`${this.rules(key, options)}/draft`, input);
  }

  /** Makes the draft live and removes it. */
  async publishDraft(
    key: string,
    input: PublishFlagDraftInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagPublication> {
    return this.httpClient.post(`${this.rules(key, options)}/draft/publish`, input);
  }

  /** Removes the draft. The published rules stay. */
  async discardDraft(
    key: string,
    draft: { generation: string; draftVersion: number },
    options: FlagEnvironmentOptions
  ): Promise<void> {
    await this.httpClient.delete(`${this.rules(key, options)}/draft`, { query: { ...draft } });
  }

  /** Publishes the rules of an earlier revision again, as a new one. Only this flag changes. */
  async rollback(key: string, input: RollbackFlagInput, options: FlagEnvironmentOptions): Promise<FlagPublication> {
    return this.httpClient.post(`${this.rules(key, options)}/rollback`, input);
  }

  /** Compares rules with the live ones and decides for one context with both. Nothing changes. */
  async preview(key: string, input: PreviewFlagInput, options: FlagEnvironmentOptions): Promise<FlagPreview> {
    return this.httpClient.post(`${this.rules(key, options)}/preview`, input);
  }

  /** Lists what was published in one environment, newest first. */
  async listRevisions(
    key: string,
    query: FlagPageQuery,
    options: FlagEnvironmentOptions
  ): Promise<FlagPage<FlagRevision & { hasRules: boolean }>> {
    return this.httpClient.get(`${this.rules(key, options)}/revisions`, { query: { ...query } });
  }

  /** Fetches one publication. Its rules are `null` for an archived flag and once the history no longer has them. */
  async getRevision(
    key: string,
    revision: number,
    options: FlagEnvironmentOptions
  ): Promise<FlagRevision & { rules: FlagRules | null }> {
    return this.httpClient.get(`${this.rules(key, options)}/revisions/${String(revision)}`);
  }

  private async schedule(request: Promise<{ schedule: FlagSchedule | null }>): Promise<FlagSchedule | null> {
    return (await request).schedule;
  }

  /** Fetches the newest schedule of a flag, also when it is over. `null` when there never was one. */
  async getSchedule(key: string, options: FlagEnvironmentOptions): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.get(`${this.rules(key, options)}/schedule`));
  }

  /**
   * Publishes the first stage now and the others later, each after its wait.
   * The flag has to be on with a percentage, and everybody who is in stays in.
   */
  async startSchedule(
    key: string,
    input: StartFlagScheduleInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.post(`${this.rules(key, options)}/schedule`, input));
  }

  /** Keeps the live percentage until somebody resumes the schedule. */
  async pauseSchedule(
    key: string,
    step: { version: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.post(`${this.rules(key, options)}/schedule/pause`, step));
  }

  /** Goes on from the live rules. The whole wait of the next stage starts again. */
  async resumeSchedule(
    key: string,
    step: FlagRulesBase & { version: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.post(`${this.rules(key, options)}/schedule/resume`, step));
  }

  /** Publishes a stage that needs an approval, once its time has come. */
  async approveSchedule(
    key: string,
    step: { version: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.post(`${this.rules(key, options)}/schedule/approve`, step));
  }

  /** Ends the schedule and keeps the live percentage. */
  async endSchedule(
    key: string,
    step: { version: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagSchedule | null> {
    return this.schedule(this.httpClient.post(`${this.rules(key, options)}/schedule/end`, step));
  }

  /** Fetches the health checks of a flag: their limits, what they say now and the problems that they found. */
  async getHealth(key: string, options: FlagEnvironmentOptions): Promise<FlagHealth> {
    return this.httpClient.get(`${this.rules(key, options)}/health`);
  }

  /** Changes the health checks. Every change takes back an approval. */
  async setHealth(
    key: string,
    input: FlagHealthSettings & { version: number },
    options: FlagEnvironmentOptions
  ): Promise<FlagHealth> {
    return this.httpClient.put(`${this.rules(key, options)}/health`, input);
  }

  /**
   * Allows exactly this version of automatic health checks to stop schedules of the flag. Needs a credential of an owner
   * or admin.
   */
  async approveHealth(key: string, input: { version: number }, options: FlagEnvironmentOptions): Promise<FlagHealth> {
    return this.httpClient.post(`${this.rules(key, options)}/health/approve`, input);
  }

  private experiment(key: string, experimentId: string, options: FlagEnvironmentOptions): string {
    return `${this.rules(key, options)}/experiments/${encodeURIComponent(experimentId)}`;
  }

  /** Lists the experiments of a flag in one environment, newest first. */
  async listExperiments(key: string, options: FlagEnvironmentOptions): Promise<{ items: FlagExperimentSummary[] }> {
    return this.httpClient.get(`${this.rules(key, options)}/experiments`);
  }

  /** Fetches an experiment with the result of its newest start, or of the one that `version` names. */
  async getExperiment(
    key: string,
    experimentId: string,
    query: { version?: number },
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.get(this.experiment(key, experimentId, options), { query: { ...query } });
  }

  /** Saves the plan of an experiment. Nothing changes for your users until you launch it. */
  async createExperiment(
    key: string,
    input: CreateFlagExperimentInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.post(`${this.rules(key, options)}/experiments`, input);
  }

  /** Replaces the name and the plan of the next start. Fails with a `409` while `lockedUntil` is set. */
  async updateExperiment(
    key: string,
    experimentId: string,
    input: UpdateFlagExperimentInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.patch(this.experiment(key, experimentId, options), input);
  }

  /**
   * Starts the experiment with the live percentage and draws everybody anew, so
   * people can get another variation than before. Until the last outcome can
   * count, other rules of the flag are refused. Turning it off still works, and
   * ends the experiment.
   */
  async launchExperiment(
    key: string,
    experimentId: string,
    input: LaunchFlagExperimentInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.post(`${this.experiment(key, experimentId, options)}/launch`, input);
  }

  /**
   * Ends the experiment before its plan is fulfilled. The rules stay as they
   * are, and can change again. Fails with a `409` when `lockedUntil` is `null`.
   */
  async stopExperiment(
    key: string,
    experimentId: string,
    experiment: { changeId: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.post(`${this.experiment(key, experimentId, options)}/stop`, experiment);
  }

  /**
   * Puts an experiment away with its results. It cannot start again. Fails with
   * a `409` while `lockedUntil` is set. A flag keeps the 100 experiments in an
   * environment that were archived last.
   */
  async archiveExperiment(
    key: string,
    experimentId: string,
    experiment: { changeId: string },
    options: FlagEnvironmentOptions
  ): Promise<FlagExperiment> {
    return this.httpClient.post(`${this.experiment(key, experimentId, options)}/archive`, experiment);
  }

  /** Lists the newest version of every segment, with the first flags that use one and how many do. */
  async listSegments(
    query: FlagPageQuery,
    options: FlagEnvironmentOptions
  ): Promise<FlagPage<FlagSegmentListItem> & { generation: string }> {
    return this.httpClient.get(`${this.environment(options)}/flag-segments`, { query: { ...query } });
  }

  /** Fetches the newest version of a segment, or the one that you name. Damaged conditions are `null`. */
  async getSegment(
    segmentId: string,
    query: { version?: number },
    options: FlagEnvironmentOptions
  ): Promise<FlagSegmentSummary & { generation: string; conditions: FlagSegmentCondition[] | null }> {
    return this.httpClient.get(`${this.environment(options)}/flag-segments/${encodeURIComponent(segmentId)}`, {
      query: { ...query },
    });
  }

  /** Saves a group that several flags can name in a condition. */
  async createSegment(input: CreateFlagSegmentInput, options: FlagEnvironmentOptions): Promise<FlagSegment> {
    return this.httpClient.post(`${this.environment(options)}/flag-segments`, input);
  }

  /** Adds a version to a segment. Flags keep the one they use until you publish rules that name the new one. */
  async saveSegmentVersion(
    segmentId: string,
    input: SaveFlagSegmentInput,
    options: FlagEnvironmentOptions
  ): Promise<FlagSegment> {
    return this.httpClient.post(
      `${this.environment(options)}/flag-segments/${encodeURIComponent(segmentId)}/versions`,
      input
    );
  }

  /** Deletes every version of a segment. Fails while published rules or a draft use it. */
  async deleteSegment(
    segmentId: string,
    segment: { generation: string; expectedVersion: number },
    options: FlagEnvironmentOptions
  ): Promise<void> {
    await this.httpClient.delete(`${this.environment(options)}/flag-segments/${encodeURIComponent(segmentId)}`, {
      query: { ...segment },
    });
  }

  /** Tells what the Functions of an environment may do with its flags. */
  async getAccess(options: FlagEnvironmentOptions): Promise<FlagAccess> {
    return this.httpClient.get(`${this.environment(options)}/flag-access`);
  }

  /**
   * Stops the Functions of an environment from reading its flags, or allows it
   * again. They may read them and report exposures and conversions until you
   * stop it. `reports` is about reporting alone, which never works while they
   * may not read. What you leave out stays as it is. Only owners and admins can
   * do this.
   */
  async setAccess(access: SetFlagAccessInput, options: FlagEnvironmentOptions): Promise<FlagAccess> {
    return this.httpClient.put(`${this.environment(options)}/flag-access`, access);
  }

  /** Lists the keys that work, newest first, and then the newest of those that ended. Never the secrets. */
  async listKeys(options: FlagEnvironmentOptions): Promise<{ items: FlagKey[] }> {
    return this.httpClient.get(`${this.environment(options)}/flag-keys`);
  }

  /**
   * Creates a key for a server that does not run on Gigadrive Network. Store
   * its `secret` now, because it is never shown again. With `reports` it can
   * also report exposures and conversions. Only owners and admins can do this.
   */
  async createKey(
    input: { name: string; expiresAt: string; reports?: boolean },
    options: FlagEnvironmentOptions
  ): Promise<FlagKeyWithSecret> {
    return this.httpClient.post(`${this.environment(options)}/flag-keys`, input);
  }

  /** Creates a key with the same name and permissions, and ends the old one after `overlapHours`, 24 by default. */
  async rotateKey(
    keyId: string,
    input: { expiresAt: string; overlapHours?: number },
    options: FlagEnvironmentOptions
  ): Promise<FlagKeyWithSecret> {
    return this.httpClient.post(`${this.environment(options)}/flag-keys/${encodeURIComponent(keyId)}/rotate`, input);
  }

  /** Ends a key at once. */
  async revokeKey(keyId: string, options: FlagEnvironmentOptions): Promise<void> {
    await this.httpClient.delete(`${this.environment(options)}/flag-keys/${encodeURIComponent(keyId)}`);
  }
}
