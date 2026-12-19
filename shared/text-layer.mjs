// 判断从 PDF 文字层抽出的文字是不是「乱码」。
// 有些教材的 PDF 字体缺少 ToUnicode 映射，pdf.js 会把中文解成拉丁字母、符号、控制字符，
// 抽出来形如「= ¯ ∆ ¶ ^ ,û ’ D ¬」。这种页在索引、工具读取、选文里都不能用，得走视觉转写。
//
// 判定只认「不该出现在正常正文里的字符」：Latin-1 字母与符号（数学常用的 ×÷±·°µ 除外）、
// 修饰符、控制字符、替换符。希腊字母、数学运算符、几何符号、私用区都是正常公式排版会用到的，不算。
const SUSPICIOUS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00a1-\u00af\u00b1-\u00b4\u00b6\u00b8-\u00bf\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u00ff\u02b0-\u02ff\u25a1\ufffd]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const GARBLED_RATIO = 0.012;

// 整页文字，两种判法：
// 1) 异样字符占比够高，且汉字、ASCII 占比都低——乱码页的正文是符号和拉丁字母混杂。
//    （英文教材的正常页 ASCII 占比高，数学公式页的符号不在 SUSPICIOUS 里，都不会触发。）
// 2) 可见异样字符种类很多（≥6 种）——乱码是把整套字体的字形错配成各种各样的怪字符；
//    正常页偶尔出现的 © ® ˆ 之类只有一两种，重复很多次种类也很少。
//    这一条能覆盖目录、统计表这类 ASCII 占比高、但中文标题照样乱码的页。
// 欧洲语言教材的重音字母种类可能较多，会被误判去转写；误判只多花一次 OCR，结果仍是原文。
export function looksGarbledPage(text) {
  const compact = String(text || '').replace(/\s/g, '');
  if (compact.length < 30) return false;
  const suspicious = compact.match(SUSPICIOUS) || [];
  if (!suspicious.length) return false;
  const visible = suspicious.filter(ch => !CONTROL.test(ch));
  const distinct = new Set(visible).size;
  const ratio = suspicious.length / compact.length;
  if (ratio > GARBLED_RATIO
    && (compact.match(/[\x21-\x7e]/g) || []).length / compact.length < 0.75
    && (compact.match(/[\u4e00-\u9fff]/g) || []).length / compact.length < 0.06) return true;
  return distinct >= 6 && visible.length / compact.length > 0.008;
}

// 选中的一小段文字：长度短，按比例判断。正常中文/英文选文不会出现 Latin-1 异样字符；
// 少数外语人名（Gödel、naïve）只有一个，不会触发。误判的代价只是多一次 OCR，结果仍是原文。
export function looksGarbledSelection(text) {
  const compact = String(text || '').replace(/\s/g, '');
  if (compact.length >= 30) return looksGarbledPage(compact);
  const bad = (compact.match(SUSPICIOUS) || []).length;
  return bad >= 2 && bad / compact.length >= 0.12;
}
