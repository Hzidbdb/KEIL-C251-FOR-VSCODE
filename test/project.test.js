const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const parser = require('../project-parser');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c251-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'board.uvproj');
  function writeTargets(names) {
    const targets = names.map(name => '<Target><TargetName>' + name + '</TargetName>' +
      '<Target251><C251><Define>BOARD=1</Define></C251></Target251>' +
      '<Groups><Group><Files><File><FileName>main.c</FileName></File></Files></Group></Groups></Target>');
    fs.writeFileSync(file, '<Project><Targets>' + targets.join('') + '</Targets></Project>');
  }
  writeTargets(['Debug', 'Release']);
  return { dir, file, writeTargets, config: path.join(dir, '.vscode', 'c_cpp_properties.json') };
}

// Exercise the actual command handlers without loading VS Code or launching UV4.
function activate(dir) {
  const commands = {};
  const warnings = [];
  let tree;
  const vscode = {
    TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    EventEmitter: class { fire() {} },
    ThemeColor: class {}, ThemeIcon: class {}, RelativePattern: class {},
    Uri: { file: x => x },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: dir } }],
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {} })
    },
    commands: { registerCommand: (name, fn) => { commands[name] = fn; } },
    window: {
      registerTreeDataProvider: (_, provider) => { tree = provider; },
      showWarningMessage: text => warnings.push(text),
      showQuickPick: items => items[items.length - 1]
    }
  };
  const extension = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8'), {
    module: extension,
    require: id => id === 'vscode' ? vscode : id === './project-parser' ? parser : require(id)
  });
  extension.exports.activate({ subscriptions: [] });
  return { tree, commands, warnings };
}

test('leave JSONC, incomplete files and unexpected schemas byte-for-byte intact', t => {
  const { dir, config } = workspace(t);
  fs.mkdirSync(path.dirname(config));
  for (const original of ['{ // notes\n"configurations":[]}', '{"configurations":', '{}', 'null']) {
    fs.writeFileSync(config, original);
    const { warnings, tree } = activate(dir);
    assert.equal(warnings.length, 1);
    assert.equal(tree.projects.length, 1);
    assert.equal(fs.readFileSync(config, 'utf8'), original);
  }
});

test('merge targets into BOM-prefixed JSON and skip unchanged refreshes', t => {
  const { dir, config } = workspace(t);
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, '\uFEFF{"configurations":[{"name":"Other"},{"name":"C251: Debug","cStandard":"c99","intelliSenseMode":"windows-gcc-x64"}]}');
  const { commands, warnings } = activate(dir);
  assert.equal(warnings.length, 0);
  const text = fs.readFileSync(config, 'utf8');
  assert.equal(text[0], '\uFEFF');
  const { configurations } = JSON.parse(text.slice(1));
  assert.deepEqual(configurations.map(item => item.name), ['Other', 'C251: Debug', 'C251: Release']);
  assert.equal(configurations[1].cStandard, 'c99');
  assert.equal(configurations[1].intelliSenseMode, 'windows-gcc-x64');
  assert.ok(configurations[2].defines.includes('BOARD=1'));
  fs.utimesSync(config, 1, 1);
  const timestamp = fs.statSync(config).mtimeMs;
  commands['c251.refresh']();
  assert.equal(fs.statSync(config).mtimeMs, timestamp);
});

test('keep per-project defines for targets sharing a directory and name', t => {
  const { dir, file, config } = workspace(t);
  const second = fs.readFileSync(file, 'utf8').replaceAll('BOARD=1', 'BOARD=2');
  fs.writeFileSync(path.join(dir, 'second.uvproj'), second);
  const { commands } = activate(dir);
  const read = () => JSON.parse(fs.readFileSync(config, 'utf8')).configurations;
  const configs = read();
  assert.equal(configs.length, 4);
  for (const [fileName, macro] of [['board', 'BOARD=1'], ['second', 'BOARD=2']]) {
    const entry = configs.find(item => item.name === 'C251: Debug [' + fileName + '.uvproj]');
    assert.deepEqual(entry.defines.filter(x => x.startsWith('BOARD=')), [macro]);
  }
  commands['c251.refresh']();
  assert.deepEqual(read(), configs);
});

test('keep the selected target across a reorder and scope project button to its own targets', async t => {
  const { dir, file, writeTargets } = workspace(t);
  fs.copyFileSync(file, path.join(dir, 'second.uvproj'));
  const { tree, commands } = activate(dir);
  await commands['c251.selectTarget'](tree.getChildren()[0]);
  assert.equal(tree.project.activeTargetIndex, 1);
  writeTargets(['Release', 'Debug']);
  commands['c251.refresh']();
  assert.equal(tree.project.targets[tree.project.activeTargetIndex].name, 'Release');
});

test('stop a header cycle, deduplicate includes and retain shared dependencies', t => {
  const { dir } = workspace(t);
  fs.writeFileSync(path.join(dir, 'main.c'), '#include "a.h"\n#include "b.h"\n#include "a.h"');
  fs.writeFileSync(path.join(dir, 'a.h'), '#include "b.h"');
  fs.writeFileSync(path.join(dir, 'b.h'), '#include "a.h"');
  const { tree } = activate(dir);
  const first = item => tree.getChildren(item)[0];
  const source = first(first(first(first())));
  const headers = tree.getChildren(source);
  assert.equal(headers.length, 2);
  assert.equal(first(headers[0]).label, 'b.h');
  assert.equal(first(headers[1]).label, 'a.h');
  assert.equal(tree.getChildren(first(headers[0])).length, 0);
});

test('incomplete project does not create a synthetic build target or write config', t => {
  const { dir, file, config } = workspace(t);
  fs.writeFileSync(file, '<Project><Targets><Target>');
  const { tree, warnings } = activate(dir);
  assert.equal(tree.projects.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(fs.existsSync(config), false);
});
