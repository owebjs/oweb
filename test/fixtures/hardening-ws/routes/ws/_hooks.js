import { Hook } from 'owebjs';

export default class WsGate extends Hook {
    async handle(req, res, done) {
        const mode = req.headers['x-mode'];
        if (mode === 'deny') {
            res.status(401).send({ error: 'no' });
            return;
        }
        if (mode === 'throw') throw new Error('secret db-01.internal');
        if (mode === 'unauth') throw Object.assign(new Error('token expired'), { statusCode: 401 });
        done();
    }
}
