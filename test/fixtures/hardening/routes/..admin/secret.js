import { Route } from 'owebjs';
export default class DotDotSecret extends Route {
    handle() {
        return { secret: true };
    }
}
