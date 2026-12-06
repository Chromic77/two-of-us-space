// 把项目组装成 CloudBase「HTTP 云函数」代码包：build/httpfn
// - HTTP 云函数由平台执行 scf_bootstrap 启动真实 HTTP server，端口固定 9000
// - app_key 只从环境变量读取并写进 build 目录的 cloudbaserc.json，不进入源码仓库
import { cp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'build', 'httpfn');
const functionName = 'zhihuOAuth';

const appKey = process.env.ZHIHU_OAUTH_APP_KEY;
if (!appKey) {
  console.error('缺少 ZHIHU_OAUTH_APP_KEY 环境变量');
  process.exit(1);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

for (const entry of ['server.mjs', 'lib', 'public', 'package.json']) {
  await cp(path.join(root, entry), path.join(outDir, entry), { recursive: true });
}

const config = JSON.parse(await readFile(path.join(root, 'hackathon.config.json'), 'utf8'));
config.port = 9000;
config.host = '0.0.0.0';
await writeFile(path.join(outDir, 'hackathon.config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');

// 必须无扩展名、LF 换行、带执行位
const bootstrap = path.join(outDir, 'scf_bootstrap');
await writeFile(bootstrap, '#!/bin/bash\nnode server.mjs\n', 'utf8');
await chmod(bootstrap, 0o755);

await writeFile(
  path.join(outDir, 'cloudbaserc.json'),
  `${JSON.stringify({
    envId: 'puzzled-butterfly-d3dad722655f46',
    functionRoot: '.',
    functions: [
      {
        name: functionName,
        timeout: 20,
        memorySize: 512,
        runtime: 'Nodejs18.15',
        envVariables: { PORT: '9000', ZHIHU_OAUTH_APP_KEY: appKey },
      },
    ],
  }, null, 2)}\n`,
  'utf8',
);

console.log(JSON.stringify({ ok: true, outDir, functionName, files: ['server.mjs', 'lib', 'public', 'package.json', 'hackathon.config.json', 'scf_bootstrap', 'cloudbaserc.json'] }));
