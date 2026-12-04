/* 冒烟：确认 python main.py --rpc 能被 RpcClient 拉起并握手（NARNAT_HOME 隔离）。
   只发 initialize，跑一次 LLM 都不调。 */
'use strict';
const path = require('path');
const { RpcClient } = require('../../vscode-extension/src/rpc-client');

const REPO = path.resolve(__dirname, '..', '..');
const HOME = path.join(REPO, '_audit', 'p05', 'tmp-home');
process.env.NARNAT_HOME = HOME;

const client = new RpcClient({
  command: 'python',
  args: ['main.py', '--rpc'],
  cwd: REPO,
  timeout: 120000,
  onLog: (line) => console.log('[log] ' + line)
});
client.start();
client.on('*', (m) => {
  console.log('[event] ' + m.method + ' ' + JSON.stringify(m.params || {}).slice(0, 200));
});

(async () => {
  const init = await client.request('initialize', {});
  console.log('INIT ok, version=' + init.version + ' current=' +
    JSON.stringify(init.session && init.session.current) +
    ' messages=' + (init.session && init.session.messages ? init.session.messages.length : '?'));
  const list = await client.request('session/list', {});
  console.log('session/list groups=' + (list.groups || []).length);
  await client.dispose();
  process.exit(0);
})().catch((e) => {
  console.error('FAILED: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
