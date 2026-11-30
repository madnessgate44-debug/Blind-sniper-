import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const NL = String.fromCharCode(10);
const __dirname = path.dirname(new URL(import.meta.url).pathname);
const exitFlushUrl = pathToFileURL(path.join(__dirname, 'exit_flush.mjs')).href;

describe('exitAfterFlush output flushing', () => {
  it('delivers 400k+ bytes and END_MARKER to slow reader and exits 3', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-exit-flush-'));
    const childScript = path.join(tmpDir, 'child.mjs');
    const codeLines = [
      'import { exitAfterFlush } from ' + JSON.stringify(exitFlushUrl) + ';',
      'const NL = String.fromCharCode(10);',
      'const CHUNK = "x".repeat(100000) + NL;',
      'const LAST = "END_MARKER" + NL;',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(LAST);',
      'exitAfterFlush(3);'
    ];
    fs.writeFileSync(childScript, codeLines.join(NL) + NL, 'utf8');

    const child = spawn(process.execPath, [childScript], {
      stdio: ['ignore', 'pipe', 'inherit']
    });

    const chunks = [];
    child.stdout.pause();
    setTimeout(() => {
      child.stdout.resume();
    }, 300);

    child.stdout.on('data', (d) => {
      chunks.push(d);
    });

    const exitCode = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
    });

    const fullBuf = Buffer.concat(chunks);
    const chunkStr = 'x'.repeat(100000) + NL;
    const lastStr = 'END_MARKER' + NL;
    const expected = 4 * chunkStr.length + lastStr.length;

    assert.equal(exitCode, 3);
    assert.equal(fullBuf.length, expected);
    assert.equal(fullBuf.toString('utf8').slice(-lastStr.length), lastStr);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exits 0 on tiny write and data arrives', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-exit-flush-'));
    const childScript = path.join(tmpDir, 'child_tiny.mjs');
    const codeLines = [
      'import { exitAfterFlush } from ' + JSON.stringify(exitFlushUrl) + ';',
      'const NL = String.fromCharCode(10);',
      'process.stdout.write("tiny" + NL);',
      'exitAfterFlush(0);'
    ];
    fs.writeFileSync(childScript, codeLines.join(NL) + NL, 'utf8');

    const child = spawn(process.execPath, [childScript], {
      stdio: ['ignore', 'pipe', 'inherit']
    });

    const chunks = [];
    child.stdout.on('data', (d) => {
      chunks.push(d);
    });

    const exitCode = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
    });

    const fullBuf = Buffer.concat(chunks);
    assert.equal(exitCode, 0);
    assert.equal(fullBuf.toString('utf8'), 'tiny' + NL);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('negative control: plain process.exit(3) loses or truncates output with slow reader', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-exit-flush-'));
    const childScript = path.join(tmpDir, 'child_neg.mjs');
    const codeLines = [
      'import { exitAfterFlush } from ' + JSON.stringify(exitFlushUrl) + ';',
      'const NL = String.fromCharCode(10);',
      'const CHUNK = "x".repeat(100000) + NL;',
      'const LAST = "END_MARKER" + NL;',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(CHUNK);',
      'process.stdout.write(LAST);',
      'if (process.env.USE_PLAIN_EXIT === "1") {',
      '  process.exit(3);',
      '} else {',
      '  exitAfterFlush(3);',
      '}'
    ];
    fs.writeFileSync(childScript, codeLines.join(NL) + NL, 'utf8');

    const child = spawn(process.execPath, [childScript], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, USE_PLAIN_EXIT: '1' }
    });

    const chunks = [];
    child.stdout.pause();
    setTimeout(() => {
      child.stdout.resume();
    }, 300);

    child.stdout.on('data', (d) => {
      chunks.push(d);
    });

    const exitCode = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
    });

    const fullBuf = Buffer.concat(chunks);
    const chunkStr = 'x'.repeat(100000) + NL;
    const lastStr = 'END_MARKER' + NL;
    const expected = 4 * chunkStr.length + lastStr.length;

    assert.equal(exitCode, 3);
    assert.ok(fullBuf.length < expected);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
