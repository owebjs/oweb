import { Route } from 'owebjs';
export default class Leak extends Route {
    handle() {
        throw new Error('password=hunter2');
    }
}
