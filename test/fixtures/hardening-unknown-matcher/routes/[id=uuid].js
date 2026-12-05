import { Route } from 'owebjs';
export default class ById extends Route {
    handle(req) {
        return { id: req.params.id };
    }
}
