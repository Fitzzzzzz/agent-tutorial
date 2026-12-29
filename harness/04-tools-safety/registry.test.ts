import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod/v4';
import { defineTool, ToolRegistry } from './registry.js';
import { PolicyEngine } from './security.js';

describe('ToolRegistry', () => {
  const workspaceRoot = '/tmp/registry-test';

  function createSetup() {
    const policy = new PolicyEngine(workspaceRoot);
    const registry = new ToolRegistry(policy, { workspaceRoot });

    registry.register(
      defineTool({
        name: 'echo_msg',
        description: '回显消息',
        defaultPermission: 'auto',
        parameters: z.object({
          text: z.string().min(1, 'text 不能为空'),
          repeat: z.number().int().min(1).max(5).optional(),
        }),
        execute: async ({ text, repeat = 1 }) => Array(repeat).fill(text).join(' '),
      }),
    );

    registry.register(
      defineTool({
        name: 'write_note',
        description: '写入笔记',
        defaultPermission: 'ask',
        parameters: z.object({
          filePath: z.string().min(1),
          content: z.string(),
        }),
        execute: async ({ filePath, content }) => `wrote ${content.length} chars to ${filePath}`,
      }),
    );

    registry.register(
      defineTool({
        name: 'boom_tool',
        description: '模拟运行时异常',
        defaultPermission: 'auto',
        parameters: z.object({}),
        execute: async () => {
          throw new Error('disk full');
        },
      }),
    );

    return { policy, registry };
  }

  it('exports OpenAI tool definitions with properties/required and without top-level $schema', () => {
    const { registry } = createSetup();
    const defs = registry.toOpenAITools();
    assert.equal(defs.length, 3);
    const params = defs[0].function.parameters as {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
    };
    assert.equal(params.type, 'object');
    assert.equal('$schema' in params, false);
    assert.ok('text' in params.properties);
    assert.ok('repeat' in params.properties);
    assert.deepEqual(params.required, ['text']);
  });

  it('rejects duplicate tool registration', () => {
    const { registry } = createSetup();
    assert.throws(
      () =>
        registry.register(
          defineTool({
            name: 'echo_msg',
            description: 'dup',
            defaultPermission: 'auto',
            parameters: z.object({}),
            execute: async () => '',
          }),
        ),
      /重复注册/,
    );
  });

  it('returns validation_error on unknown tool, invalid JSON, or schema mismatch', async () => {
    const { registry } = createSetup();

    const unknown = await registry.execute('no_such_tool', '{}');
    assert.equal(unknown.status, 'validation_error');
    assert.match(unknown.output, /未知工具/);

    const badJson = await registry.execute('echo_msg', '{not-json');
    assert.equal(badJson.status, 'validation_error');
    assert.match(badJson.output, /JSON/);

    const badField = await registry.execute('echo_msg', JSON.stringify({ text: '', repeat: 99 }));
    assert.equal(badField.status, 'validation_error');
    assert.match(badField.output, /参数校验失败/);
  });

  it('executes auto tool without approval handler and accepts empty/whitespace rawArgs for 0-arg tools', async () => {
    const { registry } = createSetup();
    registry.register(
      defineTool({
        name: 'ping',
        description: '无参探测',
        defaultPermission: 'auto',
        parameters: z.object({}),
        execute: async () => 'pong',
      }),
    );

    const res = await registry.execute('echo_msg', JSON.stringify({ text: 'ok', repeat: 2 }));
    assert.equal(res.status, 'ok');
    assert.equal(res.output, 'ok ok');

    const emptyArgs = await registry.execute('ping', '');
    assert.equal(emptyArgs.status, 'ok');
    assert.equal(emptyArgs.output, 'pong');

    const whitespaceArgs = await registry.execute('ping', '   \n\t  ');
    assert.equal(whitespaceArgs.status, 'ok');
    assert.equal(whitespaceArgs.output, 'pong');
  });

  it('fails closed when ask tool has no approval handler or approval handler throws', async () => {
    const { registry } = createSetup();
    const noHandler = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hello' }),
    );
    assert.equal(noHandler.status, 'user_denied');
    assert.match(noHandler.output, /审批/);
    assert.ok(noHandler.policyReason && noHandler.policyReason.length > 0);

    const throwingHandler = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hello' }),
      async () => {
        throw new Error('readline closed');
      },
    );
    assert.equal(throwingHandler.status, 'user_denied');
    assert.match(throwingHandler.output, /审批处理器异常/);
    assert.match(throwingHandler.output, /readline closed/);
    assert.ok(throwingHandler.policyReason && throwingHandler.policyReason.length > 0);
  });

  it('supports allow_once, allow_session, and deny (with/without reason) with full ApprovalRequest payload', async () => {
    const { registry } = createSetup();
    let askCount = 0;
    const receivedRequests: Array<{
      toolName: string;
      args: Record<string, unknown>;
      reason: string;
    }> = [];

    // 1) 拒绝并带理由，同时校验 ApprovalRequest 载荷
    const denied = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hi' }),
      async (req) => {
        askCount++;
        receivedRequests.push(req);
        return { decision: 'deny', reason: '请改写到 b.txt' };
      },
    );
    assert.equal(denied.status, 'user_denied');
    assert.match(denied.output, /请改写到 b\.txt/);
    assert.equal(askCount, 1);
    assert.equal(receivedRequests[0].toolName, 'write_note');
    assert.deepEqual(receivedRequests[0].args, { filePath: 'a.txt', content: 'hi' });
    assert.match(receivedRequests[0].reason, /write_note/);

    // 2) 拒绝但不带理由
    const deniedNoReason = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'deny' };
      },
    );
    assert.equal(deniedNoReason.status, 'user_denied');
    assert.match(deniedNoReason.output, /用户拒绝执行工具 "write_note"/);
    assert.doesNotMatch(deniedNoReason.output, /原因：/);
    assert.equal(askCount, 2);

    // 3) allow_once 仅本次放行
    const once = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'once.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'allow_once' };
      },
    );
    assert.equal(once.status, 'ok');
    assert.equal(askCount, 3);

    // 4) allow_session 本次通过且后续调用不再询问
    const granted = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'b.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'allow_session' };
      },
    );
    assert.equal(granted.status, 'ok');
    assert.equal(askCount, 4);

    const second = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'c.txt', content: 'hey' }),
      async () => {
        askCount++;
        return { decision: 'allow_once' };
      },
    );
    assert.equal(second.status, 'ok');
    assert.equal(askCount, 4);
  });

  it('blocks sensitive path via policy before calling approval handler and populates policyReason', async () => {
    const { registry } = createSetup();
    let asked = false;
    const res = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: '.env', content: 'SECRET=1' }),
      async () => {
        asked = true;
        return { decision: 'allow_once' };
      },
    );
    assert.equal(res.status, 'policy_denied');
    assert.equal(asked, false);
    assert.ok(res.policyReason);
    assert.match(res.policyReason, /敏感路径拦截/);
  });

  it('catches runtime tool execution errors cleanly', async () => {
    const { registry } = createSetup();
    const res = await registry.execute('boom_tool', '{}');
    assert.equal(res.status, 'execution_error');
    assert.match(res.output, /disk full/);
  });
});
