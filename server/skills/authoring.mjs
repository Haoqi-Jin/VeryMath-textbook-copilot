import { fileURLToPath } from 'node:url';

// 专题包制作 Skill：把一本书、一门课或一个仓库整理成可注册的外部专题包。
// 它不产出课程成品，因此只出现在斜杠命令菜单里，不参与课件/图谱/视频流程。
export const authoringSkills = [
  {
    id: 'topic-pack-author',
    title: '专题包制作',
    description: '把一本书、一门课或一个 GitHub 仓库整理成可注册的外部专题包。',
    path: fileURLToPath(new URL('../../skills/topic-pack-author/SKILL.md', import.meta.url)),
  },
];
