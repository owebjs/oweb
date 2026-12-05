import { Route } from 'owebjs';
export default class Hyphenated extends Route {
    handle(req) {
        return { id: req.params.id };
    }
}
