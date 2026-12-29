import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSkillFrontmatter, SkillRegistry } from './skills.js';

describe('SkillRegistry', () => {
  let skillsDir: string;

  before(async () => {
    skillsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage05-skills-'));

    await fs.mkdir(path.join(skillsDir, 'alpha-review'), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, 'alpha-review', 'SKILL.md'),
      [
        '---',
        'name: alpha-review',
        'description: "代码审查专家手册"',
        '---',
        '',
        '# Alpha Review Manual',
        'BODY_SECRET_TOKEN_ALPHA',
      ].join('\n'),
      'utf-8',
    );

    // 缺少 description 的无效技能文件应被优雅跳过
    await fs.mkdir(path.join(skillsDir, 'broken-skill'), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, 'broken-skill', 'SKILL.md'),
      '---\nname: broken-skill\n---\nmissing description',
      'utf-8',
    );
  });

  after(async () => {
    await fs.rm(skillsDir, { recursive: true, force: true });
  });

  it('parses frontmatter with quotes and CRLF cleanly', () => {
    const parsed = parseSkillFrontmatter(
      '---\r\nname: demo\r\ndescription: \'hello: world\'\r\n---\r\n\r\n# Body\r\nLine 2',
    );
    assert.equal(parsed.name, 'demo');
    assert.equal(parsed.description, 'hello: world');
    assert.equal(parsed.body, '# Body\r\nLine 2');
  });

  it('discovers valid skills and exposes L1 catalog without leaking body', async () => {
    const registry = new SkillRegistry(skillsDir);
    const count = await registry.discover();
    assert.equal(count, 1);

    const catalog = registry.buildCatalogPrompt();
    assert.match(catalog, /alpha-review/);
    assert.match(catalog, /代码审查专家手册/);
    assert.doesNotMatch(catalog, /BODY_SECRET_TOKEN_ALPHA/);
  });

  it('loads skill body on demand (L2), deduplicates repeated loads, and supports force reload', async () => {
    const registry = new SkillRegistry(skillsDir);
    await registry.discover();

    const first = await registry.loadSkill('alpha-review');
    assert.equal(first.loaded, true);
    assert.equal(first.alreadyLoaded, false);
    assert.match(first.content, /BODY_SECRET_TOKEN_ALPHA/);
    assert.equal(registry.isLoaded('alpha-review'), true);

    // 同一会话重复加载返回紧凑提示，避免重复消耗上下文
    const second = await registry.loadSkill('alpha-review');
    assert.equal(second.loaded, true);
    assert.equal(second.alreadyLoaded, true);
    assert.doesNotMatch(second.content, /BODY_SECRET_TOKEN_ALPHA/);

    // force: true 允许强制重载
    const forced = await registry.loadSkill('alpha-review', true);
    assert.equal(forced.loaded, true);
    assert.equal(forced.alreadyLoaded, false);
    assert.match(forced.content, /BODY_SECRET_TOKEN_ALPHA/);
  });

  it('rejects unknown or traversal skill names safely', async () => {
    const registry = new SkillRegistry(skillsDir);
    await registry.discover();

    const unknown = await registry.loadSkill('../etc/passwd');
    assert.equal(unknown.loaded, false);
    assert.match(unknown.content, /未找到技能/);
  });

  it('handles non-existent skillsDir gracefully and discovers repo demo-skills', async () => {
    const missing = new SkillRegistry(path.join(skillsDir, 'does-not-exist'));
    assert.equal(await missing.discover(), 0);
    assert.match(missing.buildCatalogPrompt(), /未发现/);

    const demoRegistry = new SkillRegistry(
      path.resolve(process.cwd(), 'harness/05-memory-skills/demo-skills'),
    );
    assert.equal(await demoRegistry.discover(), 2);
    const names = demoRegistry.list().map((s) => s.name);
    assert.deepEqual(names, ['code-review', 'release-notes']);
  });
});
