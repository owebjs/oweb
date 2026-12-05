import { Route } from 'owebjs';
export default class ReplyThenReturn extends Route {
    async handle(_req, res) {
        res.status(401).send({ e: 'r' });
        return { other: 1 };
    }
}
