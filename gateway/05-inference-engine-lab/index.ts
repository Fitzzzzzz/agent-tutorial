import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_BENCHMARK_SUITES,
  runBenchmarkSuites,
} from './bench-suites.js';
import {
  renderBenchmarkConsole,
  renderMarkdownReport,
  renderSimulationConsole,
} from './renderer.js';
import { runAllSimulations } from './scheduler-sim.js';
import type {
  BenchmarkRunReport,
  BenchmarkSuiteName,
  SimulationRunReport,
} from './types.js';

export type CliMode = 'sim' | 'bench' | 'all';

export interface CliOptions {
  mode: CliMode;
  suites: BenchmarkSuiteName[];
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  saveDir?: string;
  json: boolean;
  warmup: boolean;
  help: boolean;
}

const VALID_MODES = new Set<CliMode>(['sim', 'bench', 'all']);
const VALID_SUITES = new Set<BenchmarkSuiteName>(CANONICAL_BENCHMARK_SUITES);

export function formatHelpText(): string {
  return `用法: npm run gateway:05 -- [选项]

选项:
  --mode <sim|bench|all>          运行模式：离线仿真 / 实时压测 / 全部（默认 sim）
  --suite <list|all>              压测套件，逗号分隔：prefill,prefix,concurrency,thinking 或 all（默认 all）
  --base-url <url>                OpenAI 兼容推理引擎地址（默认 http://\${LOCAL_ENGINE_HOST:-127.0.0.1}:\${LOCAL_ENGINE_PORT:-8080}/v1）
  --api-key <key>                 推理引擎 API Key（默认 GATEWAY_UPSTREAM_API_KEY 或 local-dev-key）
  --model <id>                    指定模型 ID（默认 GATEWAY_UPSTREAM_MODEL，留空时自动 GET /models 探测）
  --timeout-ms <ms>               单次请求超时毫秒数，正整数（默认 120000）
  --save <dir>                    保存实验报告目录（写出 lab-report.json 与 lab-report.md）
  --json                          输出结构化 JSON 代替终端 ASCII 视图
  --no-warmup                     bench 模式下跳过 8-token 预热请求
  -h, --help                      显示此帮助信息`;
}

function parseMode(raw: string): CliMode {
  const lower = raw.trim().toLowerCase();
  if (VALID_MODES.has(lower as CliMode)) {
    return lower as CliMode;
  }
  throw new Error(
    `无效的 --mode 值: ${raw}（可选: sim | bench | all）`,
  );
}

function parseSuites(raw: string): BenchmarkSuiteName[] {
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (tokens.length === 0) {
    throw new Error('参数 --suite 不能为空');
  }
  let hasAll = false;
  const selected = new Set<BenchmarkSuiteName>();
  for (const token of tokens) {
    if (token === 'all') {
      hasAll = true;
      continue;
    }
    if (!VALID_SUITES.has(token as BenchmarkSuiteName)) {
      throw new Error(
        `无效的 --suite 名称: ${token}（可选: prefill, prefix, concurrency, thinking, all）`,
      );
    }
    selected.add(token as BenchmarkSuiteName);
  }
  if (hasAll) {
    return [...CANONICAL_BENCHMARK_SUITES];
  }
  return CANONICAL_BENCHMARK_SUITES.filter((name) => selected.has(name));
}

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`参数 ${flagName} 必须是正整数，实际收到: ${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`参数 ${flagName} 必须是正整数，实际收到: ${raw}`);
  }
  return value;
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): CliOptions {
  const host = env.LOCAL_ENGINE_HOST?.trim() || '127.0.0.1';
  const port = env.LOCAL_ENGINE_PORT?.trim() || '8080';

  const options: CliOptions = {
    mode: 'sim',
    suites: [...CANONICAL_BENCHMARK_SUITES],
    baseUrl: `http://${host}:${port}/v1`,
    apiKey: env.GATEWAY_UPSTREAM_API_KEY?.trim() || 'local-dev-key',
    model: env.GATEWAY_UPSTREAM_MODEL?.trim() || '',
    timeoutMs: 120_000,
    saveDir: undefined,
    json: false,
    warmup: true,
    help: false,
  };

  const readValue = (
    flag: string,
    idx: number,
  ): { val: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      if (!val) {
        throw new Error(`参数 ${flag}= 缺少值`);
      }
      return { val, nextIdx: idx };
    }
    const next = argv[idx + 1]?.trim();
    if (!next || next.startsWith('-')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return { val: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--no-warmup') {
      options.warmup = false;
    } else if (arg === '--mode' || arg.startsWith('--mode=')) {
      const res = readValue('--mode', i);
      options.mode = parseMode(res.val);
      i = res.nextIdx;
    } else if (arg === '--suite' || arg.startsWith('--suite=')) {
      const res = readValue('--suite', i);
      options.suites = parseSuites(res.val);
      i = res.nextIdx;
    } else if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      const res = readValue('--base-url', i);
      options.baseUrl = res.val;
      i = res.nextIdx;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      const res = readValue('--api-key', i);
      options.apiKey = res.val;
      i = res.nextIdx;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const res = readValue('--model', i);
      options.model = res.val;
      i = res.nextIdx;
    } else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const res = readValue('--timeout-ms', i);
      options.timeoutMs = parsePositiveInt(res.val, '--timeout-ms');
      i = res.nextIdx;
    } else if (arg === '--save' || arg.startsWith('--save=')) {
      const res = readValue('--save', i);
      options.saveDir = res.val;
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看帮助）`);
    }
  }

  return options;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCliArgs(argv);
  if (options.help) {
    console.log(formatHelpText());
    return;
  }

  let sim: SimulationRunReport | undefined;
  let bench: BenchmarkRunReport | undefined;

  if (options.mode === 'sim' || options.mode === 'all') {
    sim = runAllSimulations();
  }

  if (options.mode === 'bench' || options.mode === 'all') {
    bench = await runBenchmarkSuites({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      model: options.model || undefined,
      suites: options.suites,
      timeoutMs: options.timeoutMs,
      warmup: options.warmup,
      onProgress: options.json
        ? undefined
        : (line) => {
            console.error(line);
          },
    });
  }

  if (options.saveDir) {
    const outDir = path.resolve(options.saveDir);
    fs.mkdirSync(outDir, { recursive: true });
    const jsonPath = path.join(outDir, 'lab-report.json');
    const mdPath = path.join(outDir, 'lab-report.md');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({ sim, bench }, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(mdPath, renderMarkdownReport({ sim, bench }), 'utf8');
    if (!options.json) {
      const saveTag =
        sim && !bench ? '[Sim]' : bench && !sim ? '[Bench]' : '[Engine]';
      console.error(`${saveTag} 已保存报告: ${jsonPath}`);
      console.error(`${saveTag} 已保存报告: ${mdPath}`);
    }
  }

  if (options.json) {
    console.log(JSON.stringify({ sim, bench }, null, 2));
    return;
  }

  const blocks: string[] = [];
  if (sim) {
    blocks.push(renderSimulationConsole(sim));
  }
  if (bench) {
    blocks.push(renderBenchmarkConsole(bench));
  }
  console.log(blocks.join('\n\n'));
}

const isMainModule = (() => {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) {
    return false;
  }
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMainModule) {
  runCli().catch((err) => {
    console.error(
      `[Error] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
