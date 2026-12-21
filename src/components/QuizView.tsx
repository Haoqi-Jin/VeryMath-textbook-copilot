import { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, ImagePlus, Lightbulb, MessageCircle, RotateCcw } from 'lucide-react';
import type { Artifact, Book, PromptImage, QuizQuestion } from '../lib/types';
import Markdown from './Markdown';
import QuizAnswerImages from './QuizAnswerImages';
import './quiz.css';

export type QuizAction = (question: QuizQuestion, answer: string, action: 'feedback' | 'variation', images?: PromptImage[]) => void;
export type QuizBatchAction = (responses: { question: QuizQuestion; answer: string }[]) => void;
export type QuizImageSheetAction = (images: PromptImage[]) => boolean;
type Draft = { answer: string; hints: number; revealed: boolean; sent: boolean; images: PromptImage[] };
const emptyDraft: Draft = { answer: '', hints: 0, revealed: false, sent: false, images: [] };

export default function QuizView({ artifact, book, onPage, onAction, onBatchAction, onImageSheetAction }: {
  artifact: Extract<Artifact, { kind: 'quiz' }>;
  book?: Book;
  onPage: (page: number) => void;
  onAction?: QuizAction;
  onBatchAction?: QuizBatchAction;
  onImageSheetAction?: QuizImageSheetAction;
}) {
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [batchMode, setBatchMode] = useState(false);
  const [batchSubmitted, setBatchSubmitted] = useState(false);
  const [batchImages, setBatchImages] = useState<PromptImage[]>([]);
  const [batchImageSubmitted, setBatchImageSubmitted] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const question = artifact.questions[index];
  if (!question) return <div className="artifact-empty">这份练习还没有题目。</div>;
  const draft = drafts[question.id] || emptyDraft;
  const hints = question.hints || [];
  const hasSolution = Boolean(question.answer?.trim() || question.explanation?.trim());
  const fromTextbook = Boolean(artifact.source || artifact.questions.some(item => item.page));
  const filled = artifact.questions.filter(item => (drafts[item.id]?.answer || '').trim()).length;
  function updateQuestion(questionId: string, patch: Partial<Draft>) {
    setDrafts(current => ({ ...current, [questionId]: { ...(current[questionId] || emptyDraft), ...patch } }));
    setBatchSubmitted(false);
  }
  function update(patch: Partial<Draft>) {
    updateQuestion(question.id, patch);
  }
  function navigate(next: number) {
    setIndex(next);
    requestAnimationFrame(() => { heading.current?.focus(); heading.current?.scrollIntoView({ block: 'nearest' }); });
  }
  function hasDraft(questionId: string) {
    const saved = drafts[questionId];
    // 这里必须返回布尔值：JSX 的条件表达式若得到数字 0，会把 0 当作文字渲染在题号后面。
    return Boolean((saved?.answer || '').trim() || saved?.images.length);
  }
  function submitBatch() {
    const responses = artifact.questions
      .map(item => ({ question: item, answer: (drafts[item.id]?.answer || '').trim() }))
      .filter(item => item.answer);
    if (!responses.length || !onBatchAction) return;
    onBatchAction(responses);
    setDrafts(current => {
      const next = { ...current };
      for (const { question: answered } of responses) next[answered.id] = { ...(current[answered.id] || emptyDraft), sent: true };
      return next;
    });
    setBatchSubmitted(true);
  }
  function submitImageSheet() {
    if (!batchImages.length || !onImageSheetAction) return;
    if (!onImageSheetAction(batchImages)) return;
    setBatchImages([]);
    setBatchImageSubmitted(true);
  }
  return <div className="quiz-view">
    <div className="quiz-overview">
      <span>知识点自测</span>
      <div className="quiz-overview-right">
        <span aria-live="polite">{batchMode ? `已填写 ${filled} / ${artifact.questions.length} 题${batchImages.length ? ` · 作答照片 ${batchImages.length} 张` : ''}` : `第 ${index + 1} / ${artifact.questions.length} 题`}</span>
        <button className="text-button quiz-mode-toggle" aria-pressed={batchMode} aria-label={batchMode ? '退出批量作答' : '切换到批量作答'} onClick={() => setBatchMode(current => !current)}>{batchMode ? '逐题练习' : '批量作答'}</button>
      </div>
    </div>
    {batchMode ? <section className="quiz-batch" aria-label="批量作答">
      <header className="quiz-batch-heading">
        <h2>批量作答</h2>
        <p>一张纸上写多道题时，上传作答照片一次提交；也可以继续在下面逐题填写，未填写的题不会提交，也不会重建或覆盖这份练习卡片。</p>
      </header>
      <section className="quiz-answer-sheet" aria-label="上传整张作答照片">
        <header>
          <div>
            <h3><ImagePlus size={16} />上传我的作答照片</h3>
            <p>照片中可以有多道题的答案。Copilot 会先按题号或题目内容对应到这份练习，再逐题反馈；看不清或无法对应的题会说明，不会猜。</p>
          </div>
          <span>最多 3 张</span>
        </header>
        <QuizAnswerImages images={batchImages} label="选择作答照片"
          onChange={images => { setBatchImages(images); setBatchImageSubmitted(false); }} />
        <div className="quiz-answer-sheet-actions">
          <small>不需要按题裁剪，一张纸上写了多道题也可以。</small>
          <button type="button" className="primary-button" disabled={!onImageSheetAction || !batchImages.length} onClick={submitImageSheet}>
            <ImagePlus size={16} />提交照片并逐题反馈
          </button>
        </div>
        {batchImageSubmitted && <p className="quiz-notice" role="status">作答照片已发送，请在 Copilot 对话中查看逐题反馈。</p>}
      </section>
      {artifact.questions.map((item, position) => {
        const answer = drafts[item.id]?.answer || '';
        return <article className="quiz-batch-item" key={item.id}>
          <header>
            <span>第 {position + 1} 题</span>
            {item.knowledgePoint && <span>{item.knowledgePoint}</span>}
            {item.page && <button className="text-button" onClick={() => onPage(item.page!)}><BookOpen size={14}/>PDF 第 {item.page} 页</button>}
          </header>
          <Markdown book={book}>{item.prompt}</Markdown>
          <label htmlFor={`quiz-batch-answer-${artifact.id}-${position}`}>我的作答</label>
          <textarea id={`quiz-batch-answer-${artifact.id}-${position}`} rows={4} value={answer} placeholder="写下答案和思路，支持输入 LaTeX 公式…" onChange={event => updateQuestion(item.id, { answer: event.target.value, sent: false })}/>
        </article>;
      })}
      <div className="quiz-batch-footer">
        <span className="quiz-batch-count">已填写 {filled} / {artifact.questions.length} 题</span>
        <button className="primary-button" disabled={!onBatchAction || filled === 0} onClick={submitBatch}><MessageCircle size={16}/>批量提交作答</button>
      </div>
      {batchSubmitted && <p className="quiz-notice" role="status">已发送，请在 Copilot 对话中查看逐题反馈。</p>}
      {!onBatchAction && <p className="quiz-notice">请等待当前任务完成后再提交作答。</p>}
    </section> : <>
      <nav className="quiz-navigation" aria-label="选择练习题">
        {artifact.questions.map((item, position) => <button key={item.id} aria-label={`第 ${position + 1} 题`} aria-current={position === index ? 'step' : undefined} onClick={() => navigate(position)}>{position + 1}{hasDraft(item.id) && <span className="quiz-draft-dot" aria-label="已填写作答"/>}</button>)}
      </nav>
      <article className="quiz-card">
        <div className="quiz-meta"><span>{question.knowledgePoint || '知识点练习'}</span>{question.difficulty && <span>{question.difficulty}</span>}{question.page && <button className="text-button" onClick={() => onPage(question.page!)}><BookOpen size={14}/>PDF 第 {question.page} 页</button>}</div>
        <h2 ref={heading} tabIndex={-1}>练习 {String(index + 1).padStart(2, '0')}</h2>
        <Markdown book={book}>{question.prompt}</Markdown>
        <div className="quiz-answer"><label htmlFor={`quiz-answer-${artifact.id}`}>我的作答</label><textarea id={`quiz-answer-${artifact.id}`} rows={5} value={draft.answer} placeholder="写下答案和思路，支持输入 LaTeX 公式…" onChange={event => update({ answer: event.target.value, sent: false })}/>
          {draft.answer.trim() && <details className="quiz-preview"><summary>预览作答中的公式</summary><Markdown book={book}>{draft.answer}</Markdown></details>}
          <div className="quiz-answer-photo">
            <div>
              <strong>或上传我的手写作答照片</strong>
              <small>同一张纸包含多道题时，请切换到“批量作答”上传整张照片。</small>
            </div>
            <QuizAnswerImages images={draft.images} label="选择这道题的作答照片"
              onChange={images => update({ images, sent: false })} />
          </div>
        </div>
        {draft.hints > 0 && <div className="quiz-hints" aria-live="polite">{hints.slice(0, draft.hints).map((hint, position) => <div key={position}><span>提示 {position + 1}</span><Markdown book={book}>{hint}</Markdown></div>)}</div>}
        <div className="quiz-actions">
          <button className="primary-button" disabled={!onAction || (!draft.answer.trim() && !draft.images.length)} onClick={() => { onAction?.(question, draft.answer, 'feedback', draft.images); update({ sent: true }); }}><MessageCircle size={16}/>请 Copilot 反馈</button>
          {hints.length > 0 && <button className="text-button" disabled={draft.hints >= hints.length} onClick={() => update({ hints: draft.hints + 1 })}><Lightbulb size={16}/>{draft.hints >= hints.length ? '提示已全部展开' : draft.hints ? '再给一点提示' : '给一点提示'}</button>}
          {hasSolution && <button className="text-button" aria-expanded={draft.revealed} onClick={() => update({ revealed: !draft.revealed })}>{draft.revealed ? '收起答案与解析' : '查看答案与解析'}</button>}
        </div>
        {draft.sent && <p className="quiz-notice" role="status">已发送，请在 Copilot 对话中查看反馈或继续追问。</p>}
        {!onAction && <p className="quiz-notice">请等待当前任务完成后再提交作答。</p>}
        {draft.revealed && hasSolution && <section className="quiz-solution"><h3>参考答案与解析</h3>{question.answer && <Markdown book={book}>{question.answer}</Markdown>}{question.explanation && <Markdown book={book}>{question.explanation}</Markdown>}</section>}
        {(draft.revealed || draft.sent) && <button className="text-button quiz-variation" disabled={!onAction} onClick={() => onAction?.(question, draft.answer, 'variation', draft.images)}><RotateCcw size={15}/>针对这道题再练一道</button>}
      </article>
      <div className="quiz-footer"><button className="text-button" disabled={index === 0} onClick={() => navigate(index - 1)}><ArrowLeft size={16}/>上一题</button><span>{fromTextbook ? '根据教材编写' : '练习题'}</span><button className="text-button" disabled={index === artifact.questions.length - 1} onClick={() => navigate(index + 1)}>下一题<ArrowRight size={16}/></button></div>
    </>}
    <p className="quiz-save-note">草稿和已选作答图片暂存于当前卡片页面，提交后的作答与反馈保存在本机对话中。</p>
  </div>;
}
