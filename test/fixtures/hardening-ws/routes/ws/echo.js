import { WebSocketRoute } from 'owebjs';

export default class Echo extends WebSocketRoute {
    open(ws) {
        ws.send('welcome');
    }

    message(ws, message, isBinary) {
        ws.send(message, isBinary);
    }
}
