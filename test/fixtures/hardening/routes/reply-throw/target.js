import { Route } from 'owebjs';
import { state } from '../../state.js';
export default class Target extends Route {
    handle() {
        state.executed++;
        return { ran: true };
    }
}
