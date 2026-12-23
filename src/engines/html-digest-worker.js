// File-backed worker only. Ranges refer to bytes already written by the parent.
import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';

const { bytes, state, digest, scripts } = workerData;
const hash = createHash('sha256');
parentPort.on('message', range => {
    try {
        if (range) {
            hash.update(bytes.subarray(range[0], range[1]));
            return;
        }
        if (!scripts) hash.update(bytes);
        digest.set(hash.digest());
        Atomics.store(state, 0, 1);
    } catch {
        Atomics.store(state, 0, -1);
    }
    Atomics.notify(state, 0);
    parentPort.close();
});
