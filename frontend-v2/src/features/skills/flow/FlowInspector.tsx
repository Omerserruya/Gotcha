'use client';

import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import type { SkillGraph, SkillNode } from '@/api/contracts/skills';
import { typedDir } from '@/lib/typed-dir';

import { typeName } from './FlowCanvas';
import type { IntegrationChoice } from './flow-words';
import {
  FLOW_LIMITS,
  START,
  allFields,
  conditionsOf,
  fieldsBefore,
  fieldsOf,
  fillsOf,
  goneChips,
  newConditionId,
  newFieldKey,
  removalTakes,
  str,
} from './skill-graph';
import styles from './Flow.module.css';

/**
 * Item B's inspector: one step's fields, by type (spec of 10.12). Each edit
 * is the whole step's data; the editor checks the flow after it.
 */
export function FlowInspector({
  graph,
  node,
  integrations,
  disabled,
  onData,
  onRemove,
}: {
  readonly graph: SkillGraph;
  readonly node: SkillNode;
  /** `null`: not read - the saved one is kept and shown by its slug. */
  readonly integrations: readonly IntegrationChoice[] | null;
  readonly disabled: boolean;
  readonly onData: (data: Record<string, unknown>) => void;
  readonly onRemove: () => void;
}) {
  const t = useTranslations('skills.flow');
  const ta = useTranslations('automations.inspector');
  const tc = useTranslations('common.actions');
  const [confirming, setConfirming] = useState(false);
  const d = node.data;

  if (node.type === START) return null;
  const takes = removalTakes(graph, node.id);

  const text = (
    key: string,
    label: string,
    max: number,
    opts: { placeholder?: string; rows?: number } = {},
  ) => {
    const value = str(d[key]);
    return (
      <label className={styles.field}>
        <span className={styles.fieldLabel}>{label}</span>
        <textarea
          value={value}
          rows={opts.rows ?? 3}
          maxLength={max}
          dir={typedDir(value)}
          placeholder={opts.placeholder}
          disabled={disabled}
          onChange={(e) => onData({ [key]: e.target.value })}
          data-testid={`flow-field-${key}`}
        />
      </label>
    );
  };

  const fields = fieldsOf(node);
  const conditions = conditionsOf(node);
  const before = fieldsBefore(graph, node.id);
  const gone = node.type === 'message' ? goneChips(graph, node.id, str(d.text)) : [];
  const saved = typeof d.integration === 'string' ? d.integration : null;
  const listed = integrations?.some((i) => i.slug === saved) ?? false;

  return (
    <section className={styles.inspector} data-testid={`flow-inspector-${node.id}`}>
      <h2 className={styles.inspectorTitle}>{typeName(node.type, t)}</h2>

      {node.type === 'intent' ? (
        <>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('inspector.integration')}</span>
            <select
              value={saved ?? ''}
              disabled={disabled}
              onChange={(e) => onData({ integration: e.target.value || null })}
              data-testid="flow-field-integration"
            >
              <option value="">{t('inspector.integrationNone')}</option>
              {(integrations ?? []).map((i) => (
                <option key={i.slug} value={i.slug}>
                  {i.name}
                </option>
              ))}
              {saved && !listed ? <option value={saved}>{saved}</option> : null}
            </select>
          </label>
          {text('instruction', t('inspector.instruction'), FLOW_LIMITS.text, {
            placeholder: t('inspector.instructionPlaceholder'),
            rows: 4,
          })}
          <fieldset className={styles.group} disabled={disabled}>
            <legend className={styles.fieldLabel}>{t('inspector.extract')}</legend>
            {fields.map((f, i) => (
              <span key={f.key} className={styles.row}>
                <input
                  value={f.label}
                  maxLength={FLOW_LIMITS.label}
                  dir={typedDir(f.label)}
                  placeholder={t('inspector.fieldPlaceholder')}
                  aria-label={t('inspector.extract')}
                  onChange={(e) =>
                    onData({
                      extract: fields.map((g, j) =>
                        j === i ? { ...g, label: e.target.value } : g,
                      ),
                    })
                  }
                  data-testid={`flow-extract-${f.key}`}
                />
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={ta('removeOption', { n: f.label || f.key })}
                  onClick={() => onData({ extract: fields.filter((_, j) => j !== i) })}
                  data-testid={`flow-extract-${f.key}-remove`}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            ))}
            {fields.length < FLOW_LIMITS.extract ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() =>
                  onData({ extract: [...fields, { key: newFieldKey(graph), label: '' }] })
                }
                data-testid="flow-extract-add"
              >
                {t('inspector.addField')}
              </button>
            ) : null}
          </fieldset>
          <fieldset className={styles.group} disabled={disabled}>
            <legend className={styles.fieldLabel}>
              {t('inspector.found')} · {t('inspector.notFound')}
            </legend>
            {conditions.map((c, i) => (
              <span key={c.id} className={styles.row}>
                <input
                  value={c.text}
                  maxLength={FLOW_LIMITS.condition}
                  dir={typedDir(c.text)}
                  aria-label={t('inspector.addCondition')}
                  onChange={(e) =>
                    onData({
                      conditions: conditions.map((g, j) =>
                        j === i ? { ...g, text: e.target.value } : g,
                      ),
                    })
                  }
                  data-testid={`flow-condition-${c.id}`}
                />
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={ta('removeOption', { n: c.text || c.id })}
                  onClick={() => onData({ conditions: conditions.filter((_, j) => j !== i) })}
                  data-testid={`flow-condition-${c.id}-remove`}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            ))}
            {conditions.length < FLOW_LIMITS.conditions ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() =>
                  onData({ conditions: [...conditions, { id: newConditionId(node), text: '' }] })
                }
                data-testid="flow-condition-add"
              >
                {t('inspector.addCondition')}
              </button>
            ) : null}
            {/* Phase 1 has no step engine: a condition is guidance (Supervisor's note 1). */}
            <p className={styles.help}>{t('inspector.conditionHelp')}</p>
          </fieldset>
        </>
      ) : null}

      {node.type === 'ask_customer' ? (
        <>
          {text('question', t('inspector.question'), FLOW_LIMITS.short)}
          {allFields(graph).length > 0 ? (
            <fieldset className={styles.group} disabled={disabled}>
              <legend className={styles.fieldLabel}>{t('inspector.fills')}</legend>
              {allFields(graph).map((f) => {
                const fills = fillsOf(node);
                const on = fills.includes(f.key);
                return (
                  <label key={f.key} className={styles.check}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!on && fills.length >= FLOW_LIMITS.fills}
                      onChange={(e) =>
                        onData({
                          fills: e.target.checked
                            ? [...fills, f.key]
                            : fills.filter((k) => k !== f.key),
                        })
                      }
                      data-testid={`flow-fills-${f.key}`}
                    />
                    <bdi dir="auto">{f.label || f.key}</bdi>
                  </label>
                );
              })}
            </fieldset>
          ) : null}
        </>
      ) : null}

      {node.type === 'approval' ? (
        <>
          {text('what', t('inspector.approvalWhat'), FLOW_LIMITS.short)}
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('inspector.approvalAmount')}</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              dir="ltr"
              value={typeof d.overAmount === 'number' ? String(d.overAmount) : ''}
              disabled={disabled}
              onChange={(e) => {
                const n = Number(e.target.value);
                onData({ overAmount: e.target.value && n > 0 ? n : null });
              }}
              data-testid="flow-field-overAmount"
            />
          </label>
        </>
      ) : null}

      {node.type === 'message' ? (
        <>
          {text('text', t('inspector.messageText'), FLOW_LIMITS.text, { rows: 4 })}
          {before.length > 0 ? (
            <div className={styles.group}>
              <span className={styles.fieldLabel}>{t('inspector.insertData')}</span>
              <span className={styles.chips}>
                {before.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    className={styles.chip}
                    disabled={disabled}
                    onClick={() => {
                      const now = str(d.text);
                      const sep = now && !now.endsWith(' ') ? ' ' : '';
                      onData({ text: `${now}${sep}{{${f.key}}}`.slice(0, FLOW_LIMITS.text) });
                    }}
                    data-testid={`flow-chip-${f.key}`}
                  >
                    <bdi dir="auto">{f.label || f.key}</bdi>
                  </button>
                ))}
              </span>
            </div>
          ) : null}
          {gone.length > 0 ? (
            <p className={styles.gone} data-testid="flow-chips-gone">
              {t('inspector.chipGone')}:{' '}
              <bdi dir="ltr">{gone.map((k) => `{{${k}}}`).join(' ')}</bdi>
            </p>
          ) : null}
        </>
      ) : null}

      {node.type === 'handover'
        ? text('note', t('inspector.handoverNote'), FLOW_LIMITS.short)
        : null}

      {node.type === 'end' ? (
        <fieldset className={styles.group} disabled={disabled}>
          {(['resolved', 'not_resolved'] as const).map((o) => (
            <label key={o} className={styles.check}>
              <input
                type="radio"
                name={`outcome-${node.id}`}
                checked={(d.outcome === 'not_resolved' ? 'not_resolved' : 'resolved') === o}
                onChange={() => onData({ outcome: o })}
                data-testid={`flow-outcome-${o}`}
              />
              {o === 'resolved' ? t('inspector.resolved') : t('inspector.notResolved')}
            </label>
          ))}
        </fieldset>
      ) : null}

      {disabled ? null : confirming ? (
        <div className={styles.confirm} role="group" data-testid="flow-remove-confirm">
          <p>
            {takes.length > 0 ? ta('removeWithAfter', { count: takes.length }) : ta('removeOne')}
          </p>
          <span className={styles.row}>
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setConfirming(false)}
            >
              {tc('cancel')}
            </button>
            <button
              type="button"
              className={styles.danger}
              onClick={onRemove}
              data-testid="flow-remove-yes"
            >
              {ta('remove')}
            </button>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={styles.textButton}
          onClick={() => setConfirming(true)}
          data-testid="flow-remove"
        >
          {ta('remove')}
        </button>
      )}
    </section>
  );
}
