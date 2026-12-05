import { Route } from 'owebjs';
// A sync handler that replies later from a callback; Fastify must keep waiting.
export default class Deferred extends Route {
    handle(_req, res) {
        setImmediate(() => res.send({ deferred: true }));
    }
}
