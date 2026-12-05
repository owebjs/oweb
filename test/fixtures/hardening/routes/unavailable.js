import { Route } from 'owebjs';
export default class Unavailable extends Route {
    handle() {
        const err = new Error('maintenance window db-01');
        err.statusCode = 503;
        throw err;
    }
}
