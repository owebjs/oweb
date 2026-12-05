import { Route } from 'owebjs';
import config from './helpers/config.mjs';
export default class UsesConfig extends Route {
    handle() {
        return config();
    }
}
