import { Route } from 'owebjs';
export default class Order extends Route {
    handle(req) {
        return { order: req.order };
    }
}
