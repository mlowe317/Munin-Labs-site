import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/app.js';

const app = createApp();
export default app;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3100);
  app.listen(port, () => console.log(`Runa listening on http://localhost:${port}`));
}
