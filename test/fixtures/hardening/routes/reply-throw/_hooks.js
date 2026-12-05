import { Hook } from 'owebjs';
export default class ReplyThenThrow extends Hook {
    async handle(_req, res) {
        res.status(401).send({ error: 'no' });
        throw new Error('late failure db-01');
    }
}
