import { Route } from 'owebjs';
export default class Bulk extends Route {
    handle() {
        return { bulk: true };
    }
}
