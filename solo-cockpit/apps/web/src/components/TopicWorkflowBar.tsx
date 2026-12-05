import { TOPIC_STEPS, type TopicWorkflowView } from '../core/topic-workflow.js';

export function TopicWorkflowBar({ view, loading }: { view: TopicWorkflowView; loading: boolean }) {
  return (
    <section data-testid="topic-workflow" className="px-4 py-3 border-b space-y-2 shrink-0" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }} aria-label="话题进度">
      <ol className="flex items-center gap-2 flex-wrap text-xs">
        {TOPIC_STEPS.map((step, index) => (
          <li key={step} aria-current={index === view.step ? 'step' : undefined} className="flex items-center gap-2">
            {index > 0 && <span aria-hidden="true" style={{ color: 'var(--muted)' }}>→</span>}
            <span className="px-2 py-1 rounded-full" style={{
              color: index === view.step ? 'var(--accent)' : 'var(--muted)',
              background: index === view.step ? 'var(--active-item)' : 'transparent',
              fontWeight: index === view.step ? 600 : 400,
            }}>{step}</span>
          </li>
        ))}
        {view.paused && <li style={{ color: 'var(--appr)' }}>已暂停</li>}
        {loading && <li style={{ color: 'var(--muted)' }}>同步中…</li>}
      </ol>
      <p className="text-xs leading-5" data-testid="topic-workflow-notice" style={{ color: 'var(--muted)' }}>{view.notice}</p>
    </section>
  );
}
