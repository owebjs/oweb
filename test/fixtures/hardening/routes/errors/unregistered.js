import { Route } from 'owebjs';
export default class Unregistered extends Route {
    handle() {
        throw Object.assign(new Error('client closed'), { statusCode: 499 });
    }
}
