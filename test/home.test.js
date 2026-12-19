import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveHome } from '../src/state/home.js';
import { makeTempHome, snapshotRepo } from './helpers/index.js';

test('resolveHome covers all four branches on Windows without filesystem writes', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const homedir = 'C:\\Users\\測試者';

    // 1. ORCA_WORKFLOW_HOME override is used as-is (no extra segment)
    const override = 'D:\\custom state\\我的目錄';
    assert.equal(
      resolveHome(
        {
          ORCA_WORKFLOW_HOME: override,
          LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
          XDG_STATE_HOME: '/ignored/xdg',
        },
        'win32',
        homedir,
      ),
      override,
    );

    // 2. LOCALAPPDATA branch appends orca-workflow
    assert.equal(
      resolveHome(
        {
          LOCALAPPDATA: 'C:\\Users\\測試者\\AppData\\Local',
          XDG_STATE_HOME: '/ignored/xdg',
        },
        'win32',
        homedir,
      ),
      'C:\\Users\\測試者\\AppData\\Local\\orca-workflow',
    );

    // 3. XDG_STATE_HOME is ignored on Windows and falls back to homedir
    assert.equal(
      resolveHome(
        {
          LOCALAPPDATA: '   ',
          XDG_STATE_HOME: '/should/be/ignored',
        },
        'win32',
        homedir,
      ),
      'C:\\Users\\測試者\\.local\\state\\orca-workflow',
    );

    // 4. Neither set falls back to homedir/.local/state/orca-workflow
    assert.equal(
      resolveHome({}, 'win32', homedir),
      'C:\\Users\\測試者\\.local\\state\\orca-workflow',
    );

    // Pure function: does not create a subdirectory inside temp home
    const nonExistentOverride = path.join(temp.home, 'never-created');
    assert.equal(
      resolveHome({ ORCA_WORKFLOW_HOME: nonExistentOverride }, 'win32', homedir),
      nonExistentOverride,
    );
    assert.equal(fs.existsSync(nonExistentOverride), false);

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});

test('resolveHome covers all four branches on Linux without filesystem writes', () => {
  const temp = makeTempHome();
  const before = snapshotRepo();
  try {
    const homedir = '/home/測試者';

    // 1. ORCA_WORKFLOW_HOME override is used as-is (no extra segment)
    const override = '/var/tmp/my custom/state';
    assert.equal(
      resolveHome(
        {
          ORCA_WORKFLOW_HOME: override,
          XDG_STATE_HOME: '/home/test/.state',
          LOCALAPPDATA: 'C:\\ignored',
        },
        'linux',
        homedir,
      ),
      override,
    );

    // 2. LOCALAPPDATA is ignored on Linux and falls back to homedir
    assert.equal(
      resolveHome(
        {
          LOCALAPPDATA: 'C:\\Users\\should-be-ignored\\AppData\\Local',
        },
        'linux',
        homedir,
      ),
      '/home/測試者/.local/state/orca-workflow',
    );

    // 3. XDG_STATE_HOME branch appends orca-workflow
    assert.equal(
      resolveHome(
        {
          XDG_STATE_HOME: '/home/測試者/custom-state',
          LOCALAPPDATA: 'C:\\ignored',
        },
        'linux',
        homedir,
      ),
      '/home/測試者/custom-state/orca-workflow',
    );

    // 4. Neither set falls back to homedir/.local/state/orca-workflow
    assert.equal(
      resolveHome({ XDG_STATE_HOME: '' }, 'linux', homedir),
      '/home/測試者/.local/state/orca-workflow',
    );

    assert.deepEqual(snapshotRepo(), before);
  } finally {
    temp.cleanup();
  }
});
