import { Route } from 'owebjs';
export default class Files extends Route {
    handle(req) {
        return { rest: req.params['*'] };
    }
}
