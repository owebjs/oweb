import { Hook } from 'owebjs';
export default class AsyncReject extends Hook {
    async handle() {
        throw new Error('secret database host db-01.internal');
    }
}
