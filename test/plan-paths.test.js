import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkWritePaths, findWriteConflicts, validatePlan } from '../src/plan/index.js';
import { absolutePathsOverlap, resolveCanonicalWritePath } from '../src/plan/paths.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

function makeWorkspace(temp) {
  const workspace = path.join(temp.home, 'workspace');
  const outside = path.join(temp.home, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  return { workspace, outside };
}

function mustValidate(raw) {
  const withTitles = {
    title: 'Write path check',
    ...raw,
    steps: raw.steps.map((step) => ({ title: `Step ${step.id}`, ...step })),
  };
  const res = validatePlan(withTitles);
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  return res.plan;
}

function tryCreateLink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return { created: true };
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP')) {
      return { created: false, reason: `${error.code}: ${error.message}` };
    }
    throw error;
  }
}

test('checkWritePaths accepts valid workspace-relative write paths and ignores read steps', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const { workspace } = makeWorkspace(temp);
    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'read-any',
          agent: 'antigravity',
          task: 'Read only.',
          access: 'read',
          accept: 'report',
          paths: ['../ignored-for-read'],
        },
        {
          id: 'write-ok',
          agent: 'antigravity',
          task: 'Write valid paths.',
          access: 'write',
          accept: 'review',
          paths: [
            'src',
            'src/new-sub/file.js',
            './src/a/../b.js',
            'src/',
            'docs/說明 file "1".md',
            '.',
          ],
        },
      ],
    });

    assert.deepEqual(checkWritePaths(plan, workspace, { platform: process.platform }), []);
    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('checkWritePaths rejects invalid workspaceRoot', () => {
  const temp = makeTempHome();
  try {
    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'w',
          agent: 'antigravity',
          task: 'Write.',
          access: 'write',
          accept: 'review',
          paths: ['src/a.js'],
        },
      ],
    });

    assert.equal(checkWritePaths(plan, '')[0].code, 'INVALID_WORKSPACE_ROOT');
    assert.equal(
      checkWritePaths(plan, path.join(temp.home, 'does-not-exist'))[0].code,
      'WORKSPACE_UNAVAILABLE',
    );
  } finally {
    temp.cleanup();
  }
});

test('checkWritePaths rejects globs, absolute paths, drive letters, UNC paths, and parent escapes', () => {
  const temp = makeTempHome();
  try {
    const { workspace } = makeWorkspace(temp);
    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'bad-paths',
          agent: 'antigravity',
          task: 'All invalid lexical paths.',
          access: 'write',
          accept: 'review',
          paths: [
            'src/*.js',
            'src/a?.js',
            'src/[ab].js',
            '/etc/passwd',
            '\\Windows\\System32',
            'C:\\temp\\out.txt',
            'C:/temp/out.txt',
            'd:relative.txt',
            '\\\\server\\share\\file.txt',
            '//server/share/file.txt',
            '..',
            '../outside.txt',
            'src/../../outside.txt',
            'src\\..\\..\\outside.txt',
          ],
        },
      ],
    });

    const diags = checkWritePaths(plan, workspace, { platform: process.platform });
    assert.equal(diags.length, 14);
    assert.ok(diags.every((d) => d.stepId === 'bad-paths' && d.field === 'paths'));

    const codes = diags.map((d) => d.code);
    assert.deepEqual(codes, [
      'GLOB_NOT_ALLOWED',
      'GLOB_NOT_ALLOWED',
      'GLOB_NOT_ALLOWED',
      'ABSOLUTE_PATH_NOT_ALLOWED',
      'ABSOLUTE_PATH_NOT_ALLOWED',
      'DRIVE_PATH_NOT_ALLOWED',
      'DRIVE_PATH_NOT_ALLOWED',
      'DRIVE_PATH_NOT_ALLOWED',
      'UNC_PATH_NOT_ALLOWED',
      'UNC_PATH_NOT_ALLOWED',
      'PARENT_ESCAPE',
      'PARENT_ESCAPE',
      'PARENT_ESCAPE',
      'PARENT_ESCAPE',
    ]);
  } finally {
    temp.cleanup();
  }
});

test('checkWritePaths rejects symlink escape, dangling symlink escape, and symlink+dotdot while allowing internal links', (t) => {
  const temp = makeTempHome();
  try {
    const { workspace, outside } = makeWorkspace(temp);
    const escapeLink = path.join(workspace, 'src', 'escape-link');
    const linkType = 'dir';
    const createdEscape = tryCreateLink(outside, escapeLink, linkType);
    if (!createdEscape.created) {
      t.skip(`OS refused to create directory symlink (${createdEscape.reason}).`);
      return;
    }

    const internalTarget = path.join(workspace, 'real-dir');
    fs.mkdirSync(internalTarget, { recursive: true });
    const internalLink = path.join(workspace, 'src', 'internal-link');
    const createdInternal = tryCreateLink(internalTarget, internalLink, linkType);
    assert.equal(createdInternal.created, true);

    const missingOutside = path.join(outside, 'not-yet-created');
    const danglingLink = path.join(workspace, 'src', 'dangling-escape');
    const createdDangling = tryCreateLink(missingOutside, danglingLink, linkType);
    assert.equal(createdDangling.created, true);

    const selfLink = path.join(workspace, 'src', 'self-link');
    const createdSelf = tryCreateLink(workspace, selfLink, linkType);
    assert.equal(createdSelf.created, true);

    const escapePaths = [
      'src/escape-link/new-sub/file.js',
      'src/escape-link/../safe.js',
      'src/dangling-escape/file.js',
      'src/self-link/..',
      'src/self-link/../outside.js',
    ];
    const internalPath = 'src/internal-link/new-sub/file.js';

    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'link-checks',
          agent: 'antigravity',
          task: 'Check links.',
          access: 'write',
          accept: 'review',
          paths: [...escapePaths, internalPath],
        },
      ],
    });

    const diags = checkWritePaths(plan, workspace, { platform: process.platform });
    assert.equal(diags.length, escapePaths.length);
    for (const escapePath of escapePaths) {
      const matches = diags.filter(
        (d) =>
          d.code === 'SYMLINK_ESCAPE' &&
          d.stepId === 'link-checks' &&
          d.field === 'paths' &&
          d.message.includes(`"${escapePath}"`),
      );
      assert.equal(matches.length, 1, `expected SYMLINK_ESCAPE for ${escapePath}`);
    }
    assert.equal(
      diags.some((d) => d.message.includes(`"${internalPath}"`)),
      false,
      `did not expect diagnostic for internal link ${internalPath}`,
    );

    const internalOnlyPlan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'internal-only',
          agent: 'antigravity',
          task: 'Write through internal link.',
          access: 'write',
          accept: 'review',
          paths: [internalPath],
        },
      ],
    });
    assert.deepEqual(checkWritePaths(internalOnlyPlan, workspace, { platform: process.platform }), []);
  } finally {
    temp.cleanup();
  }
});

test('checkWritePaths rejects Windows junction escape and sibling-prefix paths', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows NTFS junction test only runs on win32.');
    return;
  }

  const temp = makeTempHome();
  try {
    const workspace = path.join(temp.home, 'ws');
    const siblingPrefix = path.join(temp.home, 'ws-evil');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(siblingPrefix, { recursive: true });

    const junctionPath = path.join(workspace, 'src', 'junction-out');
    const created = tryCreateLink(siblingPrefix, junctionPath, 'junction');
    if (!created.created) {
      t.skip(`OS refused to create junction (${created.reason}).`);
      return;
    }

    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'junction-step',
          agent: 'antigravity',
          task: 'Test junction escape.',
          access: 'write',
          accept: 'review',
          paths: ['src/junction-out/sub/file.js', 'src/junction-out/../ok.js'],
        },
      ],
    });

    const diags = checkWritePaths(plan, workspace, { platform: 'win32' });
    assert.equal(diags.length, 2);
    assert.ok(diags.every((d) => d.code === 'SYMLINK_ESCAPE'));
  } finally {
    temp.cleanup();
  }
});

test('checkWritePaths respects platform case sensitivity when real path differs only by letter case', (t) => {
  const temp = makeTempHome();
  try {
    const mixedWorkspace = path.join(temp.home, 'MixedCaseWS');
    const upperWorkspace = path.join(temp.home, 'MIXEDCASEWS');
    fs.mkdirSync(path.join(mixedWorkspace, 'src'), { recursive: true });

    if (!fs.existsSync(upperWorkspace)) {
      t.skip('Host filesystem is case-sensitive so MIXEDCASEWS does not alias MixedCaseWS.');
      return;
    }

    const linkPath = path.join(mixedWorkspace, 'src', 'case-alias');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const created = tryCreateLink(upperWorkspace, linkPath, linkType);
    if (!created.created) {
      t.skip(`OS refused to create link (${created.reason}).`);
      return;
    }

    const realMixed = fs.realpathSync(mixedWorkspace);
    const realLink = fs.realpathSync(linkPath);
    if (realMixed === realLink || realMixed.toLowerCase() !== realLink.toLowerCase()) {
      t.skip('Host realpathSync canonicalizes letter case so no case-only difference can be observed.');
      return;
    }

    const plan = mustValidate({
      version: 1,
      steps: [
        {
          id: 'case-check',
          agent: 'antigravity',
          task: 'Verify case sensitivity rules.',
          access: 'write',
          accept: 'review',
          paths: ['src/case-alias/src/file.js'],
        },
      ],
    });

    assert.deepEqual(checkWritePaths(plan, mixedWorkspace, { platform: 'win32' }), []);

    const posixDiags = checkWritePaths(plan, mixedWorkspace, { platform: 'linux' });
    assert.equal(posixDiags.length, 1);
    assert.equal(posixDiags[0].code, 'SYMLINK_ESCAPE');
    assert.equal(posixDiags[0].stepId, 'case-check');
    assert.equal(posixDiags[0].field, 'paths');
  } finally {
    temp.cleanup();
  }
});

test('findWriteConflicts detects equal and parent/child overlaps only for independent write steps', () => {
  const plan = mustValidate({
    version: 1,
    steps: [
      {
        id: 'w1',
        agent: 'antigravity',
        task: 'Write src.',
        access: 'write',
        accept: 'review',
        paths: ['src/', 'src/app'],
      },
      {
        id: 'w2',
        agent: 'antigravity',
        task: 'Write nested and sibling.',
        access: 'write',
        accept: 'review',
        paths: ['src/file.js', 'src/app2'],
      },
      {
        id: 'w3-transitive',
        agent: 'antigravity',
        task: 'Transitively depends on w1.',
        access: 'write',
        accept: 'review',
        dependsOn: ['mid-read'],
        paths: ['src/file.js'],
      },
      {
        id: 'mid-read',
        agent: 'antigravity',
        task: 'Read between w1 and w3.',
        access: 'read',
        accept: 'report',
        dependsOn: ['w1'],
        paths: ['src/'],
      },
      {
        id: 'w4-root',
        agent: 'copilot',
        task: 'Write workspace root independently.',
        access: 'write',
        accept: 'review',
        paths: ['.'],
      },
    ],
  });

  const conflicts = findWriteConflicts(plan, { platform: 'linux' });
  const keys = conflicts.map((c) => `${c.a}|${c.b}|${c.pathA}|${c.pathB}`);

  assert.ok(keys.includes('w1|w2|src/|src/file.js'));
  assert.ok(!keys.includes('w1|w2|src/app|src/app2'), 'sibling prefix must not overlap');
  assert.ok(
    !keys.some((k) => k.startsWith('w1|w3-transitive|')),
    'transitive dependency via mid-read orders w1 before w3-transitive',
  );
  assert.ok(
    keys.includes('w2|w3-transitive|src/file.js|src/file.js'),
    'independent write steps sharing src/file.js must conflict',
  );
  assert.ok(keys.includes('w1|w4-root|src/|.'), 'workspace root overlaps src/');
  assert.ok(keys.includes('w2|w4-root|src/file.js|.'), 'workspace root overlaps src/file.js');
  assert.ok(
    keys.includes('w3-transitive|w4-root|src/file.js|.'),
    'workspace root overlaps w3-transitive path',
  );
});

test('findWriteConflicts respects win32 case-insensitivity and posix case-sensitivity', () => {
  const plan = mustValidate({
    version: 1,
    steps: [
      {
        id: 'a',
        agent: 'antigravity',
        task: 'Write mixed case.',
        access: 'write',
        accept: 'review',
        paths: ['src/App.js', './docs\\Guide'],
      },
      {
        id: 'b',
        agent: 'copilot',
        task: 'Write different case.',
        access: 'write',
        accept: 'review',
        paths: ['SRC/app.js', 'docs/guide/intro.md'],
      },
    ],
  });

  const winConflicts = findWriteConflicts(plan, { platform: 'win32' });
  assert.deepEqual(winConflicts, [
    { a: 'a', b: 'b', pathA: 'src/App.js', pathB: 'SRC/app.js' },
    { a: 'a', b: 'b', pathA: './docs\\Guide', pathB: 'docs/guide/intro.md' },
  ]);

  assert.deepEqual(findWriteConflicts(plan, { platform: 'linux' }), []);
  assert.deepEqual(findWriteConflicts(plan, { platform: 'darwin' }), []);
});

test('absolutePathsOverlap respects boundaries, separators, drives, roots, UNC paths, and case rules', () => {
  assert.equal(
    absolutePathsOverlap('C:\\ws\\sub', 'C:\\ws\\sub2', { caseInsensitive: true, sep: '\\' }),
    false,
  );
  assert.equal(
    absolutePathsOverlap('C:\\ws\\sub', 'C:\\ws\\sub\\a.js', { caseInsensitive: true, sep: '\\' }),
    true,
  );
  assert.equal(
    absolutePathsOverlap('C:/ws/sub/a.js', 'C:\\ws\\SUB\\a.js', { caseInsensitive: true, sep: '\\' }),
    true,
  );
  assert.equal(
    absolutePathsOverlap('C:\\ws\\sub\\a.js', 'C:\\ws\\SUB\\a.js', { caseInsensitive: false, sep: '\\' }),
    false,
  );
  assert.equal(
    absolutePathsOverlap('C:\\ws\\a.js', 'D:\\ws\\a.js', { caseInsensitive: true, sep: '\\' }),
    false,
  );
  assert.equal(
    absolutePathsOverlap('C:\\', 'C:\\ws\\a.js', { caseInsensitive: true, sep: '\\' }),
    true,
  );
  assert.equal(
    absolutePathsOverlap('\\\\server\\share\\a', '\\\\server\\share\\a\\b', { caseInsensitive: true, sep: '\\' }),
    true,
  );
  assert.equal(
    absolutePathsOverlap('\\\\server\\share\\a', '\\\\server\\share\\ab', { caseInsensitive: true, sep: '\\' }),
    false,
  );
  assert.equal(
    absolutePathsOverlap('/ws/a', '/ws/ab', { caseInsensitive: false, sep: '/' }),
    false,
  );
  assert.equal(
    absolutePathsOverlap('/ws/a/', '/ws/a', { caseInsensitive: false, sep: '/' }),
    true,
  );
  assert.equal(
    absolutePathsOverlap('/', '/ws/a', { caseInsensitive: false, sep: '/' }),
    true,
  );
});

test('resolveCanonicalWritePath resolves ancestor real path plus new tail without conflating out-of-root checks', (t) => {
  const temp = makeTempHome();
  try {
    const workspace = path.join(temp.home, 'workspace');
    const nested = path.join(workspace, 'sub', 'inner');
    const outside = path.join(temp.home, 'outside');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(nested, path.join(workspace, 'inner-link'), linkType);
      fs.symlinkSync(outside, path.join(workspace, 'out-link'), linkType);
    } catch (error) {
      if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP')) {
        t.skip(`OS refused symlink/junction creation (${error.code}).`);
        return;
      }
      throw error;
    }

    const viaLink = resolveCanonicalWritePath(workspace, 'inner-link/new-dir/file.js');
    assert.equal(viaLink.ok, true);
    assert.equal(viaLink.resolvedPath, path.join(fs.realpathSync(nested), 'new-dir', 'file.js'));

    const viaDotDot = resolveCanonicalWritePath(workspace, 'inner-link/../new.js');
    assert.equal(viaDotDot.ok, true);
    assert.equal(viaDotDot.resolvedPath, path.join(fs.realpathSync(path.join(workspace, 'sub')), 'new.js'));

    const viaOutLink = resolveCanonicalWritePath(workspace, 'out-link/shared.txt');
    assert.equal(viaOutLink.ok, true);
    assert.equal(viaOutLink.resolvedPath, path.join(fs.realpathSync(outside), 'shared.txt'));

    const invalid = resolveCanonicalWritePath(workspace, '../outside.txt');
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'PARENT_ESCAPE');
  } finally {
    temp.cleanup();
  }
});
