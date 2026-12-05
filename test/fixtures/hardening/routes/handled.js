import { Route } from 'owebjs';
export default class Handled extends Route {
    handle() {
        throw new Error('conflict');
    }
    async handleError(_req, res) {
        await new Promise((r) => setTimeout(r, 5));
        res.status(409).send({ source: 'route' });
    }
}
