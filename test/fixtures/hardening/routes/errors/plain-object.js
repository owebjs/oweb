import { Route } from 'owebjs';
export default class PlainObject extends Route {
    handle() {
        throw { statusCode: 404, message: 'nope' };
    }
}
