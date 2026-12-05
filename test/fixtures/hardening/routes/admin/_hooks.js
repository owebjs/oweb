import { Hook } from 'owebjs';

export default class AdminAuth extends Hook {
    handle(req, res, done) {
        if (req.headers['x-admin'] !== 'yes') return res.status(401).send({ error: 'no' });
        done();
    }
}
