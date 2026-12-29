// Seeds the QA database for browser and device runs.
import { seed, EMAIL } from './lib.mjs';

await seed();
console.log(`Seeded: ${Object.values(EMAIL).join(', ')}`);
