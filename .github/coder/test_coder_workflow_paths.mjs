import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NL = String.fromCharCode(10);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('coder workflow paths verification', () => {
  it('blind-sniper-coder-flow-proof.yml contains exact coder path trigger', () => {
    const targetPath = path.join(__dirname, '..', 'workflows', 'blind-sniper-coder-flow-proof.yml');
    const content = fs.readFileSync(targetPath, 'utf8');
    const lines = content.split(NL);
    const found = lines.some(line => line.trim() === '- \'.github/coder/**\'');
    assert.ok(found, 'Expected workflow to contain exact line \'- \'.github/coder/**\'\'');
  });

  it('blind-sniper-coder-proof.yml contains exact coder path trigger', () => {
    const targetPath = path.join(__dirname, '..', 'workflows', 'blind-sniper-coder-proof.yml');
    const content = fs.readFileSync(targetPath, 'utf8');
    const lines = content.split(NL);
    const found = lines.some(line => line.trim() === '- \'.github/coder/**\'');
    assert.ok(found, 'Expected workflow to contain exact line \'- \'.github/coder/**\'\'');
  });
});
