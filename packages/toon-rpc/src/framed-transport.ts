import type { Writable } from 'node:stream';
import { TransportQueue, asTransportError } from './internal.js';
import { FrameDecoder, encodeFrame } from './framing.js';

export function corkTurn(output: Writable): void {
  if (output.writableCorked !== 0) return;
  output.cork();
  process.nextTick(() => output.uncork());
}

export class FramedQueue extends TransportQueue {
  private readonly decoder = new FrameDecoder({ maxFrameBytes: this.limits.maxFrameBytes });

  read(chunk: Uint8Array, destroy?: () => void): void {
    try {
      for (const document of this.decoder.push(chunk)) this.push(document);
    } catch (error) {
      this.failWith(asTransportError(error));
      destroy?.();
    }
  }

  finish(): void {
    try {
      if (!this.error) this.decoder.finish();
      this.end();
    } catch (error) {
      this.failWith(asTransportError(error));
    }
  }

  write(output: Writable, document: Uint8Array): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      output.write(encodeFrame(document), (error) => {
        if (error) reject(asTransportError(error));
        else resolve();
      });
    });
  }
}
