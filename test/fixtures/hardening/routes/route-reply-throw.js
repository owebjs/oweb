import { Route } from 'owebjs';
export default class RouteReplyThenThrow extends Route {
    handle(_req, res) {
        res.status(202).send({ accepted: true });
        throw new Error('late failure db-01');
    }
}
