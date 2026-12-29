import 'dotenv/config';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';

// #region client-setup
const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先复制 .env.example 为 .env 并填写配置。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });
// #endregion client-setup

// #region chat-loop
type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;

async function main() {
  const rl = readline.createInterface({ input, output });

  // LLM API 本身无状态：客户端自己维护 messages 数组，就实现了多轮对话（Chatbot）
  const messages: Message[] = [
    { role: 'system', content: '你是一个简洁、严谨的软件工程助手。' },
  ];

  console.log(`Stage 01 Chatbot 已启动（model: ${model}），输入 exit 退出。\n`);

  try {
    while (true) {
      const userInput = (await rl.question('You > ')).trim();
      if (!userInput) continue;
      if (userInput === 'exit' || userInput === 'quit') break;

      messages.push({ role: 'user', content: userInput });

      process.stdout.write('Bot > ');
      const stream = await client.chat.completions.create({
        model,
        messages,
        stream: true,
      });

      let assistantReply = '';
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta?.content ?? '';
        if (delta) {
          process.stdout.write(delta);
          assistantReply += delta;
        }
      }
      process.stdout.write('\n\n');

      // 把模型回复追加回历史，供下一轮携带
      messages.push({ role: 'assistant', content: assistantReply });
    }
  } finally {
    rl.close();
  }
}
// #endregion chat-loop

main().catch((err) => {
  console.error('运行失败:', err);
  process.exit(1);
});
