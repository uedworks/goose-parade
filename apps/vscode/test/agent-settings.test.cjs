const test = require('node:test');
const assert = require('node:assert/strict');
const { agentSettings, activeAgent, saveAgentSettings } = require('../agent-settings.cjs');
const { properties } = require('../package.json').contributes.configuration;

function mockSettings() {
  const values = {};
  const writes = [];
  const config = {
    get: (key) => values[key] ?? properties['goose-parade.' + key].default,
    update: async (key, value, target) => {
      assert.equal(target, 'global');
      writes.push([key, value]);
      values[key] = value;
    },
  };
  const vscode = {
    ConfigurationTarget: { Global: 'global' },
    workspace: { getConfiguration: (section) => {
      assert.equal(section, 'goose-parade');
      return config;
    } },
  };
  return { values, writes, vscode };
}

test('dialog and VS Code offer the same user-scoped providers without activating any extension', async () => {
  const { vscode, writes } = mockSettings();
  const settings = agentSettings(vscode);
  const provider = properties['goose-parade.agentProvider'];
  assert.equal(properties['goose-parade.agentIntegration'].scope, 'application');
  assert.equal(provider.scope, 'application');
  assert.deepEqual(settings.providers, provider.enum.map((id, index) => ({ id, label: provider.enumItemLabels[index] })));
  assert.equal(settings.enabled, false);
  assert.equal(settings.provider, 'codex');
  assert.equal(activeAgent(vscode), undefined);
  await saveAgentSettings(vscode, { enabled: true, provider: 'codex' });
  assert.equal(activeAgent(vscode).extensionId, 'openai.chatgpt');
  await saveAgentSettings(vscode, { enabled: false, provider: 'codex' });
  assert.equal(activeAgent(vscode), undefined);
  assert.deepEqual(writes, [['agentIntegration', true], ['agentIntegration', false]]);
});

test('unknown providers cannot receive requests or change user settings', async () => {
  const { values, vscode, writes } = mockSettings();
  values.agentIntegration = true;
  values.agentProvider = 'unregistered';
  assert.equal(activeAgent(vscode), undefined);
  assert.equal(agentSettings(vscode).enabled, false);
  for (const provider of ['openai.chatgpt', '__proto__', 'unregistered', null, ['codex']]) {
    await assert.rejects(saveAgentSettings(vscode, { enabled: true, provider }));
  }
  await assert.rejects(saveAgentSettings(vscode, { enabled: 'true', provider: 'codex' }));
  assert.deepEqual(writes, []);
  await saveAgentSettings(vscode, { enabled: false, provider: 'codex' });
  assert.deepEqual(writes, [['agentIntegration', false], ['agentProvider', 'codex']]);
});
