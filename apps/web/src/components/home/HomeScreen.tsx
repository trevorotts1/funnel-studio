'use client';

import * as React from 'react';
import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, X } from 'lucide-react';
import {
  BACK_TO_STARTERS_LABEL,
  CONNECTIONS_HREF,
  FIGMA_ATTACH_NOTE,
  FIRST_CAMPAIGN_LINE,
  HOME_HEADING,
  LINK_IT_FIRST,
  LINK_TOOLS_STRIP,
  STARTERS_LABEL,
  STARTER_PAGES,
  STRIP_DISMISS_LABEL,
  brainFolded,
  homeReducer,
  initialHomeState,
  readStripDismissed,
  safeWindowStorage,
  selectedStarter,
  starterBlocked,
  startersOnPage,
  wayBlocked,
  writeStripDismissed,
  type HomeSendDeps,
  type HomeState,
  type LinkedTools,
  type ModelConnection,
  type PhaseOneCommand,
  type SimpleStorage,
  type Starter,
  type WayToStart,
  type WorkingMode,
} from '../../lib/starters';
import { COMING_IN_BUILD } from '../../lib/nav';
import { Tag } from '../ui/primitives';
import { ComposerBox, useLinkedTools } from '../composer/ComposerBox';
import { ToolIcons } from '../composer/ToolIcon';

export type AdPickerChoice = { name: string; ad_id?: string };

export type AdPickerProps = {
  open: boolean;
  onClose: () => void;
  onPick: (choice: AdPickerChoice) => void;
};

export type HomeScreenProps = {
  has_campaign?: boolean;
  // Asked in the browser when the server page could not tell.
  load_has_campaign?: () => Promise<boolean>;
  working_mode?: WorkingMode;
  campaign_run_id?: string | null;
  model_connections?: readonly ModelConnection[];
  linked_tools?: LinkedTools;
  // Asked in the browser when linked_tools is left out.
  load_linked_tools?: () => Promise<LinkedTools>;
  strip_dismissed?: boolean;
  initial_state?: Partial<HomeState>;
  run_command?: (command: PhaseOneCommand) => Promise<unknown> | unknown;
  on_choose_model?: (connection_id: string) => Promise<unknown> | unknown;
  on_attach_file?: (file: File) => Promise<unknown> | unknown;
  send_deps?: Partial<HomeSendDeps>;
  navigate?: (href: string) => void;
  request_key?: () => string;
  ad_picker?: (props: AdPickerProps) => ReactNode;
  storage?: SimpleStorage | null;
};

export const HOME_CSS = `
.fs-home { width: 100%; max-width: var(--fs-home-box); margin: 0 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--fs-space-lg); padding: var(--fs-space-xl) var(--fs-space-xs) var(--fs-space-xxl); position: relative; background: radial-gradient(circle at 80% 90%, var(--fs-accent-soft), transparent 55%); }
.fs-home-heading { margin: 0; text-align: center; font-size: var(--fs-text-home); line-height: 1.15; font-weight: 700; overflow-wrap: anywhere; }
.fs-home-first-campaign { margin: 0; text-align: center; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-home-strip { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; padding: var(--fs-space-sm) var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-home-strip-text { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
.fs-home-strip-x { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: var(--fs-radius-small); color: var(--fs-ink-muted); flex: none; }
.fs-home-strip-x:hover { color: var(--fs-ink); background-color: var(--fs-panel); }
.fs-home-starters { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-home-starters-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); min-height: var(--fs-row); min-width: 0; }
.fs-home-starters-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-home-back { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); flex: none; }
.fs-home-back:hover { border-color: var(--fs-accent); }
.fs-home-pager { display: inline-flex; align-items: center; gap: var(--fs-space-xs); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-home-pager-count { white-space: nowrap; }
.fs-home-pager-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); flex: none; }
.fs-home-pager-btn:hover { border-color: var(--fs-accent); color: var(--fs-ink); }
.fs-home-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--fs-space-md); min-width: 0; }
.fs-home-ways { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.fs-way-wrap { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-starter-card { display: flex; flex-direction: column; align-items: flex-start; gap: var(--fs-space-xs); width: 100%; min-width: 0; min-height: 132px; text-align: left; padding: var(--fs-space-md); background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); color: var(--fs-ink); overflow-wrap: anywhere; transition: border-color var(--fs-motion-fast), background-color var(--fs-motion-fast); }
.fs-starter-card:hover { border-color: var(--fs-accent); background-color: var(--fs-panel-raised); }
.fs-card-blocked { border-style: dashed; }
.fs-card-disabled { color: var(--fs-ink-muted); opacity: 0.55; cursor: not-allowed; }
.fs-card-disabled .fs-coming { margin-left: 0; white-space: normal; }
.fs-starter-top { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-xs); flex-wrap: nowrap; width: 100%; min-width: 0; min-height: 22px; }
.fs-starter-title { font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; max-width: 100%; }
.fs-starter-line { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; max-width: 100%; }
.fs-card-note { margin: 0; padding: 0 var(--fs-space-xs); font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-tool-icons { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; color: var(--fs-ink-muted); min-width: 0; }
.fs-tool-icon { display: inline-flex; align-items: center; justify-content: center; }
.fs-home .fs-slot { min-width: 0; }
@media (max-width: 767px) {
  .fs-home { gap: var(--fs-space-md); padding: var(--fs-space-md) 0 var(--fs-space-xl); }
  .fs-home-cards, .fs-home-ways { grid-template-columns: minmax(0, 1fr); gap: var(--fs-space-sm); }
  .fs-starter-card { padding: var(--fs-space-sm); min-height: 120px; }
}
`;

function StarterCard({
  starter,
  linkedTools,
  connectionsReady,
  onSelect,
}: {
  starter: Starter;
  linkedTools: LinkedTools;
  connectionsReady: boolean;
  onSelect: () => void;
}) {
  const blocked = starterBlocked(starter, linkedTools);
  const body = (
    <>
      <span className="fs-starter-top">
        <ToolIcons kinds={starter.tools} />
        {blocked ? <Tag>{LINK_IT_FIRST}</Tag> : null}
      </span>
      <span className="fs-starter-title">{starter.title}</span>
      <span className="fs-starter-line">{starter.lines[0]}</span>
      <span className="fs-starter-line">{starter.lines[1]}</span>
    </>
  );
  if (blocked) {
    return (
      <div role="listitem">
        {connectionsReady ? (
          <a className="fs-starter-card fs-card-blocked" href={CONNECTIONS_HREF}>
            {body}
          </a>
        ) : (
          <span className="fs-starter-card fs-card-blocked fs-card-disabled" aria-disabled="true">
            {body}
            <span className="fs-coming">{COMING_IN_BUILD}</span>
          </span>
        )}
      </div>
    );
  }
  return (
    <div role="listitem">
      <button type="button" className="fs-starter-card" onClick={onSelect}>
        {body}
      </button>
    </div>
  );
}

function WayCard({
  way,
  linkedTools,
  connectionsReady,
  onSelect,
}: {
  way: WayToStart;
  linkedTools: LinkedTools;
  connectionsReady: boolean;
  onSelect: () => void;
}) {
  const blocked = wayBlocked(way, linkedTools);
  const body = (
    <>
      <span className="fs-starter-top">
        <ToolIcons kinds={way.tools} />
        {blocked ? <Tag>{LINK_IT_FIRST}</Tag> : null}
      </span>
      <span className="fs-starter-title">{way.title}</span>
      <span className="fs-starter-line">{way.lines[0]}</span>
      <span className="fs-starter-line">{way.lines[1]}</span>
    </>
  );
  if (blocked) {
    return (
      <div className="fs-way-wrap" role="listitem">
        {connectionsReady ? (
          <a className="fs-starter-card fs-card-blocked" href={CONNECTIONS_HREF}>
            {body}
          </a>
        ) : (
          <span className="fs-starter-card fs-card-blocked fs-card-disabled" aria-disabled="true">
            {body}
            <span className="fs-coming">{COMING_IN_BUILD}</span>
          </span>
        )}
        {way.requires_tool === 'figma' ? (
          <p className="fs-card-note">{FIGMA_ATTACH_NOTE}</p>
        ) : null}
      </div>
    );
  }
  return (
    <div role="listitem">
      <button type="button" className="fs-starter-card" onClick={onSelect}>
        {body}
      </button>
    </div>
  );
}

export function HomeScreen({
  has_campaign = false,
  load_has_campaign,
  working_mode = 'do_it_for_me',
  campaign_run_id = null,
  model_connections = [],
  linked_tools: given_tools,
  load_linked_tools,
  strip_dismissed = false,
  initial_state,
  run_command,
  on_choose_model,
  on_attach_file,
  send_deps,
  navigate,
  request_key,
  ad_picker,
  storage,
}: HomeScreenProps) {
  const startDismissed = Boolean(strip_dismissed || initial_state?.strip_dismissed);
  const [state, dispatch] = useReducer(
    homeReducer,
    { ...initial_state, strip_dismissed: startDismissed },
    (partial: Partial<HomeState>) => initialHomeState(partial),
  );
  const starter = selectedStarter(state);
  const pageStarters = startersOnPage(state.page);
  const connectionsReady = brainFolded();
  const [campaignFound, setCampaignFound] = useState(false);
  const linked_tools = useLinkedTools(given_tools, load_linked_tools);

  useEffect(() => {
    if (has_campaign || !load_has_campaign) return;
    let mounted = true;
    load_has_campaign().then(
      (found) => {
        if (mounted) setCampaignFound(found);
      },
      () => {}, // a failed read keeps the first-campaign line
    );
    return () => {
      mounted = false;
    };
  }, [has_campaign, load_has_campaign]);

  useEffect(() => {
    if (state.strip_dismissed) return;
    if (readStripDismissed(storage ?? safeWindowStorage())) {
      dispatch({ type: 'dismiss_strip' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function dismissStrip() {
    dispatch({ type: 'dismiss_strip' });
    writeStripDismissed(storage ?? safeWindowStorage());
  }

  const adPickerNode = ad_picker
    ? ad_picker({
        open: state.ad_picker_open,
        onClose: () => dispatch({ type: 'close_ad_picker' }),
        onPick: (choice) => dispatch({ type: 'pick_ad', name: choice.name, ad_id: choice.ad_id }),
      })
    : null;

  return (
    <div className="fs-home" data-screen="home">
      <style>{HOME_CSS}</style>
      <h1 className="fs-home-heading">{HOME_HEADING}</h1>

      <ComposerBox
        chat_id={null}
        page_ref={null}
        working_mode={working_mode}
        value={state.text}
        onValueChange={(text) => dispatch({ type: 'edit_text', text })}
        tag={starter ? { label: starter.title, onRemove: () => dispatch({ type: 'remove_tag' }) } : null}
        ad_name={state.ad_name}
        ad_id={state.ad_id}
        onRemoveAd={() => dispatch({ type: 'remove_ad' })}
        model_connections={model_connections}
        linked_tools={linked_tools}
        campaign_run_id={campaign_run_id}
        run_command={run_command}
        on_choose_model={on_choose_model}
        on_attach_file={on_attach_file}
        send_deps={send_deps}
        navigate={navigate}
        request_key={request_key}
      />

      {state.strip_dismissed ? null : (
        <div className="fs-home-strip" role="note">
          <span className="fs-home-strip-text">{LINK_TOOLS_STRIP}</span>
          <button
            type="button"
            className="fs-home-strip-x"
            aria-label={STRIP_DISMISS_LABEL}
            onClick={dismissStrip}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <div id="fs-slot-ad-picker" data-slot="ad-picker" className="fs-slot">
        {adPickerNode}
      </div>

      {has_campaign || campaignFound ? null : <p className="fs-home-first-campaign">{FIRST_CAMPAIGN_LINE}</p>}

      <section className="fs-home-starters" aria-label="Starters">
        <header className="fs-home-starters-head">
          {starter ? (
            <>
              <button
                type="button"
                className="fs-home-back"
                aria-label={BACK_TO_STARTERS_LABEL}
                onClick={() => dispatch({ type: 'back' })}
              >
                <ArrowLeft size={16} aria-hidden="true" />
              </button>
              <h2 className="sr-only">{starter.title} ways to start</h2>
            </>
          ) : (
            <>
              <h2 className="fs-home-starters-title">{STARTERS_LABEL}</h2>
              <div className="fs-home-pager">
                <span className="fs-home-pager-count">
                  {state.page + 1} of {STARTER_PAGES.length}
                </span>
                {state.page > 0 ? (
                  <button
                    type="button"
                    className="fs-home-pager-btn"
                    aria-label="Previous starters"
                    onClick={() => dispatch({ type: 'prev_page' })}
                  >
                    <ChevronLeft size={16} aria-hidden="true" />
                  </button>
                ) : null}
                {state.page < STARTER_PAGES.length - 1 ? (
                  <button
                    type="button"
                    className="fs-home-pager-btn"
                    aria-label="Next starters"
                    onClick={() => dispatch({ type: 'next_page' })}
                  >
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </>
          )}
        </header>

        {starter ? (
          <div className="fs-home-cards fs-home-ways" role="list">
            {starter.ways.map((way) => (
              <WayCard
                key={way.id}
                way={way}
                linkedTools={linked_tools}
                connectionsReady={connectionsReady}
                onSelect={() => dispatch({ type: 'select_way', id: way.id })}
              />
            ))}
          </div>
        ) : (
          <div className="fs-home-cards" role="list">
            {pageStarters.map((card) => (
              <StarterCard
                key={card.id}
                starter={card}
                linkedTools={linked_tools}
                connectionsReady={connectionsReady}
                onSelect={() => dispatch({ type: 'select_starter', id: card.id })}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
