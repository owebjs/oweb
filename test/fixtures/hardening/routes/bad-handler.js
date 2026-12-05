import { Route } from 'owebjs';
export default class BadHandler extends Route {
    handle() {
        throw new Error('first');
    }
    async handleError() {
        throw new Error('error handler failed too');
    }
}
