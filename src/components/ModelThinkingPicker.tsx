import { useEffect, useRef, useState } from 'react';
import { Brain, Check, ChevronDown, Cpu, LoaderCircle } from 'lucide-react';
import type { AgentModel } from '../lib/skill-client';
import type { ThinkingLevel } from '../lib/types';
import { thinkingLabel, thinkingShortLabel } from '../lib/model-thinking';
import './model-thinking-picker.css';

interface Props {
  model: string;
  models: AgentModel[];
  thinkingLevel: ThinkingLevel;
  open: boolean;
  disabled: boolean;
  onOpenChange: (next: boolean) => void;
  onModelChange: (next: string) => Promise<void>;
  onThinkingLevel: (next: ThinkingLevel) => void;
}

export default function ModelThinkingPicker(props: Props) {
  const { model, models, thinkingLevel, open, disabled, onOpenChange, onModelChange, onThinkingLevel } = props;
  const [saving, setSaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const current = models.find(item => item.id === model);
  const levels = current?.thinkingLevels.length ? current.thinkingLevels : [thinkingLevel];
  const canOpen = models.length > 0 && !disabled;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      onOpenChange(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') onOpenChange(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open && !canOpen) onOpenChange(false);
  }, [canOpen, open, onOpenChange]);

  async function chooseModel(next: string) {
    if (saving || disabled || next === model) return;
    setSaving(true);
    try {
      await onModelChange(next);
    } catch {
      // 切换失败时由上层提示原因，菜单保留当前模型供用户继续选择。
    } finally {
      setSaving(false);
    }
  }

  function chooseThinking(next: ThinkingLevel) {
    onThinkingLevel(next);
    onOpenChange(false);
  }

  return <div className="model-thinking-picker" ref={root}>
    <button
      type="button"
      className={`model-thinking-trigger${thinkingLevel === 'off' ? '' : ' is-thinking'}${open ? ' is-open' : ''}`}
      disabled={!canOpen}
      aria-expanded={open}
      aria-label={`模型 ${current?.name || model || '未就绪'}，${thinkingLabel(thinkingLevel)}，点击切换`}
      title={!models.length ? '请先在设置中连接模型服务。' : disabled ? '请等待当前操作完成后再切换模型。' : '切换模型与思考强度。模型切换会保存为当前配置，对之后的提问生效；思考内容可在回答上方展开查看。'}
      onClick={() => onOpenChange(!open)}
    >
      <Cpu size={12} className="model-thinking-model-icon" />
      <span className="model-thinking-name">{current?.name || model || '模型未就绪'}</span>
      <span className="model-thinking-level"><Brain size={12} />{thinkingShortLabel(thinkingLevel)}</span>
      <ChevronDown size={12} className="model-thinking-chevron" />
    </button>
    {open && models.length > 0 && <div className="model-thinking-menu" role="group" aria-label="模型与思考强度">
      <div className="model-thinking-section">
        <div className="model-thinking-section-title">
          <span>模型</span>
          {saving && <span className="model-thinking-saving"><LoaderCircle size={11} className="spin" />正在保存</span>}
        </div>
        <div className="model-thinking-options" role="group" aria-label="模型">
          {models.map(option => {
            const selected = option.id === model;
            const supportsThinking = option.thinkingLevels.some(level => level !== 'off');
            return <button
              type="button"
              key={option.id}
              className={`model-thinking-option${selected ? ' is-selected' : ''}`}
              aria-pressed={selected}
              disabled={saving || disabled || option.id === model}
              onClick={() => void chooseModel(option.id)}
            >
              <span className="model-thinking-radio" aria-hidden="true">{selected && <Check size={11} />}</span>
              <span className="model-thinking-option-copy">
                <strong>{option.name}</strong>
                <small>{option.input.includes('image') ? '支持图片' : '仅文本'} · {supportsThinking ? '支持思考' : '不支持思考'}</small>
              </span>
            </button>;
          })}
        </div>
      </div>
      <div className="model-thinking-section">
        <div className="model-thinking-section-title">
          <span>思考强度</span>
          {levels.length === 1 && levels[0] === 'off' && <span className="model-thinking-hint">当前模型未声明思考能力</span>}
        </div>
        <div className="model-thinking-levels" role="group" aria-label="思考强度">
          {levels.map(level => <button
            type="button"
            key={level}
            className={`model-thinking-level-option${level === thinkingLevel ? ' is-selected' : ''}`}
            aria-pressed={level === thinkingLevel}
            disabled={saving || disabled}
            onClick={() => chooseThinking(level)}
          >{thinkingLabel(level)}</button>)}
        </div>
      </div>
      <p className="model-thinking-note">模型切换会保存为当前配置；思考强度对之后的提问生效。</p>
    </div>}
  </div>;
}
