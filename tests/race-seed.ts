/** Seed a single pending task in the workspace DB; prints its id as JSON. */
import { createTask } from '../src/core/tasks.js';
const t = createTask({ title: 'race-target', description: '', tags: [] });
console.log(JSON.stringify({ id: t.id }));
