import { Hook } from 'owebjs';
export default class MjsGate extends Hook {
    handle(_req, res) {
        return res.status(401).send({ error: 'mjs' });
    }
}
