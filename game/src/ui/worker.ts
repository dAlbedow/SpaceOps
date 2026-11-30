import { workerMain } from './engine';
workerMain(self as unknown as Parameters<typeof workerMain>[0]);
