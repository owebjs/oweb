import { Route } from 'owebjs';
export default class Pair extends Route {
    handle(req) {
        return { a: req.params.a, b: req.params.b };
    }
}
