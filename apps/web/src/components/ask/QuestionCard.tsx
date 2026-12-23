'use client';

import * as React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from 'lucide-react';
import { Button } from '../ui/primitives';
import {
  answerRequestKey,
  canSendCurrent,
  closeQuestion,
  defaultLoadQuestion,
  defaultSendAnswer,
  findSentAnswer,
  moveQuestion,
  primaryButtonLabel,
  progressLabel,
  questionAt,
  selectChoice,
  sendCurrentAnswer,
  setCustomAnswer,
  startQuestionSession,
  type AnswerKeyState,
  type QuestionAnswer,
  type QuestionCardData,
  type QuestionLoader,
  type QuestionSender,
  type QuestionSession,
} from './questions';

export type QuestionCardProps = {
  chat_id: string;
  question_id: string;
  // A host or a test may hand over the stored card; otherwise it is loaded.
  question?: QuestionCardData;
  loadQuestion?: QuestionLoader;
  sendAnswer?: QuestionSender;
  onAnswered?: (answer: QuestionAnswer) => void;
  onClose?: (info: { chat_id: string; question_id: string; stillOpen: boolean }) => void;
};

export function QuestionCard({
  chat_id,
  question_id,
  question,
  loadQuestion,
  sendAnswer,
  onAnswered,
  onClose,
}: QuestionCardProps) {
  const radioName = useId();
  const [session, setSession] = useState<QuestionSession | null>(() =>
    question ? startQuestionSession(question) : null,
  );
  const [loading, setLoading] = useState(!question);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const sendingRef = useRef(false);
  const answerKeyRef = useRef<AnswerKeyState | null>(null);

  useEffect(() => {
    answerKeyRef.current = null;
    if (question) {
      setSession(startQuestionSession(question));
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    const loader = loadQuestion ?? defaultLoadQuestion;
    loader({ chat_id, question_id })
      .then((loaded) => {
        if (cancelled) return;
        if (!loaded || loaded.question_id !== question_id) {
          setLoadError('The question could not be loaded.');
          setLoading(false);
          return;
        }
        setSession(startQuestionSession(loaded));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError('The question could not be loaded.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [question, chat_id, question_id, loadQuestion, loadNonce]);

  if (loading && !session) {
    return (
      <section className="fs-card" role="status" aria-live="polite" data-question-id={question_id}>
        Loading the question.
      </section>
    );
  }

  if (loadError && !session) {
    return (
      <section className="fs-card" role="alert" data-question-id={question_id}>
        <p style={{ margin: 0 }}>{loadError}</p>
        <Button className="fs-btn" onClick={() => setLoadNonce((value) => value + 1)} style={{ marginTop: 8 }}>
          Try again
        </Button>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="fs-card" role="status" aria-live="polite" data-question-id={question_id}>
        Loading the question.
      </section>
    );
  }

  const card = session.card;
  const active = questionAt(session);

  if (session.status === 'answered') {
    return (
      <section
        className="fs-card"
        role="status"
        aria-live="polite"
        data-question-id={card.question_id}
        data-question-state="answered"
      >
        Answer sent.
      </section>
    );
  }

  if (session.closed) {
    return (
      <section
        className="fs-card"
        role="status"
        data-question-id={card.question_id}
        data-question-state={session.status}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
      >
        <span style={{ minWidth: 0 }}>Question left open.</span>
        <Button variant="ghost" onClick={() => setSession({ ...session, closed: false })}>
          Show question
        </Button>
      </section>
    );
  }

  if (!active) return null;
  const draft = session.drafts[session.index];
  const lastQuestion = session.index >= card.questions.length - 1;
  const progress = progressLabel(session);
  const selectedChoice = draft.choice_index;
  const primaryLabel = sending ? 'Sending' : primaryButtonLabel(session);
  const currentSent = findSentAnswer(session) !== null;

  function handleChoose(choiceIndex: number) {
    if (sendingRef.current) return;
    setSession((current) => (current ? selectChoice(current, choiceIndex) : current));
    setSendError(null);
  }

  function handleCustom(text: string) {
    if (sendingRef.current) return;
    setSession((current) => (current ? setCustomAnswer(current, text) : current));
    setSendError(null);
  }

  function handleMove(delta: number) {
    if (sendingRef.current) return;
    setSession((current) => (current ? moveQuestion(current, delta) : current));
  }

  async function handlePrimary() {
    if (!session || sendingRef.current) return;
    const outcome = sendCurrentAnswer(session);
    if (outcome.alreadySent) {
      const existing = findSentAnswer(session);
      setSession(outcome.session);
      if (outcome.session.status === 'answered' && existing) onAnswered?.(existing);
      return;
    }
    if (!outcome.message) return;
    const keyed = answerRequestKey(answerKeyRef.current, outcome.message);
    answerKeyRef.current = keyed.state;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      const sender = sendAnswer ?? defaultSendAnswer;
      await sender({
        chat_id,
        question_id: outcome.message.question_id,
        answer: outcome.message,
        request_key: keyed.request_key,
      });
      answerKeyRef.current = null;
      setSession(outcome.session);
      if (outcome.session.status === 'answered') onAnswered?.(outcome.message);
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : 'The answer could not be sent.');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function handleClose() {
    if (!session || sendingRef.current) return;
    const next = closeQuestion(session);
    setSession(next);
    setCollapsed(false);
    setSendError(null);
    onClose?.({ chat_id, question_id: card.question_id, stillOpen: next.status === 'open' });
  }

  return (
    <section
      className="fs-card"
      role="region"
      aria-label="Question from your agent"
      data-question-id={card.question_id}
      data-question-index={session.index}
      data-question-state={session.status}
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--fs-space-sm)', minWidth: 0 }}
    >
      <header style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <p style={{ margin: 0, fontWeight: 600, overflowWrap: 'anywhere' }}>{active.prompt}</p>
          {active.why && !collapsed ? (
            <p className="fs-muted" style={{ margin: '4px 0 0', overflowWrap: 'anywhere' }}>
              {active.why}
            </p>
          ) : null}
        </div>
        <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
          <button
            type="button"
            className="fs-icon-btn"
            aria-label={collapsed ? 'Expand question' : 'Collapse question'}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronUp size={16} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="fs-icon-btn"
            aria-label="Close question"
            disabled={sending}
            onClick={handleClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {!collapsed ? (
        <>
          {active.choices.length > 0 ? (
            <div
              role="radiogroup"
              aria-label="Answer choices"
              style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
            >
              {active.choices.map((choice, index) => {
                const checked = selectedChoice === index;
                return (
                  <label
                    key={index}
                    className="fs-card"
                    data-choice-index={index}
                    data-selected={checked ? 'true' : 'false'}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      minWidth: 0,
                      cursor: sending ? 'default' : 'pointer',
                      borderColor: checked ? 'var(--fs-accent)' : undefined,
                    }}
                  >
                    <span className="fs-muted" aria-hidden="true">
                      {index + 1}.
                    </span>
                    <span style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}>{choice.label}</span>
                    <input
                      type="radio"
                      name={`${radioName}:${active.question_id}`}
                      value={index}
                      checked={checked}
                      disabled={sending}
                      onChange={() => handleChoose(index)}
                    />
                  </label>
                );
              })}
            </div>
          ) : null}

          {active.allow_custom ? (
            <label style={{ display: 'block', minWidth: 0 }}>
              <span className="fs-label" style={{ display: 'block', marginBottom: 4 }}>
                {active.custom_label ?? 'Enter custom answer'}
              </span>
              <input
                type="text"
                value={draft.custom}
                disabled={sending}
                placeholder={active.custom_label ?? 'Enter custom answer'}
                onChange={(event) => handleCustom(event.target.value)}
                style={{
                  width: '100%',
                  minWidth: 0,
                  padding: '8px 12px',
                  border: '1px solid var(--fs-line)',
                  borderRadius: 'var(--fs-radius-small)',
                  background: 'var(--fs-panel-raised)',
                }}
              />
            </label>
          ) : null}

          {sendError ? (
            <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>
              {sendError}
            </p>
          ) : null}

          <footer
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {card.questions.length > 1 ? (
                <>
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label="Go to previous question"
                    disabled={session.index === 0 || sending}
                    onClick={() => handleMove(-1)}
                  >
                    <ChevronLeft size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="fs-icon-btn"
                    aria-label="Go to next question"
                    disabled={lastQuestion || sending}
                    onClick={() => handleMove(1)}
                  >
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                  <span className="fs-muted" data-question-counter>
                    {progress}
                  </span>
                </>
              ) : null}
            </div>
            <Button
              variant="primary"
              disabled={(!currentSent && !canSendCurrent(session)) || sending}
              aria-busy={sending ? 'true' : undefined}
              onClick={() => void handlePrimary()}
            >
              {primaryLabel}
            </Button>
          </footer>
        </>
      ) : null}
    </section>
  );
}

export default QuestionCard;
