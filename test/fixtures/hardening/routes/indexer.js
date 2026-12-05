import { Route } from 'owebjs';
export default class Indexer extends Route {
    handle() {
        return { indexer: true };
    }
}
