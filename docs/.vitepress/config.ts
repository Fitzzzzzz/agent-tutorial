import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withMermaid } from 'vitepress-plugin-mermaid';

const agentConsoleGrammar = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('./grammars/agent-console.json', import.meta.url)),
    'utf-8',
  ),
);

export default withMermaid({
  lang: 'zh-CN',
  title: 'Build Your Own Agent',
  description: '用 TypeScript 从零构建 AI Agent：学习笔记、架构设计与渐进式实战教程',
  base: process.env.VITEPRESS_BASE || '/',
  lastUpdated: true,
  srcExclude: ['superpowers/**'],

  markdown: {
    languages: [agentConsoleGrammar],
  },

  vite: {
    optimizeDeps: {
      // mermaid v11 内部依赖 fastdom 等 CJS 模块，必须让 Vite 预构建为 ESM，否则 dev 模式会白屏
      include: ['mermaid'],
    },
  },

  mermaid: {
    // 跟随 VitePress 亮/暗主题，保持简洁可读
  },

  themeConfig: {
    nav: [
      { text: '教程路线', link: '/00-mental-model/' },
      { text: '学习笔记', link: '/notes/' },
      { text: '架构决策 (ADR)', link: '/adr/' },
    ],

    sidebar: {
      '/notes/': [
        {
          text: '学习笔记与踩坑',
          items: [
            { text: '笔记索引', link: '/notes/' },
            {
              text: '业界主流上下文压缩方案拆解',
              link: '/notes/2026-12-10-context-compaction-strategies',
            },
            {
              text: '原生 Tool Calling 的底层原理',
              link: '/notes/2026-12-03-native-tool-calling-under-the-hood',
            },
            {
              text: 'LLM SDK vs Agent SDK 与协议差异',
              link: '/notes/2026-12-02-llm-sdk-vs-agent-sdk',
            },
          ],
        },
      ],
      '/adr/': [
        {
          text: 'Architecture Decision Records',
          items: [
            { text: 'ADR 索引', link: '/adr/' },
            {
              text: '0001: OpenAI 兼容协议与无头核心',
              link: '/adr/0001-openai-compat-and-headless-core',
            },
            {
              text: '0002: 客户端 Harness 与推理网关职责分离',
              link: '/adr/0002-harness-gateway-separation',
            },
          ],
        },
      ],
      '/': [
        {
          text: '第 0 篇：认知与架构',
          items: [
            { text: '从 API 到 Agent Runtime', link: '/00-mental-model/' },
            { text: '目标架构与设计原则', link: '/00-mental-model/architecture' },
          ],
        },
        {
          text: '第 1 篇：Harness 客户端渐进实战',
          items: [
            { text: '01. LLM API 与多轮 Chatbot', link: '/harness/01-llm-and-chat/' },
            { text: '02. 最小 Agent Loop', link: '/harness/02-agent-loop/' },
            { text: '03. 上下文工程与会话持久化', link: '/harness/03-context-and-session/' },
            { text: '04. 工具系统与安全边界', link: '/harness/04-tools-and-safety/' },
            { text: '05. 长期记忆与能力扩展', link: '/harness/05-memory-and-extensions/' },
            { text: '06. 子 Agent 调度与上下文隔离', link: '/harness/06-subagents/' },
            { text: '07. 事件流、GUI 与可观测评测', link: '/harness/07-ui-and-observability/' },
          ],
        },
        {
          text: '第 2 篇：推理网关渐进实战',
          items: [
            { text: '00. 下载与本地部署 Qwen 模型', link: '/gateway/00-local-model-deploy/' },
            { text: '01. 本地推理引擎与最小透明代理', link: '/gateway/01-minimal-proxy/' },
            { text: '02. 多上游路由与容灾熔断', link: '/gateway/02-routing-resilience/' },
            { text: '03. 虚拟 Key 鉴权、限流与预算', link: '/gateway/03-auth-ratelimit-budget/' },
            { text: '04. Agent-Aware 网关与全栈 SDK', link: '/gateway/04-agent-aware-gateway/' },
            { text: '05. 底层推理引擎实验室', link: '/gateway/05-inference-engine-lab/' },
          ],
        },
      ],
    },

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    search: {
      provider: 'local',
    },

    docFooter: {
      prev: '上一篇',
      next: '下一篇',
    },
  },
});
