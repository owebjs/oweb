import { Route } from 'owebjs';
// Not a generator: any async iterable object streams as SSE, as before.
export default class Iterable extends Route {
    handle() {
        const items = ['one', 'two'];
        return {
            async *[Symbol.asyncIterator]() {
                yield* items;
            },
        };
    }
}
