import { STATUS_CODES } from 'node:http';

export interface ErrorResponse {
    statusCode: number;
    body: { statusCode: number; error: string; message: string };
}

/**
 * The default answer for an error: a 4xx `statusCode` (or `status`) keeps its status and message,
 * anything else becomes a 5xx with a generic body (the message can hold internal details).
 */
export const toErrorResponse = (err: unknown): ErrorResponse => {
    const source = err as { statusCode?: unknown; status?: unknown } | null | undefined;
    const rawCode = source?.statusCode ?? source?.status;
    const code = typeof rawCode === 'number' && Number.isInteger(rawCode) ? rawCode : 500;

    if (code >= 400 && code < 500) {
        const label = STATUS_CODES[code] ?? 'Client Error';
        const raw = (err as { message?: unknown })?.message;
        const message = typeof raw === 'string' && raw !== '' ? raw : label;
        return { statusCode: code, body: { statusCode: code, error: label, message } };
    }

    // Unknown 5xx codes (and anything outside 4xx/5xx) become 500.
    const statusCode = code >= 500 && code < 600 && STATUS_CODES[code] ? code : 500;
    const label = STATUS_CODES[statusCode]!;
    return { statusCode, body: { statusCode, error: label, message: label } };
};
