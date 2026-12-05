import { Route } from 'owebjs';
export default class Forbidden extends Route {
    handle() {
        const err = new Error('not yours');
        err.statusCode = 403;
        throw err;
    }
}
