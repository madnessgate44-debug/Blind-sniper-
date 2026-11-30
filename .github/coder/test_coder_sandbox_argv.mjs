import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSandboxArgv, validateSandboxArgv, composeDockerArgs } from './coder_sandbox.js';

const SAMPLE_DIGEST = 'registry.example.com/py-runner@sha256:' + 'a'.repeat(64);
const NL = String.fromCharCode(10);

describe('validateSandboxArgv strict tests', () => {
  it('1) accepts argv from buildSandboxArgv for test mode, manifest mode and enumerate mode', () => {
    const treeDir = '/tmp/work';
    const harnessDir = '/tmp/harness';
    const manifestDir = '/tmp/manifest';
    const name = 'bs-test';

    const modes = ['test', 'enumerate'];
    for (const mode of modes) {
      const mDir = mode === 'test' ? manifestDir : undefined;
      const argv = buildSandboxArgv({
        backend: 'docker',
        treeDir,
        harnessDir,
        image: SAMPLE_DIGEST,
        name,
        mode,
        manifestDir: mDir,
      });
      const res = validateSandboxArgv(argv, {
        name,
        treeDir,
        harnessDir,
        manifestDir: mDir,
        image: SAMPLE_DIGEST,
        mode,
      });
      assert.equal(res.ok, true);
    }

    const testManifestArgv = buildSandboxArgv({
      backend: 'docker',
      treeDir,
      harnessDir,
      image: SAMPLE_DIGEST,
      name,
      mode: 'test',
      manifestDir,
    });
    const resManifest = validateSandboxArgv(testManifestArgv, {
      name,
      treeDir,
      harnessDir,
      manifestDir,
      image: SAMPLE_DIGEST,
      mode: 'test',
    });
    assert.equal(resManifest.ok, true);
  });

  it('2) rejects mutated copies of a valid argv', () => {
    const treeDir = '/tmp/work';
    const harnessDir = '/tmp/harness';
    const name = 'bs-test';
    const base = composeDockerArgs({
      name,
      treeDir,
      harnessDir,
      manifestDir: undefined,
      image: SAMPLE_DIGEST,
      mode: 'test',
    });

    const ctx = {
      name,
      treeDir,
      harnessDir,
      manifestDir: undefined,
      image: SAMPLE_DIGEST,
      mode: 'test',
    };

    // inserting '--privileged' before the image
    const a1 = { ...base, args: [...base.args] };
    const imgIdx1 = a1.args.indexOf(SAMPLE_DIGEST);
    a1.args.splice(imgIdx1, 0, '--privileged');
    assert.equal(validateSandboxArgv(a1, ctx).ok, false);

    // replacing the '--network' value 'none' with 'host'
    const a2 = { ...base, args: [...base.args] };
    const netIdx = a2.args.indexOf('none');
    if (netIdx !== -1) a2.args[netIdx] = 'host';
    assert.equal(validateSandboxArgv(a2, ctx).ok, false);

    // removing '--read-only'
    const a3 = { ...base, args: base.args.filter((t) => t !== '--read-only') };
    assert.equal(validateSandboxArgv(a3, ctx).ok, false);

    // inserting '-v','/:/host' before the image
    const a4 = { ...base, args: [...base.args] };
    const imgIdx4 = a4.args.indexOf(SAMPLE_DIGEST);
    a4.args.splice(imgIdx4, 0, '-v', '/:/host');
    assert.equal(validateSandboxArgv(a4, ctx).ok, false);

    // changing a mount to drop ',readonly'
    const a5 = { ...base, args: base.args.map((t) => (t.includes(',readonly') ? t.replace(',readonly', '') : t)) };
    assert.equal(validateSandboxArgv(a5, ctx).ok, false);

    // adding '--env','SECRET=1'
    const a6 = { ...base, args: [...base.args] };
    const imgIdx6 = a6.args.indexOf(SAMPLE_DIGEST);
    a6.args.splice(imgIdx6, 0, '--env', 'SECRET=1');
    assert.equal(validateSandboxArgv(a6, ctx).ok, false);

    // adding '--cap-add','SYS_ADMIN'
    const a7 = { ...base, args: [...base.args] };
    const imgIdx7 = a7.args.indexOf(SAMPLE_DIGEST);
    a7.args.splice(imgIdx7, 0, '--cap-add', 'SYS_ADMIN');
    assert.equal(validateSandboxArgv(a7, ctx).ok, false);

    // changing '--user' value to '0:0'
    const a8 = { ...base, args: [...base.args] };
    const usrIdx = a8.args.indexOf('65534:65534');
    if (usrIdx !== -1) a8.args[usrIdx] = '0:0';
    assert.equal(validateSandboxArgv(a8, ctx).ok, false);

    // appending an extra command token
    const a9 = { ...base, args: [...base.args, 'extra'] };
    assert.equal(validateSandboxArgv(a9, ctx).ok, false);
  });

  it('3) rejects an argv with the two --mount pairs swapped (reordered), ok false', () => {
    const treeDir = '/tmp/work';
    const harnessDir = '/tmp/harness';
    const name = 'bs-test';
    const base = composeDockerArgs({
      name,
      treeDir,
      harnessDir,
      manifestDir: undefined,
      image: SAMPLE_DIGEST,
      mode: 'test',
    });
    const ctx = {
      name,
      treeDir,
      harnessDir,
      manifestDir: undefined,
      image: SAMPLE_DIGEST,
      mode: 'test',
    };

    const m1Idx = base.args.indexOf('type=bind,src=/tmp/work,dst=/work,readonly');
    const m2Idx = base.args.indexOf('type=bind,src=/tmp/harness,dst=/harness,readonly');

    assert.notEqual(m1Idx, -1);
    assert.notEqual(m2Idx, -1);

    const swappedArgs = [...base.args];
    const tmpVal = swappedArgs[m1Idx];
    swappedArgs[m1Idx] = swappedArgs[m2Idx];
    swappedArgs[m2Idx] = tmpVal;

    const aSwapped = { ...base, args: swappedArgs };
    assert.equal(validateSandboxArgv(aSwapped, ctx).ok, false);
  });
});
