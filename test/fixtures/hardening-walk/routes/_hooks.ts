export default class SourceHook {
    handle(_req: unknown, _res: unknown, done: () => void) {
        done();
    }
}
