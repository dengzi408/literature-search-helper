import { createHandler } from './handler.mjs';
import { storage } from './_qoder/storage.mjs';

const handler = createHandler({ storage }) as (request: Request) => Promise<Response>;

Deno.serve(handler);
