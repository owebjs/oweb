import { Route } from 'owebjs';
// An error handler that replies later from a callback.
export default class DeferredError extends Route {
    handle() {
        throw new Error('conflict');
    }
    handleError(_req, res) {
        setTimeout(() => res.status(409).send({ deferred: 'error' }), 5);
    }
}
