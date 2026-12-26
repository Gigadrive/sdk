import { formatFileSize } from '@gigadrive/commons';
import { Console, Effect, FileSystem, Logger, Option, Path, Stream } from 'effect';
import { Command, Flag, Prompt } from 'effect/cli';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DeploymentId, DeploymentLog, DeploymentStatus } from '../../../domain';
import {
  DeploymentFailedError,
  NoOrganizationsFoundError,
  OrganizationRequiredError,
  UploadPartError,
} from '../../../errors';
import { ApiClientService } from '../../../services/api-client';
import { ArchiveService } from '../../../services/archive';
import { DeploymentApiService } from '../../../services/deployment-api';
import { ProjectConfigService } from '../../../services/project-config';
import { ProjectLinkService } from '../../../services/project-link';

const targetOption = Flag.Literals('target', ['preview', 'production']).pipe(
  Flag.withDescription(
    'ZIP deployment target (default: preview). Production requires an app without a Git connection and an owner or admin user.'
  ),
  Flag.optional
);

const jsonOption = Flag.Boolean('json').pipe(
  Flag.withDescription('Print the final deployment as JSON and send progress and logs to stderr'),
  Flag.withDefault(false)
);

const appOption = Flag.String('app').pipe(
  Flag.withAlias('a'),
  Flag.withDescription('Application ID to deploy to (overrides the linked application)'),
  Flag.optional
);

const orgOption = Flag.String('org').pipe(
  Flag.withAlias('o'),
  Flag.withDescription('Organization ID to use when automatically creating an application'),
  Flag.optional
);

const nameOption = Flag.String('name').pipe(
  Flag.withAlias('n'),
  Flag.withDescription('Application name to use when automatically creating an application'),
  Flag.optional
);

interface DeploymentApplicationInput {
  app: Option.Option<string>;
  org: Option.Option<string>;
  name: Option.Option<string>;
  cwd: string;
  json?: boolean;
}

const createAndLinkDeploymentApplication = (input: DeploymentApplicationInput) =>
  Effect.gen(function* () {
    const projectLink = yield* ProjectLinkService;
    const apiClient = yield* ApiClientService;
    const { items: organizations } = yield* apiClient.request((client) => client.organizations.list());
    const availableOrganizations = Option.match(input.org, {
      onNone: () => organizations,
      onSome: (organizationId) => organizations.filter((organization) => organization.id === organizationId),
    });

    if (availableOrganizations.length === 0) {
      return yield* new NoOrganizationsFoundError({
        message: Option.match(input.org, {
          onNone: () =>
            'No organization is available for this deployment. Create an organization, then run "gigadrive deploy" again.',
          onSome: (organizationId) => `Organization "${organizationId}" was not found among your organizations.`,
        }),
      });
    }

    if (input.json && availableOrganizations.length > 1) {
      return yield* new OrganizationRequiredError({
        message: 'Multiple organizations available. Use --org or --app with --json.',
      });
    }

    const organization =
      availableOrganizations.length === 1
        ? availableOrganizations[0]
        : yield* Prompt.run(
            Prompt.Select({
              message: 'Select an organization for this application',
              choices: availableOrganizations.map((candidate) => ({
                title: candidate.name,
                value: candidate,
              })),
            })
          );

    const inferredName = path.basename(input.cwd) || 'Application';
    const applicationName = Option.match(input.name, {
      onNone: () => inferredName,
      onSome: (name) => name,
    }).trim();
    const application = yield* apiClient.request((client) =>
      client.applications.create({
        organizationId: organization.id,
        name: applicationName || inferredName,
      })
    );

    yield* projectLink.save(input.cwd, {
      applicationId: application.id,
      organizationId: organization.id,
    });
    yield* Console.log(`Created and linked application ${application.name} (${application.id}).`);
    return application.id;
  });

const resolveLinkedDeploymentApplication = (input: DeploymentApplicationInput) =>
  Effect.gen(function* () {
    const projectLink = yield* ProjectLinkService;
    const existingLink = yield* projectLink.load(input.cwd);
    return yield* Option.match(existingLink, {
      onNone: () => createAndLinkDeploymentApplication(input),
      onSome: (link) => Effect.succeed(link.applicationId),
    });
  });

/**
 * Resolves the application for a deployment, automatically creating and
 * linking one when the current directory has no project link.
 *
 * An explicit application ID always wins. Otherwise an existing local link is
 * reused. For a new project, the authenticated actor's sole organization is
 * selected automatically; multiple organizations trigger an interactive
 * picker unless `--org` identifies one. JSON mode requires an explicit
 * choice instead of prompting. The created link makes subsequent
 * deploys non-interactive.
 *
 * @param input - Command options and the current project directory.
 * @returns The application UUID that should own the deployment.
 */
export const resolveDeploymentApplication = (input: DeploymentApplicationInput) =>
  Option.match(input.app, {
    onNone: () => resolveLinkedDeploymentApplication(input),
    onSome: Effect.succeed,
  });

export const deployCommand = Command.make(
  'deploy',
  { app: appOption, org: orgOption, name: nameOption, target: targetOption, json: jsonOption },
  ({ app, org, name, target, json }) =>
    Effect.gen(function* () {
      const projectConfig = yield* ProjectConfigService;
      const deploymentApi = yield* DeploymentApiService;
      const archiveService = yield* ArchiveService;
      const pathService = yield* Path.Path;

      const cwd = process.cwd();

      // Resolve and validate config
      yield* Effect.log('Starting deploy command');
      const { config } = yield* projectConfig.resolve(cwd);

      const applicationId = yield* resolveDeploymentApplication({ app, org, name, cwd, json });

      // Create deployment
      const selectedTarget = Option.getOrElse(target, () => 'preview' as const);
      yield* Console.log(`Deployment target: ${selectedTarget}`);
      yield* Console.log('Creating deployment...');
      const deploymentId = yield* deploymentApi.createDeployment(applicationId, Option.getOrUndefined(target));
      yield* Console.log(`Deployment ID: ${deploymentId}`);

      // Create and upload archive
      yield* Console.log('Creating archive...');
      const archivePath = pathService.join(os.tmpdir(), `project-${Date.now()}.zip`);
      const archive = yield* archiveService.createZipArchive(config.userArchive?.rootOverwrite || cwd, archivePath, {
        whitelist: config.userArchive?.fileWhitelist,
        excludeFiles: config.excludeFiles,
        buildsContainerImages: [
          ...config.entrypoints.flatMap((entrypoint) => (entrypoint.container ? [entrypoint.container] : [])),
          ...(config.sidecars ?? []),
        ].some((container) => container.source.type === 'dockerfile'),
      });
      yield* Console.log(`Archive created (${formatFileSize(archive.size)})`);

      // Upload archive
      yield* Console.log('Uploading archive...');
      yield* uploadArchive(deploymentId, archivePath, archive.size);
      yield* Console.log('Upload complete.');
      yield* Console.log('The deployment pipeline is now being provisioned. This may take a few seconds.');

      // Poll for status and logs
      const result = yield* pollDeployment(deploymentId);
      return { deploymentId, target: selectedTarget, ...result };
    }).pipe(
      // Keep all progress, including auto-link messages and build logs, off JSON stdout.
      Effect.updateService(Console.Console, (console) =>
        json ? { ...console, log: (...args) => console.warn(...args) } : console
      ),
      Effect.updateService(Logger.LogToStderr, (enabled) => json || enabled),
      Effect.tap((result) => (json ? Console.log(JSON.stringify(result)) : Effect.void)),
      Effect.flatMap((result) =>
        result.status === 'FAILED'
          ? Effect.fail(
              new DeploymentFailedError({
                message: 'The deployment failed. Please check the logs for more information.',
              })
            )
          : Effect.void
      ),
      Effect.catchTags({
        QuitError: () => Console.log('Cancelled.'),
        NotAuthenticatedError: (err) =>
          Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
            Effect.andThen(Effect.fail(err))
          ),
        ApiRequestError: (err) =>
          Console.error(`Application setup failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        OrganizationRequiredError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        NoOrganizationsFoundError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ProjectLinkWriteError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ConfigNotFoundError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ConfigParseError: (err) =>
          Console.error(`Config parse error: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        ConfigValidationError: (err) =>
          Effect.gen(function* () {
            for (const e of err.errors) {
              yield* Console.error(e);
            }
            yield* Console.error(err.message);
          }).pipe(Effect.andThen(Effect.fail(err))),
        DeploymentCreateError: (err) =>
          Console.error(`Deployment creation failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        ArchiveCreateError: (err) =>
          Console.error(`Archive creation failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        UploadStartError: (err) =>
          Console.error(`Upload failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        UploadPartError: (err) => Console.error(`Upload failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        UploadCompleteError: (err) =>
          Console.error(`Upload failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        PresignedUrlError: (err) =>
          Console.error(`Upload failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        DeploymentAuthError: (err) =>
          Console.error(`Authentication failed: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        DeploymentFailedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      })
    )
);

// ---------------------------------------------------------------------------
// Upload archive helper
// ---------------------------------------------------------------------------

const uploadArchive = (deploymentId: DeploymentId, archivePath: string, fileSize: number) =>
  Effect.gen(function* () {
    const deploymentApi = yield* DeploymentApiService;
    const fs = yield* FileSystem.FileSystem;

    const uploadId = yield* deploymentApi.startMultipartUpload(deploymentId);

    const FILE_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB
    const numChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);

    yield* Effect.log('Starting multipart upload', { uploadId, numChunks, fileSize });

    // Upload all chunks — each chunk is streamed from disk independently
    const parts = yield* Effect.all(
      Array.from({ length: numChunks }, (_, i) => {
        const partNumber = i + 1;
        const start = i * FILE_CHUNK_SIZE;
        const bytesToRead = partNumber < numChunks ? FILE_CHUNK_SIZE : fileSize - start;

        return Effect.gen(function* () {
          const presignedUrl = yield* deploymentApi.getPresignedUrl(deploymentId, uploadId, partNumber);

          // Stream only this chunk from disk to keep memory bounded
          const chunkData = yield* Stream.runCollect(fs.stream(archivePath, { offset: start, bytesToRead })).pipe(
            Effect.map((chunks) => {
              const arrays = Array.from(chunks);
              return Buffer.concat(arrays);
            }),
            Effect.mapError(
              (error) =>
                new UploadPartError({
                  message: `Failed to read chunk ${partNumber}: ${String(error)}`,
                  partNumber,
                })
            )
          );

          yield* Effect.log(`Uploading part ${partNumber}/${numChunks}`, { size: chunkData.length });
          return yield* deploymentApi.uploadPart(presignedUrl, chunkData, partNumber);
        });
      }),
      { concurrency: 3 }
    );

    yield* deploymentApi.completeUpload(deploymentId, uploadId, parts);
  });

// ---------------------------------------------------------------------------
// Poll deployment status + logs
// ---------------------------------------------------------------------------

const pollDeployment = (deploymentId: DeploymentId) =>
  Effect.gen(function* () {
    const deploymentApi = yield* DeploymentApiService;
    let lastStatus: DeploymentStatus = 'PENDING';
    let logOffset = 0;

    yield* Console.log('Status: Pending');

    // Poll in a loop until terminal status
    while (true) {
      // Check status
      const newStatus = yield* deploymentApi.getDeploymentStatus(deploymentId).pipe(
        Effect.catchTags({
          DeploymentStatusError: () => Effect.succeed(lastStatus),
          DeploymentAuthError: (err) => (err.retryable ? Effect.succeed(lastStatus) : Effect.fail(err)),
        })
      );

      if (newStatus !== lastStatus) {
        lastStatus = newStatus;
        const label = newStatus.charAt(0) + newStatus.slice(1).toLowerCase();
        yield* Console.log(`Status: ${label}`);
      }

      // Fetch logs
      const logsPage = yield* deploymentApi.getLogs(deploymentId, { offset: logOffset, limit: 100 }).pipe(
        Effect.catchTags({
          DeploymentLogsFetchError: () => Effect.succeed(null),
          DeploymentAuthError: (err) =>
            err.retryable || newStatus === 'ACTIVE' || newStatus === 'FAILED' ? Effect.succeed(null) : Effect.fail(err),
        })
      );

      if (logsPage) {
        for (const logEntry of logsPage.items) {
          logOffset++;
          yield* printLog(logEntry);
        }
      }

      // Check terminal states
      if (newStatus === 'ACTIVE') {
        // Print the real per-deployment `*.gigadrive.app` hostname. Hostname
        // lookup is best-effort — a failure here must not fail a successful deploy.
        const hostnames = yield* deploymentApi.getHostnames(deploymentId).pipe(
          Effect.catchTags({
            DeploymentHostnamesFetchError: () => Effect.succeed([]),
            DeploymentAuthError: () => Effect.succeed([]),
          })
        );
        const active = hostnames.find((h) => h.active) ?? hostnames.at(0);
        if (active) {
          const url = `https://${active.hostname}`;
          yield* Console.log(`Deployed to ${url}`);
          return { status: newStatus, url };
        }
        yield* Console.log('Deployment is live.');
        return { status: newStatus };
      }

      if (newStatus === 'FAILED') return { status: newStatus };
      yield* Effect.sleep('1 second');
    }
  });

const printLog = (logEntry: DeploymentLog) => {
  switch (logEntry.type) {
    case 'ERROR':
      return Console.error(logEntry.message);
    case 'WARN':
      return Console.warn(logEntry.message);
    default:
      return Console.log(logEntry.message);
  }
};
