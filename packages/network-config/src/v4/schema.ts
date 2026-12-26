import {
  DATABASE_NAME_PATTERN,
  MAX_FUNCTION_DURATION_SECONDS,
  MAX_FUNCTION_HTTP_CONCURRENCY,
  MAX_FUNCTION_HTTP_WAIT_SECONDS,
} from '../normalized-config';

export const schema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Config V4',
  description: 'Configuration schema for version 4',
  type: 'object',
  required: ['version'],
  properties: {
    version: {
      type: 'integer',
      enum: [4],
      description: 'The version of the configuration file',
    },
    presets: {
      type: ['array', 'null'],
      items: {
        type: 'string',
        format: 'uri',
      },
      description: 'A list of presets to apply to the project. Each preset will be applied in order.',
    },
    assets: {
      type: ['string', 'null'],
      description: 'The folder which holds the assets to be deployed to the edge. Defaults to none.',
    },
    populateAssetCache: {
      type: ['boolean', 'null'],
      description:
        'If true, the assets will be cached at the edge during deployment. This may increase the deployment time, depending on the size of the assets. Defaults to false.',
    },
    images: {
      type: ['object', 'null'],
      description: 'Managed image optimization policy for this deployment.',
      additionalProperties: false,
      properties: {
        localPatterns: {
          type: 'array',
          maxItems: 64,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              pathname: { type: 'string', minLength: 1, maxLength: 2048 },
              search: { type: 'string', maxLength: 2048 },
            },
          },
        },
        remotePatterns: {
          type: 'array',
          maxItems: 64,
          items: {
            type: 'object',
            required: ['hostname'],
            additionalProperties: false,
            properties: {
              protocol: { type: 'string', enum: ['http', 'https'] },
              hostname: { type: 'string', minLength: 1, maxLength: 253 },
              port: { type: 'string', pattern: '^[0-9]{0,5}$' },
              pathname: { type: 'string', minLength: 1, maxLength: 2048 },
              search: { type: 'string', maxLength: 2048 },
            },
          },
        },
        widths: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          uniqueItems: true,
          items: { type: 'integer', minimum: 1, maximum: 8192 },
        },
        heights: {
          type: 'array',
          maxItems: 64,
          uniqueItems: true,
          items: { type: 'integer', minimum: 1, maximum: 8192 },
        },
        qualities: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'integer', minimum: 1, maximum: 100 },
        },
        formats: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          uniqueItems: true,
          items: { type: 'string', enum: ['image/avif', 'image/webp', 'image/jpeg', 'image/png'] },
        },
        minimumCacheTTL: { type: 'integer', minimum: 0, maximum: 31536000 },
        dangerouslyAllowSVG: { type: 'boolean' },
        contentSecurityPolicy: { type: 'string', maxLength: 4096 },
        contentDispositionType: { type: 'string', enum: ['inline', 'attachment'] },
        maximumRedirects: { type: 'integer', minimum: 0, maximum: 10 },
        maximumResponseBody: { type: 'integer', minimum: 1024, maximum: 104857600 },
        variants: {
          type: 'object',
          maxProperties: 100,
          propertyNames: { pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          additionalProperties: {
            type: 'object',
            minProperties: 1,
            additionalProperties: false,
            properties: {
              width: { type: 'integer', minimum: 1, maximum: 8192 },
              height: { type: 'integer', minimum: 1, maximum: 8192 },
              quality: { type: 'integer', minimum: 1, maximum: 100 },
              format: { type: 'string', enum: ['image/avif', 'image/webp', 'image/jpeg', 'image/png'] },
              fit: { type: 'string', enum: ['contain', 'cover', 'fill', 'inside', 'outside'] },
            },
          },
        },
      },
    },
    regions: {
      type: ['array', 'null'],
      description:
        'The regions to which the project will be deployed. Use "global" to deploy to all regions. More regions will incur higher costs.',
      items: {
        type: 'string',
      },
    },
    build_commands: {
      type: ['array', 'null'],
      description: 'The commands to run to build the project. For example, `bun install` or `npm install`.',
      items: {
        type: 'string',
      },
    },
    functions: {
      type: ['object', 'null'],
      description: 'The serverless functions to deploy.',
      additionalProperties: {
        type: 'object',
        properties: {
          memory: {
            type: 'number',
            description: 'The memory in MB to allocate to the function. Defaults to 128.',
            maximum: 3009,
            minimum: 128,
          },
          max_duration: {
            type: 'number',
            description:
              'The maximum lifetime in seconds of one HTTP request, response stream, or WebSocket connection. Defaults to 30. The reusable execution environment is not terminated with the invocation.',
            maximum: MAX_FUNCTION_DURATION_SECONDS,
            minimum: 1,
          },
          http_max_concurrency: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_FUNCTION_HTTP_CONCURRENCY,
            description:
              'The most HTTP requests in flight on one copy of the function, a whole number from 1 to 32. It covers every route to the function; WebSocket connections do not count. A lower limit does not raise the number of copies the plan allows. When omitted, the platform default applies. A change takes effect with a new deployment.',
          },
          http_max_wait: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_FUNCTION_HTTP_WAIT_SECONDS,
            description:
              'How long an HTTP request may wait for a free slot on a copy of the function before it is sent there, in whole seconds from 1 to 30. After that it is refused with status 503. The wait does not count toward `max_duration`. When omitted, the platform default applies. A change takes effect with a new deployment.',
          },
          runtime: {
            anyOf: [{ $ref: '#/$defs/runtimes' }, { const: 'docker' }],
            description:
              'The runtime to use for the function. `docker` builds the matched file as a Dockerfile, with its directory as the build context, and runs the image as the function.',
          },
          port: {
            type: 'integer',
            minimum: 1,
            maximum: 65535,
            description:
              'TCP port the image listens on. Only for `runtime: docker`. Defaults to the first exposed port of the image, then 8080.',
          },
          streaming: {
            type: 'boolean',
            description:
              'Enable function response streaming. When omitted, Node, Bun and Ruby runtimes stream by default.',
          },
          schedule: {
            $ref: '#/$defs/schedule',
            description: 'An expression to schedule the function to run at specific times.',
          },
          symlinks: {
            type: 'object',
            description: "A list of symbolic links to create in the function's package.",
            maxProperties: 100,
            minProperties: 1,
            patternProperties: {
              '^.{1,256}$': {
                type: 'string',
                maxLength: 256,
              },
            },
            additionalProperties: false,
          },
          excludeFiles: {
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
            description:
              "A glob pattern to match files that should be excluded from your Serverless Function. If you're using a Community Runtime, the behavior might vary.",
          },
          includeFiles: {
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
            description:
              "A glob pattern to match files that should be included in your Serverless Function. If you're using a Community Runtime, the behavior might vary.",
          },
        },
      },
    },
    env: {
      type: 'object',
      maxProperties: 100,
      minProperties: 0,
      patternProperties: {
        '.+': {
          maxLength: 65536,
          minLength: 0,
          type: 'string',
        },
      },
      additionalProperties: false,
      description: 'Additional environment variables to set during runtime and build.',
    },
    routes: {
      type: ['array', 'null'],
      description: 'A list of route definitions.',
      maxItems: 1024,
      items: {
        type: 'object',
        required: ['source', 'destination'],
        properties: {
          source: {
            description: 'A pattern that matches each incoming pathname (excluding querystring).',
            type: 'string',
            maxLength: 4096,
          },
          destination: {
            description: 'An absolute pathname to an existing resource or an external URL.',
            type: 'string',
            maxLength: 4096,
          },
          has: {
            $ref: '#/$defs/matchRequirements',
          },
          missing: {
            $ref: '#/$defs/matchRequirements',
          },
          statusCode: {
            description: 'An optional integer to override the status code of the response.',
            type: 'integer',
            minimum: 100,
            maximum: 999,
          },
          redirect: {
            type: 'boolean',
            description: 'An optional boolean to force a redirect response.',
          },
          methods: {
            type: 'array',
            description: 'The HTTP methods to match for the route. Defaults to all methods.',
            items: {
              type: 'string',
              enum: ['ANY', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
            },
          },
          headers: {
            type: 'object',
            description: 'Additional headers to add to the response.',
            additionalProperties: {
              type: 'string',
            },
          },
        },
      },
    },
    compose: {
      type: ['string', 'null'],
      minLength: 1,
      maxLength: 1024,
      description:
        'Project-relative path of a Compose file whose services are imported as containers. Entries in `containers` win over imported services of the same name.',
    },
    containers: {
      type: ['object', 'null'],
      description:
        'Container images to run, keyed by name. A container runs as a function unless `sidecar` is true; routes target it with `destination: container:<name>`. A sidecar runs next to every function instance and answers at `<name>:<port>`.',
      maxProperties: 16,
      propertyNames: {
        pattern: '^[a-z][a-z0-9_-]{0,62}$',
        not: { enum: ['localhost'] },
      },
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        oneOf: [{ required: ['image'] }, { required: ['build'] }],
        properties: {
          image: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            pattern: '^[^\\s]+$',
            description: 'Registry image reference, e.g. `redis:7-alpine` or `ghcr.io/acme/api:1.4`.',
          },
          build: {
            description: 'Build context directory, or the full build settings, for a Dockerfile in the repository.',
            oneOf: [
              { type: 'string', minLength: 1, maxLength: 1024 },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  context: { type: 'string', minLength: 1, maxLength: 1024 },
                  dockerfile: { type: 'string', minLength: 1, maxLength: 1024 },
                  target: { type: 'string', minLength: 1, maxLength: 128 },
                  args: {
                    type: 'object',
                    maxProperties: 100,
                    additionalProperties: { type: 'string', maxLength: 65536 },
                  },
                },
              },
            ],
          },
          sidecar: {
            type: 'boolean',
            description: 'Run next to every function instance instead of serving routes. Defaults to false.',
          },
          port: {
            type: 'integer',
            minimum: 1,
            maximum: 65535,
            description:
              'TCP port the container listens on. Defaults to the first exposed port of the image, then 8080.',
          },
          entrypoint: {
            $ref: '#/$defs/stringOrStringArray',
            description: 'Replaces the image ENTRYPOINT. A string is split into words the way Compose splits it.',
          },
          command: {
            $ref: '#/$defs/stringOrStringArray',
            description: 'Replaces the image CMD. A string is split into words the way Compose splits it.',
          },
          env: {
            type: 'object',
            maxProperties: 100,
            additionalProperties: { type: 'string', maxLength: 65536 },
            description: 'Environment variables baked into the container, merged over the image ENV.',
          },
          working_dir: {
            type: 'string',
            minLength: 1,
            maxLength: 1024,
            pattern: '^/',
            description: 'Replaces the image WORKDIR. Must be absolute.',
          },
          user: {
            oneOf: [
              { type: 'string', minLength: 1, maxLength: 256 },
              { type: 'integer', minimum: 0 },
            ],
            description:
              'Replaces the image USER: a name, a uid, `name:group` or `uid:gid`. A bare uid may be a number.',
          },
          memory: {
            type: 'integer',
            minimum: 128,
            maximum: 3009,
            description: 'Memory in MB. Defaults to 512 for a container function and 256 for a sidecar.',
          },
          max_duration: {
            type: 'number',
            minimum: 1,
            maximum: MAX_FUNCTION_DURATION_SECONDS,
            description: 'Maximum lifetime in seconds of one request. Container functions only.',
          },
          http_max_concurrency: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_FUNCTION_HTTP_CONCURRENCY,
            description:
              'The most HTTP requests in flight on one copy of the container, a whole number from 1 to 32. It covers every route to the container; WebSocket connections do not count. A lower limit does not raise the number of copies the plan allows. When omitted, the platform default applies. A change takes effect with a new deployment. Container functions only.',
          },
          http_max_wait: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_FUNCTION_HTTP_WAIT_SECONDS,
            description:
              'How long an HTTP request may wait for a free slot on a copy of the container before it is sent there, in whole seconds from 1 to 30. After that it is refused with status 503. The wait does not count toward `max_duration`. When omitted, the platform default applies. A change takes effect with a new deployment. Container functions only.',
          },
          streaming: {
            type: 'boolean',
            description: 'Stream responses. Defaults to true. Container functions only.',
          },
          schedule: {
            $ref: '#/$defs/schedule',
            description: 'An expression to run the container function at specific times. Container functions only.',
          },
        },
      },
    },
    crons: {
      type: ['array', 'null'],
      maxItems: 100,
      description:
        "Cron jobs that call a path of the app on a schedule, in the shape of Vercel's vercel.json. They run for production deployments and call the function that serves every path, such as a Next.js server. When set, even empty, this list replaces the crons of vercel.json.",
      items: {
        type: 'object',
        required: ['path', 'schedule'],
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            pattern: '^/',
            maxLength: 512,
            description: 'Path the scheduled GET request is sent to. Starts with / and may carry a query string.',
          },
          schedule: {
            type: 'string',
            pattern: '^[0-9*,/-]+( +[0-9*,/-]+){4}$',
            maxLength: 256,
            description:
              'Five-field cron expression (minute hour day-of-month month day-of-week), evaluated in UTC. Names such as MON are not supported.',
          },
        },
      },
    },
    services: {
      description:
        'Managed services to provision for the deployment environment. Either a list of service entries (databases only), or an object keyed by service kind. Use the object form to combine databases with storage buckets, queues or workflows.',
      anyOf: [
        {
          type: 'array',
          description: 'List form: one entry per service. Only databases can be declared this way.',
          items: {
            type: 'object',
            required: ['type'],
            additionalProperties: false,
            properties: {
              type: {
                type: 'string',
                enum: ['database'],
                description: 'Kind of service. `database` declares a SQLite database.',
              },
              name: {
                $ref: '#/$defs/databaseName',
                description:
                  'Name of the database, unique within the config. Defaults to `main`. The deployment receives GIGADRIVE_DATABASE_<NAME>_URL and GIGADRIVE_DATABASE_<NAME>_TOKEN, with the name upper-cased and `-` replaced by `_`.',
              },
              engine: { $ref: '#/$defs/databaseEngine' },
            },
          },
        },
        {
          type: 'object',
          description: 'Object form: services keyed by kind.',
          additionalProperties: false,
          properties: {
            redis: {
              not: {},
              description: 'Not available yet. A config file that declares it fails validation.',
            },
            postgres: {
              not: {},
              description:
                'Not available yet. A config file that declares it fails validation. Declare a SQLite database under `databases` instead.',
            },
            databases: {
              type: 'object',
              description:
                'SQLite databases keyed by name. Use null for default settings. Each environment has its own database for every name, and the deployment receives GIGADRIVE_DATABASE_<NAME>_URL and GIGADRIVE_DATABASE_<NAME>_TOKEN, with the name upper-cased and `-` replaced by `_`. Databases you stop declaring are kept, with their data.',
              propertyNames: { $ref: '#/$defs/databaseName' },
              additionalProperties: {
                oneOf: [
                  { type: 'null' },
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      engine: { $ref: '#/$defs/databaseEngine' },
                    },
                  },
                ],
              },
            },
            storage: {
              type: 'object',
              required: ['buckets'],
              additionalProperties: false,
              description:
                'File Storage buckets to provision in the deployment environment. The environment and global delivery/S3 slug are assigned by the platform.',
              properties: {
                buckets: {
                  type: 'object',
                  description:
                    'Buckets keyed by immutable environment-scoped name. Use null or an empty object for the default private visibility.',
                  propertyNames: {
                    minLength: 3,
                    maxLength: 63,
                    pattern:
                      '^(?![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$',
                  },
                  additionalProperties: {
                    oneOf: [
                      { type: 'null' },
                      {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          visibility: {
                            type: 'string',
                            enum: ['public', 'private'],
                            description:
                              'Bucket access policy. Defaults to private when omitted. Public buckets can serve objects through their CDN hostname.',
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
            workflows: {
              description:
                'Where the deployment serves its background workflows, defined with @gigadrive/sdk/workflows. Use null for the default path. Every deployment is asked for its workflows when it goes live.',
              oneOf: [
                { type: 'null' },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: {
                      type: 'string',
                      pattern: '^/(?!/)\\S*$',
                      maxLength: 2048,
                      description:
                        'Deployment-relative path of the route that serve() from @gigadrive/sdk/workflows handles. Defaults to /api/workflows.',
                    },
                  },
                },
              ],
            },
            queues: {
              type: 'object',
              description:
                'Queues to provision in the deployment environment, keyed by name. Use null for a pull queue with default settings. Queues you stop declaring are kept, with their messages.',
              propertyNames: {
                maxLength: 255,
                pattern: '^[A-Za-z0-9_][A-Za-z0-9_.~:@+=-]*$',
              },
              additionalProperties: {
                oneOf: [
                  { type: 'null' },
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      consumer: {
                        type: ['string', 'null'],
                        pattern: '^/(?!/)\\S*$',
                        maxLength: 2048,
                        description:
                          'Deployment-relative path that receives each message as a signed POST, for example /api/queues/emails. Omit it for a pull queue that you drain with receive.',
                      },
                      visibilityTimeout: {
                        $ref: '#/$defs/queueDuration',
                        description:
                          'How long a push delivery may run, or how long a received message stays leased. Defaults to 60 seconds, at most 12 hours.',
                      },
                      retention: {
                        $ref: '#/$defs/queueDuration',
                        description: 'How long an undelivered message is kept. Defaults to 4 days, at most 14 days.',
                      },
                      maxAttempts: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 100,
                        description: 'Deliveries per message before it moves to the dead-letter list. Defaults to 10.',
                      },
                      retryBackoff: {
                        type: 'object',
                        additionalProperties: false,
                        description:
                          'Exponential backoff between failed deliveries. Defaults to 5 seconds, doubling up to 15 minutes.',
                        properties: {
                          min: { $ref: '#/$defs/queueDuration' },
                          max: { $ref: '#/$defs/queueDuration' },
                        },
                      },
                      deduplicationWindow: {
                        $ref: '#/$defs/queueDuration',
                        description:
                          'How long a deduplication key is remembered. Defaults to 24 hours, at most 7 days.',
                      },
                      concurrency: {
                        type: ['integer', 'null'],
                        minimum: 1,
                        maximum: 1000,
                        description: 'Most push deliveries in flight at once. Defaults to 100.',
                      },
                      rateLimit: {
                        oneOf: [
                          { type: 'null' },
                          {
                            type: 'object',
                            required: ['count'],
                            additionalProperties: false,
                            properties: {
                              count: { type: 'integer', minimum: 1, maximum: 1000000 },
                              period: { $ref: '#/$defs/queueDuration' },
                            },
                          },
                        ],
                        description: 'Most deliveries started per period. The period defaults to one second.',
                      },
                      deadLetter: {
                        type: 'boolean',
                        description:
                          'Keep messages that run out of attempts so you can inspect and redrive them. Defaults to true.',
                      },
                      schedules: {
                        type: 'object',
                        description: 'Cron schedules that send a message into this queue, keyed by schedule name.',
                        propertyNames: {
                          maxLength: 128,
                          pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]*$',
                        },
                        additionalProperties: {
                          type: 'object',
                          required: ['cron'],
                          additionalProperties: false,
                          properties: {
                            cron: {
                              type: 'string',
                              minLength: 1,
                              maxLength: 255,
                              description: 'Five-field cron expression, or a macro such as @hourly or @daily.',
                            },
                            timezone: {
                              type: 'string',
                              description: 'IANA time zone the expression is evaluated in. Defaults to UTC.',
                            },
                            body: {
                              description: 'Message body. Strings are sent as is; any other value is sent as JSON.',
                            },
                            contentType: {
                              type: 'string',
                              description:
                                'Content type of the body. Defaults to text/plain for a string body and application/json otherwise.',
                            },
                            headers: {
                              type: 'object',
                              additionalProperties: { type: 'string' },
                              description: 'Headers delivered with every message from this schedule.',
                            },
                            enabled: {
                              type: 'boolean',
                              description: 'Set to false to keep the schedule without sending. Defaults to true.',
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  },
  $defs: {
    schedule: {
      type: 'string',
      pattern:
        '^(?:rate[(](?:(?:1[ ]+(hour|minute|day))|(?:[0-9]+[ ]+(hours|minutes|days)))[)])|(?:cron[(](?:(?:(?:[0-5]?[0-9])|[*])(?:(?:[-](?:(?:[0-5]?[0-9])|[*]))|(?:[/][0-9]+))?(?:[,](?:(?:[0-5]?[0-9])|[*])(?:(?:[-](?:(?:[0-5]?[0-9])|[*]))|(?:[/][0-9]+))?)*)[ ]+(?:(?:(?:[0-2]?[0-9])|[*])(?:(?:[-](?:(?:[0-2]?[0-9])|[*]))|(?:[/][0-9]+))?(?:[,](?:(?:[0-2]?[0-9])|[*])(?:(?:[-](?:(?:[0-2]?[0-9])|[*]))|(?:[/][0-9]+))?)*)[ ]+(?:(?:[?][ ]+(?:(?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:(?:[-](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:[/][0-9]+)?)|(?:[/][0-9]+))?(?:[,](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:(?:[-](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:[/][0-9]+)?)|(?:[/][0-9]+))?)*)[ ]+(?:(?:(?:[1-7]|(?:SUN|MON|TUE|WED|THU|FRI|SAT))[#][0-5])|(?:(?:(?:(?:[1-7]|(?:SUN|MON|TUE|WED|THU|FRI|SAT))L?)|[L*])(?:(?:[-](?:(?:(?:[1-7]|(?:SUN|MON|TUE|WED|THU|FRI|SAT))L?)|[L*]))|(?:[/][0-9]+))?(?:[,](?:(?:(?:[1-7]|(?:SUN|MON|TUE|WED|THU|FRI|SAT))L?)|[L*])(?:(?:[-](?:(?:(?:[1-7]|(?:SUN|MON|TUE|WED|THU|FRI|SAT))L?)|[L*]))|(?:[/][0-9]+))?)*)))|(?:(?:(?:(?:(?:[1-3]?[0-9])W?)|LW|[L*])(?:(?:[-](?:(?:(?:[1-3]?[0-9])W?)|LW|[L*]))|(?:[/][0-9]+))?(?:[,](?:(?:(?:[1-3]?[0-9])W?)|LW|[L*])(?:(?:[-](?:(?:(?:[1-3]?[0-9])W?)|LW|[L*]))|(?:[/][0-9]+))?)*)[ ]+(?:(?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:(?:[-](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:[/][0-9]+)?)|(?:[/][0-9]+))?(?:[,](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:(?:[-](?:(?:[1]?[0-9])|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)|[*])(?:[/][0-9]+)?)|(?:[/][0-9]+))?)*)[ ]+[?]))[ ]+(?:(?:(?:[12][0-9]{3})|[*])(?:(?:[-](?:(?:[12][0-9]{3})|[*]))|(?:[/][0-9]+))?(?:[,](?:(?:[12][0-9]{3})|[*])(?:(?:[-](?:(?:[12][0-9]{3})|[*]))|(?:[/][0-9]+))?)*)[)])$',
    },
    stringOrStringArray: {
      oneOf: [
        { type: 'string', minLength: 1, maxLength: 4096 },
        { type: 'array', maxItems: 256, items: { type: 'string', maxLength: 4096 } },
      ],
    },
    databaseName: {
      type: 'string',
      pattern: DATABASE_NAME_PATTERN,
      description: 'A lowercase letter, then up to 62 lowercase letters, digits or hyphens.',
    },
    databaseEngine: {
      type: 'string',
      enum: ['sqlite'],
      description: 'Database engine. `sqlite` is the only engine available and the default.',
    },
    queueDuration: {
      oneOf: [
        { type: 'integer', minimum: 0 },
        { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)?(s|m|h|d)$' },
      ],
      description: 'A duration in seconds, or a string such as 30s, 10m, 1.5h or 4d.',
    },
    runtimes: {
      type: 'string',
      enum: [
        'php-84',
        'php-83',
        'php-81',
        'ruby-40',
        'ruby-34',
        'ruby-33',
        'node-26',
        'node-22',
        'node-20',
        'node-18',
        'node-16',
        'bun-1',
      ],
    },
    matchRequirements: {
      description: 'An array of requirements that are needed to match',
      type: 'array',
      maxItems: 16,
      items: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'value'],
            properties: {
              type: {
                description: 'The type of request element to check',
                type: 'string',
                enum: ['host'],
              },
              value: {
                description:
                  'A regular expression used to match the value. Named groups can be used in the destination',
                type: 'string',
                maxLength: 4096,
              },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'key'],
            properties: {
              type: {
                description: 'The type of request element to check',
                type: 'string',
                enum: ['header', 'cookie', 'query'],
              },
              key: {
                description: 'The name of the element contained in the particular type',
                type: 'string',
                maxLength: 4096,
              },
              value: {
                description:
                  'A regular expression used to match the value. Named groups can be used in the destination',
                type: 'string',
                maxLength: 4096,
              },
            },
          },
        ],
      },
    },
  },
};
