import { Route } from 'owebjs';
export default class GeneratorReply extends Route {
    async *handle(_req, res) {
        res.status(401).send({ e: 'gen' });
    }
}
