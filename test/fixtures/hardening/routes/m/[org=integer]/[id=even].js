import { Route } from 'owebjs';
export default class Nested extends Route {
    handle(req) {
        return { org: req.params.org, id: req.params.id };
    }
}
