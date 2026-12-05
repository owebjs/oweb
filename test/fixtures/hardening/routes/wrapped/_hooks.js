import { Hook } from 'owebjs';
// Wraps res.send, as response-logging or header hooks do.
export default class WrapSend extends Hook {
    handle(_req, res, done) {
        const original = res.send;
        res.send = function (payload) {
            this.header('x-wrapped', 'yes');
            return original.call(this, payload);
        };
        done();
    }
}
