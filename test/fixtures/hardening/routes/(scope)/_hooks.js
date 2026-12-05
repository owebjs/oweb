import { Hook } from 'owebjs';
export default class Outer extends Hook {
    handle(req, _res, done) {
        req.order = ['outer'];
        done();
    }
}
