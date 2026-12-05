/// <reference lib="webworker" />
// Measures Kansei's data folder off the server's main thread (see `measureInWorker` in storage.ts). The packed
// server includes this file as a second entry point (scripts/build-server.sh).
import { measure, type MeasureRequest } from './storage.ts';

self.onmessage = (event: MessageEvent<MeasureRequest>) => {
  try {
    postMessage({ measurement: measure(event.data) });
  } catch (error) {
    postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
