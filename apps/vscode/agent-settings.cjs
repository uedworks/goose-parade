// Only providers shipped with the extension may receive a request. Neither the
// Webview nor user settings can specify an extension ID or a command to run.
const agents = new Map([require('./codex.cjs')].map((agent) => [agent.id, agent]));
const providers = Array.from(agents.values(), ({ id, label }) => ({ id, label }));

function agentSettings(vscode) {
  const config = vscode.workspace.getConfiguration('goose-parade');
  const agent = agents.get(config.get('agentProvider'));
  return {
    enabled: Boolean(agent) && config.get('agentIntegration') === true,
    provider: agent?.id,
    providers,
  };
}

function activeAgent(vscode) {
  const config = vscode.workspace.getConfiguration('goose-parade');
  if (config.get('agentIntegration') === true) return agents.get(config.get('agentProvider'));
}

async function saveAgentSettings(vscode, { enabled, provider }) {
  if (typeof enabled !== 'boolean' || !agents.has(provider)) {
    throw new Error('Invalid agent settings');
  }
  const config = vscode.workspace.getConfiguration('goose-parade');
  const update = (key, value) => config.update(key, value, vscode.ConfigurationTarget.Global);
  // Disable first and enable last so a failed save cannot enable the wrong agent.
  if (!enabled && config.get('agentIntegration') !== false) await update('agentIntegration', false);
  if (config.get('agentProvider') !== provider) await update('agentProvider', provider);
  if (enabled && config.get('agentIntegration') !== true) await update('agentIntegration', true);
  const saved = agentSettings(vscode);
  if (saved.enabled !== enabled || saved.provider !== provider) throw new Error('Agent settings not applied');
}

module.exports = { agentSettings, activeAgent, saveAgentSettings };
