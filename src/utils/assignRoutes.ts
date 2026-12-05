import type { FastifyRequest, FastifyReply } from 'fastify';
import type { OutgoingHttpHeaders } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRoutePath, buildRouteURL } from './utils';
import { isHookFile, walk, type WalkResult } from './walk';
import { Oweb, Route } from '../index';
import { HMROperations } from './watcher';
import { error, logRouteError, success, warn } from './logger';
import { match } from 'path-to-regexp';
import generateFunctionFromTypescript from './generateFunctionFromTypescript';
import { existsSync, readdirSync, statSync } from 'node:fs';
import type { FSWatcher } from 'chokidar';
import {
    collectLocalDependencies,
    createHMRModuleLoaderSession,
    disposeHMRModuleLoaderSession,
    importFreshModule,
    type HMRModuleLoaderSession,
} from './hmrModuleLoader';

import { WebSocketRoute, WebSocketAdapter } from '../structures/WebSocketRoute';
import { FastifyWebSocketAdapter } from '../structures/FastifyWebSocketAdapter';

import { formatSSE } from './utils';

const WS_REGISTRY_KEY = 'ws:registered-routes';
const HMR_ROUTE_WATCHER_KEY = 'hmr:route-watcher';
const HMR_SOURCE_DIRECTORY_KEY = 'hmr:source-directory';
const HMR_RUNTIME_DIRECTORY_KEY = 'hmr:runtime-directory';

type MethodHandlerMap = Record<string, Record<string, Function>>;

type RuntimeState = {
    matcherOverrides: Record<string, (...args: any[]) => any>;
    routeFunctions: MethodHandlerMap;
    temporaryRequests: MethodHandlerMap;
    routesCache: GeneratedRoute[];
    compiledRoutes: Record<string, new (...args: any[]) => Route>;
    websocketRoutes: Record<string, WebSocketRoute>;
    routeDependencies: Map<string, Set<string>>;
    dependencyRoutes: Map<string, Set<string>>;
    dependencyFiles: Map<string, string>;
};

type RequestWithCancellation = FastifyRequest & {
    signal?: AbortSignal;
    _owebAbortController?: AbortController;
};

const runtimeStates = new WeakMap<Oweb, RuntimeState>();

const createMethodMap = (): MethodHandlerMap => ({
    get: {},
    post: {},
    put: {},
    delete: {},
    patch: {},
    options: {},
});

function createRuntimeState(): RuntimeState {
    return {
        matcherOverrides: {},
        routeFunctions: createMethodMap(),
        temporaryRequests: createMethodMap(),
        routesCache: [],
        compiledRoutes: {},
        websocketRoutes: {},
        routeDependencies: new Map(),
        dependencyRoutes: new Map(),
        dependencyFiles: new Map(),
    };
}

function getRuntimeState(oweb: Oweb): RuntimeState {
    let state = runtimeStates.get(oweb);

    if (!state) {
        state = createRuntimeState();
        runtimeStates.set(oweb, state);
    }

    return state;
}

function normalizeFsPath(filePath: string) {
    return path.resolve(filePath).replaceAll('\\', '/').toLowerCase();
}

function resetRuntimeCaches(oweb: Oweb) {
    const state = getRuntimeState(oweb);

    state.matcherOverrides = {};
    state.routeFunctions = createMethodMap();
    state.temporaryRequests = createMethodMap();
    state.routesCache = [];
    state.compiledRoutes = {};
    state.websocketRoutes = {};
    state.routeDependencies.clear();
    state.dependencyRoutes.clear();
    state.dependencyFiles.clear();

    oweb._internalKV.delete(WS_REGISTRY_KEY);
}

function removeExtension(filePath: string) {
    const lastDotIndex = filePath.lastIndexOf('.');
    if (lastDotIndex !== -1) {
        return filePath.substring(0, lastDotIndex);
    }
    return filePath;
}

const ROUTE_SOURCE_EXTENSIONS = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'];

function isFile(filePath: string) {
    try {
        return existsSync(filePath) && statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function resolveRouteSourcePath(oweb: Oweb, routeFilePath: string) {
    const sourceDirectory = oweb._internalKV.get(HMR_SOURCE_DIRECTORY_KEY) as string | undefined;
    const runtimeDirectory = oweb._internalKV.get(HMR_RUNTIME_DIRECTORY_KEY) as string | undefined;

    if (!sourceDirectory || !runtimeDirectory) return routeFilePath;

    const absoluteRoutePath = path.resolve(routeFilePath);
    const absoluteSourceDirectory = path.resolve(sourceDirectory);
    const absoluteRuntimeDirectory = path.resolve(runtimeDirectory);

    if (!path.relative(absoluteSourceDirectory, absoluteRoutePath).startsWith('..')) {
        return routeFilePath;
    }

    const relativeRoutePath = path.relative(absoluteRuntimeDirectory, absoluteRoutePath);

    if (relativeRoutePath.startsWith('..')) return routeFilePath;

    const sourceCandidate = path.join(absoluteSourceDirectory, relativeRoutePath);

    if (isFile(sourceCandidate)) return sourceCandidate;

    const ext = path.extname(sourceCandidate);
    const withoutExt = ext ? sourceCandidate.slice(0, -ext.length) : sourceCandidate;

    for (const sourceExt of ROUTE_SOURCE_EXTENSIONS) {
        const candidate = withoutExt + sourceExt;
        if (isFile(candidate)) return candidate;
    }

    return routeFilePath;
}

async function refreshRouteDependencies(
    oweb: Oweb,
    state: RuntimeState,
    route: GeneratedRoute,
    source?: string,
    loaderSession?: HMRModuleLoaderSession,
) {
    const routeKey = normalizeFsPath(route.fileInfo.filePath);
    const previousDependencies = state.routeDependencies.get(routeKey);

    if (previousDependencies) {
        for (const dependencyKey of previousDependencies) {
            const routes = state.dependencyRoutes.get(dependencyKey);
            routes?.delete(routeKey);
            if (!routes?.size) state.dependencyRoutes.delete(dependencyKey);
        }
    }

    const dependencyEntryPath = resolveRouteSourcePath(oweb, route.fileInfo.filePath);
    const dependencies = await collectLocalDependencies(dependencyEntryPath, source, loaderSession);
    const nextDependencies = new Set<string>();

    for (const dependencyPath of dependencies) {
        const dependencyKey = normalizeFsPath(dependencyPath);
        nextDependencies.add(dependencyKey);
        state.dependencyFiles.set(dependencyKey, dependencyPath);

        let routes = state.dependencyRoutes.get(dependencyKey);
        if (!routes) {
            routes = new Set();
            state.dependencyRoutes.set(dependencyKey, routes);
        }

        routes.add(routeKey);
    }

    state.routeDependencies.set(routeKey, nextDependencies);
}

function getRouteByPath(state: RuntimeState, filePath: string) {
    const routeKey = normalizeFsPath(filePath);

    return state.routesCache.find((route) => normalizeFsPath(route.fileInfo.filePath) === routeKey);
}

export function setRouteHMRDirectories(oweb: Oweb, sourceDirectory: string, runtimeDirectory: string) {
    oweb._internalKV.set(HMR_SOURCE_DIRECTORY_KEY, sourceDirectory);
    oweb._internalKV.set(HMR_RUNTIME_DIRECTORY_KEY, runtimeDirectory);
}

export function watchRouteDependencies(oweb: Oweb, watcher?: FSWatcher) {
    const state = getRuntimeState(oweb);
    const activeWatcher = watcher ?? (oweb._internalKV.get(HMR_ROUTE_WATCHER_KEY) as FSWatcher);

    if (!activeWatcher) return;

    activeWatcher.add(Array.from(state.dependencyFiles.values()));
}

export function setRouteHMRWatcher(oweb: Oweb, watcher: FSWatcher) {
    oweb._internalKV.set(HMR_ROUTE_WATCHER_KEY, watcher);
    watchRouteDependencies(oweb, watcher);
}

function createWebSocketProxy(oweb: Oweb, url: string) {
    const getHandler = () => getRuntimeState(oweb).websocketRoutes[url];

    // A handler that throws or rejects ends the socket (1011) instead of becoming an unhandled
    // rejection. After 'close' the socket is gone, so only log there.
    const safe = (name: string, ws: WebSocketAdapter | null, fn: () => unknown) => {
        const fail = (err: any) => {
            error(`${url} ${name}: ${err?.message ?? err}`, 'WS');
            if (!ws) return;
            try {
                ws.end(1011);
            } catch {}
        };

        try {
            Promise.resolve(fn()).catch(fail);
        } catch (err) {
            fail(err);
        }
    };

    return {
        compression: getHandler()?._options.compression,
        maxPayloadLength: getHandler()?._options.maxPayloadLength,
        idleTimeout: getHandler()?._options.idleTimeout,
        sendPingsAutomatically: getHandler()?._options.sendPingsAutomatically,

        open: (ws: WebSocketAdapter, req: any) => {
            const handler = getHandler();
            if (handler?.open) safe('open', ws, () => handler.open(ws, req));
        },
        message: (ws: WebSocketAdapter, message: ArrayBuffer, isBinary: boolean) => {
            const handler = getHandler();
            if (handler?.message) safe('message', ws, () => handler.message(ws, message, isBinary));
        },
        drain: (ws: WebSocketAdapter) => {
            const handler = getHandler();
            if (handler?.drain) safe('drain', ws, () => handler.drain(ws));
        },
        close: (ws: WebSocketAdapter, code: number, message: ArrayBuffer) => {
            const handler = getHandler();
            if (handler?.close) safe('close', null, () => handler.close(ws, code, message));
        },
        ping: (ws: WebSocketAdapter, message: ArrayBuffer) => {
            const handler = getHandler();
            if (handler?.ping) safe('ping', ws, () => handler.ping(ws, message));
        },
        pong: (ws: WebSocketAdapter, message: ArrayBuffer) => {
            const handler = getHandler();
            if (handler?.pong) safe('pong', ws, () => handler.pong(ws, message));
        },
    };
}

export const applyMatcherHMR = async (
    oweb: Oweb,
    op: HMROperations,
    workingDir: string,
    fallbackDir: string,
    filePath: string,
    content: string,
) => {
    const state = getRuntimeState(oweb);
    let def;

    const fileName = path.basename(filePath);

    if (op === 'delete-file') {
        delete state.matcherOverrides[removeExtension(fileName)];
        success(`Matcher ${filePath} removed in 0ms`, 'HMR');
        return;
    }

    if (filePath.endsWith('.ts')) {
        const start = Date.now();
        def = content.length ? await generateFunctionFromTypescript(content, filePath) : undefined;
        const end = Date.now() - start;

        success(`Matcher ${filePath} compiled and reloaded in ${end}ms`, 'HMR');
    } else {
        const start = Date.now();
        const packageURL = pathToFileURL(path.resolve(filePath)).href;

        const cacheBuster = `?t=${Date.now()}`;
        def = (await import(packageURL + cacheBuster)).default;
        const end = Date.now() - start;

        success(`Matcher ${filePath} reloaded in ${end}ms`, 'HMR');
    }

    if (def) {
        state.matcherOverrides[removeExtension(fileName)] = def;
    }
};

async function reloadGeneratedRoute(
    oweb: Oweb,
    route: GeneratedRoute,
    source?: string,
    preferTemporary = false,
    loaderSession?: HMRModuleLoaderSession,
) {
    const state = getRuntimeState(oweb);
    const routeSourcePath = resolveRouteSourcePath(oweb, route.fileInfo.filePath);
    const fresh = await importFreshModule(routeSourcePath, source, loaderSession);

    if (fresh?.default) {
        route.fn = fresh.default;
    }

    await refreshRouteDependencies(oweb, state, route, source, loaderSession);
    watchRouteDependencies(oweb);

    if (route.fn?.prototype instanceof WebSocketRoute) {
        state.websocketRoutes[route.url] = new route.fn() as WebSocketRoute;
        return;
    }

    const method = route.method.toLowerCase();
    const nextHandler = inner(oweb, route);

    if (preferTemporary && !state.routeFunctions[method][route.url]) {
        state.temporaryRequests[method][route.url] = nextHandler;
    } else if (state.routeFunctions[method][route.url]) {
        state.routeFunctions[method][route.url] = nextHandler;
    } else if (route.url in state.temporaryRequests[method]) {
        state.temporaryRequests[method][route.url] = nextHandler;
    } else {
        state.routeFunctions[method][route.url] = nextHandler;
    }
}

async function reloadRoutesAffectedByDependency(oweb: Oweb, filePath: string) {
    const state = getRuntimeState(oweb);
    const dependencyKey = normalizeFsPath(filePath);
    const affectedRouteKeys = state.dependencyRoutes.get(dependencyKey);

    if (!affectedRouteKeys?.size) return false;

    const start = Date.now();

    const routeKeys = Array.from(affectedRouteKeys);
    let reloadedCount = 0;
    let failedCount = 0;
    const loaderSession = await createHMRModuleLoaderSession();

    try {
        for (const routeKey of routeKeys) {
            const route = state.routesCache.find(
                (candidate) => normalizeFsPath(candidate.fileInfo.filePath) === routeKey,
            );

            if (!route) continue;

            try {
                await reloadGeneratedRoute(oweb, route, undefined, false, loaderSession);
                reloadedCount++;
            } catch (err: any) {
                failedCount++;
                warn(`Route ${route.fileInfo.filePath} could not reload: ${err.message}`, 'HMR');
            }
        }
    } finally {
        await disposeHMRModuleLoaderSession(loaderSession);
    }

    const end = Date.now() - start;

    if (failedCount > 0) {
        warn(
            `${routeKeys.length} route(s) affected after ${filePath} changed: ${reloadedCount} reloaded, ${failedCount} failed in ${end}ms`,
            'HMR',
        );
    } else {
        success(`${reloadedCount} route(s) reloaded after ${filePath} changed in ${end}ms`, 'HMR');
    }

    return true;
}

// path is something like test\routes\testroute\[id].js
export const applyRouteHMR = async (
    oweb: Oweb,
    op: HMROperations,
    workingDir: string,
    fallbackDir: string,
    path: string,
    content: string,
) => {
    const state = getRuntimeState(oweb);
    const normalizedChangedPath = normalizeFsPath(path);
    const changedRoute = getRouteByPath(state, path);

    if (!changedRoute && (await reloadRoutesAffectedByDependency(oweb, path))) {
        return;
    }

    // `path` is the changed file; isHookFile looks at its base name.
    if (isHookFile(path)) {
        warn(
            `Hot Module Replacement is not supported for hooks. Restart the server for changes to take effect.`,
            'HMR',
        );
        return;
    }

    if (path.endsWith('.ts')) {
        const start = Date.now();
        state.compiledRoutes[path] = content.length
            ? await generateFunctionFromTypescript(content, path)
            : undefined;
        const end = Date.now() - start;
        success(`File ${path} compiled in ${end}ms`, 'HMR');
    }

    if (op === 'new-file') {
        const start = Date.now();
        const files = await walk(workingDir, [], fallbackDir);
        const routes = await generateRoutes(files, path, state.compiledRoutes);
        state.routesCache = routes;

        const f = routes.find(
            (x) => normalizeFsPath(x.fileInfo.filePath) === normalizedChangedPath,
        );

        if (!f) {
            warn(`HMR could not resolve route metadata for file ${path}`, 'HMR');
            return;
        }

        await reloadGeneratedRoute(oweb, f, content.length ? content : undefined, true);

        if (f.fn?.prototype instanceof WebSocketRoute) {
            assignSpecificRoute(oweb, f);
            const end = Date.now() - start;
            success(`WebSocket Route ${f.url} created in ${end}ms`, 'HMR');
            return;
        }
        const end = Date.now() - start;
        success(`Route ${f.method.toUpperCase()}:${f.url} created in ${end}ms`, 'HMR');
    } else if (op === 'modify-file') {
        const start = Date.now();
        const files = await walk(workingDir, [], fallbackDir);
        const routes = await generateRoutes(files, path, state.compiledRoutes);
        state.routesCache = routes;

        const f = routes.find(
            (x) => normalizeFsPath(x.fileInfo.filePath) === normalizedChangedPath,
        );

        if (!f) {
            warn(`HMR could not resolve route metadata for file ${path}`, 'HMR');
            return;
        }

        await reloadGeneratedRoute(oweb, f, content.length ? content : undefined);

        const end = Date.now() - start;
        if (f.fn?.prototype instanceof WebSocketRoute) {
            success(`WebSocket Route ${f.url} reloaded in ${end}ms`, 'HMR');
        } else {
            success(`Route ${f.method.toUpperCase()}:${f.url} reloaded in ${end}ms`, 'HMR');
        }
    } else if (op === 'delete-file') {
        const start = Date.now();
        const newFilePath = path.slice(workingDir.length).replaceAll('\\', '/').slice(0, -3);
        let builded = buildRouteURL(newFilePath);

        if (builded.url.endsWith('/index')) {
            builded.url = builded.url.slice(0, -'/index'.length);
        }

        if (state.websocketRoutes[builded.url]) {
            delete state.websocketRoutes[builded.url];
            const end = Date.now() - start;
            success(`WebSocket Route ${builded.url} removed (shimmed) in ${end}ms`, 'HMR');
            return;
        }

        const f = state.routesCache.find((x) => x.method == builded.method && x.url == builded.url);
        if (f) {
            const routeKey = normalizeFsPath(f.fileInfo.filePath);
            const dependencies = state.routeDependencies.get(routeKey);

            if (dependencies) {
                for (const dependencyKey of dependencies) {
                    const routes = state.dependencyRoutes.get(dependencyKey);
                    routes?.delete(routeKey);
                    if (!routes?.size) state.dependencyRoutes.delete(dependencyKey);
                }
            }

            state.routeDependencies.delete(routeKey);

            if (f.url in state.temporaryRequests[f.method.toLowerCase()]) {
                delete state.temporaryRequests[f.method.toLowerCase()][f.url];
            } else {
                delete state.routeFunctions[f.method.toLowerCase()][f.url];
            }
            const end = Date.now() - start;
            success(`Route ${f.method.toUpperCase()}:${f.url} removed in ${end}ms`, 'HMR');
        }
    }
};

type GeneratedRoute = {
    url: string;
    method: string;
    matchers: {
        paramName: string;
        matcherName: string;
    }[];
    fn: new (...args: any[]) => Route;
    fileInfo: WalkResult;
};

export const generateRoutes = async (
    files: WalkResult[],
    onlyGenerateFn?: string,
    compiledRoutes: Record<string, new (...args: any[]) => Route> = {},
) => {
    const routes: GeneratedRoute[] = [];

    for (const file of files) {
        const parsedFile = path.parse(file.rel);
        const packageURL = pathToFileURL(path.resolve(file.filePath)).href;

        const routePath = buildRoutePath(parsedFile);
        const route = buildRouteURL(routePath);

        if (compiledRoutes[file.filePath]) {
            routes.push({
                url: route.url,
                method: route.method,
                matchers: route.matchers,
                fn: compiledRoutes[file.filePath],
                fileInfo: file,
            });

            continue;
        }

        let routeFuncs: new (...args: any[]) => Route;

        if (
            !(onlyGenerateFn && normalizeFsPath(file.filePath) !== normalizeFsPath(onlyGenerateFn))
        ) {
            const cacheBuster = `?t=${Date.now()}`;
            const def = await import(packageURL + cacheBuster);
            routeFuncs = def.default;
        }

        routes.push({
            url: route.url,
            method: route.method,
            matchers: route.matchers,
            fn: routeFuncs,
            fileInfo: file,
        });
    }

    return routes;
};

/**
 * True for values streamed as SSE: generators and other (async) iterables. Arrays, strings,
 * Buffers and typed arrays, Maps, Sets and Node streams are iterable too, but they are regular
 * response bodies.
 */
function isStreamable(value: any): boolean {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) return false;
    if (value instanceof Map || value instanceof Set) return false;
    if (typeof value.pipe === 'function') return false;
    return (
        typeof value[Symbol.asyncIterator] === 'function' ||
        typeof value[Symbol.iterator] === 'function'
    );
}

// `reply.sent` is not enough to know whether a reply started: it stays false while async onSend
// hooks run after a send.
const replyStarted = new WeakMap<FastifyReply, { started: boolean }>();

/**
 * True once `res.send` was called for this reply (or it was sent or hijacked). Installs a send
 * wrapper the first time it sees a reply and never removes it, so wrappers a hook adds on top
 * keep working.
 */
function hasReplied(res: FastifyReply): boolean {
    let state = replyStarted.get(res);
    if (!state) {
        const tracked = { started: false };
        state = tracked;
        replyStarted.set(res, tracked);
        const originalSend = res.send;
        (res as any).send = function (this: FastifyReply, ...args: any[]) {
            tracked.started = true;
            return (originalSend as any).apply(this, args);
        };
    }
    return state.started || res.sent || !!res.raw.headersSent;
}

function trackReply(res: FastifyReply) {
    hasReplied(res);
    return { replied: () => hasReplied(res) };
}

/** Wraps a thrown non-Error, keeping a `statusCode`/`status` it carries. */
function toError(err: unknown): Error {
    if (err instanceof Error) return err;
    const source = err as { message?: unknown; statusCode?: unknown; status?: unknown } | null;
    let message = '';
    if (typeof source?.message === 'string') message = source.message;
    else if (typeof err !== 'object' || err === null) message = String(err);
    const wrapped = new Error(message);
    const code = source?.statusCode ?? source?.status;
    if (code !== undefined) (wrapped as Error & { statusCode?: unknown }).statusCode = code;
    return wrapped;
}

/** Last-resort reply that never throws. */
function sendFallback500(res: FastifyReply) {
    try {
        if (!res.sent && !res.raw.headersSent) {
            res.status(500).send({ statusCode: 500, error: 'Internal Server Error' });
        }
    } catch {}
}

/**
 * Sends an error through the route's `handleError` (if any) or the internal error handler.
 * Both are awaited. If the route's handler fails, the internal handler gets that error; if a
 * handler fails without replying, the answer is a plain 500. A handler that returns without
 * replying may still reply later (from a callback), so it is left alone.
 * Never rejects.
 */
async function replyWithError(
    oweb: Oweb,
    req: FastifyRequest,
    res: FastifyReply,
    err: unknown,
    routeErrorHandler?: (req: FastifyRequest, res: FastifyReply, err: Error) => unknown,
) {
    const normalizedError = toError(err);
    const tracker = trackReply(res);
    let failed = false;

    try {
        if (routeErrorHandler) {
            await routeErrorHandler(req, res, normalizedError);
        } else {
            await oweb._options.OWEB_INTERNAL_ERROR_HANDLER(req, res, normalizedError);
        }
    } catch (handlerError) {
        failed = true;
        try {
            logRouteError(req, handlerError, 'Error handler failed');
            if (routeErrorHandler && !tracker.replied()) {
                await oweb._options.OWEB_INTERNAL_ERROR_HANDLER(req, res, toError(handlerError));
                failed = false;
            }
        } catch (internalError) {
            failed = true;
            logRouteError(req, internalError, 'Error handler failed');
        }
    }

    if (failed && !tracker.replied()) sendFallback500(res);
}

/**
 * Runs hooks in order. A hook may call `done()`, `done(err)`, throw, reject, or reply
 * (`res.send`). The promise returned by an async hook is awaited, so a rejection reaches the
 * error handler instead of becoming an unhandled rejection.
 * Resolves `true` when the route should run, `false` when a hook replied.
 */
export async function runHookChain(
    hooks: any[],
    req: FastifyRequest,
    res: FastifyReply,
): Promise<boolean> {
    if (!hooks.length) return true;

    // A hook that replies must stop the chain even while async onSend hooks are still running.
    const tracker = trackReply(res);
    const replied = tracker.replied;

    try {
        for (const hookFun of hooks) {
            if (replied()) return false;

            const hookInstance = typeof hookFun === 'function' ? new (hookFun as any)() : hookFun;

            await new Promise<void>((resolve, reject) => {
                let settled = false;
                const done = (doneErr?: unknown) => {
                    if (settled) {
                        // An error after the hook already finished still deserves a log line.
                        if (doneErr) logRouteError(req, doneErr, 'Hook failed after done()');
                        return;
                    }
                    settled = true;
                    if (doneErr) reject(doneErr);
                    else resolve();
                };

                let result: unknown;
                try {
                    result = hookInstance.handle(req, res, done);
                } catch (err) {
                    done(err ?? new Error('Hook threw a falsy value'));
                    return;
                }

                if (result && typeof (result as any).then === 'function') {
                    (result as Promise<unknown>).then(
                        () => {
                            // An async hook that replied without calling done() ends the chain.
                            if (replied()) done();
                        },
                        (err) => done(err ?? new Error('Hook rejected with a falsy value')),
                    );
                } else if (replied()) {
                    // A sync hook that replied without calling done().
                    done();
                }
            });
        }

        return !replied();
    } catch (err) {
        // A hook that already replied and then failed: the client has its answer, so only log.
        if (replied()) {
            logRouteError(req, err, 'Hook failed after replying');
            return false;
        }
        throw err;
    }
}

function inner(oweb: Oweb, route: GeneratedRoute, routeInstance?: Route) {
    if (!route.fn) {
        warn(
            `Route file ${route.fileInfo.filePath} has no default export; it is not served.`,
            'Routes',
        );
        return undefined;
    }

    // Reuse the instance whose options were registered with Fastify.
    const routeFunc = routeInstance ?? new route.fn();
    const matchers = route.matchers;
    const hooks = route.fileInfo.hooks;

    const hasHooks = hooks.length > 0;
    const hasMatchers = matchers.length > 0;
    const isParametric = route.url.includes(':') || route.url.includes('*');

    const hasRouteErrorHandler = typeof routeFunc?.handleError === 'function';
    const handleIsAsync = routeFunc.handle?.constructor?.name === 'AsyncFunction';

    const hmrEnabled = !!oweb._internalKV.get('hmr');
    const state = getRuntimeState(oweb);

    // An unknown matcher name is a startup error, not a silent pass.
    if (!hmrEnabled) {
        for (const matcher of matchers) {
            if (typeof state.matcherOverrides[matcher.matcherName] !== 'function') {
                throw new Error(
                    `Route ${route.fileInfo.filePath} uses matcher "${matcher.matcherName}", which is not in the matchers directory.`,
                );
            }
        }
    }

    /**
     * Every matcher must return a truthy value. Async matchers are awaited.
     */
    const checkMatchers = async (req: FastifyRequest) => {
        for (const matcher of matchers) {
            const fun = state.matcherOverrides[matcher.matcherName];
            if (typeof fun !== 'function') return false;
            const param = (req.params as Record<string, unknown>)?.[matcher.paramName];
            if (!(await fun(param))) return false;
        }

        return true;
    };

    /** Never rejects: error handlers are awaited, with a last-resort 500. */
    const handleError = (req: FastifyRequest, res: FastifyReply, err: unknown) =>
        replyWithError(
            oweb,
            req,
            res,
            err,
            hasRouteErrorHandler ? routeFunc.handleError!.bind(routeFunc) : undefined,
        );

    const ensureRequestSignal = (req: FastifyRequest, res: FastifyReply) => {
        const request = req as RequestWithCancellation;

        if (request._owebAbortController) return request._owebAbortController.signal;

        const controller = new AbortController();
        const raw = res.raw as any;
        const abort = () => {
            if (!controller.signal.aborted) controller.abort();
        };
        const abortIfInterrupted = () => {
            if (raw.writableEnded || (raw.finished && !raw.res?.aborted)) return;
            abort();
        };

        Object.defineProperty(request, 'signal', {
            value: controller.signal,
            configurable: true,
        });

        request._owebAbortController = controller;

        res.raw.on?.('close', abortIfInterrupted);
        res.raw.on?.('aborted', abort);

        return controller.signal;
    };

    const bindRequestSignal = (req: FastifyRequest, res: FastifyReply) => {
        const request = req as RequestWithCancellation;

        if (request._owebAbortController) return;

        const signalDescriptor = Object.getOwnPropertyDescriptor(request, 'signal');
        if (signalDescriptor) return;

        Object.defineProperty(request, 'signal', {
            configurable: true,
            get() {
                return ensureRequestSignal(req, res);
            },
        });
    };

    const streamResult = async (
        req: FastifyRequest,
        res: FastifyReply,
        result: any,
        isAsyncIterable: boolean,
    ) => {
        // we don't send headers yet. we must pull the first chunk to see
        // if the user executes .send instead of yielding

        const iterator = isAsyncIterable
            ? result[Symbol.asyncIterator]()
            : result[Symbol.iterator]();

        const signal = ensureRequestSignal(req, res);
        let aborted = signal.aborted;
        let resolveAbort: ((value: IteratorResult<any>) => void) | undefined;
        let iteratorReturnCalled = false;

        const abortedResult: IteratorResult<any> = { done: true, value: undefined };

        const abortedPromise = new Promise<IteratorResult<any>>((resolve) => {
            resolveAbort = resolve;
        });

        const closeIterator = () => {
            if (iteratorReturnCalled || typeof iterator.return !== 'function') return;

            iteratorReturnCalled = true;
            Promise.resolve()
                .then(() => iterator.return())
                .catch(() => {});
        };

        const onAborted = () => {
            if (aborted) return;
            aborted = true;
            resolveAbort?.(abortedResult);
            queueMicrotask(closeIterator);
        };

        signal.addEventListener('abort', onAborted, { once: true });

        const rawObj = res.raw as any;

        const cleanupListeners = () => {
            signal.removeEventListener('abort', onAborted);
        };

        // After hijack() Fastify reports reply.sent === true, so only check it before that.
        let hijacked = false;
        const isResponseClosed = () =>
            aborted ||
            (!hijacked && hasReplied(res)) ||
            res.raw.destroyed ||
            res.raw.writableEnded ||
            rawObj?.res?.aborted ||
            rawObj?.res?.finished;

        const nextChunk = async (): Promise<IteratorResult<any>> => {
            if (isResponseClosed()) return abortedResult;

            const next = iterator.next();

            if (!isAsyncIterable) return next;

            return Promise.race([next, abortedPromise]);
        };

        /**
         * Backpressure: wait for 'drain' when write() returns false, so a fast generator and a
         * slow client don't buffer without limit. Sync generators yield to the event loop between
         * chunks so an infinite one cannot starve it.
         */
        const waitForDrain = () =>
            new Promise<void>((resolve) => {
                const finish = () => {
                    res.raw.off?.('drain', finish);
                    res.raw.off?.('close', finish);
                    signal.removeEventListener('abort', finish);
                    resolve();
                };
                res.raw.once?.('drain', finish);
                res.raw.once?.('close', finish);
                signal.addEventListener('abort', finish, { once: true });
            });

        const writeChunk = async (value: any) => {
            if (isResponseClosed()) return false;
            const ok = res.raw.write(formatSSE(value));
            if (ok === false && !isResponseClosed()) {
                await waitForDrain();
            } else if (!isAsyncIterable) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            return !isResponseClosed();
        };

        let firstChunk;

        try {
            firstChunk = await nextChunk();
        } catch (err) {
            // if occurs before the first yield
            cleanupListeners();
            // A generator that replied and then threw keeps its reply.
            if (hasReplied(res)) logRouteError(req, err);
            else await handleError(req, res, err);
            return;
        }

        // The generator may reply itself (res.send) instead of yielding.
        if (hasReplied(res)) {
            cleanupListeners();
            return;
        }

        if (firstChunk.done) {
            cleanupListeners();

            if (!isResponseClosed()) {
                // A generator that returns without yielding still ends the request: with its
                // return value, or empty (204 unless the route set another status).
                if (firstChunk.value !== undefined) res.send(firstChunk.value);
                else if (res.statusCode !== 200) res.send();
                else res.code(204).send();
            }

            return;
        }

        if (!isResponseClosed()) {
            const headers: OutgoingHttpHeaders = {};

            for (const [key, value] of Object.entries(res.getHeaders())) {
                if (value === undefined) continue;
                headers[key] = Array.isArray(value) ? value.map(String) : String(value);
            }

            headers['Content-Type'] = 'text/event-stream';
            headers['Cache-Control'] = 'no-cache';
            headers.Connection = 'keep-alive';

            // Fastify no longer owns this response.
            res.hijack();
            hijacked = true;
            res.raw.writeHead(200, headers);
            if (res.raw.flushHeaders) res.raw.flushHeaders();
        }

        try {
            await writeChunk(firstChunk.value);

            while (true) {
                if (isResponseClosed()) break;
                const chunk = await nextChunk();

                if (chunk.done || isResponseClosed()) break;

                await writeChunk(chunk.value);
            }
        } catch (err: any) {
            if (!aborted) {
                logRouteError(
                    req,
                    err,
                    `Error while streaming response for ${route.method.toUpperCase()}:${route.url}`,
                );
            }
        } finally {
            cleanupListeners();

            if (isResponseClosed()) {
                closeIterator();
            } else {
                try {
                    res.raw.end();
                } catch {}
            }
        }
    };

    const finalizeResult = async (req: FastifyRequest, res: FastifyReply, result: any) => {
        if (hasReplied(res)) return;

        if (isStreamable(result)) {
            const isAsyncIterable = typeof result[Symbol.asyncIterator] === 'function';
            await streamResult(req, res, result, isAsyncIterable);
            return;
        }

        if (result !== undefined) {
            res.send(result);
        }
    };

    /** One path for sync and async handlers; never rejects. */
    const executeRoute = async (req: FastifyRequest, res: FastifyReply) => {
        trackReply(res);
        let result: unknown;
        try {
            result = await routeFunc.handle(req, res);
        } catch (err) {
            // A handler that replied and then threw: the reply stands, only log the error.
            if (hasReplied(res)) logRouteError(req, err);
            else await handleError(req, res, err);
            return;
        }

        try {
            await finalizeResult(req, res, result);
        } catch (err) {
            await handleError(req, res, err);
        }
    };

    const isSimpleRoute = !hasHooks && !hasMatchers && !(hmrEnabled && isParametric);

    if (isSimpleRoute) {
        return async function (req: FastifyRequest, res: FastifyReply) {
            bindRequestSignal(req, res);
            await executeRoute(req, res);
            // As before: an async handler that resolves without replying gets Fastify's empty
            // 200; a sync one may reply later from a callback, so Fastify keeps waiting.
            return handleIsAsync && !hasReplied(res) ? undefined : res;
        };
    }

    return async function (req: FastifyRequest, res: FastifyReply) {
        bindRequestSignal(req, res);

        if (hmrEnabled && isParametric) {
            const currentPath = req.raw.url.split('?')[0];
            const method = req.method.toLowerCase();
            const specificHandler = state.temporaryRequests[method]?.[currentPath];

            if (specificHandler) {
                return specificHandler(req, res);
            }
        }

        let matched: boolean;
        try {
            matched = await checkMatchers(req);
        } catch (err) {
            await handleError(req, res, err);
            return res;
        }

        if (!matched) {
            return send404(req, res);
        }

        let proceed: boolean;
        try {
            proceed = await runHookChain(hooks, req, res);
        } catch (err) {
            await handleError(req, res, err);
            return res;
        }

        if (proceed) {
            await executeRoute(req, res);
        }

        // Routes with hooks or matchers always waited for a reply (it may come from a callback).
        return res;
    };
}

function send404(req: FastifyRequest, res: FastifyReply) {
    return res.status(404).send({
        message: `Route ${req.method}:${req.url} not found`,
        error: 'Not Found',
        statusCode: 404,
    });
}

function runTemporaryRoute(
    state: RuntimeState,
    req: FastifyRequest,
    res: FastifyReply,
) {
    const vals = state.temporaryRequests[req.method.toLowerCase()];
    const requestPath = req.raw.url.split('?')[0];

    if (!vals) return send404(req, res);

    // Most specific first, like Fastify: static paths, then params, then catch-alls.
    const specificity = (p: string) => (p.includes('*') ? 2 : p.includes(':') ? 1 : 0);
    const ordered = Object.entries(vals).sort(
        ([a], [b]) => specificity(a) - specificity(b) || b.length - a.length,
    );

    for (const [routePath, handler] of ordered) {
        // Fastify's catch-all `*` is `*wildcard` in path-to-regexp; one bad pattern must not
        // break every other request.
        let matched: ReturnType<ReturnType<typeof match>>;
        try {
            matched = match(routePath.replace(/\*$/, '*wildcard'))(requestPath);
        } catch (err) {
            warn(`HMR could not match ${routePath}: ${(err as Error).message}`, 'HMR');
            continue;
        }

        if (!matched) continue;

        const { wildcard, ...params } = matched.params as Record<string, unknown>;
        if (wildcard !== undefined) {
            params['*'] = Array.isArray(wildcard) ? wildcard.join('/') : wildcard;
        }

        (req as any).params = {
            ...(req.params ?? {}),
            ...params,
        };
        return handler(req, res);
    }

    return send404(req, res);
}

function getRegisteredWebSocketsForApp(oweb: Oweb): Set<string> {
    let wsRegistry = oweb._internalKV.get(WS_REGISTRY_KEY) as Set<string> | undefined;

    if (!wsRegistry) {
        wsRegistry = new Set<string>();
        oweb._internalKV.set(WS_REGISTRY_KEY, wsRegistry);
    }

    return wsRegistry;
}

function assignSpecificRoute(oweb: Oweb, route: GeneratedRoute) {
    if (!route?.fn) return;
    const state = getRuntimeState(oweb);

    if (route?.fn?.prototype instanceof WebSocketRoute) {
        const wsInstance = new route.fn() as WebSocketRoute;
        state.websocketRoutes[route.url] = wsInstance;

        const registeredWebSockets = getRegisteredWebSocketsForApp(oweb);

        if (!registeredWebSockets.has(route.url)) {
            registeredWebSockets.add(route.url);

            if (oweb._options.uWebSocketsEnabled && oweb.uServer) {
                const proxy = createWebSocketProxy(oweb, route.url);
                oweb.ws(route.url, proxy, route.fileInfo.hooks);
            } else {
                // Run the folder hooks on the HTTP upgrade request, before the handshake, with
                // the real reply: a hook can answer 401, and no message arrives before the
                // listeners are attached.
                const wsHooks = route.fileInfo.hooks || [];
                const wsOptions: Record<string, unknown> = { websocket: true };
                if (wsHooks.length) {
                    wsOptions.preValidation = async (req: FastifyRequest, reply: FastifyReply) => {
                        let proceed: boolean;
                        try {
                            proceed = await runHookChain(wsHooks, req, reply);
                        } catch (err) {
                            await replyWithError(oweb, req, reply, err);
                            return reply;
                        }
                        // false means a hook replied (possibly still in flight): no upgrade.
                        return proceed ? undefined : reply;
                    };
                }

                oweb.get(route.url, wsOptions, (arg1: any, arg2: any) => {
                    (async () => {
                        let socket: any;
                        let req: any;

                        if (arg1 && arg1.socket) {
                            // @fastify/websocket behavior
                            socket = arg1.socket;
                            req = arg2;
                        } else if (arg1 && arg1.raw && arg1.raw.socket) {
                            // route treated as http or raw request passed
                            // we try to grab the underlying socket though this usually implies handshake failed
                            socket = arg1.raw.socket;
                            req = arg1;
                        } else {
                            // maybe arg1 is the socket?
                            socket = arg1;
                            req = arg2 || {};
                        }

                        // Validation
                        if (!socket || typeof socket.on !== 'function') {
                            error(
                                `Could not find underlying socket for route ${route.url}. Arg1 type: ${typeof arg1}`,
                                'WS',
                            );

                            return;
                        }

                        const adapter = new FastifyWebSocketAdapter(socket, req.raw || req);

                        socket.on('error', (err: Error) => {
                            error(`${route.url}: ${err.message}`, 'WS');
                        });

                        const getHandler = () => state.websocketRoutes[route.url];

                        // A handler that throws or rejects closes the socket (1011) instead of
                        // becoming an unhandled rejection.
                        const safe = (name: string, fn: () => unknown) => {
                            try {
                                Promise.resolve(fn()).catch((err) => {
                                    error(`${route.url} ${name}: ${err?.message ?? err}`, 'WS');
                                    try {
                                        socket.close(1011);
                                    } catch {}
                                });
                            } catch (err: any) {
                                error(`${route.url} ${name}: ${err?.message ?? err}`, 'WS');
                                try {
                                    socket.close(1011);
                                } catch {}
                            }
                        };

                        socket.on('message', (message: any, isBinary: boolean) => {
                            const h = getHandler();
                            if (h?.message)
                                safe('message', () => h.message(adapter, message, isBinary));
                        });

                        socket.on('close', (code: number, reason: Buffer) => {
                            const h = getHandler();
                            adapter.cleanup();
                            if (h?.close) safe('close', () => h.close(adapter, code, reason));
                        });

                        socket.on('ping', (data: any) => {
                            const h = getHandler();
                            if (h?.ping) safe('ping', () => h.ping(adapter, data));
                        });

                        socket.on('pong', (data: any) => {
                            const h = getHandler();
                            if (h?.pong) safe('pong', () => h.pong(adapter, data));
                        });

                        const handler = getHandler();
                        if (handler?.open) {
                            await handler.open(adapter, req);
                        }
                    })().catch((err) => {
                        error(`Internaal Error on ${route.url}: ${err.message}`, 'WS');

                        if (arg1 && arg1.socket) {
                            try {
                                arg1.socket.close(1011);
                            } catch {}
                        }
                    });
                });
            }
        }
        return;
    }

    const routeFunc = new route.fn();
    const routeHandler = inner(oweb, route, routeFunc);

    if (!routeHandler) return;

    const hmrEnabled = !!oweb._internalKV.get('hmr');

    if (hmrEnabled) {
        state.routeFunctions[route.method][route.url] = routeHandler;

        oweb[route.method](
            route.url,
            routeFunc._options || {},
            function (req: FastifyRequest, res: FastifyReply) {
                if (state.routeFunctions[route.method][route.url]) {
                    return state.routeFunctions[route.method][route.url](req, res);
                } else {
                    // if file was present but later renamed at HMR, this will be useful
                    return runTemporaryRoute(state, req, res);
                }
            },
        );

        return;
    }

    oweb[route.method](route.url, routeFunc._options || {}, routeHandler as any);
}

async function loadMatchers(directoryPath: string, state: RuntimeState) {
    const files = readdirSync(directoryPath).filter(
        (f) => ['.js', '.ts'].includes(path.extname(f)) && !f.endsWith('.d.ts'),
    );

    for (const file of files) {
        const filePath = path.join(directoryPath, file);

        const fileName = path.basename(filePath);

        const packageURL = pathToFileURL(path.resolve(filePath)).href;

        const def = await import(packageURL);

        // A matcher file without a default function is a startup error.
        if (typeof def.default !== 'function') {
            throw new Error(`Matcher ${filePath} must export a default function.`);
        }

        state.matcherOverrides[removeExtension(fileName)] = def.default;
    }
}

export const assignRoutes = async (oweb: Oweb, directory: string, matchersDirectory?: string) => {
    resetRuntimeCaches(oweb);
    const state = getRuntimeState(oweb);

    if (matchersDirectory) {
        await loadMatchers(matchersDirectory, state);
    }

    const files = await walk(directory);
    const routes = await generateRoutes(files, undefined, state.compiledRoutes);

    state.routesCache = routes;

    // The dependency scan (Babel parse of every route, a temp dir in cwd) is only needed for HMR.
    // Skipping it otherwise keeps startup working on read-only file systems.
    if (oweb._internalKV.get('hmr')) {
        const loaderSession = await createHMRModuleLoaderSession();
        try {
            await Promise.all(
                routes.map((route) =>
                    refreshRouteDependencies(oweb, state, route, undefined, loaderSession),
                ),
            );
        } finally {
            await disposeHMRModuleLoaderSession(loaderSession);
        }
        watchRouteDependencies(oweb);
    }

    function fallbackHandle(req: FastifyRequest, res: FastifyReply) {
        return runTemporaryRoute(state, req, res);
    }

    if (oweb._internalKV.get('hmr')) {
        for (const element of ['get', 'post', 'put', 'patch', 'delete']) {
            oweb[element]('*', fallbackHandle);
        }
    }

    for (const route of routes) {
        assignSpecificRoute(oweb, route);
    }
};
