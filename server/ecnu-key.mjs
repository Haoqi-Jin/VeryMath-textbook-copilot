import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// ChatECNU 的 key 只有一处来源：环境变量优先，其次 agent/auth.json 的 custom provider。
// 语音、向量、重排序都走这套鉴权，集中在这里避免每个模块各写一遍。

export const ECNU_BASE = 'https://chat.ecnu.edu.cn/open/api/v1';

export async function resolveEcnuKey() {
    if (process.env.CHATECNU_API_KEY) return process.env.CHATECNU_API_KEY;
    const home = process.env.COURSE_COPILOT_HOME
        ? process.env.COURSE_COPILOT_HOME.replace(/^~(?=\/|$)/, homedir())
        : join(homedir(), '.course-copilot');
    try {
        const auth = JSON.parse(await readFile(resolve(home, 'agent', 'auth.json'), 'utf8'));
        const key = auth?.custom?.key;
        if (typeof key === 'string' && key.trim()) return key.trim();
    } catch {
        /* 读不到就交回调用方报错。 */
    }
    throw new Error('找不到 ChatECNU API key，请设置环境变量 CHATECNU_API_KEY 或在 VeryMath 里配置 custom provider。');
}
