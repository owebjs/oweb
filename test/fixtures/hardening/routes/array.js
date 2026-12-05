import { Route } from 'owebjs';
export default class ArrayRoute extends Route {
    handle() {
        return [1, 2, 3];
    }
}
