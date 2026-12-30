import 'dotenv/config';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function printUsage(): void {
  console.log(`用法: npm run gateway:00 -- [选项]

从 .env 读取本地模型与推理引擎配置，启动标准 OpenAI 兼容的 mlx_lm.server。

环境变量（均可被同名 CLI 参数覆盖）:
  LOCAL_MODEL_PATH               本地 MLX 模型目录或 Hugging Face 仓库 ID（必填）
  LOCAL_MLX_PYTHON               安装了 mlx-lm 的 Python 路径（默认 python3）
  LOCAL_ENGINE_HOST              监听地址（默认 127.0.0.1）
  LOCAL_ENGINE_PORT              监听端口（默认 8080）
  LOCAL_ENGINE_PROMPT_CACHE_SIZE Prefix KV Cache 槽位数（默认 4）

选项:
  --model <path_or_repo>         覆盖 LOCAL_MODEL_PATH
  --python <bin>                 覆盖 LOCAL_MLX_PYTHON
  --host <host>                  覆盖 LOCAL_ENGINE_HOST
  --port <port>                  覆盖 LOCAL_ENGINE_PORT
  --prompt-cache-size <n>        覆盖 LOCAL_ENGINE_PROMPT_CACHE_SIZE
  -h, --help                     显示帮助信息`);
}

function parseArgs(argv: string[]): {
  help: boolean;
  model?: string;
  python?: string;
  host?: string;
  port?: string;
  promptCacheSize?: string;
  extraArgs: string[];
} {
  const out: {
    help: boolean;
    model?: string;
    python?: string;
    host?: string;
    port?: string;
    promptCacheSize?: string;
    extraArgs: string[];
  } = { help: false, extraArgs: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      return out;
    }
    const next = argv[i + 1];
    if (arg === '--model' && next) {
      out.model = next;
      i += 1;
    } else if (arg === '--python' && next) {
      out.python = next;
      i += 1;
    } else if (arg === '--host' && next) {
      out.host = next;
      i += 1;
    } else if (arg === '--port' && next) {
      out.port = next;
      i += 1;
    } else if (arg === '--prompt-cache-size' && next) {
      out.promptCacheSize = next;
      i += 1;
    } else {
      out.extraArgs.push(arg);
    }
  }
  return out;
}

function main(): void {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    process.exit(0);
  }

  const modelPath = (cli.model ?? process.env.LOCAL_MODEL_PATH ?? '').trim();
  const pythonBin = (cli.python ?? process.env.LOCAL_MLX_PYTHON ?? 'python3').trim();
  const host = (cli.host ?? process.env.LOCAL_ENGINE_HOST ?? '127.0.0.1').trim();
  const portRaw = (cli.port ?? process.env.LOCAL_ENGINE_PORT ?? '8080').trim();
  const cacheSizeRaw = (
    cli.promptCacheSize ??
    process.env.LOCAL_ENGINE_PROMPT_CACHE_SIZE ??
    '4'
  ).trim();

  if (!modelPath) {
    console.error(
      '[Engine] 缺少 LOCAL_MODEL_PATH：请在 .env 中配置本地模型目录（或 Hugging Face 仓库 ID），或通过 --model 传入。',
    );
    process.exit(1);
  }

  if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
    console.error(`[Engine] 无效端口: ${portRaw}（必须是 1..65535 的整数）`);
    process.exit(1);
  }

  if (!/^\d+$/.test(cacheSizeRaw)) {
    console.error(`[Engine] 无效 --prompt-cache-size: ${cacheSizeRaw}`);
    process.exit(1);
  }

  // 若看起来像本地路径（以 /、./、../、~ 开头），启动前先校验目录存在
  if (/^([/~]|\.\.?\/)/.test(modelPath)) {
    const resolved = path.resolve(modelPath);
    if (!fs.existsSync(resolved)) {
      console.error(`[Engine] 本地模型目录不存在: ${resolved}`);
      process.exit(1);
    }
  }

  const args = [
    '-m',
    'mlx_lm',
    'server',
    '--model',
    modelPath,
    '--host',
    host,
    '--port',
    portRaw,
    '--prompt-cache-size',
    cacheSizeRaw,
    ...cli.extraArgs,
  ];

  console.log(`[Engine] 正在启动本地 MLX 推理引擎：http://${host}:${portRaw}/v1`);
  console.log(`  Python: ${pythonBin}`);
  console.log(`  Model: ${modelPath}`);
  console.log(`  Prefix Cache Slots: ${cacheSizeRaw}`);

  const child = spawn(pythonBin, args, { stdio: 'inherit' });

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) {
      child.kill(sig);
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    console.error(`[Engine] 启动失败 (${pythonBin}): ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(0);
    }
    process.exit(code ?? 0);
  });
}

main();
