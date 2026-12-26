<script lang="ts">
  import type { Item, Target } from './lib/rex';
  import type { State } from './lib/session';

  interface Props {
    items: Item[];
    phase: State['phase'];
    message: string;
    onSelect: (target: Target) => void;
    onRetry: () => void;
  }

  interface DisplayRow {
    key: string;
    item: Item;
    primary: string;
    secondary: string;
  }

  interface SessionGroup {
    key: string;
    label: string;
    rows: DisplayRow[];
  }

  let { items, phase, message, onSelect, onRetry }: Props = $props();

  function shortId(id: string): string {
    const clean = id.trim();
    return clean.length <= 6 ? clean : clean.slice(-4);
  }

  let groups = $derived.by<SessionGroup[]>(() => {
    const bySession = new Map<string, { sessionId: string; rawLabel: string; items: Item[] }>();
    for (const item of items) {
      const key = `${item.hostId}\0${item.sessionId}`;
      let entry = bySession.get(key);
      if (!entry) {
        entry = {
          sessionId: item.sessionId,
          rawLabel: item.sessionLabel.trim() || 'Session',
          items: [],
        };
        bySession.set(key, entry);
      }
      entry.items.push(item);
    }

    const labelCounts = new Map<string, number>();
    for (const entry of bySession.values()) {
      labelCounts.set(entry.rawLabel, (labelCounts.get(entry.rawLabel) ?? 0) + 1);
    }

    const result: SessionGroup[] = [];
    for (const [key, entry] of bySession) {
      const dupSession = (labelCounts.get(entry.rawLabel) ?? 0) > 1;
      const label = dupSession ? `${entry.rawLabel} (${shortId(entry.sessionId)})` : entry.rawLabel;

      const baseRows = entry.items.map((item) => {
        const title = item.title.trim();
        const win = item.windowLabel.trim();
        const blk = item.blockLabel.trim();
        const primary = title || blk || win || 'Terminal';

        const parts: string[] = [];
        if (win && win !== primary) parts.push(win);
        if (blk && blk !== primary && blk !== win) parts.push(blk);
        const secondary = parts.join(' · ');

        return {
          key: `${item.hostId}\0${item.sessionId}\0${item.windowId}\0${item.blockId}`,
          item,
          primary,
          secondary,
        };
      });

      const sigCounts = new Map<string, number>();
      for (const row of baseRows) {
        const sig = `${row.primary}\0${row.secondary}`;
        sigCounts.set(sig, (sigCounts.get(sig) ?? 0) + 1);
      }

      const rows: DisplayRow[] = baseRows.map((row) => {
        const sig = `${row.primary}\0${row.secondary}`;
        if ((sigCounts.get(sig) ?? 0) > 1) {
          const suffix = `#${shortId(row.item.blockId)}`;
          return {
            ...row,
            secondary: row.secondary ? `${row.secondary} · ${suffix}` : suffix,
          };
        }
        return row;
      });

      result.push({ key, label, rows });
    }

    return result;
  });

  let offline = $derived(phase === 'offline' || phase === 'error');
</script>

<section class="picker" aria-label="Open terminals">
  {#if offline && items.length > 0}
    <div class={['banner', phase === 'error' && 'error']} role="status">
      <span class="banner-text">{message || (phase === 'error' ? 'Connection error' : 'Disconnected')}</span>
      <button type="button" class="btn-accent" onclick={onRetry}>Reconnect</button>
    </div>
  {:else if phase === 'online' && message}
    <div class="banner info" role="status">
      <span class="banner-text">{message}</span>
    </div>
  {/if}

  {#if items.length === 0}
    <div class="empty">
      {#if phase === 'connecting'}
        <p class="empty-title">{message || 'Connecting…'}</p>
      {:else if offline}
        <p class="empty-title">{phase === 'error' ? 'Could not connect' : 'Disconnected'}</p>
        {#if message}
          <p class="empty-sub">{message}</p>
        {/if}
        <button type="button" class="btn-accent" onclick={onRetry}>Reconnect</button>
      {:else}
        <p class="empty-title">No open terminals</p>
        <p class="empty-sub">Start a terminal in Rex to see it here.</p>
      {/if}
    </div>
  {:else}
    <div class="groups">
      {#each groups as group (group.key)}
        <div class="group">
          <h2 class="group-title">{group.label}</h2>
          <ul class="list">
            {#each group.rows as row (row.key)}
              <li>
                <button
                  type="button"
                  class="row"
                  disabled={offline}
                  onclick={() => onSelect(row.item)}
                >
                  <span class="row-text">
                    <span class="row-primary">{row.primary}</span>
                    {#if row.secondary}
                      <span class="row-secondary">{row.secondary}</span>
                    {/if}
                  </span>
                  <span class="chevron" aria-hidden="true">›</span>
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/each}
    </div>
  {/if}
</section>

<style>
  .picker {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding: 12px calc(12px + env(safe-area-inset-right, 0px))
      calc(16px + env(safe-area-inset-bottom, 0px))
      calc(12px + env(safe-area-inset-left, 0px));
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--panel);
    border: 1px solid var(--line);
    font-size: 14px;
  }

  .banner.error {
    border-color: #d96b6b;
  }

  .banner-text {
    color: var(--ink);
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 10px;
    padding: 32px 16px;
  }

  .empty-title {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--ink);
  }

  .empty-sub {
    margin: 0;
    font-size: 14px;
    color: var(--muted);
    max-width: 32ch;
  }

  .groups {
    display: flex;
    flex-direction: column;
    gap: 18px;
    width: 100%;
    max-width: 680px;
    margin: 0 auto;
  }

  .group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .group-title {
    margin: 0;
    padding: 0 4px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    border-radius: 12px;
    overflow: hidden;
    background: var(--panel);
    border: 1px solid var(--line);
  }

  .list li + li {
    border-top: 1px solid var(--line);
  }

  .row {
    width: 100%;
    min-height: 54px;
    padding: 10px 14px;
    border: 0;
    background: transparent;
    color: var(--ink);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    text-align: left;
    font: inherit;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .row:active:not(:disabled) {
    background: rgba(121, 223, 190, 0.1);
  }

  .row:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .row:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .row-text {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .row-primary {
    font-size: 15px;
    font-weight: 500;
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-secondary {
    font-size: 13px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chevron {
    color: var(--muted);
    font-size: 20px;
    line-height: 1;
    flex-shrink: 0;
  }

  .btn-accent {
    min-height: 36px;
    padding: 6px 14px;
    border-radius: 8px;
    border: 1px solid var(--accent);
    background: rgba(121, 223, 190, 0.14);
    color: var(--accent);
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }

  .btn-accent:active {
    background: rgba(121, 223, 190, 0.24);
  }
</style>
