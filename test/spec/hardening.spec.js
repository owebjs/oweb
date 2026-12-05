// Regression tests for hook loading, the request pipeline, matchers, SSE framing and ChunkUpload.
// They use app.inject(), so they exercise the Fastify runtime.
import path from 'node:path';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import Oweb from '../../dist/index.js';
import { ChunkUpload, ChunkUploadStatus } from '../../dist/plugins/index.js';
import { formatSSE, buildRoutePath, buildRouteURL } from '../../dist/utils/utils.js';
import { walk } from '../../dist/utils/walk.js';
import { reset, state } from '../fixtures/hardening/state.js';

const FIXTURES = path.resolve(process.cwd(), 'test/fixtures');

async function build(name, { matchers = false, hmr = false } = {}) {
    const app = await new Oweb({ logger: false }).setup();
    // An async onSend hook keeps reply.sent false for a moment after res.send(); that window
    // is where a route used to run even though a hook had already replied.
    app.addHook('onSend', async (_req, _reply, payload) => {
        await new Promise((r) => setTimeout(r, 5));
        return payload;
    });
    await app.loadRoutes({
        directory: path.join(FIXTURES, name, 'routes'),
        matchersDirectory: matchers ? path.join(FIXTURES, name, 'matchers') : undefined,
        hmr: { enabled: hmr },
    });
    await app.ready();
    return app;
}

/** Reads a file if it exists, so a test can put it back afterwards. */
async function backup(file) {
    try {
        return await readFile(file);
    } catch {
        return null;
    }
}

async function restore(file, content) {
    if (content === null) await rm(file, { force: true });
    else await writeFile(file, content);
}

describe('hardening', () => {
    let app;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);

    beforeAll(async () => {
        process.on('unhandledRejection', onUnhandled);
        app = await build('hardening', { matchers: true });
    });

    afterAll(async () => {
        process.off('unhandledRejection', onUnhandled);
        await app?.close();
    });

    beforeEach(() => {
        reset();
        unhandled.length = 0;
    });

    describe('hooks', () => {
        it('an async hook that rejects gives a generic 500, no unhandled rejection, route not run', async () => {
            const res = await app.inject('/async-hook/target');
            expect(res.statusCode).toBe(500);
            expect(res.body).not.toContain('db-01');
            expect(state.executed).toBe(0);
            await new Promise((r) => setTimeout(r, 20));
            expect(unhandled).toEqual([]);

            // the process is still serving
            expect((await app.inject('/indexer')).statusCode).toBe(200);
        });

        it('a hook that replies and then calls done() stops the route', async () => {
            const res = await app.inject('/reply-hook/target');
            expect(res.statusCode).toBe(401);
            expect(state.executed).toBe(0);
        });

        it('applies a folder hook to `_`-prefixed files in that folder', async () => {
            const res = await app.inject({ method: 'POST', url: '/admin/_bulk' });
            expect(res.statusCode).toBe(401);
            const ok = await app.inject({
                method: 'POST',
                url: '/admin/_bulk',
                headers: { 'x-admin': 'yes' },
            });
            expect(ok.statusCode).toBe(200);
        });

        it('does not apply admin/_hooks to the sibling folder administrators/', async () => {
            expect((await app.inject('/admin/panel')).statusCode).toBe(401);
            expect((await app.inject('/administrators/list')).statusCode).toBe(200);
        });

        it('runs hooks outermost first inside a (scope) folder', async () => {
            const res = await app.inject('/scope/inner/order');
            expect(res.json()).toEqual({ order: ['outer', 'inner'] });
        });

        it('fails at startup when a hook throws while loading (fail closed)', async () => {
            await expect(build('hardening-bad-hook')).rejects.toThrow(/JWT_SECRET missing/);
        });

        // Guards the path-segment scope check: `..admin` is inside routes/, not above it.
        it('applies a parent hook to a folder whose name starts with ".."', async () => {
            expect((await app.inject('/..admin/secret')).statusCode).toBe(401);
            const ok = await app.inject({ url: '/..admin/secret', headers: { 'x-root': 'yes' } });
            expect(ok.json()).toEqual({ secret: true });
        });

        it('loads _hooks.mjs', async () => {
            expect((await app.inject('/mjs-hook/target')).statusCode).toBe(401);
        });

        it('keeps the reply of a hook that replies and then throws', async () => {
            const res = await app.inject('/reply-throw/target');
            expect(res.statusCode).toBe(401);
            expect(res.json()).toEqual({ error: 'no' });
            expect(state.executed).toBe(0);
            await new Promise((r) => setTimeout(r, 30));
            expect(unhandled).toEqual([]);
        });

        it('fails at startup when a hook has no default export', async () => {
            await expect(build('hardening-no-default')).rejects.toThrow(/default export/);
        });
    });

    describe('matchers', () => {
        it('checks every matcher in a segment', async () => {
            expect((await app.inject('/m/1-2')).json()).toEqual({ a: '1', b: '2' });
            expect((await app.inject('/m/1-x')).statusCode).toBe(404);
        });

        it('checks every matcher in the path and awaits async matchers', async () => {
            expect((await app.inject('/m/7/4')).json()).toEqual({ org: '7', id: '4' });
            expect((await app.inject('/m/7/3')).statusCode).toBe(404);
            expect((await app.inject('/m/x/4')).statusCode).toBe(404);
        });

        // Guards the bracket-based matcher parsing.
        it('accepts matcher names with a hyphen', async () => {
            expect(buildRouteURL('/h/[id=is-even]').matchers).toEqual([
                { paramName: 'id', matcherName: 'is-even' },
            ]);
            expect((await app.inject('/h/4')).json()).toEqual({ id: '4' });
            expect((await app.inject('/h/3')).statusCode).toBe(404);
        });

        it('applies a matcher on a catch-all param', async () => {
            expect((await app.inject('/files/a/b')).json()).toEqual({ rest: 'a/b' });
            expect((await app.inject('/files/a/../../etc')).statusCode).toBe(404);
            expect((await app.inject('/files/a%2F..%2F..%2Fetc')).statusCode).toBe(404);
        });

        it('fails at startup on an unknown matcher', async () => {
            await expect(build('hardening-unknown-matcher')).rejects.toThrow(/matcher "uuid"/);
        });
    });

    describe('responses and errors', () => {
        it('sends an array as JSON, not as an event stream', async () => {
            const res = await app.inject('/array');
            expect(res.headers['content-type']).toContain('application/json');
            expect(res.json()).toEqual([1, 2, 3]);
        });

        it('does not leak 5xx error messages and keeps 4xx status codes', async () => {
            const leak = await app.inject('/leak');
            expect(leak.statusCode).toBe(500);
            expect(leak.body).not.toContain('hunter2');

            const forbidden = await app.inject('/forbidden');
            expect(forbidden.statusCode).toBe(403);
            expect(forbidden.json()).toEqual({
                statusCode: 403,
                error: 'Forbidden',
                message: 'not yours',
            });
        });

        // Guard (passes on d5a6548): the reply tracking must not overwrite a handleError reply.
        it('keeps the status a route handleError sends while an async onSend hook runs', async () => {
            const res = await app.inject('/handled');
            expect(res.statusCode).toBe(409);
            expect(res.json()).toEqual({ source: 'route' });
            await new Promise((r) => setTimeout(r, 20));
            expect(unhandled).toEqual([]);
        });

        it('labels other 5xx codes correctly without leaking the message', async () => {
            const res = await app.inject('/unavailable');
            expect(res.statusCode).toBe(503);
            expect(res.json()).toEqual({
                statusCode: 503,
                error: 'Service Unavailable',
                message: 'Service Unavailable',
            });
        });

        it('logs 5xx errors to the console when the Fastify logger is off', async () => {
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            try {
                await app.inject('/leak');
                expect(log.mock.calls.flat().join(' ')).toContain('hunter2');
            } finally {
                log.mockRestore();
            }
        });

        it('keeps the reply of a route that replies and then throws', async () => {
            const res = await app.inject('/route-reply-throw');
            expect(res.statusCode).toBe(202);
            expect(res.json()).toEqual({ accepted: true });
            await new Promise((r) => setTimeout(r, 30));
            expect(unhandled).toEqual([]);
        });

        it('keeps the reply of a generator route that replies instead of yielding', async () => {
            for (const url of ['/gen-reply', '/gen-reply-yield']) {
                const res = await app.inject(url);
                expect(res.statusCode).toBe(401);
                expect(res.json()).toEqual({ e: 'gen' });
            }
            await new Promise((r) => setTimeout(r, 30));
            expect(unhandled).toEqual([]);
        });

        it('sends once when a route replies and then returns a value', async () => {
            const res = await app.inject('/reply-return');
            expect(res.statusCode).toBe(401);
            expect(res.json()).toEqual({ e: 'r' });
            await new Promise((r) => setTimeout(r, 30));
            expect(unhandled).toEqual([]);
        });

        // Guard: these pass on d5a6548 too; they pin the reply semantics the new reply tracking
        // must keep (a sync handler or error handler may reply later from a callback).
        it('keeps upstream reply semantics for routes without hooks', async () => {
            const simple = await build('hardening-simple');
            try {
                // An async handler that neither replies nor returns gets Fastify's empty 200.
                const silent = await simple.inject('/silent');
                expect(silent.statusCode).toBe(200);
                expect(silent.body).toBe('');

                const deferred = await simple.inject('/deferred');
                expect(deferred.json()).toEqual({ deferred: true });

                const deferredError = await simple.inject('/deferred-error');
                expect(deferredError.statusCode).toBe(409);
                expect(deferredError.json()).toEqual({ deferred: 'error' });
            } finally {
                await simple.close();
            }
        });

        // Guard (passes on d5a6548): hooked routes keep waiting for a deferred reply.
        it('waits for a reply sent from a callback behind a hook', async () => {
            const res = await app.inject('/deferred');
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ deferred: 'hooked' });
        });

        // Guard (passes on d5a6548): narrowing what streams must not drop custom iterables.
        it('streams any async iterable as SSE, not only generators', async () => {
            const res = await app.inject('/iterable');
            expect(res.headers['content-type']).toContain('text/event-stream');
            expect(res.body).toBe('data: one\n\ndata: two\n\n');
        });

        it('keeps the reply of a generator route that replies and then throws', async () => {
            const res = await app.inject('/gen-send-throw');
            expect(res.statusCode).toBe(401);
            expect(res.json()).toEqual({ e: 'gen-throw' });
            await new Promise((r) => setTimeout(r, 30));
            expect(unhandled).toEqual([]);
        });

        // Guard (passes on d5a6548): the reply tracker must not replace a hook's send wrapper.
        it('keeps a res.send wrapper that a hook installs', async () => {
            const res = await app.inject('/wrapped/target');
            expect(res.headers['x-wrapped']).toBe('yes');
            expect(res.json()).toEqual({ ok: true });
        });

        it('keeps 4xx codes from plain objects, `status`, and codes without a name', async () => {
            const plain = await app.inject('/errors/plain-object');
            expect(plain.statusCode).toBe(404);
            expect(plain.json().message).toBe('nope');

            const gone = await app.inject('/errors/status-only');
            expect(gone.statusCode).toBe(410);
            expect(gone.json().error).toBe('Gone');

            const conflict = await app.inject('/errors/status-object');
            expect(conflict.statusCode).toBe(409);
            expect(conflict.json()).toEqual({
                statusCode: 409,
                error: 'Conflict',
                message: 'Conflict',
            });

            const custom = await app.inject('/errors/unregistered');
            expect(custom.statusCode).toBe(499);
            expect(custom.json()).toEqual({
                statusCode: 499,
                error: 'Client Error',
                message: 'client closed',
            });
        });

        it('ends the request when a generator route yields nothing', async () => {
            const res = await app.inject('/empty-stream');
            expect(res.statusCode).toBe(204);
        });

        it('answers 500 when a route error handler itself rejects', async () => {
            const res = await app.inject('/bad-handler');
            expect(res.statusCode).toBe(500);
            await new Promise((r) => setTimeout(r, 20));
            expect(unhandled).toEqual([]);
        });

        it('frames multi-line SSE payloads so they cannot inject events', async () => {
            expect(formatSSE('a\n\nevent: admin\ndata: pwned')).toBe(
                'data: a\ndata: \ndata: event: admin\ndata: data: pwned\n\n',
            );
            const res = await app.inject('/inject');
            expect(res.body).not.toMatch(/^event:/m);
        });
    });

    describe('routing', () => {
        it('serves indexer.js at /indexer, not /er', async () => {
            expect(buildRoutePath(path.posix.parse('/api/indexer.js'))).toBe('/api/indexer');
            expect(buildRoutePath(path.posix.parse('/api/index.post.js'))).toBe('/api.post');
            expect((await app.inject('/indexer')).json()).toEqual({ indexer: true });
        });

        it('serves .ts routes whose name ends in "d" and skips .d.ts files', async () => {
            const files = await walk(path.join(FIXTURES, 'hardening-walk', 'routes'));
            expect(files.map((f) => f.name)).toEqual(['download.ts']);
        });

        it('uses the compiled hook of a _hooks.ts + _hooks.js pair', async () => {
            const [file] = await walk(path.join(FIXTURES, 'hardening-walk', 'routes'));
            expect(file.hooks.map((h) => h.name)).toEqual(['CompiledHook']);
        });

        // Guards the split between route and hook extensions.
        it('does not treat helper modules (.mjs) in the routes tree as routes', async () => {
            expect((await app.inject('/uses-config')).json()).toEqual({ name: 'helper' });
            expect((await app.inject('/helpers/config')).statusCode).toBe(404);
        });

        it('parses several bracket params in one segment', () => {
            expect(buildRouteURL('/m/[a=integer]-[b=integer]').url).toBe('/m/:a-:b');
        });
    });

    describe('runtime', () => {
        it('does not write oweb-env.d.ts in production', async () => {
            const envFile = path.join(process.cwd(), '.env');
            const typings = path.join(process.cwd(), 'oweb-env.d.ts');
            const previous = process.env.NODE_ENV;
            const savedEnv = await backup(envFile);
            const savedTypings = await backup(typings);
            await rm(typings, { force: true });
            await writeFile(envFile, 'SECRET_NAME=x\n');
            process.env.NODE_ENV = 'production';
            try {
                const other = await build('hardening', { matchers: true });
                await other.close();
                await new Promise((r) => setTimeout(r, 50));
                expect(await readdir(process.cwd())).not.toContain('oweb-env.d.ts');
            } finally {
                process.env.NODE_ENV = previous;
                await restore(envFile, savedEnv);
                await restore(typings, savedTypings);
            }
        });

        it('keeps HMR off in production even when it is requested', async () => {
            const previous = process.env.NODE_ENV;
            process.env.NODE_ENV = 'production';
            try {
                const other = await build('hardening', { matchers: true, hmr: true });
                expect(other._internalKV.get('hmr')).toBe(false);
                await other.close();
            } finally {
                process.env.NODE_ENV = previous;
            }
        });
    });
});

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

/** Upgrade request with headers; resolves the outcome instead of throwing. */
function upgrade(url, headers) {
    return new Promise((resolve) => {
        const ws = new WebSocket(url, { headers });
        const timer = setTimeout(() => {
            ws.terminate();
            resolve({ kind: 'timeout' });
        }, 3000);
        ws.once('message', (data) => {
            clearTimeout(timer);
            ws.close();
            resolve({ kind: 'open', message: String(data) });
        });
        ws.once('unexpected-response', (_req, res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => {
                clearTimeout(timer);
                resolve({ kind: 'http', status: res.statusCode, body });
            });
        });
        ws.once('error', () => {});
    });
}

describe.each([
    { name: 'fastify', uWebSocketsEnabled: false },
    { name: 'uwebsockets', uWebSocketsEnabled: true },
])('WebSocket folder hooks ($name)', ({ uWebSocketsEnabled }) => {
    let app;
    let url;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);

    beforeEach(() => {
        unhandled.length = 0;
    });

    beforeAll(async () => {
        process.on('unhandledRejection', onUnhandled);
        app = await new Oweb({ logger: false, uWebSocketsEnabled }).setup();
        // Keeps a hook's reply in flight for a moment (see build()).
        app.addHook('onSend', async (_req, _reply, payload) => {
            await new Promise((r) => setTimeout(r, 20));
            return payload;
        });
        await app.loadRoutes({
            directory: path.join(FIXTURES, 'hardening-ws', 'routes'),
            hmr: { enabled: false },
        });
        const port = await freePort();
        const { err } = await app.start({ host: '127.0.0.1', port });
        if (err) throw err;
        url = `ws://127.0.0.1:${port}/ws/echo`;
    });

    afterAll(async () => {
        process.off('unhandledRejection', onUnhandled);
        await app?.close();
    });

    // Positive control: the hooks must not block a valid upgrade.
    it('lets the upgrade through when the hooks pass', async () => {
        expect(await upgrade(url, {})).toEqual({ kind: 'open', message: 'welcome' });
    });

    it('does not upgrade when a hook replies', async () => {
        const res = await upgrade(url, { 'x-mode': 'deny' });
        expect(res.kind).toBe('http');
        expect(res.status).toBe(401);
        await new Promise((r) => setTimeout(r, 50));
        expect(unhandled).toEqual([]);
    });

    it('answers a generic 500 when an async hook rejects', async () => {
        const res = await upgrade(url, { 'x-mode': 'throw' });
        expect(res.kind).toBe('http');
        expect(res.status).toBe(500);
        expect(res.body).not.toContain('db-01');
        await new Promise((r) => setTimeout(r, 50));
        expect(unhandled).toEqual([]);
    });

    it('keeps a 4xx status and message from a hook error', async () => {
        const res = await upgrade(url, { 'x-mode': 'unauth' });
        expect(res.kind).toBe('http');
        expect(res.status).toBe(401);
        expect(JSON.parse(res.body)).toEqual({
            statusCode: 401,
            error: 'Unauthorized',
            message: 'token expired',
        });
    });
});

describe('ChunkUpload', () => {
    let dir;
    const opts = () => ({ path: dir, maxChunkSize: 10, maxFileSize: 15 });

    beforeAll(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'oweb-chunk-'));
    });

    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('rejects NaN and Infinity chunk numbers', async () => {
        const buffer = Buffer.from('x');
        expect(
            (
                await ChunkUpload(
                    { buffer, fileName: 'a', currentChunk: NaN, totalChunks: 2 },
                    opts(),
                )
            ).status,
        ).toBe(ChunkUploadStatus.InvalidChunk);
        expect(
            (
                await ChunkUpload(
                    { buffer, fileName: 'a', currentChunk: 1, totalChunks: Infinity },
                    opts(),
                )
            ).status,
        ).toBe(ChunkUploadStatus.InvalidChunk);
    });

    it('rejects path traversal in the file name', async () => {
        const buffer = Buffer.from('x');
        for (const fileName of [
            '../evil',
            '..',
            'a/b',
            'a\\b',
            '',
            'a\0b',
            'victim.pdf:stream',
            'NUL',
            'con.txt',
            'trailing.',
            'report.pdf.tmp',
            'report.pdf.tmp.meta',
            'report.pdf.TMP',
            'report.pdf.Tmp.Meta',
            'a'.repeat(250),
        ]) {
            const r = await ChunkUpload(
                { buffer, fileName, currentChunk: 1, totalChunks: 1 },
                opts(),
            );
            expect(r.status).toBe(ChunkUploadStatus.InvalidFileName);
        }
    });

    it('enforces chunk order and maxFileSize on every chunk', async () => {
        const chunk = Buffer.from('12345678');
        expect(
            (
                await ChunkUpload(
                    { buffer: chunk, fileName: 'f', currentChunk: 1, totalChunks: 3 },
                    opts(),
                )
            ).status,
        ).toBe(ChunkUploadStatus.Success);
        // skipping chunk 2
        expect(
            (
                await ChunkUpload(
                    { buffer: chunk, fileName: 'f', currentChunk: 3, totalChunks: 3 },
                    opts(),
                )
            ).status,
        ).toBe(ChunkUploadStatus.InvalidChunk);
        // chunk 2 would make it 16 bytes > 15
        expect(
            (
                await ChunkUpload(
                    { buffer: chunk, fileName: 'f', currentChunk: 2, totalChunks: 3 },
                    opts(),
                )
            ).status,
        ).toBe(ChunkUploadStatus.FileTooLarge);
    });

    it('accepts a repeated chunk only once, even when both arrive together', async () => {
        const part = Buffer.from('abc');
        const first = await ChunkUpload(
            { buffer: part, fileName: 'c', currentChunk: 1, totalChunks: 3 },
            opts(),
        );
        expect(first.status).toBe(ChunkUploadStatus.Success);

        const statuses = (
            await Promise.all([
                ChunkUpload(
                    { buffer: part, fileName: 'c', currentChunk: 2, totalChunks: 3 },
                    opts(),
                ),
                ChunkUpload(
                    { buffer: part, fileName: 'c', currentChunk: 2, totalChunks: 3 },
                    opts(),
                ),
            ])
        ).map((r) => r.status);
        expect(statuses.sort()).toEqual([
            ChunkUploadStatus.InvalidChunk,
            ChunkUploadStatus.Success,
        ]);

        const last = await ChunkUpload(
            { buffer: part, fileName: 'c', currentChunk: 3, totalChunks: 3 },
            opts(),
        );
        expect(last.uploadCompleted).toBe(true);
        expect(await readFile(path.join(dir, 'c'), 'utf8')).toBe('abcabcabc');
    });

    it('does not store a chunk twice when it is retried after a lost meta update', async () => {
        const send = (chunk, text) =>
            ChunkUpload(
                { buffer: Buffer.from(text), fileName: 'r', currentChunk: chunk, totalChunks: 3 },
                opts(),
            );
        expect((await send(1, 'AAA')).status).toBe(ChunkUploadStatus.Success);
        expect((await send(2, 'BBB')).status).toBe(ChunkUploadStatus.Success);
        // The process died after appending chunk 2 but before recording it.
        await writeFile(
            path.join(dir, 'r.tmp.meta'),
            JSON.stringify({ next: 2, totalChunks: 3, size: 3 }),
        );
        expect((await send(2, 'BBB')).status).toBe(ChunkUploadStatus.Success);
        expect((await send(3, 'CCC')).uploadCompleted).toBe(true);
        expect(await readFile(path.join(dir, 'r'), 'utf8')).toBe('AAABBBCCC');
    });

    it('completes an upload and never overwrites an existing file', async () => {
        const part = Buffer.from('hello');
        await ChunkUpload({ buffer: part, fileName: 'g', currentChunk: 1, totalChunks: 2 }, opts());
        const done = await ChunkUpload(
            { buffer: part, fileName: 'g', currentChunk: 2, totalChunks: 2 },
            opts(),
        );
        expect(done).toEqual({ status: ChunkUploadStatus.Success, uploadCompleted: true });
        expect(await readFile(path.join(dir, 'g'), 'utf8')).toBe('hellohello');

        const again = await ChunkUpload(
            { buffer: part, fileName: 'g', currentChunk: 1, totalChunks: 1 },
            opts(),
        );
        expect(again.status).toBe(ChunkUploadStatus.FileExists);
    });
});
