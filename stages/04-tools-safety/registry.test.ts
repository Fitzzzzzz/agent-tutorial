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

  it('exports OpenAI tool definitions without top-level $schema', () => {
    const { registry } = createSetup();
    const defs = registry.toOpenAITools();
    assert.equal(defs.length, 3);
    const params = defs[0].function.parameters as Record<string, unknown>;
    assert.equal(params.type, 'object');
    assert.equal('$schema' in params, false);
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

  it('executes auto tool without approval handler', async () => {
    const { registry } = createSetup();
    const res = await registry.execute('echo_msg', JSON.stringify({ text: 'ok', repeat: 2 }));
    assert.equal(res.status, 'ok');
    assert.equal(res.output, 'ok ok');
  });

  it('fails closed when ask tool has no approval handler', async () => {
    const { registry } = createSetup();
    const res = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hello' }),
    );
    assert.equal(res.status, 'user_denied');
    assert.match(res.output, /审批/);
  });

  it('supports allow_once, allow_session, and deny with reason in HITL gate', async () => {
    const { registry } = createSetup();
    let askCount = 0;

    // 1) 拒绝并带理由
    const denied = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'a.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'deny', reason: '请改写到 b.txt' };
      },
    );
    assert.equal(denied.status, 'user_denied');
    assert.match(denied.output, /请改写到 b\.txt/);
    assert.equal(askCount, 1);

    // 2) allow_once 仅本次放行
    const once = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'once.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'allow_once' };
      },
    );
    assert.equal(once.status, 'ok');
    assert.equal(askCount, 2);

    // 3) allow_session 本次通过且后续调用不再询问
    const granted = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'b.txt', content: 'hi' }),
      async () => {
        askCount++;
        return { decision: 'allow_session' };
      },
    );
    assert.equal(granted.status, 'ok');
    assert.equal(askCount, 3);

    const second = await registry.execute(
      'write_note',
      JSON.stringify({ filePath: 'c.txt', content: 'hey' }),
      async () => {
        askCount++;
        return { decision: 'allow_once' };
      },
    );
    assert.equal(second.status, 'ok');
    assert.equal(askCount, 3);
  });

  it('blocks sensitive path via policy before calling approval handler', async () => {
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
  });

  it('catches runtime tool execution errors cleanly', async () => {
    const { registry } = createSetup();
    const res = await registry.execute('boom_tool', '{}');
    assert.equal(res.status, 'execution_error');
    assert.match(res.output, /disk full/);
  });
});
