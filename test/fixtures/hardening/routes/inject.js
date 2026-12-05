import { Route } from 'owebjs';
export default class Inject extends Route {
    async *handle() {
        yield 'a\n\nevent: admin\ndata: pwned';
    }
}
