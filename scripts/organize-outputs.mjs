import { organizeOutputs } from '../server/output-bundles.mjs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// 用法：
//   node scripts/organize-outputs.mjs <课程 outputs 目录>
//   node scripts/organize-outputs.mjs --all      整理个人目录里的全部课程
// 只移动文件，不删除；每次整理的动作记录在 outputs/.build/organize/<时间>.json。

const courseHome = process.env.COURSE_COPILOT_HOME?.replace(/^~(?=\/|$)/, homedir())
  || join(homedir(), '.course-copilot');

const target = process.argv[2];
if (!target) {
  console.error('请指定 outputs 目录，或使用 --all。');
  process.exit(1);
}

if (target === '--all') {
  const courses = join(courseHome, 'courses');
  for (const course of await readdir(courses)) {
    const report = await organizeOutputs(join(courses, course, 'outputs'));
    if (report.moved) {
      console.log(`${course}: 笔记 ${report.notes} / 课件 ${report.slides} / 视频 ${report.videos}，移动 ${report.moved} 个文件`);
      console.log(`    记录 ${report.journal}`);
    }
  }
} else {
  const report = await organizeOutputs(resolve(target));
  console.log(`笔记 ${report.notes} / 课件 ${report.slides} / 视频 ${report.videos}，移动 ${report.moved} 个文件`);
  if (report.journal) console.log(`记录 ${report.journal}`);
}
