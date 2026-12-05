import { Hook } from 'owebjs';

// Root hook: only lets requests with x-root through, except for routes that opt out by path.
export default class RootGate extends Hook {
    handle(req, res, done) {
        if (req.url.startsWith('/..admin') && req.headers['x-root'] !== 'yes') {
            return res.status(401).send({ error: 'root' });
        }
        done();
    }
}
