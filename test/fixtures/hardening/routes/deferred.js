import { Route } from 'owebjs';
// Behind the root hook: a reply from a callback still arrives.
export default class DeferredHooked extends Route {
    handle(_req, res) {
        setTimeout(() => res.send({ deferred: 'hooked' }), 5);
    }
}
