import { Crown, Menu, MessageSquare, PanelRight } from 'lucide-react';
import { StatusDot, activity, dotState } from './AgentRail.tsx';
import type { PublicAgent } from './api.ts';

/** On a narrow window the chat and the Workspace share one space; this is the one showing. */
export type View = 'chat' | 'workspace';

/** Narrow windows only: opens the agent list and switches between the chat and the Workspace. */
export function TopBar(props: {
  agent: PublicAgent | null; isLead: boolean; unread: Record<string, boolean>;
  /** Another agent has a reply the owner has not opened. */
  othersUnread: boolean;
  /** Another agent waits for the owner's decision. */
  othersAsking: boolean; agentsOpen: boolean; view: View;
  onOpenAgents(): void; onView(view: View): void;
}) {
  const { agent, view } = props;
  const news = props.othersAsking ? ' (an agent is waiting for your decision)' : props.othersUnread ? ' (new replies)' : '';
  const dot = agent ? dotState(agent, props.unread) : null;
  const doing = dot && activity(dot);
  const tab = (name: View, label: string, icon: React.ReactNode) => {
    return (
      <button type="button" role="tab" aria-selected={view === name} aria-label={label} onClick={() => props.onView(name)}>
        {icon}<span>{label}</span>
      </button>
    );
  };
  return (
    <header className="topbar">
      <button
        type="button" className="agent-switch" aria-haspopup="true" aria-expanded={props.agentsOpen} aria-controls="agents"
        aria-label={agent ? `${agent.name}. Show all agents${news}` : 'Show all agents'} onClick={props.onOpenAgents}
      >
        <span className={`menu-mark${news ? ' unread' : ''}`}><Menu size={19} /></span>
        {agent && dot ? (
          <>
            <StatusDot state={dot} />
            <span className="agent-name"><span>{agent.name}</span>{props.isLead && <Crown size={12} className="lead-mark" aria-label="Lead agent" />}</span>
            {doing && <span className="agent-sub">{doing}</span>}
          </>
        ) : <span className="agent-name">Agents</span>}
      </button>
      <div className="view-switch" role="tablist" aria-label="Show">
        {tab('chat', 'Chat', <MessageSquare size={15} />)}
        {tab('workspace', 'Workspace', <PanelRight size={15} />)}
      </div>
    </header>
  );
}
