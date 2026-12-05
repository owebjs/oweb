import { Route } from 'owebjs';
export default class GeneratorReplyThenYield extends Route {
    async *handle(_req, res) {
        res.status(401).send({ e: 'gen' });
        yield 'x';
    }
}
