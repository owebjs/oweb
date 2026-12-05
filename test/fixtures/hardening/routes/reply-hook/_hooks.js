import { Hook } from 'owebjs';
export default class ReplyThenDone extends Hook {
    async handle(_req, res, done) {
        await new Promise((r) => setTimeout(r, 5));
        res.status(401).send({ error: 'denied' });
        done();
    }
}
