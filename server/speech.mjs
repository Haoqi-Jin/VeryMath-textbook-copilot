import { writeFile } from 'node:fs/promises';
import { ECNU_BASE, resolveEcnuKey } from './ecnu-key.mjs';

// 讲解视频的配音：优先 ChatECNU 的 ecnu-tts（音色自然、支持语速），失败时退回 Windows 系统语音。
// 两边的产物格式不同（mp3 / wav），调用方统一用 ffprobe 取时长，不关心来源。

export const TTS_MODEL = 'ecnu-tts';

// 面向教学场景的音色，取自开发者平台的音色列表。默认「稳重学长」：讲述感强，适合课程讲解。
// 方言与角色音色（四川话、林黛玉等）针对特定语料训练，朗读书面语长段落时语气不稳，故不列入。
export const TTS_VOICES = [
    { id: 'male_steady', label: '稳重学长', note: '年轻沉稳，讲述感强；课程讲解首选' },
    { id: 'liwa', label: '丽娃', note: '女声，音色平衡' },
    { id: 'xiayu', label: '夏雨', note: '男声，音色平衡（接口默认）' },
    { id: 'male_warm', label: '温润男声', note: '温和舒缓，情绪克制' },
    { id: 'male_philosophy', label: '男声·哲理', note: '语速偏慢，思辨感强；适合概念辨析' },
    { id: 'male_news', label: '男声·新闻', note: '标准播报腔' },
    { id: 'yunze', label: '云泽大叔', note: '中年男声，浑厚有力' },
    { id: 'female_sweet', label: '甜美女声', note: '明亮甜美，亲和力强' },
    { id: 'female_literary', label: '女声·文艺', note: '舒缓细腻' },
    { id: 'female_news', label: '女声·新闻', note: '标准播报腔，节奏明快' },
];

export const DEFAULT_TTS_VOICE = 'male_steady';

export function isTtsVoice(value) {
    return TTS_VOICES.some(voice => voice.id === value);
}

// 结果与日志里给人看的名字；本机语音（如 "Microsoft Huihui"）原样返回。
export function ttsVoiceLabel(id) {
    return TTS_VOICES.find(voice => voice.id === id)?.label || id;
}

// 单次上限 4096 字符；分镜旁白已限制在 900 字内，这里只做防御。
const MAX_INPUT = 4000;

export async function ecnuSpeech({ text, outPath, voice = DEFAULT_TTS_VOICE, speed = 1, signal }) {
    const key = await resolveEcnuKey();
    const input = String(text || '').slice(0, MAX_INPUT);
    if (!input.trim()) throw new Error('配音文本为空。');
    const response = await fetch(`${ECNU_BASE}/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
            model: TTS_MODEL,
            input,
            voice: isTtsVoice(voice) ? voice : DEFAULT_TTS_VOICE,
            response_format: 'mp3',
            speed,
        }),
        signal,
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`语音合成失败（HTTP ${response.status}）${detail ? `：${detail.slice(0, 200)}` : ''}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) throw new Error('语音合成返回了空音频。');
    await writeFile(outPath, buffer);
    return { path: outPath, provider: 'ecnu', voice, format: 'mp3' };
}
