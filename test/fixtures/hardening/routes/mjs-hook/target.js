import { Route } from 'owebjs';
export default class Target extends Route {
    handle() {
        return { ran: true };
    }
}
