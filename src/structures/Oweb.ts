import Fastify, {
    type FastifyServerOptions,
    type FastifyInstance,
    type FastifyListenOptions,
    type FastifyRequest,
    type FastifyReply,
    type RawServerDefault,
} from 'fastify';
import type { FSWatcher } from 'chokidar';
import {
    applyMatcherHMR,
    applyRouteHMR,
    assignRoutes,
    setRouteHMRDirectories,
    setRouteHMRWatcher,
} from '../utils/assignRoutes';
import { watchDirectory } from '../utils/watcher';
import { generateEnvTypes, watchEnvTypes } from '../utils/envTypes';
import { info, logRouteError, success, warn } from '../utils/logger';

import websocketPlugin from '@fastify/websocket';
import { toErrorResponse } from '../utils/errorResponse';

const HMR_WATCHERS_KEY = 'hmr:watchers';

export interface OwebOptions extends FastifyServerOptions {
    uWebSocketsEnabled?: boolean;
    poweredByHeader?: boolean;
    autoPreflight?: boolean;
    staticResponseHeaders?: Record<string, string>;
    OWEB_INTERNAL_ERROR_HANDLER?: Function;
}

export interface LoadRoutesOptions {
    directory: string;
    matchersDirectory?: string;
    hmr?: {
        /**
         * The directory to watch for changes. If not specified, it will use the routes directory.
         */
        directory?: string;
        matchersDirectory?: string;
        enabled: boolean;
    };
}

interface _FastifyInstance extends FastifyInstance {}
class _FastifyInstance {}

export class Oweb extends _FastifyInstance {
    public _options: OwebOptions = {};

    public _internalKV: Map<string, any> = new Map();

    private hmrDirectory: string;
    private hmrMatchersDirectory: string;
    private directory: string;
    private matchersDirectory: string;

    public uServer: any = null;

    public routes: Map<string, any> = new Map();

    public constructor(options?: OwebOptions) {
        super();

        this._options = options ?? {};

        this._options.uWebSocketsEnabled ??= false;
        this._options.poweredByHeader ??= true;
        this._options.autoPreflight ??= false;
        // Logs 5xx errors and hides their message from the client; keeps 4xx status codes
        // (e.g. errors created with @fastify/sensible's httpErrors).
        this._options.OWEB_INTERNAL_ERROR_HANDLER ??= (
            req: FastifyRequest,
            res: FastifyReply,
            err: Error,
        ) => {
            const { statusCode, body } = toErrorResponse(err);
            if (statusCode >= 500) logRouteError(req, err);
            return res.status(statusCode).send(body);
        };
    }

    private getHmrWatchers(): FSWatcher[] {
        let watchers = this._internalKV.get(HMR_WATCHERS_KEY) as FSWatcher[] | undefined;

        if (!watchers) {
            watchers = [];
            this._internalKV.set(HMR_WATCHERS_KEY, watchers);
        }

        return watchers;
    }

    private async closeHMRWatchers() {
        const watchers = this.getHmrWatchers();

        if (!watchers.length) return;

        const activeWatchers = watchers.splice(0, watchers.length);
        await Promise.all(
            activeWatchers.map(async (watcher) => {
                try {
                    await watcher.close();
                } catch {}
            }),
        );
    }

    /**
     *
     * Returns a fastify instance with the Oweb prototype methods
     */
    public async setup(): Promise<Oweb> {
        // Typings are a development aid; don't write files into the working directory in production.
        if (process.env.NODE_ENV !== 'production') {
            try {
                await generateEnvTypes();
            } catch (error) {
                warn(`Failed to generate environment typings: ${(error as Error).message}`, 'Env');
            }
        }

        if (this._options.uWebSocketsEnabled) {
            const serverimp = (await import('../uwebsocket/server.js')).default;
            const server = await serverimp({
                staticResponseHeaders: this._options.staticResponseHeaders,
                autoPreflight: this._options.autoPreflight,
                poweredByHeader: this._options.poweredByHeader,
            });

            this.uServer = server;

            this._options.serverFactory = (handler) => {
                server.on('request', handler);
                return server as unknown as RawServerDefault;
            };
        } else {
            this.uServer = null;
        }

        const fastify = Fastify(this._options);

        if (!this._options.uWebSocketsEnabled) {
            await fastify.register(websocketPlugin);
        }

        const staticHeaderEntries = this._options.staticResponseHeaders
            ? Object.entries(this._options.staticResponseHeaders)
            : [];

        if (
            !this._options.uWebSocketsEnabled &&
            (this._options.poweredByHeader || staticHeaderEntries.length)
        ) {
            fastify.addHook('onRequest', (_, res, done) => {
                if (this._options.poweredByHeader) {
                    res.header('X-Powered-By', 'Oweb');
                }

                for (let i = 0; i < staticHeaderEntries.length; i++) {
                    const [key, value] = staticHeaderEntries[i];
                    res.header(key, value as any);
                }

                done();
            });
        } else if (this._options.poweredByHeader) {
            fastify.addHook('onRequest', (_, res, done) => {
                res.header('X-Powered-By', 'Oweb');
                done();
            });
        }

        if (this._options.autoPreflight && !this._options.uWebSocketsEnabled) {
            fastify.options('/*', (_req, res) => {
                return res.status(204).send();
            });
        }

        const internalKV = this._internalKV;
        fastify.addHook('onClose', async () => {
            const watchers = internalKV.get(HMR_WATCHERS_KEY) as FSWatcher[] | undefined;
            if (!watchers?.length) return;

            const activeWatchers = watchers.splice(0, watchers.length);
            await Promise.all(
                activeWatchers.map(async (watcher) => {
                    try {
                        await watcher.close();
                    } catch {}
                }),
            );
        });

        for (const key in Object.getOwnPropertyDescriptors(Oweb.prototype)) {
            if (key === 'constructor') continue;

            Object.defineProperty(
                fastify,
                key,
                Object.getOwnPropertyDescriptor(Oweb.prototype, key),
            );
        }

        Object.defineProperty(fastify, '_internalKV', {
            value: this._internalKV,
            writable: true,
            enumerable: false,
        });

        Object.defineProperty(fastify, 'uServer', {
            value: this.uServer,
            writable: true,
            enumerable: false,
            configurable: false,
        });

        Object.defineProperty(fastify, '_options', {
            value: this._options,
            writable: true,
            enumerable: false,
            configurable: false,
        });

        return fastify as unknown as Oweb;
    }

    public ws(url: string, behavior: any, hooks: any[] = []) {
        if (this.uServer) {
            this.uServer.ws(url, behavior, hooks);
        } else {
            warn(
                'Oweb#ws is only available when uWebSockets is enabled. For Fastify instances, Oweb automatically handles registrations.',
            );
        }
    }

    /**
     * Loads routes from a directory.
     * @param options.directory The directory to load routes from.
     * @param options.matchersDirectory The directory to load matchers from.
     * @param options.hmr Configuration for Hot Module Replacement.
     * @param options.hmr.enabled Whether to enable HMR. HMR is disabled if NODE_ENV is set to production.
     * @param options.hmr.directory The directory to watch for route changes. If not specified, it will use the routes directory.
     * @param options.hmr.matchersDirectory The directory to watch for matcher changes. If not specified, it will use the matchers directory.
     */
    public loadRoutes({ directory, matchersDirectory, hmr }: LoadRoutesOptions) {
        if (hmr && !hmr.directory) hmr.directory = directory;
        if (hmr && !hmr.matchersDirectory) hmr.matchersDirectory = matchersDirectory;

        this.directory = directory;
        this.matchersDirectory = matchersDirectory;

        // HMR never runs in production: besides the watcher, it registers catch-all routes and
        // routes parametric requests through the HMR dispatcher.
        const hmrAllowed = process.env.NODE_ENV !== 'production';

        if (hmr?.enabled && !hmrAllowed) {
            warn('HMR was requested but NODE_ENV is production; HMR stays disabled.', 'HMR');
        }

        if (hmr?.enabled && hmrAllowed) {
            this.hmrDirectory = hmr.directory;
            this.hmrMatchersDirectory = hmr.matchersDirectory;
            this._internalKV.set('hmr', true);
            setRouteHMRDirectories(this, this.hmrDirectory, this.directory);
            success(`Hot Module Replacement enabled. Watching changes in ${hmr.directory}`, 'HMR');
        } else {
            this._internalKV.set('hmr', false);
            void this.closeHMRWatchers();
            if (!hmr?.enabled)
                warn(
                    'Hot Module Replacement is disabled. Use "await app.loadRoutes({ hmr: { enabled: true, directory: path } })" to enable it.',
                    'HMR',
                );
        }

        return assignRoutes(this, directory, matchersDirectory);
    }

    /**
     *
     * Watches for changes in the routes directory
     */
    private async watch() {
        await this.closeHMRWatchers();

        const watchers = this.getHmrWatchers();

        const envWatcher = watchEnvTypes(undefined, undefined, (error) => {
            warn(`Failed to generate environment typings: ${error.message}`, 'Env');
        });
        watchers.push(envWatcher);

        const routeWatcher = watchDirectory(this.hmrDirectory, true, (op, path, content) => {
            applyRouteHMR(this, op, this.hmrDirectory, this.directory, path, content).catch((e) =>
                warn(`HMR could not apply ${path}: ${e.message}`, 'HMR'),
            );
        });
        setRouteHMRWatcher(this, routeWatcher);
        watchers.push(routeWatcher);

        if (this.hmrMatchersDirectory) {
            const matcherWatcher = watchDirectory(
                this.hmrMatchersDirectory,
                true,
                (op, path, content) => {
                    applyMatcherHMR(
                        this,
                        op,
                        this.hmrMatchersDirectory,
                        this.matchersDirectory,
                        path,
                        content,
                    ).catch((e) => warn(`HMR could not apply ${path}: ${e.message}`, 'HMR'));
                },
            );

            watchers.push(matcherWatcher);
        }
    }

    /**
     *
     * Sets the internal error handler
     */
    public setInternalErrorHandler(
        errorHandlerCallback: (request: FastifyRequest, reply: FastifyReply, error: Error) => void,
    ) {
        this._options.OWEB_INTERNAL_ERROR_HANDLER = errorHandlerCallback;
    }

    public start({ port = 3000, host = '127.0.0.1' }: FastifyListenOptions) {
        return new Promise<{ err: Error; address: string }>((resolve) => {
            this.listen({ port, host }, (err, address) => {
                if (process.env.NODE_ENV !== 'production') {
                    if (this.hmrDirectory) {
                        this.watch().catch((watchError) => {
                            warn(`HMR watcher failed to initialize: ${watchError.message}`, 'HMR');
                        });
                    }
                } else {
                    info(
                        'Hot Module Replacement is disabled in production mode. NODE_ENV is set to production.',
                        'HMR',
                    );
                }

                resolve({ err, address });
            });
        });
    }
}
