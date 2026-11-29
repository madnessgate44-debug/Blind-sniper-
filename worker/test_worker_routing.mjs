import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const workerPath = path.join(__dirname, 'worker.js');
const routesPath = path.join(__dirname, 'coder_routes.js');

const workerSrc = fs.readFileSync(workerPath, 'utf8');
const routesSrc = fs.readFileSync(routesPath, 'utf8');

test('coder_routes.js contains expected coder routes and worker.js handles them', () => {
  const matches = routesSrc.match(/'\/coder\/[a-z_-]+'/g) || [];
  const routes = [...new Set(matches.map(m => m.slice(1, -1)))];

  // Ensure the test is not vacuous
  assert(routes.includes('/coder/claim'), 'Routes should include /coder/claim');
  assert(routes.includes('/coder/result'), 'Routes should include /coder/result');
  assert(routes.includes('/coder/repair'), 'Routes should include /coder/repair');

  for (const route of routes) {
    // Check that worker.js contains url.pathname === route
    const pattern = `url.pathname === '${route}'`;
    assert(
      workerSrc.includes(pattern),
      `worker.js is missing forwarding for route: ${route} (expected to find string: ${pattern})`
    );
  }
});
