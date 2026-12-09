import { Router } from 'express';
import * as threads from '../controllers/thread.controller.js';
import { requireAuth } from '../middleware/require-auth.js';
import { validate } from '../middleware/validate.js';
import { bucketCountsQuery, digestQuery, listThreadsQuery, threadBatchBody } from '../schemas/thread.schema.js';

export const threadRouter = Router();

threadRouter.use(requireAuth);

threadRouter.get('/', validate({ query: listThreadsQuery }), threads.list);
// Before /:id, which would take "buckets" for an id.
threadRouter.get('/buckets', validate({ query: bucketCountsQuery }), threads.buckets);
threadRouter.get('/:id', threads.show);
threadRouter.get('/:id/digest', validate({ query: digestQuery }), threads.digest);
threadRouter.get('/:id/commitments', validate({ query: digestQuery }), threads.commitments);
threadRouter.post('/batch', validate({ body: threadBatchBody }), threads.batch);
