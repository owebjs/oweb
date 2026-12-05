import { Route } from 'owebjs';
export default class EmptyStream extends Route {
    async *handle() {}
}
