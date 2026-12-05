import { Hook } from 'owebjs';
export default class Inner extends Hook {
    handle(req, _res, done) {
        (req.order ??= []).push('inner');
        done();
    }
}
