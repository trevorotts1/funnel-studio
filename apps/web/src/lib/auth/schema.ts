import type { z } from 'zod';
import { passSchema } from '../contract/cloud';

// The frozen pass shape of F64's app contract, re-exported so the auth code
// checks passes against exactly that schema.
export { passSchema };
export type Pass = z.infer<typeof passSchema>;
