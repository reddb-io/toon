import { TransportQueue, asTransportError } from './internal.js';
import { FrameDecoder, encodeFrame } from './framing.js';
export function corkTurn(output) {
    if (output.writableCorked !== 0)
        return;
    output.cork();
    process.nextTick(() => output.uncork());
}
export class FramedQueue extends TransportQueue {
    decoder = new FrameDecoder({ maxFrameBytes: this.limits.maxFrameBytes });
    read(chunk, destroy) {
        try {
            for (const document of this.decoder.push(chunk))
                this.push(document);
        }
        catch (error) {
            this.failWith(asTransportError(error));
            destroy?.();
        }
    }
    finish() {
        try {
            if (!this.error)
                this.decoder.finish();
            this.end();
        }
        catch (error) {
            this.failWith(asTransportError(error));
        }
    }
    write(output, document) {
        return new Promise((resolve, reject) => {
            output.write(encodeFrame(document), (error) => {
                if (error)
                    reject(asTransportError(error));
                else
                    resolve();
            });
        });
    }
}
//# sourceMappingURL=framed-transport.js.map