<script lang="ts">
  import type { MailFolder, MailSummary } from '#lib/types';
  import { avatarHue, avatarStyle, initials, senderName, shortDate } from '#lib/format';

  interface Props {
    messages: MailSummary[];
    folder: MailFolder;
    emptyTitle: string;
    emptyText: string;
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    snapshot: string | null;
    olderMarker: string | null;
    newerMarker: string | null;
  }

  let {
    messages,
    folder,
    emptyTitle,
    emptyText,
    page,
    pageSize,
    total,
    totalPages,
    snapshot,
    olderMarker,
    newerMarker
  }: Props = $props();

  const basePath = $derived(folder === 'sent' ? '/sent' : folder === 'junk' ? '/junk' : '/inbox');
  const snapshotQuery = $derived(snapshot ? `&snapshot=${encodeURIComponent(snapshot)}` : '');
  const olderQuery = $derived(
    olderMarker ? `&olderThan=${encodeURIComponent(olderMarker)}` : ''
  );
  const newerQuery = $derived(
    newerMarker ? `&newerThan=${encodeURIComponent(newerMarker)}` : ''
  );
  const newerHref = $derived(
    page <= 2 ? basePath : `${basePath}?page=${page - 1}${snapshotQuery}${newerQuery}`
  );
  const olderHref = $derived(
    `${basePath}?page=${page + 1}${snapshotQuery}${olderQuery}`
  );
  const hasPager = $derived(page > 1 || totalPages > 1);
  const rangeEnd = $derived(Math.min(total, (page - 1) * pageSize + messages.length));
  const rangeStart = $derived(Math.max(1, rangeEnd - messages.length + 1));
</script>

{#if messages.length === 0}
  <div class="empty">
    <span class="empty-icon" aria-hidden="true">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
        <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.8" />
        <path d="M4 7.5l8 5.5 8-5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </span>
    {#if total === 0}
      <strong>{emptyTitle}</strong>
      <p>{emptyText}</p>
    {:else}
      <strong>No readable messages on this page</strong>
      <p>Use the page links to view other messages.</p>
    {/if}
  </div>
{:else}
  <div class="list">
    {#each messages as m (m.id)}
      {@const hue = avatarHue(m.from)}
      <div class="row" class:unread={m.unread}>
        <a
          class="row-link"
          href={`/mail/${encodeURIComponent(m.id)}?folder=${folder}`}
          aria-label={`${m.unread ? 'Unread message' : 'Message'} from ${senderName(m.from)}: ${m.subject}`}
        >
          <span class="avatar" style={avatarStyle(hue)}>
            {initials(senderName(m.from))}
          </span>
          <span class="row-mid">
            <span class="row-line">
              <span class="dot" aria-hidden="true"></span>
              <span class="row-from">{senderName(m.from)}</span>
              <span class="row-subject">{m.subject}</span>
            </span>
            <span class="row-snippet">{m.snippet || 'No text content'}</span>
          </span>
          <span class="row-date">{shortDate(m.date)}</span>
        </a>
        {#if folder === 'junk'}
          <form class="row-action" method="POST" action="/junk?/moveToInbox">
            <input type="hidden" name="id" value={m.id} />
            <button class="btn btn-small" type="submit">Move to Inbox</button>
          </form>
        {/if}
      </div>
    {/each}
  </div>
{/if}
{#if hasPager}
  <nav class="pager" aria-label="Message pages">
    <p class="pager-info">
      {#if messages.length > 0}
        Showing {rangeStart}–{rangeEnd} of {total}
      {:else}
        No readable messages on this page
      {/if}
    </p>
    <div class="pager-actions">
      {#if page > 1}
        <a class="btn btn-small" href={newerHref} rel="prev">
          <span aria-hidden="true">←</span> Newer
        </a>
      {/if}
      {#if page < totalPages && olderMarker}
        <a class="btn btn-small btn-primary" href={olderHref} rel="next">
          Load older <span aria-hidden="true">→</span>
        </a>
      {/if}
    </div>
  </nav>
{/if}
