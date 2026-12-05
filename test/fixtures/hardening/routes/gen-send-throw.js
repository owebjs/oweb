import { Route } from 'owebjs';
export default class GeneratorSendThenThrow extends Route {
    async *handle(_req, res) {
        res.status(401).send({ e: 'gen-throw' });
        throw new Error('late generator failure db-01');
    }
}
