import { Route } from 'owebjs';
export default class List extends Route {
    handle() {
        return { list: true };
    }
}
