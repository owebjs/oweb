import { Route } from 'owebjs';
// A thrown plain object without a message gets the status label as its message.
export default class StatusObject extends Route {
    handle() {
        throw { status: 409 };
    }
}
