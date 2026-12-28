import type { Writable } from 'node:stream';
import { TransportQueue } from './internal.js';
export declare function corkTurn(output: Writable): void;
export declare class FramedQueue extends TransportQueue {
    private readonly decoder;
    read(chunk: Uint8Array, destroy?: () => void): void;
    finish(): void;
    write(output: Writable, document: Uint8Array): Promise<void>;
}
//# sourceMappingURL=framed-transport.d.ts.map