import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent, TokenUsage } from '../src/mini-agent/index.js';

// #region eval-harness
export type EvalTier = 'L1' | 'L2' | 'L3';

export interface EvalCaseContext {
  workspace: string;
  traceDir: string;
}

export interface EvalAssertion {
  label: string;
  passed: boolean;
  detail?: string;
}

export interface EvalCaseResult {
  id: string;
  tier: EvalTier;
  description: string;
  passed: boolean;
  durationMs: number;
  steps: number;
  usage: TokenUsage;
  assertions: EvalAssertion[];
  error?: string;
}

export interface EvalCase {
  id: string;
  tier: EvalTier;
  description: string;
  run: (ctx: EvalCaseContext) => Promise<{
    events: AgentEvent[];
    assertions: EvalAssertion[];
  }>;
}

export function expect(label: string, condition: boolean, detail?: string): EvalAssertion {
  return { label, passed: condition, detail: condition ? undefined : detail || 'assertion failed' };
}

export interface EvalSuiteReport {
  suite: string;
  ts: string;
  total: number;
  passed: number;
  failed: number;
  passRate: string;
  totalDurationMs: number;
  totalTokens: number;
  results: EvalCaseResult[];
}

function parseReportPath(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--report' && argv[i + 1]) return path.resolve(argv[i + 1]);
    if (argv[i].startsWith('--report=')) return path.resolve(argv[i].slice('--report='.length));
  }
  return undefined;
}

/**
 * 轻量 Eval Harness：
 * - 为每条用例分配独立临时 workspace 与 traceDir，执行后自动清理
 * - 统一收集步数、耗时、Token 与代码规则 Grader 断言结果
 * - 支持 --report <file> 导出 JSON 报告，便于版本改动前后做基线 Diff
 */
export async function runEvalSuite(
  suiteName: string,
  cases: EvalCase[],
  argv: string[] = process.argv.slice(2),
): Promise<EvalSuiteReport> {
  const results: EvalCaseResult[] = [];
  const suiteStart = Date.now();

  console.log(`[Eval] 开始运行评测套件 "${suiteName}"（共 ${cases.length} 条用例）\n`);

  for (const c of cases) {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), `agent-eval-${c.id}-`));
    const workspace = path.join(tmpBase, 'workspace');
    const traceDir = path.join(tmpBase, 'traces');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(traceDir, { recursive: true });

    const startedAt = Date.now();
    try {
      const { events, assertions } = await c.run({ workspace, traceDir });
      const end = [...events].reverse().find((e) => e.type === 'turn_end');
      const steps = end && end.type === 'turn_end' ? end.steps : 0;
      const usage: TokenUsage =
        end && end.type === 'turn_end' ? end.totalUsage : { promptTokens: 0, completionTokens: 0 };
      const passed = assertions.every((a) => a.passed);

      results.push({
        id: c.id,
        tier: c.tier,
        description: c.description,
        passed,
        durationMs: Date.now() - startedAt,
        steps,
        usage,
        assertions,
      });

      const badge = passed ? 'PASS' : 'FAIL';
      console.log(
        `  [${badge}] (${c.tier}) ${c.id.padEnd(40)} ${String(steps).padStart(2)} steps | ${String(Date.now() - startedAt).padStart(5)}ms | ${c.description}`,
      );
      if (!passed) {
        for (const a of assertions.filter((x) => !x.passed)) {
          console.log(`         ✖ ${a.label}: ${a.detail}`);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        id: c.id,
        tier: c.tier,
        description: c.description,
        passed: false,
        durationMs: Date.now() - startedAt,
        steps: 0,
        usage: { promptTokens: 0, completionTokens: 0 },
        assertions: [],
        error: msg,
      });
      console.log(`  [FAIL] (${c.tier}) ${c.id.padEnd(40)} EXCEPTION: ${msg}`);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  const totalDurationMs = Date.now() - suiteStart;
  const totalTokens = results.reduce(
    (sum, r) => sum + r.usage.promptTokens + r.usage.completionTokens,
    0,
  );
  const report: EvalSuiteReport = {
    suite: suiteName,
    ts: new Date().toISOString(),
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    passRate: `${((passedCount / Math.max(1, results.length)) * 100).toFixed(1)}%`,
    totalDurationMs,
    totalTokens,
    results,
  };

  console.log(
    `\n[Eval] 汇总：${report.passed}/${report.total} 通过 (${report.passRate}) | 总耗时 ${report.totalDurationMs}ms | 总 Token ${report.totalTokens}`,
  );

  const reportPath = parseReportPath(argv);
  if (reportPath) {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    console.log(`[Eval] JSON 报告已写入：${reportPath}`);
  }

  return report;
}
// #endregion eval-harness
