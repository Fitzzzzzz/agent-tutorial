import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface SkillMeta {
  name: string;
  description: string;
  filePath: string;
}

export interface LoadSkillResult {
  loaded: boolean;
  alreadyLoaded: boolean;
  name: string;
  content: string;
  chars: number;
}

const MAX_SKILL_BODY_CHARS = 8000;

// #region skill-loader
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const cleaned = raw.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(cleaned);
  if (!match) {
    return { body: cleaned.trim() };
  }

  const header = match[1];
  const body = (match[2] ?? '').trim();
  const fields: Record<string, string> = {};

  for (const line of header.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }

  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    body,
  };
}

/**
 * 渐进式能力加载器（Progressive Disclosure）：
 * - L1（启动期）：只扫描 SKILL.md 顶部元数据，注入极简目录到 System Prompt
 * - L2（运行时）：任务命中时由模型按需调用 load_skill 读取完整操作手册，避免上下文膨胀
 */
export class SkillRegistry {
  private readonly skills = new Map<string, SkillMeta>();
  private readonly loadedSkills = new Set<string>();

  constructor(public readonly skillsDir: string) {}

  async discover(): Promise<number> {
    this.skills.clear();
    let entries;
    try {
      entries = await fs.readdir(this.skillsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }

    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    for (const dir of dirs) {
      const filePath = path.join(this.skillsDir, dir, 'SKILL.md');
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = parseSkillFrontmatter(raw);
        if (!parsed.name || !parsed.description) continue;
        this.skills.set(parsed.name, {
          name: parsed.name,
          description: parsed.description,
          filePath,
        });
      } catch {
        // 忽略不含 SKILL.md 或不可读的子目录
      }
    }

    return this.skills.size;
  }

  list(): Array<SkillMeta & { loaded: boolean }> {
    return Array.from(this.skills.values()).map((meta) => ({
      ...meta,
      loaded: this.loadedSkills.has(meta.name),
    }));
  }

  isLoaded(name: string): boolean {
    return this.loadedSkills.has(name);
  }

  /**
   * L1 元数据目录：仅暴露 name + description，供启动时注入 System Prompt。
   */
  buildCatalogPrompt(): string {
    const items = Array.from(this.skills.values());
    if (items.length === 0) {
      return '## 可用技能目录\n（当前未发现任何本地技能。）';
    }

    const lines = items.map((s) => `- **${s.name}**：${s.description}`);
    return [
      '## 可用技能目录（渐进式加载）',
      '当用户请求明确命中下列某项技能的适用场景时，请先调用 `load_skill` 加载该技能的完整操作手册，再严格按照手册执行；未命中时不要加载：',
      ...lines,
    ].join('\n');
  }

  /**
   * L2 按需正文加载：只允许按已注册精确名称查找，天然防止路径穿越。
   */
  async loadSkill(name: string, force = false): Promise<LoadSkillResult> {
    const key = name.trim();
    const meta = this.skills.get(key);
    if (!meta) {
      const available = Array.from(this.skills.keys()).join(', ') || '(无)';
      return {
        loaded: false,
        alreadyLoaded: false,
        name: key,
        content: `Error: 未找到技能 "${key}"。当前可用技能：${available}`,
        chars: 0,
      };
    }

    if (this.loadedSkills.has(key) && !force) {
      const tip = `Skill "${key}" 已在当前会话加载过，请直接遵循上文已注入的操作手册执行；如需重新加载请传入 force: true。`;
      return {
        loaded: true,
        alreadyLoaded: true,
        name: key,
        content: tip,
        chars: tip.length,
      };
    }

    const raw = await fs.readFile(meta.filePath, 'utf-8');
    const { body } = parseSkillFrontmatter(raw);
    const truncated =
      body.length > MAX_SKILL_BODY_CHARS
        ? `${body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n... [技能手册超出 ${MAX_SKILL_BODY_CHARS} 字符上限已截断]`
        : body;

    this.loadedSkills.add(key);
    return {
      loaded: true,
      alreadyLoaded: false,
      name: key,
      content: `# Skill: ${meta.name}\n\n${truncated}`,
      chars: truncated.length,
    };
  }
}
// #endregion skill-loader
