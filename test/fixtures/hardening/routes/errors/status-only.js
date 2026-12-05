import { Route } from 'owebjs';
export default class StatusOnly extends Route {
    handle() {
        throw Object.assign(new Error('gone away'), { status: 410 });
    }
}
