import { Route } from 'owebjs';
export default class Panel extends Route {
    handle() {
        return { panel: true };
    }
}
